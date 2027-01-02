import { Config } from '../config';
import { WebhookResult } from './notify';

/**
 * Emails a code through Brevo's web API. Returns null when email is not set up.
 * A web API rather than SMTP, because Render's free plan blocks the SMTP ports.
 */
export async function sendEmailCode(cfg: Config['email'], to: string, code: string, ttlMinutes: number): Promise<WebhookResult | null> {
  if (!cfg) return null;
  const text = `${code} is your RocksCart email code. It is valid for ${ttlMinutes} minutes. If you did not ask for it, you can ignore this email.`;
  try {
    const res = await fetch(`${cfg.apiBase}/v3/smtp/email`, {
      method: 'POST',
      headers: { 'api-key': cfg.brevoApiKey, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: cfg.fromName, email: cfg.from }, to: [{ email: to }],
        subject: `${code} is your RocksCart code`, textContent: text,
        htmlContent: `<div style="font-family:Arial,sans-serif;color:#1f2937"><h2 style="color:#14532d">RocksCart</h2><p>Your code to verify this email address is</p>`
          + `<p style="font-size:32px;font-weight:bold;letter-spacing:8px">${code}</p><p>It is valid for ${ttlMinutes} minutes. If you did not ask for it, you can ignore this email.</p></div>`,
      }),
      signal: AbortSignal.timeout(10_000),
    });
    const out = (await res.json().catch(() => ({}))) as { messageId?: unknown };
    if (!res.ok) return { ok: false, error: `brevo_${res.status}` };
    return { ok: true, id: typeof out.messageId === 'string' ? out.messageId.slice(0, 200) : undefined };
  } catch (e) {
    return { ok: false, error: e instanceof Error && e.name === 'TimeoutError' ? 'timeout' : 'network_error' };
  }
}
