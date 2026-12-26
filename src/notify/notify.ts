import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { CONFIG, Config } from '../config';
import { Db, Queryable } from '../db';
import { Firebase } from '../firebase/firebase';

export interface WebhookResult { ok: boolean; id?: string; error?: string }

/**
 * Every outside message (OTP SMS, WhatsApp, phone push) leaves through a plain HTTPS webhook,
 * so any provider can be plugged in with a small relay and no change to this code.
 */
export async function postWebhook(url: string, token: string | undefined, payload: unknown): Promise<WebhookResult> {
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, error: `http_${res.status}` };
    const body = (await res.json().catch(() => ({}))) as { id?: unknown };
    return { ok: true, id: typeof body.id === 'string' ? body.id.slice(0, 200) : undefined };
  } catch (e) {
    return { ok: false, error: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network_error' };
  }
}

/**
 * Sends one WhatsApp message through Meta's WhatsApp Cloud API.
 * With a template name it sends that approved template (title and body as its two body
 * parameters when templateParams is on); without one it sends plain text, which WhatsApp only
 * delivers within 24 hours of the customer's last message.
 */
export async function sendWhatsAppCloud(cfg: NonNullable<Config['whatsapp']['cloud']>, toE164: string, title: string, body: string): Promise<WebhookResult> {
  const message = cfg.template
    ? {
        type: 'template',
        template: {
          name: cfg.template, language: { code: cfg.templateLang },
          ...(cfg.templateParams ? { components: [{ type: 'body', parameters: [{ type: 'text', text: title }, { type: 'text', text: body }] }] } : {}),
        },
      }
    : { type: 'text', text: { body: `*${title}*\n${body}` } };
  try {
    const res = await fetch(`${cfg.apiBase}/${encodeURIComponent(cfg.phoneNumberId)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.token}` },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: toE164.replace(/^\+/, ''), ...message }),
      signal: AbortSignal.timeout(10_000),
    });
    const out = (await res.json().catch(() => ({}))) as { messages?: { id?: unknown }[]; error?: { code?: unknown } };
    if (!res.ok) return { ok: false, error: `whatsapp_${typeof out.error?.code === 'number' ? out.error.code : res.status}` };
    const id = out.messages?.[0]?.id;
    return { ok: true, id: typeof id === 'string' ? id.slice(0, 200) : undefined };
  } catch (e) {
    return { ok: false, error: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network_error' };
  }
}

export interface NewNotification {
  recipientId: string;
  orderId?: string | null;
  stockAlertId?: string | null;
  eventType: string;
  title: string;
  body: string;
  /** One notification per recipient and key, however many times the event is retried. */
  dedupeKey: string;
  /** Channels besides the in-app inbox. */
  channels?: ('push' | 'whatsapp')[];
}

/** Writes the in-app notification and queues phone push / WhatsApp jobs inside the caller's transaction. */
export async function notify(q: Queryable, n: NewNotification): Promise<string | null> {
  const row = (await q.query<{ id: string }>(
    `INSERT INTO notifications(recipient_id, order_id, stock_alert_id, event_type, title, body, dedupe_key)
     VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (recipient_id, dedupe_key) DO NOTHING RETURNING id`,
    [n.recipientId, n.orderId ?? null, n.stockAlertId ?? null, n.eventType, n.title, n.body, n.dedupeKey])).rows[0];
  if (!row) return null;
  await q.query(`INSERT INTO notification_outbox(notification_id, channel, state, sent_at, template_key) VALUES ($1,'in_app','sent',now(),$2)`, [row.id, n.eventType]);
  const prefs = (await q.query<{ order_updates: boolean; whatsapp_opt_in: boolean }>(
    `SELECT order_updates, whatsapp_opt_in FROM customer_preferences WHERE account_id=$1`, [n.recipientId])).rows[0];
  if (n.channels?.includes('push') && (prefs?.order_updates ?? true)) {
    await q.query(`INSERT INTO notification_outbox(notification_id, channel, template_key) VALUES ($1,'push',$2)`, [row.id, n.eventType]);
  }
  // WhatsApp only for customers who agreed to it.
  if (n.channels?.includes('whatsapp') && prefs?.whatsapp_opt_in) {
    await q.query(`INSERT INTO notification_outbox(notification_id, channel, template_key) VALUES ($1,'whatsapp',$2)`, [row.id, n.eventType]);
  }
  return row.id;
}

/** Tells every Super Admin inside the portal, and the shop's WhatsApp alert number when one is saved under Settings. */
export async function notifyAdmins(q: Queryable, n: Omit<NewNotification, 'recipientId' | 'channels'>): Promise<void> {
  const admins = (await q.query<{ id: string }>(
    `SELECT a.id FROM accounts a JOIN account_roles r ON r.account_id = a.id WHERE r.role_code = 'super_admin' AND a.active ORDER BY a.created_at`)).rows;
  const ids: string[] = [];
  for (const admin of admins) {
    const id = await notify(q, { ...n, recipientId: admin.id, channels: ['push'] });
    if (id) ids.push(id);
  }
  const phone = await adminWhatsApp(q);
  if (phone && ids[0]) {
    await q.query(`INSERT INTO notification_outbox(notification_id, channel, template_key, to_phone) VALUES ($1,'whatsapp',$2,$3)`, [ids[0], n.eventType, phone]);
  }
}

export async function adminWhatsApp(q: Queryable): Promise<string | null> {
  const r = (await q.query<{ value: { whatsapp?: string | null } }>(`SELECT value FROM app_settings WHERE key='admin_alerts'`)).rows[0];
  return r?.value.whatsapp || null;
}

const MAX_ATTEMPTS = 5;

@Injectable()
export class OutboxWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Outbox');
  private timer?: NodeJS.Timeout;
  private running = false;
  constructor(private readonly db: Db, @Inject(CONFIG) private readonly config: Config, private readonly firebase: Firebase) {}

  onModuleInit() {
    if (!this.config.worker.enabled || this.config.env === 'test') return;
    this.timer = setInterval(() => void this.tick(), this.config.worker.intervalMs);
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }
  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      await this.processBatch();
    } catch (e) {
      this.log.error(e instanceof Error ? e.message : String(e));
    } finally {
      this.running = false;
    }
  }

  /** Sends due push / WhatsApp jobs. Safe to run from several processes: rows are claimed with SKIP LOCKED. */
  async processBatch(limit = 20): Promise<number> {
    const jobs = (await this.db.query<{ id: string; notification_id: string; channel: 'push' | 'whatsapp'; attempts: number; to_phone: string | null }>(
      `UPDATE notification_outbox SET state='processing', locked_until=now()+interval '2 minutes', attempts=attempts+1
        WHERE id IN (
          SELECT id FROM notification_outbox
           WHERE channel <> 'in_app' AND attempts < $2
             AND ((state IN ('pending','failed') AND next_attempt_at <= now()) OR (state='processing' AND locked_until < now()))
           ORDER BY next_attempt_at LIMIT $1 FOR UPDATE SKIP LOCKED)
        RETURNING id, notification_id, channel, attempts, to_phone`, [limit, MAX_ATTEMPTS])).rows;
    for (const job of jobs) {
      const out = await this.send(job.notification_id, job.channel, job.to_phone).catch(() => ({ state: 'failed' as const, error: 'worker_error' }));
      if (out.state === 'failed') {
        await this.db.query(
          `UPDATE notification_outbox SET state='failed', locked_until=NULL, last_error_code=$2,
                  next_attempt_at=now() + make_interval(mins => power(2, attempts)::int) WHERE id=$1`, [job.id, out.error]);
      } else {
        await this.db.query(
          `UPDATE notification_outbox SET state=$2, locked_until=NULL, last_error_code=$3, provider_message_id=$4,
                  sent_at=CASE WHEN $2='sent' THEN now() ELSE NULL END WHERE id=$1`,
          [job.id, out.state, out.state === 'sent' ? null : out.error, out.state === 'sent' ? out.id ?? null : null]);
      }
    }
    return jobs.length;
  }

  private async send(notificationId: string, channel: 'push' | 'whatsapp', toPhone: string | null):
    Promise<{ state: 'sent'; id?: string } | { state: 'suppressed' | 'failed'; error: string }> {
    const n = await this.db.one<{
      recipient_id: string; event_type: string; title: string; body: string; order_id: string | null;
      order_number: number | null; phone_e164: string | null; active: boolean; whatsapp_opt_in: boolean | null; order_updates: boolean | null;
    }>(
      `SELECT n.recipient_id, n.event_type, n.title, n.body, n.order_id, o.order_number, a.phone_e164, a.active,
              p.whatsapp_opt_in, p.order_updates
         FROM notifications n JOIN accounts a ON a.id=n.recipient_id
         LEFT JOIN orders o ON o.id=n.order_id LEFT JOIN customer_preferences p ON p.account_id=a.id
        WHERE n.id=$1`, [notificationId]);
    if (!n || !n.active) return { state: 'suppressed', error: 'account_inactive' };
    const data = { event: n.event_type, orderId: n.order_id, orderNumber: n.order_number ? String(n.order_number) : null };
    if (channel === 'whatsapp') {
      // Consent is checked again at send time, so switching WhatsApp off stops messages already queued.
      if (!toPhone && !n.whatsapp_opt_in) return { state: 'suppressed', error: 'consent_withdrawn' };
      const phone = toPhone ?? n.phone_e164;
      if (!phone) return { state: 'suppressed', error: 'no_phone' };
      const cfg = this.config.whatsapp;
      if (cfg.cloud) {
        const r = await sendWhatsAppCloud(cfg.cloud, phone, n.title, n.body);
        return r.ok ? { state: 'sent', id: r.id } : { state: 'failed', error: r.error ?? 'failed' };
      }
      if (!cfg.webhookUrl) return { state: 'suppressed', error: 'provider_not_configured' };
      const r = await postWebhook(cfg.webhookUrl, cfg.webhookToken, { channel: 'whatsapp', to: phone, template: n.event_type, title: n.title, body: n.body, data });
      return r.ok ? { state: 'sent', id: r.id } : { state: 'failed', error: r.error ?? 'failed' };
    }
    if (n.order_updates === false) return { state: 'suppressed', error: 'preference_off' };
    const tokens = (await this.db.query<{ token: string; platform: string }>(
      `SELECT token, platform FROM device_tokens WHERE account_id=$1 AND enabled`, [n.recipient_id])).rows;
    if (tokens.length === 0) return { state: 'suppressed', error: 'no_device' };
    if (this.firebase.canPush) {
      // Straight to Firebase Cloud Messaging; dead device tokens are switched off.
      const r = await this.firebase.push(tokens.map((t) => t.token), {
        title: n.title, body: n.body,
        data: Object.fromEntries(Object.entries(data).filter(([, v]) => v != null).map(([k, v]) => [k, String(v)])),
      });
      if (r.dead.length) await this.db.query(`UPDATE device_tokens SET enabled=false WHERE token = ANY($1)`, [r.dead]);
      return r.sent > 0 ? { state: 'sent' } : r.error === 'no_valid_device' ? { state: 'suppressed', error: 'no_device' } : { state: 'failed', error: r.error ?? 'failed' };
    }
    const cfg = this.config.push;
    if (!cfg.webhookUrl) return { state: 'suppressed', error: 'provider_not_configured' };
    const r = await postWebhook(cfg.webhookUrl, cfg.webhookToken, { channel: 'push', tokens, title: n.title, body: n.body, data });
    return r.ok ? { state: 'sent', id: r.id } : { state: 'failed', error: r.error ?? 'failed' };
  }
}
