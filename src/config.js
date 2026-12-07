require('dotenv').config();

const env = process.env;

module.exports = {
  port: +env.PORT || 5000,
  mongoUri: env.MONGODB_URI || 'mongodb://127.0.0.1:27017/smart_crm',
  jwt: {
    accessSecret: env.JWT_ACCESS_SECRET || 'dev-access-secret',
    refreshSecret: env.JWT_REFRESH_SECRET || 'dev-refresh-secret',
    accessTtl: env.ACCESS_TTL || '15m',
    refreshDays: +env.REFRESH_TTL_DAYS || 7,
  },
  corsOrigin: env.CORS_ORIGIN || '*',
  ai: {
    provider: env.AI_PROVIDER || 'openai',
    openaiKey: env.OPENAI_API_KEY,
    openaiModel: env.OPENAI_MODEL || 'gpt-4o-mini',
    geminiKey: env.GEMINI_API_KEY,
    geminiModel: env.GEMINI_MODEL || 'gemini-2.0-flash',
    // Groq: OpenAI-compatible API, much lower latency than Gemini.
    groqKey: env.GROQ_API_KEY,
    groqModel: env.GROQ_MODEL || 'openai/gpt-oss-120b',
  },
  smtp: {
    host: env.SMTP_HOST,
    port: +env.SMTP_PORT || 587,
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
    from: env.MAIL_FROM || 'crm@example.com',
  },
  twilio: {
    sid: env.TWILIO_ACCOUNT_SID,
    token: env.TWILIO_AUTH_TOKEN,
    smsFrom: env.TWILIO_SMS_FROM,
    waFrom: env.TWILIO_WHATSAPP_FROM || 'whatsapp:+14155238886',
  },
  // Ad network APIs (Ads > Ad accounts > Connect API). Google values here are the defaults for every company;
  // a company can override them on its account. The OAuth client lets companies connect with "Sign in with Google".
  googleAds: {
    developerToken: env.GOOGLE_ADS_DEVELOPER_TOKEN,
    clientId: env.GOOGLE_ADS_CLIENT_ID,
    clientSecret: env.GOOGLE_ADS_CLIENT_SECRET,
    loginCustomerId: env.GOOGLE_ADS_LOGIN_CUSTOMER_ID,
    apiVersion: env.GOOGLE_ADS_API_VERSION || 'v26',
  },
  metaGraphVersion: env.META_GRAPH_VERSION || 'v23.0',
  // Meta app for "Connect with Facebook" (Ads > Ad accounts). LOGIN_CONFIG_ID = a Facebook Login for Business
  // configuration that issues system-user tokens, which never expire; without it tokens last 60 days.
  metaApp: { appId: env.META_APP_ID, appSecret: env.META_APP_SECRET, loginConfigId: env.META_LOGIN_CONFIG_ID },
  // A WhatsApp Business number on the WhatsApp Cloud API (Channel providers > WhatsApp > Connect WhatsApp). Meta signs its
  // webhooks with META_APP_SECRET; META_WA_VERIFY_TOKEN is what you type into the app's webhook settings (generated if empty).
  metaWhatsApp: {
    phoneNumberId: env.META_WA_PHONE_NUMBER_ID, businessAccountId: env.META_WA_BUSINESS_ACCOUNT_ID,
    accessToken: env.META_WA_ACCESS_TOKEN, verifyToken: env.META_WA_VERIFY_TOKEN,
  },
  webhookSecret: env.WEBHOOK_SECRET || 'dev-webhook-secret',
  // Outbound webhooks (Admin > Webhooks) may POST to private / localhost addresses. Off by default: on a shared
  // server it would let a client's admin reach internal services.
  webhookAllowPrivate: env.WEBHOOK_ALLOW_PRIVATE === 'true',
  // Public base URL of this server (https://crm.example.com). Needed for outbound IVR calls and delivery callbacks.
  publicUrl: (env.PUBLIC_URL || '').replace(/\/+$/, ''),
  // Encrypts channel-provider credentials at rest. Falls back to a key derived from JWT_ACCESS_SECRET.
  encryptionKey: env.ENCRYPTION_KEY,
  defaultCountryCode: (env.DEFAULT_COUNTRY_CODE || '91').replace(/\D/g, ''),
  schedulerEnabled: env.SCHEDULER_ENABLED !== 'false',
  // false = only the platform owner creates companies (owner console at /owner.html).
  allowSignup: env.ALLOW_SIGNUP !== 'false',
  ownerTokenTtl: env.OWNER_TOKEN_TTL || '12h',
  // Super admins (by email) who also manage every client from inside their own panel ("Clients & Modules" page).
  // Leave empty to manage clients only from the owner console. Never list a client's admin here.
  platformAdmins: (env.PLATFORM_ADMINS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  // Desktop installs: how long the app keeps working offline before it must re-check its licence.
  offlineGraceDays: +env.OFFLINE_GRACE_DAYS || 7,
  // Built desktop installers are served from here at /downloads.
  downloadsDir: env.DOWNLOADS_DIR || require('path').join(__dirname, '..', 'downloads'),
};
