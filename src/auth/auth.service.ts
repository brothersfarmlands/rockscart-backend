import { Inject, Injectable, Logger } from '@nestjs/common';
import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { argon2Verify, argon2id } from 'hash-wasm';
import * as jwt from 'jsonwebtoken';
import { ApiError, Role, badRequest, conflict, forbidden, normalisePhone, unauthorized } from '../common/http';
import { CONFIG, Config } from '../config';
import { Db, Queryable, Tx, isUniqueViolation } from '../db';
import { Firebase } from '../firebase/firebase';
import { sendEmailCode } from '../notify/email';
import { sendOtpSms } from '../notify/sms';

export async function hashPassword(password: string): Promise<string> {
  // Argon2id with OWASP's minimum memory setting.
  return argon2id({ password, salt: randomBytes(16), parallelism: 1, iterations: 3, memorySize: 19456, hashLength: 32, outputType: 'encoded' });
}
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const MAX_OTP_ATTEMPTS = 5;
const MAX_PASSWORD_FAILURES = 5;

export type Portal = 'admin' | 'packer' | 'rider';
const PORTAL_ROLE: Record<Portal, Role> = { admin: 'super_admin', packer: 'packer', rider: 'rider' };

export interface Tokens { accessToken: string; refreshToken: string; expiresInSeconds: number }
export interface Profile { id: string; phone: string | null; email: string | null; emailVerified: boolean; name: string; roles: Role[] }

@Injectable()
export class AuthService {
  private readonly log = new Logger('Auth');
  private dummyHash?: Promise<string>;
  constructor(private readonly db: Db, @Inject(CONFIG) private readonly config: Config, private readonly firebase: Firebase) {}

  private digest(challengeId: string, phone: string, code: string) {
    // Keyed HMAC: a leaked database alone cannot be used to recover the short codes.
    return createHmac('sha256', this.config.otpSecret).update(`${challengeId}:${phone}:${code}`).digest('hex');
  }

  async requestOtp(phoneRaw: string) {
    const phone = normalisePhone(phoneRaw);
    const { otp } = this.config;
    const id = randomUUID();
    // OTP_DEV_FIXED_CODE (development only; refused in production) gives every number the same code.
    const code = otp.devFixedCode ?? String(randomInt(0, 10 ** otp.length)).padStart(otp.length, '0');
    await this.db.tx(async (tx) => {
      // One request at a time per phone number, so the limits below cannot be raced.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`otp:${phone}`]);
      const s = await tx.one<{ hour: number; wait: number | null }>(
        `SELECT count(*)::int AS hour,
                ceil($2 - extract(epoch FROM now() - max(created_at)))::int AS wait
           FROM otp_challenges WHERE phone_e164=$1 AND created_at > now() - interval '1 hour'`, [phone, otp.resendSeconds]);
      if (s && s.wait !== null && s.wait > 0) throw new ApiError(429, 'otp_wait', 'Please wait before asking for another code.', { retryAfterSeconds: s.wait });
      if (s && s.hour >= otp.maxPerHour) throw new ApiError(429, 'otp_limit', 'Too many codes requested. Please try again later.');
      await tx.query(`UPDATE otp_challenges SET consumed_at=now() WHERE phone_e164=$1 AND consumed_at IS NULL`, [phone]);
      await tx.query(
        `INSERT INTO otp_challenges(id, phone_e164, purpose, code_digest, expires_at) VALUES ($1,$2,'login',$3, now() + make_interval(secs => $4))`,
        [id, phone, this.digest(id, phone, code), otp.ttlSeconds]);
    });
    const r = await sendOtpSms(this.config.sms, phone, code, Math.round(otp.ttlSeconds / 60));
    if (r) {
      if (!r.ok) {
        this.log.warn(`SMS send failed (${r.error}) for a login code`);
        await this.db.query(`UPDATE otp_challenges SET consumed_at=now() WHERE id=$1`, [id]);
        throw new ApiError(502, 'otp_send_failed', 'We could not send the code. Please try again.');
      }
    } else if (this.config.env !== 'test') {
      // No SMS provider yet (development only; production refuses to start without one).
      this.log.warn(`No SMS provider configured. Login code for ${phone}: ${code}`);
    }
    return { sent: true, expiresInSeconds: otp.ttlSeconds, resendInSeconds: otp.resendSeconds, ...(otp.exposeDevCode ? { devCode: code } : {}) };
  }

  async verifyOtp(phoneRaw: string, code: string, whatsappOptIn: boolean | undefined) {
    const phone = normalisePhone(phoneRaw);
    const outcome = await this.db.tx(async (tx) => {
      const checked = await this.consumeOtp(tx, phone, code);
      if (checked) return checked;
      return this.signInCustomer(tx, { phone }, whatsappOptIn);
    });
    return this.finishSignIn(outcome);
  }

  /** Finds or creates the customer for a verified phone (SMS code) or verified Google email, and opens a session. */
  private async signInCustomer(tx: Tx, who: { phone?: string; email?: string; name?: string }, whatsappOptIn: boolean | undefined) {
      if (!who.phone) {
        // An email someone only typed into their profile proves nothing: Google's verified owner gets it, and never lands in that other account.
        await tx.query(
          `UPDATE accounts a SET email=NULL, updated_at=now() WHERE a.email=$1 AND NOT a.email_verified AND a.phone_e164 IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM account_roles r WHERE r.account_id=a.id AND r.role_code <> 'customer')`, [who.email]);
      }
      const acc = who.phone
        ? await tx.one<{ id: string; active: boolean }>(
          `INSERT INTO accounts(phone_e164, display_name) VALUES ($1,'')
           ON CONFLICT (phone_e164) DO UPDATE SET updated_at=now() RETURNING id, active`, [who.phone])
        : await tx.one<{ id: string; active: boolean }>(
          `INSERT INTO accounts(email, display_name, email_verified) VALUES ($1,$2,true)
           ON CONFLICT (email) DO UPDATE SET updated_at=now() RETURNING id, active`, [who.email, who.name ?? '']);
      if (!acc!.active) return { error: 'blocked' as const };
      const staff = await tx.one(`SELECT 1 FROM account_roles WHERE account_id=$1 AND role_code <> 'customer'`, [acc!.id]);
      // Staff use their password in the portal; a customer sign-in must never open staff access.
      if (staff) return { error: 'staff' as const };
      await tx.query(`INSERT INTO account_roles(account_id, role_code) VALUES ($1,'customer') ON CONFLICT DO NOTHING`, [acc!.id]);
      const optIn = whatsappOptIn === true;
      await tx.query(
        `INSERT INTO customer_preferences(account_id, whatsapp_opt_in, whatsapp_consent_at, whatsapp_consent_source)
         VALUES ($1, $2, CASE WHEN $2 THEN now() END, CASE WHEN $2 THEN 'login_checkbox' END)
         ON CONFLICT (account_id) DO UPDATE SET
           whatsapp_opt_in = CASE WHEN $3 THEN EXCLUDED.whatsapp_opt_in ELSE customer_preferences.whatsapp_opt_in END,
           whatsapp_consent_at = CASE WHEN $3 AND $2 THEN now() ELSE customer_preferences.whatsapp_consent_at END,
           whatsapp_consent_source = CASE WHEN $3 AND $2 THEN 'login_checkbox' ELSE customer_preferences.whatsapp_consent_source END,
           updated_at = now()`, [acc!.id, optIn, whatsappOptIn !== undefined]);
      return { accountId: acc!.id, tokens: await this.issue(tx, acc!.id) };
  }

  private async finishSignIn(outcome: { error: 'blocked' | 'staff' | 'locked' | 'expired' | 'wrong' } | { accountId: string; tokens: Tokens }) {
    if ('error' in outcome) {
      if (outcome.error === 'blocked') throw forbidden('This account has been blocked. Please contact support.');
      if (outcome.error === 'staff') throw forbidden('Staff accounts sign in from the staff portal.');
      if (outcome.error === 'locked') throw new ApiError(429, 'otp_locked', 'Too many wrong tries. Please request a new code.');
      throw badRequest('otp_invalid', 'That code is incorrect or has expired.');
    }
    return { ...outcome.tokens, profile: await this.profile(outcome.accountId) };
  }

  /** Sign-in with a Firebase ID token: phone number verified by Firebase SMS, or a Google account. */
  async firebaseSignIn(idToken: string, whatsappOptIn: boolean | undefined) {
    const id = await this.firebase.verify(idToken);
    let who: { phone?: string; email?: string; name?: string };
    if (id.phone) who = { phone: normalisePhone(id.phone) };
    else if (id.email && id.emailVerified && id.provider === 'google.com') who = { email: id.email.toLowerCase(), name: id.name };
    else throw badRequest('firebase_identity_unsupported', 'Sign in with your mobile number or Google account.');
    const outcome = await this.db.tx((tx) => this.signInCustomer(tx, who, whatsappOptIn));
    return this.finishSignIn(outcome);
  }

  /** Checks and uses up the latest SMS code for a number. Returns an error outcome, or null when the code is right. */
  private async consumeOtp(tx: Tx, phone: string, code: string): Promise<{ error: 'expired' | 'locked' | 'wrong' } | null> {
    await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`otp:${phone}`]);
    const ch = await tx.one<{ id: string; code_digest: string; attempts: number }>(
      `SELECT id, code_digest, attempts FROM otp_challenges
        WHERE phone_e164=$1 AND purpose='login' AND consumed_at IS NULL AND expires_at > now()
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [phone]);
    if (!ch) return { error: 'expired' };
    if (ch.attempts >= MAX_OTP_ATTEMPTS) return { error: 'locked' };
    const a = Buffer.from(ch.code_digest, 'hex');
    const b = Buffer.from(this.digest(ch.id, phone, code), 'hex');
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      // The failed try is committed, so the five-try cap cannot be bypassed.
      await tx.query(`UPDATE otp_challenges SET attempts=attempts+1 WHERE id=$1`, [ch.id]);
      return { error: ch.attempts + 1 >= MAX_OTP_ATTEMPTS ? 'locked' : 'wrong' };
    }
    await tx.query(`UPDATE otp_challenges SET consumed_at=now() WHERE id=$1`, [ch.id]);
    return null;
  }

  /** Adds a mobile number checked with the RocksCart SMS code (POST /v1/auth/otp/request first). */
  async attachPhoneByCode(accountId: string, phoneRaw: string, code: string) {
    const phone = normalisePhone(phoneRaw);
    const result = await this.db.tx(async (tx) => {
      const checked = await this.consumeOtp(tx, phone, code);
      if (checked) return checked;
      const other = await tx.one(`SELECT 1 FROM accounts WHERE phone_e164=$1 AND id<>$2`, [phone, accountId]);
      if (other) return { error: 'in_use' as const };
      await tx.query(`UPDATE accounts SET phone_e164=$2, updated_at=now() WHERE id=$1`, [accountId, phone]);
      return null;
    });
    if (result?.error === 'in_use') throw conflict('phone_in_use', 'This mobile number is already linked to another account. Sign in with it instead.');
    if (result?.error === 'locked') throw new ApiError(429, 'otp_locked', 'Too many wrong tries. Please request a new code.');
    if (result) throw badRequest('otp_invalid', 'That code is incorrect or has expired.');
    return this.profile(accountId);
  }

  private emailDigest(challengeId: string, accountId: string, email: string, code: string) {
    return createHmac('sha256', this.config.otpSecret).update(`email:${challengeId}:${accountId}:${email}:${code}`).digest('hex');
  }

  /** Sends a code to an email address the signed-in customer wants to use. Same limits as the SMS code. */
  async requestEmailCode(accountId: string, emailRaw: string) {
    const email = emailRaw.trim().toLowerCase();
    const { otp } = this.config;
    const id = randomUUID();
    const code = String(randomInt(0, 10 ** otp.length)).padStart(otp.length, '0');
    await this.db.tx(async (tx) => {
      // Counted per account and per address, so nobody can flood a stranger's inbox from several accounts.
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`email-code:${accountId}`]);
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`email-to:${email}`]);
      const s = (await tx.one<{ mine: number; theirs: number; wait: number | null }>(
        `SELECT count(*) FILTER (WHERE account_id=$1)::int AS mine, count(*) FILTER (WHERE email=$2)::int AS theirs,
                ceil($3 - extract(epoch FROM now() - max(created_at)))::int AS wait
           FROM email_challenges WHERE (account_id=$1 OR email=$2) AND created_at > now() - interval '1 hour'`, [accountId, email, otp.resendSeconds]))!;
      if (s.wait !== null && s.wait > 0) throw new ApiError(429, 'otp_wait', `Please wait ${s.wait} seconds before asking for another code.`, { retryAfterSeconds: s.wait });
      if (s.mine >= otp.maxPerHour || s.theirs >= otp.maxPerHour) throw new ApiError(429, 'otp_limit', 'Too many codes requested. Please try again later.');
      await tx.query(`UPDATE email_challenges SET consumed_at=now() WHERE account_id=$1 AND consumed_at IS NULL`, [accountId]);
      await tx.query(
        `INSERT INTO email_challenges(id, account_id, email, code_digest, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(secs => $5))`,
        [id, accountId, email, this.emailDigest(id, accountId, email, code), otp.ttlSeconds]);
    });
    const r = await sendEmailCode(this.config.email, email, code, Math.round(otp.ttlSeconds / 60));
    if (r && !r.ok) {
      this.log.warn(`Email send failed (${r.error}) for an email code`);
      await this.db.query(`UPDATE email_challenges SET consumed_at=now() WHERE id=$1`, [id]);
      throw new ApiError(502, 'otp_send_failed', 'We could not send the email. Please check the address and try again.');
    }
    if (!r && !otp.exposeDevCode) throw new ApiError(503, 'email_not_set_up', 'Email codes are not available right now. Please try again later.');
    // Once real emails go out, the code is only in the email, even on a test server.
    return { sent: true, expiresInSeconds: otp.ttlSeconds, resendInSeconds: otp.resendSeconds, ...(!r ? { devCode: code } : {}) };
  }

  /** Saves the email once the code sent to it is right. */
  async verifyEmail(accountId: string, emailRaw: string, code: string) {
    const email = emailRaw.trim().toLowerCase();
    const error = await this.db.tx(async (tx) => {
      await tx.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`email-code:${accountId}`]);
      const ch = await tx.one<{ id: string; code_digest: string; attempts: number }>(
        `SELECT id, code_digest, attempts FROM email_challenges
          WHERE account_id=$1 AND email=$2 AND consumed_at IS NULL AND expires_at > now()
          ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [accountId, email]);
      if (!ch) return 'wrong';
      if (ch.attempts >= MAX_OTP_ATTEMPTS) return 'locked';
      if (!timingSafeEqual(Buffer.from(ch.code_digest, 'hex'), Buffer.from(this.emailDigest(ch.id, accountId, email, code), 'hex'))) {
        // The failed try is committed, so the five-try cap cannot be bypassed.
        await tx.query(`UPDATE email_challenges SET attempts=attempts+1 WHERE id=$1`, [ch.id]);
        return ch.attempts + 1 >= MAX_OTP_ATTEMPTS ? 'locked' : 'wrong';
      }
      await tx.query(`UPDATE email_challenges SET consumed_at=now() WHERE id=$1`, [ch.id]);
      // Another customer who only typed this address loses it to the proven owner; a proven or staff address stays where it is.
      await tx.query(
        `UPDATE accounts a SET email=NULL, updated_at=now() WHERE a.email=$1 AND a.id<>$2 AND NOT a.email_verified AND a.phone_e164 IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM account_roles r WHERE r.account_id=a.id AND r.role_code <> 'customer')`, [email, accountId]);
      if (await tx.one(`SELECT 1 FROM accounts WHERE email=$1 AND id<>$2`, [email, accountId])) return 'in_use';
      await tx.query(`UPDATE accounts SET email=$2, email_verified=true, updated_at=now() WHERE id=$1`, [accountId, email]);
      return null;
    }).catch((e) => {
      if (isUniqueViolation(e)) return 'in_use';
      throw e;
    });
    if (error === 'in_use') throw conflict('email_taken', 'This email is already linked to another account. Please use a different email.');
    if (error === 'locked') throw new ApiError(429, 'otp_locked', 'Too many wrong tries. Please request a new code.');
    if (error) throw badRequest('otp_invalid', 'That code is incorrect or has expired.');
    return this.profile(accountId);
  }

  /** Adds a Firebase-verified mobile number to the signed-in customer (for example after Google sign-in). */
  async attachPhone(accountId: string, idToken: string) {
    const id = await this.firebase.verify(idToken);
    if (!id.phone) throw badRequest('phone_not_verified', 'Verify your mobile number first.');
    const phone = normalisePhone(id.phone);
    await this.db.tx(async (tx) => {
      const other = await tx.one(`SELECT 1 FROM accounts WHERE phone_e164=$1 AND id<>$2`, [phone, accountId]);
      if (other) throw conflict('phone_in_use', 'This mobile number is already linked to another account. Sign in with it instead.');
      await tx.query(`UPDATE accounts SET phone_e164=$2, updated_at=now() WHERE id=$1`, [accountId, phone]);
    });
    return this.profile(accountId);
  }

  async staffLogin(emailRaw: string, password: string, portal?: Portal) {
    const email = emailRaw.trim().toLowerCase();
    const acc = await this.db.one<{ id: string; password_hash: string | null; active: boolean; locked: boolean }>(
      `SELECT a.id, a.password_hash, a.active, (a.locked_until IS NOT NULL AND a.locked_until > now()) AS locked
         FROM accounts a WHERE a.email=$1
          AND EXISTS (SELECT 1 FROM account_roles r WHERE r.account_id=a.id AND r.role_code IN ('super_admin','rider','packer'))`, [email]);
    if (acc?.locked) throw new ApiError(429, 'account_locked', 'Too many wrong passwords. Please try again in 15 minutes.');
    // An unknown email still costs one hash check, so response time does not reveal which emails exist.
    this.dummyHash ??= hashPassword(randomBytes(16).toString('hex'));
    const ok = await argon2Verify({ password, hash: acc?.password_hash ?? (await this.dummyHash) }).catch(() => false);
    if (!acc || !acc.password_hash || !ok || !acc.active) {
      if (acc) {
        await this.db.query(
          `UPDATE accounts SET failed_logins = CASE WHEN failed_logins + 1 >= $2 THEN 0 ELSE failed_logins + 1 END,
                  locked_until = CASE WHEN failed_logins + 1 >= $2 THEN now() + interval '15 minutes' ELSE locked_until END
            WHERE id=$1`, [acc.id, MAX_PASSWORD_FAILURES]);
      }
      throw unauthorized('Incorrect email or password.');
    }
    await this.db.query(`UPDATE accounts SET failed_logins=0, locked_until=NULL WHERE id=$1`, [acc.id]);
    const profile = await this.profile(acc.id);
    // Each staff website takes only its own kind of login. Said only after the right password, so it reveals nothing.
    if (portal && !profile.roles.includes(PORTAL_ROLE[portal])) {
      const own = (Object.keys(PORTAL_ROLE) as Portal[]).find((p) => profile.roles.includes(PORTAL_ROLE[p]));
      throw new ApiError(403, 'wrong_portal', `This login does not work here. Please use the ${own} website.`, { portal: own });
    }
    return { ...(await this.issue(this.db, acc.id)), profile };
  }

  async refresh(refreshToken: string): Promise<Tokens> {
    return this.db.tx(async (tx) => {
      const s = await tx.one<{ id: string; account_id: string }>(
        `SELECT s.id, s.account_id FROM auth_sessions s JOIN accounts a ON a.id=s.account_id
          WHERE s.refresh_token_hash=$1 AND s.revoked_at IS NULL AND s.expires_at > now() AND a.active FOR UPDATE OF s`, [sha256(refreshToken)]);
      if (!s) throw unauthorized();
      // Each refresh token works once; the old session is closed as the new one opens.
      await tx.query(`UPDATE auth_sessions SET revoked_at=now() WHERE id=$1`, [s.id]);
      return this.issue(tx, s.account_id);
    });
  }

  async logout(sessionId: string) {
    await this.db.query(`UPDATE auth_sessions SET revoked_at=now() WHERE id=$1 AND revoked_at IS NULL`, [sessionId]);
  }

  /** Signs every device of an account out, e.g. when it is blocked or its password changes. */
  static async revokeAll(q: Queryable, accountId: string) {
    await q.query(`UPDATE auth_sessions SET revoked_at=now() WHERE account_id=$1 AND revoked_at IS NULL`, [accountId]);
  }

  private async issue(q: Queryable, accountId: string): Promise<Tokens> {
    const refreshToken = randomBytes(32).toString('base64url');
    const s = (await q.query<{ id: string }>(
      `INSERT INTO auth_sessions(account_id, refresh_token_hash, expires_at) VALUES ($1,$2, now() + make_interval(days => $3)) RETURNING id`,
      [accountId, sha256(refreshToken), this.config.refreshTtlDays])).rows[0]!;
    const accessToken = jwt.sign({ sub: accountId, sid: s.id }, this.config.jwtSecret, { algorithm: 'HS256', expiresIn: this.config.accessTtlSeconds });
    return { accessToken, refreshToken, expiresInSeconds: this.config.accessTtlSeconds };
  }

  async profile(accountId: string): Promise<Profile> {
    const r = await this.db.one<{ id: string; phone_e164: string | null; email: string | null; email_verified: boolean; display_name: string; roles: Role[] }>(
      `SELECT a.id, a.phone_e164, a.email, a.email_verified, a.display_name,
              COALESCE((SELECT array_agg(role_code ORDER BY role_code) FROM account_roles WHERE account_id=a.id), '{}')::text[] AS roles
         FROM accounts a WHERE a.id=$1`, [accountId]);
    if (!r) throw unauthorized();
    return { id: r.id, phone: r.phone_e164, email: r.email, emailVerified: r.email !== null && r.email_verified, name: r.display_name, roles: r.roles };
  }
}
