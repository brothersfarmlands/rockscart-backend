// All runtime settings come from environment variables; see .env.example.
export interface Config {
  env: 'development' | 'test' | 'production';
  port: number;
  databaseUrl: string;
  jwtSecret: string;
  otpSecret: string;
  accessTtlSeconds: number;
  refreshTtlDays: number;
  otp: {
    length: number; ttlSeconds: number; resendSeconds: number; maxPerHour: number; exposeDevCode: boolean;
    /** Development only: every phone number gets this code instead of a random one. */
    devFixedCode?: string;
  };
  sms: {
    webhookUrl?: string; webhookToken?: string;
    /** 2Factor.in: sends our own code with an approved DLT template. */
    twoFactor?: { apiKey: string; template?: string; apiBase: string };
    /** MSG91 OTP API (v5): sends our own code with an approved DLT template. */
    msg91?: { authKey: string; templateId: string; apiBase: string };
  };
  /** Brevo: sends the code that proves a customer's email address. */
  email?: { brevoApiKey: string; from: string; fromName: string; apiBase: string };
  whatsapp: {
    webhookUrl?: string; webhookToken?: string;
    /** WhatsApp Cloud API (Meta) directly, without a relay. */
    cloud?: { token: string; phoneNumberId: string; apiBase: string; template?: string; templateLang: string; templateParams: boolean };
  };
  push: { webhookUrl?: string; webhookToken?: string };
  onlinePayments: 'disabled' | 'demo' | 'razorpay';
  firebase?: { projectId: string; serviceAccount?: { clientEmail: string; privateKey: string }; certsUrl: string; tokenUrl: string; fcmBase: string };
  razorpay?: { keyId: string; keySecret: string; webhookSecret?: string; apiBase: string; paymentTimeoutMinutes: number };
  storage: {
    driver: 'local' | 's3';
    dir: string;
    publicBaseUrl: string;
    s3?: { endpoint?: string; region: string; bucketPublic: string; bucketPrivate: string; accessKeyId: string; secretAccessKey: string; forcePathStyle: boolean };
  };
  corsOrigins: string[];
  /** The shop's time zone: decides where a day starts and ends in the summary and sales reports. */
  timezone: string;
  worker: { enabled: boolean; intervalMs: number };
}

const need = (env: NodeJS.ProcessEnv, key: string): string => {
  const v = env[key];
  if (!v) throw new Error(`Missing required setting ${key}`);
  return v;
};
const int = (env: NodeJS.ProcessEnv, key: string, fallback: number): number => {
  const v = env[key];
  if (v === undefined || v === '') return fallback;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new Error(`Setting ${key} must be a whole number`);
  return n;
};
const bool = (env: NodeJS.ProcessEnv, key: string, fallback = false) => (env[key] === undefined ? fallback : env[key] === 'true');

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const mode = (env.NODE_ENV ?? 'development') as Config['env'];
  if (!['development', 'test', 'production'].includes(mode)) throw new Error('NODE_ENV must be development, test or production');
  const jwtSecret = need(env, 'JWT_SECRET');
  const otpSecret = need(env, 'OTP_SECRET');
  if (jwtSecret.length < 32 || otpSecret.length < 32) throw new Error('JWT_SECRET and OTP_SECRET must be at least 32 characters');
  if (jwtSecret === otpSecret) throw new Error('JWT_SECRET and OTP_SECRET must be different');
  const onlinePayments = (env.ONLINE_PAYMENTS ?? 'disabled') as Config['onlinePayments'];
  if (!['disabled', 'demo', 'razorpay'].includes(onlinePayments)) throw new Error('ONLINE_PAYMENTS must be disabled, demo or razorpay');
  const exposeDevCode = bool(env, 'OTP_EXPOSE_DEV_CODE');
  const otpLength = Math.min(8, Math.max(4, int(env, 'OTP_LENGTH', 4)));
  const devFixedCode = env.OTP_DEV_FIXED_CODE?.trim() || undefined;
  if (devFixedCode !== undefined && !new RegExp(`^\\d{${otpLength}}$`).test(devFixedCode)) {
    throw new Error(`OTP_DEV_FIXED_CODE must be ${otpLength} digits (OTP_LENGTH)`);
  }
  const port = int(env, 'PORT', 3000);
  const driver = (env.STORAGE_DRIVER ?? 'local') as 'local' | 's3';
  if (!['local', 's3'].includes(driver)) throw new Error('STORAGE_DRIVER must be local or s3');
  if (mode === 'production') {
    // Demo shortcuts would let anyone sign in or get free "paid" orders on a live server.
    if (exposeDevCode) throw new Error('OTP_EXPOSE_DEV_CODE cannot be true in production');
    if (devFixedCode) throw new Error('OTP_DEV_FIXED_CODE cannot be set in production');
    if (onlinePayments === 'demo') throw new Error('ONLINE_PAYMENTS=demo cannot be used in production');
    if (onlinePayments === 'razorpay' && !env.RAZORPAY_WEBHOOK_SECRET) throw new Error('RAZORPAY_WEBHOOK_SECRET is required in production');
    if (!env.SMS_WEBHOOK_URL && !env.TWOFACTOR_API_KEY && !(env.MSG91_AUTH_KEY && env.MSG91_TEMPLATE_ID)) {
      throw new Error('An SMS provider is required in production so customers receive their OTP: set TWOFACTOR_API_KEY, or MSG91_AUTH_KEY and MSG91_TEMPLATE_ID, or SMS_WEBHOOK_URL');
    }
    if (!env.BREVO_API_KEY) throw new Error('An email provider is required in production so customers can verify their email before ordering: set BREVO_API_KEY and EMAIL_FROM');
  }
  const timezone = env.BUSINESS_TIMEZONE ?? 'Asia/Kolkata';
  try {
    new Intl.DateTimeFormat('en', { timeZone: timezone });
  } catch {
    throw new Error('BUSINESS_TIMEZONE must be a valid time zone name such as Asia/Kolkata');
  }
  return {
    env: mode,
    port,
    databaseUrl: need(env, 'DATABASE_URL'),
    jwtSecret,
    otpSecret,
    accessTtlSeconds: int(env, 'ACCESS_TOKEN_TTL_SECONDS', 900),
    refreshTtlDays: int(env, 'REFRESH_TOKEN_TTL_DAYS', 30),
    otp: {
      length: otpLength,
      ttlSeconds: int(env, 'OTP_TTL_SECONDS', 300),
      resendSeconds: int(env, 'OTP_RESEND_SECONDS', 30),
      maxPerHour: int(env, 'OTP_MAX_PER_HOUR', 5),
      exposeDevCode,
      devFixedCode,
    },
    sms: {
      webhookUrl: env.SMS_WEBHOOK_URL || undefined, webhookToken: env.SMS_WEBHOOK_TOKEN || undefined,
      twoFactor: env.TWOFACTOR_API_KEY ? {
        apiKey: env.TWOFACTOR_API_KEY.trim(), template: env.TWOFACTOR_TEMPLATE?.trim() || undefined,
        apiBase: (env.TWOFACTOR_API_BASE ?? 'https://2factor.in').replace(/\/+$/, ''),
      } : undefined,
      msg91: env.MSG91_AUTH_KEY && env.MSG91_TEMPLATE_ID ? {
        authKey: env.MSG91_AUTH_KEY.trim(), templateId: env.MSG91_TEMPLATE_ID.trim(),
        apiBase: (env.MSG91_API_BASE ?? 'https://control.msg91.com').replace(/\/+$/, ''),
      } : undefined,
    },
    email: env.BREVO_API_KEY ? {
      brevoApiKey: env.BREVO_API_KEY.trim(), from: need(env, 'EMAIL_FROM').trim(), fromName: env.EMAIL_FROM_NAME?.trim() || 'RocksCart',
      apiBase: (env.BREVO_API_BASE ?? 'https://api.brevo.com').replace(/\/+$/, ''),
    } : undefined,
    whatsapp: {
      webhookUrl: env.WHATSAPP_WEBHOOK_URL || undefined, webhookToken: env.WHATSAPP_WEBHOOK_TOKEN || undefined,
      cloud: env.WHATSAPP_CLOUD_TOKEN && env.WHATSAPP_PHONE_NUMBER_ID ? {
        token: env.WHATSAPP_CLOUD_TOKEN,
        phoneNumberId: env.WHATSAPP_PHONE_NUMBER_ID,
        apiBase: (env.WHATSAPP_API_BASE ?? 'https://graph.facebook.com/v23.0').replace(/\/+$/, ''),
        template: env.WHATSAPP_TEMPLATE || undefined,
        templateLang: env.WHATSAPP_TEMPLATE_LANG || 'en_US',
        templateParams: bool(env, 'WHATSAPP_TEMPLATE_PARAMS', false),
      } : undefined,
    },
    push: { webhookUrl: env.PUSH_WEBHOOK_URL || undefined, webhookToken: env.PUSH_WEBHOOK_TOKEN || undefined },
    onlinePayments,
    firebase: env.FIREBASE_PROJECT_ID ? {
      projectId: env.FIREBASE_PROJECT_ID,
      serviceAccount: env.FIREBASE_SERVICE_ACCOUNT_JSON ? serviceAccount(env.FIREBASE_SERVICE_ACCOUNT_JSON) : undefined,
      certsUrl: env.FIREBASE_CERTS_URL ?? 'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com',
      tokenUrl: env.GOOGLE_TOKEN_URL ?? 'https://oauth2.googleapis.com/token',
      fcmBase: (env.FCM_API_BASE ?? 'https://fcm.googleapis.com').replace(/\/+$/, ''),
    } : undefined,
    razorpay: onlinePayments === 'razorpay' ? {
      keyId: need(env, 'RAZORPAY_KEY_ID'),
      keySecret: need(env, 'RAZORPAY_KEY_SECRET'),
      webhookSecret: env.RAZORPAY_WEBHOOK_SECRET || undefined,
      apiBase: (env.RAZORPAY_API_BASE ?? 'https://api.razorpay.com').replace(/\/+$/, ''),
      paymentTimeoutMinutes: int(env, 'PAYMENT_TIMEOUT_MINUTES', 30),
    } : undefined,
    storage: {
      driver,
      dir: env.STORAGE_DIR ?? './storage',
      publicBaseUrl: (env.PUBLIC_MEDIA_BASE_URL ?? `http://localhost:${port}/media`).replace(/\/+$/, ''),
      s3: driver === 's3' ? {
        endpoint: env.S3_ENDPOINT || undefined,
        region: env.S3_REGION ?? 'auto',
        bucketPublic: need(env, 'S3_BUCKET_PUBLIC'),
        bucketPrivate: need(env, 'S3_BUCKET_PRIVATE'),
        accessKeyId: need(env, 'S3_ACCESS_KEY_ID'),
        secretAccessKey: need(env, 'S3_SECRET_ACCESS_KEY'),
        forcePathStyle: bool(env, 'S3_FORCE_PATH_STYLE', true),
      } : undefined,
    },
    timezone,
    corsOrigins: (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    worker: { enabled: bool(env, 'OUTBOX_WORKER', true), intervalMs: int(env, 'OUTBOX_INTERVAL_MS', 5000) },
  };
}
/** The Firebase service-account key, as raw JSON or base64 of it (easier to paste into a hosting panel). */
function serviceAccount(v: string): { clientEmail: string; privateKey: string } {
  const text = v.trim().startsWith('{') ? v : Buffer.from(v, 'base64').toString('utf8');
  const j = JSON.parse(text) as { client_email?: string; private_key?: string };
  if (!j.client_email || !j.private_key) throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON must contain client_email and private_key');
  return { clientEmail: j.client_email, privateKey: j.private_key };
}
export const CONFIG = Symbol('CONFIG');
