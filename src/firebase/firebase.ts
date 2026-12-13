import { Inject, Injectable } from '@nestjs/common';
import * as jwt from 'jsonwebtoken';
import { badRequest, unauthorized } from '../common/http';
import { CONFIG, Config } from '../config';

export interface FirebaseIdentity { uid: string; phone?: string; email?: string; emailVerified: boolean; name?: string; provider?: string }

/**
 * Firebase without the Admin SDK:
 * - ID tokens (phone SMS sign-in and Google sign-in in the app) are checked against Google's published keys.
 * - Push messages go through the FCM HTTP v1 API with a service-account access token.
 */
@Injectable()
export class Firebase {
  private certs?: { keys: Record<string, string>; until: number };
  private access?: { token: string; until: number };
  constructor(@Inject(CONFIG) private readonly config: Config) {}

  get enabled() { return !!this.config.firebase; }
  get canPush() { return !!this.config.firebase?.serviceAccount; }

  private async keys(): Promise<Record<string, string>> {
    if (this.certs && this.certs.until > Date.now()) return this.certs.keys;
    const res = await fetch(this.config.firebase!.certsUrl, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`firebase certs http_${res.status}`);
    const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1] ?? 3600);
    this.certs = { keys: (await res.json()) as Record<string, string>, until: Date.now() + maxAge * 1000 };
    return this.certs.keys;
  }

  async verify(idToken: string): Promise<FirebaseIdentity> {
    const fb = this.config.firebase;
    if (!fb) throw badRequest('firebase_not_configured', 'This sign-in option is not available yet.');
    const header = jwt.decode(idToken, { complete: true })?.header;
    const key = header?.kid ? (await this.keys())[header.kid] : undefined;
    if (!key || header?.alg !== 'RS256') throw unauthorized('Sign-in failed. Please try again.');
    let p: jwt.JwtPayload;
    try {
      p = jwt.verify(idToken, key, {
        algorithms: ['RS256'], audience: fb.projectId, issuer: `https://securetoken.google.com/${fb.projectId}`, clockTolerance: 60,
      }) as jwt.JwtPayload;
    } catch {
      throw unauthorized('Sign-in failed. Please try again.');
    }
    if (!p.sub || typeof p.auth_time !== 'number' || p.auth_time > Date.now() / 1000 + 60) throw unauthorized('Sign-in failed. Please try again.');
    const fbInfo = (p.firebase ?? {}) as { sign_in_provider?: string };
    return {
      uid: p.sub, phone: typeof p.phone_number === 'string' ? p.phone_number : undefined,
      email: typeof p.email === 'string' ? p.email : undefined, emailVerified: p.email_verified === true,
      name: typeof p.name === 'string' ? p.name.slice(0, 100) : undefined, provider: fbInfo.sign_in_provider,
    };
  }

  private async accessToken(): Promise<string> {
    if (this.access && this.access.until > Date.now() + 60_000) return this.access.token;
    const fb = this.config.firebase!; const sa = fb.serviceAccount!;
    const now = Math.floor(Date.now() / 1000);
    const assertion = jwt.sign({ iss: sa.clientEmail, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: fb.tokenUrl, iat: now, exp: now + 3600 },
      sa.privateKey, { algorithm: 'RS256' });
    const res = await fetch(fb.tokenUrl, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion }), signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`google token http_${res.status}`);
    const j = (await res.json()) as { access_token: string; expires_in: number };
    this.access = { token: j.access_token, until: Date.now() + j.expires_in * 1000 };
    return j.access_token;
  }

  /** Sends one push per device. Returns tokens FCM says are gone, so they can be switched off. */
  async push(tokens: string[], msg: { title: string; body: string; data: Record<string, string> }): Promise<{ sent: number; dead: string[]; error?: string }> {
    const fb = this.config.firebase!;
    let token: string;
    try { token = await this.accessToken(); } catch { return { sent: 0, dead: [], error: 'auth_failed' }; }
    let sent = 0; const dead: string[] = []; let error: string | undefined;
    for (const t of tokens) {
      const res = await fetch(`${fb.fcmBase}/v1/projects/${fb.projectId}/messages:send`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ message: { token: t, notification: { title: msg.title, body: msg.body }, data: msg.data,
          android: { priority: 'high', notification: { click_action: 'FLUTTER_NOTIFICATION_CLICK' } } } }),
        signal: AbortSignal.timeout(10_000),
      }).catch(() => null);
      if (res?.ok) sent++;
      else if (res && (res.status === 404 || res.status === 400)) dead.push(t);
      else error = res ? `http_${res.status}` : 'network_error';
    }
    return { sent, dead, error: sent === 0 ? error ?? (dead.length ? 'no_valid_device' : undefined) : undefined };
  }
}
