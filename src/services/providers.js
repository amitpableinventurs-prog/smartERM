/**
 * Channel provider adapters for email, SMS, WhatsApp and voice.
 *
 *   simulated  - nothing leaves the server; messages are logged with status "simulated"
 *   twilio     - SMS, WhatsApp and voice (TwiML)
 *   meta       - WhatsApp Cloud API (graph.facebook.com)
 *   http       - any gateway with an HTTP API (MSG91, Textlocal, Gupshup, Exotel, ...): url + body template
 *   smtp       - SMTP email delivery
 *
 * Credentials are stored AES-256-GCM encrypted and are never returned to the browser in clear text.
 */
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const config = require('../config');
const M = require('../models');
const { render } = require('../utils/helpers');

// ---------- credential sealing ----------
const KEY = crypto.createHash('sha256').update(String(config.encryptionKey || config.jwt.accessSecret)).digest();

function seal(obj) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj || {}), 'utf8'), c.final()]);
  return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

function unseal(str) {
  if (!str) return {};
  try {
    const [iv, tag, data] = str.split('.').map((x) => Buffer.from(x, 'base64'));
    const d = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
    d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8'));
  } catch {
    return {}; // key changed: credentials must be re-entered
  }
}

// Field definitions drive both validation and the settings form in the panel.
const FIELDS = {
  simulated: [],
  twilio: [
    { k: 'accountSid', label: 'Account SID', req: true },
    { k: 'authToken', label: 'Auth token', secret: true, req: true },
  ],
  meta: [
    { k: 'phoneNumberId', label: 'Phone number ID', req: true },
    { k: 'accessToken', label: 'Permanent access token', secret: true, req: true },
    { k: 'businessAccountId', label: 'WhatsApp Business Account ID (lists templates, turns on webhooks)' },
    { k: 'verifyToken', label: 'Webhook verify token (you choose it)', secret: true },
    { k: 'appSecret', label: 'App secret (validates webhook signatures)', secret: true },
    { k: 'apiVersion', label: 'Graph API version', placeholder: config.metaGraphVersion },
  ],
  http: [
    { k: 'url', label: 'Request URL (may contain {{to}}, {{body_url}}, {{from}})', secret: true, req: true },
    { k: 'method', label: 'Method', options: ['POST', 'GET'] },
    { k: 'contentType', label: 'Body format', options: ['json', 'form'] },
    { k: 'headers', label: 'Headers as JSON, e.g. {"authkey":"..."}', secret: true, multiline: true },
    { k: 'bodyTemplate', label: 'Body template, e.g. {"to":"{{to}}","text":"{{body}}"}', secret: true, multiline: true },
    { k: 'idPath', label: 'Message id path in the JSON response (e.g. data.id)' },
  ],
  smtp: [
    { k: 'host', label: 'SMTP host', req: true },
    { k: 'port', label: 'SMTP port', placeholder: '587' },
    { k: 'user', label: 'Username', secret: true },
    { k: 'pass', label: 'Password', secret: true },
  ],
};
const ALLOWED = { sms: ['simulated', 'twilio', 'http'], whatsapp: ['simulated', 'twilio', 'meta', 'http'], voice: ['simulated', 'twilio', 'http'], email: ['simulated', 'smtp'] };

const mask = (v) => (v ? '••••' + String(v).slice(-4) : '');
const isMasked = (v) => typeof v === 'string' && v.startsWith('••••');

// `table` lets other integrations (ad accounts) reuse the same masking/merging with their own field lists.
function maskedConfig(provider, cfg, table = FIELDS) {
  const out = {};
  for (const f of table[provider] || []) if (cfg[f.k] != null && cfg[f.k] !== '') out[f.k] = f.secret ? mask(cfg[f.k]) : cfg[f.k];
  return out;
}

// Applies an update from the panel: masked/empty secret values keep what is stored.
function mergeConfig(provider, oldCfg, incoming = {}, table = FIELDS) {
  const out = {};
  for (const f of table[provider] || []) {
    const v = incoming[f.k];
    if (f.secret && (v === undefined || isMasked(v) || v === '')) { if (oldCfg[f.k]) out[f.k] = oldCfg[f.k]; continue; }
    if (v !== undefined && v !== '') out[f.k] = String(v).slice(0, 4000);
  }
  if (out.headers) { try { JSON.parse(out.headers); } catch { throw Object.assign(new Error('headers must be valid JSON'), { status: 400 }); } }
  if (provider === 'smtp' && out.port) {
    const port = Number(out.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('SMTP port must be between 1 and 65535'), { status: 400 });
    out.port = String(port);
  }
  const missing = (table[provider] || []).filter((f) => f.req && !out[f.k]).map((f) => f.label);
  if (missing.length) throw Object.assign(new Error(`Missing: ${missing.join(', ')}`), { status: 400 });
  return out;
}

// ---------- resolution ----------
// The Twilio account in .env (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN), shared by every company on this server.
const serverTwilio = () => (config.twilio.sid && config.twilio.token ? { accountSid: config.twilio.sid, authToken: config.twilio.token } : null);
// The WhatsApp Cloud API number in .env (META_WA_*), connected per company from Channel providers > WhatsApp.
function serverMetaWhatsApp() {
  const m = config.metaWhatsApp || {};
  if (!m.phoneNumberId || !m.accessToken) return null;
  return {
    phoneNumberId: String(m.phoneNumberId), accessToken: m.accessToken, businessAccountId: m.businessAccountId || undefined,
    appSecret: config.metaApp.appSecret || undefined, verifyToken: m.verifyToken || undefined,
  };
}

async function resolve(company, channel) {
  const p = company && (await M.ChannelProvider.findOne({ company, channel }).select('+credentials'));
  if (p && !p.active) return { type: 'simulated' };
  if (p) return { type: p.provider, from: p.from, cfg: unseal(p.credentials), doc: p };
  if (channel === 'email' && config.smtp.host) {
    return {
      type: 'smtp', from: config.smtp.from,
      cfg: { host: config.smtp.host, port: config.smtp.port, user: config.smtp.user, pass: config.smtp.pass },
    };
  }
  // Legacy: Twilio configured in .env keeps working for SMS/WhatsApp. Voice needs a provider record
  // (its webhook token routes calls to the company): Channel Providers > Voice > Connect Twilio.
  const env = channel !== 'voice' && serverTwilio();
  if (env) return { type: 'twilio', from: channel === 'sms' ? config.twilio.smsFrom : config.twilio.waFrom, cfg: env };
  return { type: 'simulated' };
}

const callbackUrl = (prov, path) => (config.publicUrl && prov.doc ? `${config.publicUrl}/api/webhooks/comm/${prov.doc.webhookToken}/${path}` : undefined);

// Providers call back over the internet, so localhost / LAN addresses never work.
function isPublicUrl(u) {
  let url;
  try { url = new URL(u); } catch { return false; }
  return /^https?:$/.test(url.protocol) && !/^(localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|\[::1\]$)|\.(local|localhost)$/i.test(url.hostname);
}

// ---------- HTTP helpers ----------
async function post(url, { headers = {}, form, json, method = 'POST' }) {
  const res = await fetch(url, {
    method,
    headers: { ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : json ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: method === 'GET' ? undefined : form ? new URLSearchParams(form) : json ? JSON.stringify(json) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) {
    const raw = `${res.status}: ${String(typeof data === 'string' ? data : JSON.stringify(data)).slice(0, 240)}`;
    const hint = authHint(url, data);
    throw new Error(hint ? `${hint} (${raw})` : raw);
  }
  return data;
}

// Credential failures get a plain "what to do" in front of the provider's raw response.
function authHint(url, data) {
  if (/graph\.facebook\.com/.test(url) && data?.error?.code === 190) {
    return 'Meta access token is no longer valid (expired, revoked, or the Facebook user who created it logged out or changed password). ' +
      'Create a permanent System User token in Meta Business Settings with whatsapp_business_messaging + whatsapp_business_management and paste it in Channel providers > WhatsApp';
  }
  if (/api\.twilio\.com/.test(url) && data?.code === 20003) {
    return /trial account has expired/i.test(data.message || '')
      ? 'Twilio trial account has expired. Upgrade it in the Twilio console (or connect a different provider)'
      : 'Twilio rejected the Account SID / Auth token. Check them in Channel providers';
  }
  return '';
}

const twilioAuth = (cfg) => ({ Authorization: 'Basic ' + Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64') });
const getPath = (o, p) => (p ? p.split('.').reduce((x, k) => (x == null ? x : x[k]), o) : undefined);

// Renders a template, escaping values for where they end up (URL, JSON string or form value).
function fill(tpl, vars, mode) {
  const esc = mode === 'url' ? encodeURIComponent : mode === 'json' ? (v) => JSON.stringify(String(v)).slice(1, -1) : (v) => v;
  return render(tpl, Object.fromEntries(Object.entries(vars).map(([k, v]) => [k, esc(v ?? '')])));
}

async function httpGateway(cfg, vars) {
  const url = fill(cfg.url, vars, 'url');
  const method = cfg.method === 'GET' ? 'GET' : 'POST';
  const headers = cfg.headers ? JSON.parse(cfg.headers) : {};
  let data;
  if (method === 'GET' || !cfg.bodyTemplate) data = await post(url, { headers, method });
  else if (cfg.contentType === 'form') {
    const pairs = fill(cfg.bodyTemplate, vars, 'url');
    data = await post(url, { headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, method, json: undefined, form: Object.fromEntries(new URLSearchParams(pairs)) });
  } else data = await post(url, { headers, method, json: JSON.parse(fill(cfg.bodyTemplate, vars, 'json')) });
  return String(getPath(data, cfg.idPath) ?? '') || undefined;
}

const gatewayVars = (prov, to, extra) => ({ to, to_digits: to.replace(/\D/g, ''), to_national: to.replace(/\D/g, '').slice(-10), from: prov.from || '', ...extra });

// ---------- messages ----------
// Returns { status: 'sent' | 'simulated', providerId }. Throws on provider errors.
async function sendMessage(prov, channel, to, body, opts = {}) {
  if (prov.type === 'simulated') return { status: 'simulated', providerId: 'sim_' + crypto.randomBytes(8).toString('hex') };
  const cfg = prov.cfg;
  if (prov.type === 'twilio') {
    const wa = channel === 'whatsapp';
    const form = { To: wa ? `whatsapp:${to}` : to, From: wa && !String(prov.from).startsWith('whatsapp:') ? `whatsapp:${prov.from}` : prov.from };
    if (wa && opts.waTemplate?.name) {
      form.ContentSid = opts.waTemplate.name; // Twilio content template SID (HX...)
      form.ContentVariables = JSON.stringify(Object.fromEntries((opts.waTemplate.params || []).map((v, i) => [String(i + 1), v])));
    } else form.Body = body;
    if (opts.mediaUrl) form.MediaUrl = opts.mediaUrl;
    const cb = callbackUrl(prov, 'status');
    if (cb) form.StatusCallback = cb;
    const r = await post(`https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Messages.json`, { headers: twilioAuth(cfg), form });
    return { status: 'sent', providerId: r.sid };
  }
  if (prov.type === 'meta') {
    if (channel !== 'whatsapp') throw new Error('Meta provider only supports WhatsApp');
    const msg = { messaging_product: 'whatsapp', to: to.replace(/\D/g, '') };
    if (opts.waTemplate?.name) {
      msg.type = 'template';
      msg.template = { name: opts.waTemplate.name, language: { code: opts.waTemplate.language || 'en' } };
      if (opts.waTemplate.params?.length) msg.template.components = [{ type: 'body', parameters: opts.waTemplate.params.map((text) => ({ type: 'text', text: String(text) })) }];
    } else if (opts.mediaUrl) {
      msg.type = 'image';
      msg.image = { link: opts.mediaUrl, caption: body };
    } else {
      msg.type = 'text';
      msg.text = { body, preview_url: true };
    }
    const r = await post(`https://graph.facebook.com/${cfg.apiVersion || config.metaGraphVersion}/${cfg.phoneNumberId}/messages`, { headers: { Authorization: `Bearer ${cfg.accessToken}` }, json: msg });
    return { status: 'sent', providerId: r.messages?.[0]?.id };
  }
  if (prov.type === 'http') {
    const providerId = await httpGateway(cfg, gatewayVars(prov, to, { body, body_url: body, channel, media_url: opts.mediaUrl || '' }));
    return { status: 'sent', providerId };
  }
  throw new Error(`Unknown provider ${prov.type}`);
}

// ---------- voice ----------
// answerUrl must be publicly reachable; the provider fetches TwiML from it when the call is answered.
async function placeCall(prov, to, { answerUrl, statusUrl }) {
  if (prov.type === 'simulated') return { status: 'simulated', providerId: 'simcall_' + crypto.randomBytes(8).toString('hex') };
  if (!config.publicUrl) throw new Error('Set PUBLIC_URL in .env so the voice provider can reach this server');
  if (!isPublicUrl(answerUrl)) throw new Error(`The voice provider cannot reach PUBLIC_URL (${config.publicUrl}). Use your public https address, or run "npm run tunnel" for local testing`);
  const cfg = prov.cfg;
  if (prov.type === 'twilio') {
    const form = { To: to, From: prov.from, Url: answerUrl, Method: 'POST', Timeout: '30' };
    if (statusUrl) { form.StatusCallback = statusUrl; form.StatusCallbackMethod = 'POST'; }
    const r = await post(`https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/Calls.json`, { headers: twilioAuth(cfg), form });
    return { status: 'queued', providerId: r.sid };
  }
  if (prov.type === 'http') {
    const providerId = await httpGateway(cfg, gatewayVars(prov, to, { answer_url: answerUrl, status_url: statusUrl || '', body: '', body_url: '' }));
    return { status: 'queued', providerId };
  }
  throw new Error(`${prov.type} does not support voice calls`);
}

// ---------- Twilio account (one-click voice setup) ----------
const twilioApi = (cfg, path, form) => post(`https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}${path}`, { headers: twilioAuth(cfg), form, method: form ? 'POST' : 'GET' });

// Numbers usable as caller ID: voice numbers bought in Twilio (can also answer calls) and verified caller IDs (outbound only).
async function twilioAccount(cfg) {
  const [acct, own, verified, balance] = await Promise.all([
    twilioApi(cfg, '.json'),
    twilioApi(cfg, '/IncomingPhoneNumbers.json?PageSize=200'),
    twilioApi(cfg, '/OutgoingCallerIds.json?PageSize=200'),
    twilioApi(cfg, '/Balance.json').catch(() => null),
  ]);
  return {
    name: acct.friendly_name, trial: acct.type === 'Trial', status: acct.status,
    balance: balance && `${balance.balance} ${balance.currency}`, balanceValue: balance ? Number(balance.balance) : undefined,
    incoming: own.incoming_phone_numbers.map((n) => ({ number: n.phone_number, sid: n.sid, voice: !!n.capabilities?.voice, sms: !!n.capabilities?.sms, voiceUrl: n.voice_url || '' })),
    verified: verified.outgoing_caller_ids.map((n) => n.phone_number),
    numbers: [
      ...own.incoming_phone_numbers.filter((n) => n.capabilities?.voice).map((n) => ({ number: n.phone_number, name: n.friendly_name, sid: n.sid, owned: true, voiceUrl: n.voice_url || '' })),
      ...verified.outgoing_caller_ids.map((n) => ({ number: n.phone_number, name: n.friendly_name, owned: false })),
    ],
  };
}

// Sets the number's "A call comes in" and call status webhooks in Twilio.
const twilioPointNumber = (cfg, sid, voiceUrl, statusUrl) => twilioApi(cfg, `/IncomingPhoneNumbers/${sid}.json`, {
  VoiceUrl: voiceUrl, VoiceMethod: 'POST', StatusCallback: statusUrl, StatusCallbackMethod: 'POST',
});

// ---------- Meta WhatsApp Cloud API account ----------
const graphUrl = (cfg, path) => `https://graph.facebook.com/${cfg.apiVersion || config.metaGraphVersion}/${path}`;
const metaGet = (cfg, path) => post(graphUrl(cfg, path), { method: 'GET', headers: { Authorization: `Bearer ${cfg.accessToken}` } });

// The number behind a phone number ID and, with the business account ID, its message templates.
async function metaWhatsAppAccount(cfg) {
  const n = await metaGet(cfg, `${cfg.phoneNumberId}?fields=display_phone_number,verified_name,quality_rating,name_status`);
  const t = cfg.businessAccountId ? await metaGet(cfg, `${cfg.businessAccountId}/message_templates?fields=name,status,language,category&limit=100`).catch(() => null) : null;
  return {
    number: n.display_phone_number ? '+' + String(n.display_phone_number).replace(/\D/g, '') : '', name: n.verified_name, quality: n.quality_rating, nameStatus: n.name_status,
    templates: t ? (t.data || []).map((x) => ({ name: x.name, language: x.language, status: x.status, category: x.category })) : null,
  };
}

// Makes the WhatsApp Business Account send its webhooks (messages, receipts) to the Meta app. Safe to repeat.
const metaSubscribeApp = (cfg) => post(graphUrl(cfg, `${cfg.businessAccountId}/subscribed_apps`), { headers: { Authorization: `Bearer ${cfg.accessToken}` } });

// Type, expiry and permissions of a Meta token, read with the app token (META_APP_ID|META_APP_SECRET). null without the app.
async function metaTokenInfo(accessToken) {
  const { appId, appSecret } = config.metaApp;
  if (!appId || !appSecret || !accessToken) return null;
  const r = await post(`https://graph.facebook.com/${config.metaGraphVersion}/debug_token?input_token=${encodeURIComponent(accessToken)}`, { method: 'GET', headers: { Authorization: `Bearer ${appId}|${appSecret}` } });
  const d = r.data || {};
  return { valid: !!d.is_valid, type: d.type, scopes: d.scopes || [], expiresAt: d.expires_at ? new Date(d.expires_at * 1000) : null, error: d.error?.message };
}

// ---------- connection check ----------
const SANDBOX_WA = '+14155238886';
const e164 = (v) => String(v || '').replace(/^whatsapp:/i, '').replace(/[\s().-]/g, '');

/**
 * Checks a channel's provider with read-only API calls; nothing is sent.
 * Returns { ok, provider, from, details, problems, notes }: problems stop delivery, notes are worth knowing.
 * webhookToken: the provider record's token, to tell whether a Twilio number already answers for it.
 */
async function check(prov, channel, { webhookToken } = {}) {
  const problems = [], notes = [], details = {};
  const out = () => ({ ok: !problems.length, provider: prov.type, from: prov.from || '', details, problems, notes });
  if (prov.type === 'simulated') { problems.push('Simulated: nothing is really sent. Choose a provider and save it.'); return out(); }
  const publicOk = isPublicUrl(config.publicUrl);
  const unreachable = `PUBLIC_URL (${config.publicUrl || 'not set'}) is not reachable from the internet`;
  if (channel === 'voice' && !publicOk) problems.push(`${unreachable}, so the voice provider cannot fetch your IVR and every call fails. Set your public https address, or run "npm run tunnel" for local testing.`);
  else if (channel !== 'email' && !publicOk) notes.push(`${unreachable}: sending works, but incoming messages and delivery reports cannot arrive. Set your public https address, or run "npm run tunnel".`);

  if (prov.type === 'twilio') {
    let a;
    try { a = await twilioAccount(prov.cfg); } catch (e) { problems.push(e.message); return out(); }
    Object.assign(details, { account: a.name, trial: a.trial, balance: a.balance });
    if (a.status && a.status !== 'active') problems.push(`The Twilio account is ${a.status}.`);
    if (a.balanceValue != null && a.balanceValue <= 0) {
      problems.push(`Twilio balance is ${a.balance}, so Twilio refuses messages and calls${a.trial ? ' (the trial has expired or its credit is used up)' : ''}. Add funds or upgrade in the Twilio console > Billing.`);
    }
    if (a.trial) notes.push('Trial account: Twilio only reaches numbers verified in its console (Phone Numbers > Verified Caller IDs) and plays a trial notice first.');
    const from = e164(prov.from);
    const own = a.incoming.find((n) => n.number === from);
    if (channel === 'whatsapp') {
      if (from === SANDBOX_WA) notes.push('Twilio WhatsApp sandbox: each recipient must first send "join <your sandbox code>" to +1 415 523 8886 (Twilio console > Messaging > Try it out > Send a WhatsApp message). Sandbox sessions end after 72 hours.');
      else if (!own) notes.push(`${from || 'The sender'} is not a number on this Twilio account; it must be a WhatsApp sender approved in Twilio.`);
    } else if (channel === 'sms') {
      if (/^\+\d+$/.test(from) && !own) problems.push(`${from} is not a number on this Twilio account.`);
      else if (own && !own.sms) problems.push(`${from} cannot send SMS (the number has no SMS capability).`);
      else if (!own) notes.push(`"${prov.from}" is an alphanumeric sender ID: it only works in countries that allow them, and people cannot reply.`);
    } else if (channel === 'voice') {
      if (!own && !a.verified.includes(from)) problems.push(`${from || 'The caller ID'} is not a voice number or verified caller ID on this Twilio account. Use Connect Twilio to pick one.`);
      else if (own && !own.voice) problems.push(`${from} cannot make calls (the number has no voice capability).`);
      else if (!own) notes.push(`${from} is a verified caller ID: outbound calls only.`);
      else if (webhookToken && !own.voiceUrl.includes(webhookToken)) notes.push(`Incoming calls to ${from} are not answered by this CRM yet. Click Connect Twilio (with a public PUBLIC_URL) to point the number here.`);
    }
    return out();
  }

  if (prov.type === 'meta') {
    const cfg = prov.cfg || {};
    try {
      const n = await metaWhatsAppAccount(cfg);
      Object.assign(details, { number: n.number, name: n.name, quality: n.quality });
      if (n.templates) {
        details.templates = n.templates.filter((t) => t.status === 'APPROVED').map((t) => `${t.name} (${t.language})`);
        if (!details.templates.length) notes.push('No approved message templates: you can only message people who wrote to you in the last 24 hours.');
      }
      if (n.quality === 'RED') notes.push('Meta rates this number RED for quality, so its sending limits may be lowered.');
    } catch (e) { problems.push(e.message); }
    try {
      const t = await metaTokenInfo(cfg.accessToken);
      if (t) {
        details.token = { type: t.type, expires: t.expiresAt ? t.expiresAt.toISOString().slice(0, 10) : 'never', scopes: t.scopes };
        if (!t.valid && !problems.length) problems.push(`The Meta access token is not valid: ${t.error || 'expired or revoked'}.`);
        // Shown for dead tokens too: renewing a token made for ads (ads_management) will not make WhatsApp work.
        if ((t.valid || t.scopes.length) && !t.scopes.includes('whatsapp_business_messaging')) {
          problems.push(`The access token lacks the whatsapp_business_messaging permission (it has: ${t.scopes.join(', ') || 'none'}). Create a System User token with whatsapp_business_messaging and whatsapp_business_management.`);
        }
        if (t.valid && t.expiresAt) notes.push(`The access token expires on ${t.expiresAt.toISOString().slice(0, 10)}. A System User token (Business Settings > System users) never expires.`);
      }
    } catch { /* token details are extra information only */ }
    if (!cfg.verifyToken) problems.push('No webhook verify token is saved, so Meta cannot verify the Callback URL and incoming messages and receipts never arrive. Set one here and type the same value in the Meta app (WhatsApp > Configuration).');
    if (!cfg.appSecret) notes.push('No app secret saved, so webhook signatures are not checked.');
    return out();
  }

  if (prov.type === 'smtp') {
    const cfg = prov.cfg || {};
    try {
      await nodemailer.createTransport({ host: cfg.host, port: Number(cfg.port) || 587, secure: Number(cfg.port) === 465, auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined, connectionTimeout: 10000 }).verify();
      details.server = `${cfg.host}:${Number(cfg.port) || 587}`;
    } catch (e) { problems.push(`SMTP: ${e.message}`); }
    return out();
  }

  notes.push('HTTP gateways cannot be checked without sending: use Send test.');
  return out();
}

// ---------- webhook verification ----------
const safeEqual = (a = '', b = '') => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

// https://www.twilio.com/docs/usage/security#validating-requests
function twilioSignatureOk(authToken, url, params, signature) {
  const data = url + Object.keys(params || {}).sort().map((k) => k + params[k]).join('');
  return safeEqual(crypto.createHmac('sha1', authToken).update(Buffer.from(data, 'utf-8')).digest('base64'), signature);
}

function metaSignatureOk(appSecret, rawBody, header) {
  if (!rawBody) return false;
  return safeEqual('sha256=' + crypto.createHmac('sha256', appSecret).update(rawBody).digest('hex'), header);
}

module.exports = {
  seal, unseal, FIELDS, ALLOWED, maskedConfig, mergeConfig, resolve, sendMessage, placeCall, callbackUrl, isPublicUrl,
  serverTwilio, twilioAccount, twilioPointNumber, twilioSignatureOk, metaSignatureOk, safeEqual,
  serverMetaWhatsApp, metaWhatsAppAccount, metaSubscribeApp, metaTokenInfo, check, e164,
};
