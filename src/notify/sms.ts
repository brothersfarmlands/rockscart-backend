import { Config } from '../config';
import { WebhookResult, postWebhook } from './notify';

/**
 * Sends a login code by SMS through whichever provider is configured, in this order:
 * 2Factor.in, MSG91, Renflair, then a generic HTTPS relay (SMS_WEBHOOK_URL). Returns null when none is set.
 * 2Factor and MSG91 need our own DLT-approved template. Renflair sends its own approved wording from its own sender.
 */
export async function sendOtpSms(sms: Config['sms'], toE164: string, code: string, ttlMinutes: number): Promise<WebhookResult | null> {
  if (sms.twoFactor) return sendTwoFactor(sms.twoFactor, toE164, code);
  if (sms.msg91) return sendMsg91(sms.msg91, toE164, code);
  if (sms.renflair) return sendRenflair(sms.renflair, toE164, code);
  if (sms.webhookUrl) {
    return postWebhook(sms.webhookUrl, sms.webhookToken, {
      channel: 'sms', purpose: 'login_otp', to: toE164, code,
      message: `${code} is your RocksCart login code. It is valid for ${ttlMinutes} minutes. Do not share it with anyone.`,
    });
  }
  return null;
}

const failed = (e: unknown): WebhookResult => ({ ok: false, error: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network_error' });

/** 2Factor.in: GET /API/V1/{key}/SMS/{phone}/{otp}/{template} → {"Status":"Success","Details":"<session id>"} */
export async function sendTwoFactor(cfg: NonNullable<Config['sms']['twoFactor']>, toE164: string, code: string): Promise<WebhookResult> {
  const parts = [cfg.apiKey, 'SMS', toE164, code, ...(cfg.template ? [cfg.template] : [])].map(encodeURIComponent);
  try {
    const res = await fetch(`${cfg.apiBase}/API/V1/${parts.join('/')}`, { signal: AbortSignal.timeout(10_000) });
    const out = (await res.json().catch(() => ({}))) as { Status?: unknown; Details?: unknown };
    if (!res.ok || out.Status !== 'Success') return { ok: false, error: `2factor_${res.status}` };
    return { ok: true, id: typeof out.Details === 'string' ? out.Details.slice(0, 200) : undefined };
  } catch (e) {
    return failed(e);
  }
}

/** MSG91: POST /api/v5/otp?template_id=&mobile=91XXXXXXXXXX&otp= with an authkey header → {"type":"success","request_id":"..."} */
export async function sendMsg91(cfg: NonNullable<Config['sms']['msg91']>, toE164: string, code: string): Promise<WebhookResult> {
  const q = new URLSearchParams({ template_id: cfg.templateId, mobile: toE164.replace(/^\+/, ''), otp: code });
  try {
    const res = await fetch(`${cfg.apiBase}/api/v5/otp?${q}`, {
      method: 'POST',
      headers: { authkey: cfg.authKey, 'content-type': 'application/json', accept: 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(10_000),
    });
    const out = (await res.json().catch(() => ({}))) as { type?: unknown; request_id?: unknown };
    if (!res.ok || out.type !== 'success') return { ok: false, error: `msg91_${res.status}` };
    return { ok: true, id: typeof out.request_id === 'string' ? out.request_id.slice(0, 200) : undefined };
  } catch (e) {
    return failed(e);
  }
}

/**
 * Renflair: GET /V1.php?API={key}&PHONE={10 digits}&OTP={4 digits} → JSON with "status" and "message".
 * Its documentation does not list the status values, so a reply counts as sent unless it says otherwise,
 * and the message (without digits) is kept for the log.
 */
export async function sendRenflair(cfg: NonNullable<Config['sms']['renflair']>, toE164: string, code: string): Promise<WebhookResult> {
  const q = new URLSearchParams({ API: cfg.apiKey, PHONE: toE164.replace(/^\+91/, ''), OTP: code });
  try {
    const res = await fetch(`${cfg.apiBase}/V1.php?${q}`, { signal: AbortSignal.timeout(10_000) });
    const text = await res.text();
    let out: { status?: unknown; message?: unknown } = {};
    try { out = (JSON.parse(text) ?? {}) as typeof out; } catch { /* not JSON: refused below */ }
    const said = `${String(out.status ?? '')} ${String(out.message ?? '')}`.replaceAll(cfg.apiKey, '…').replace(/\d/g, '#').trim().slice(0, 120);
    const sent = out.status === true || /^(success|sent|ok)$/i.test(String(out.status ?? ''));
    const refused = !sent && (out.status === false || /fail|error|invalid|insufficient|low|balance|credit|expired|inactive|block|denied|wrong|limit/i.test(said));
    if (!res.ok || !said || refused) return { ok: false, error: `renflair_${res.status}${said ? `: ${said}` : ''}` };
    return { ok: true };
  } catch (e) {
    return failed(e);
  }
}
