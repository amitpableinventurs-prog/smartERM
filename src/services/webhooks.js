/**
 * Outbound webhooks (Admin > Webhooks): CRM events are POSTed as JSON to the URLs a company subscribes.
 *
 *   body     { id, event, at, company, data: { entity, ...event fields, record } }   record = the lead/deal/... as saved
 *   headers  X-CRM-Event, X-CRM-Delivery, X-CRM-Signature = hex HMAC-SHA256 of the raw body with the webhook's secret
 *
 * Every POST is a WebhookDelivery. A failed event delivery (no 2xx within 10 s) is retried by the scheduler
 * 1 min, 5 min, 30 min, 2 h and 8 h later, then given up and recorded in the Error Log. Tests and redeliveries
 * are tried once. The body is stored, so retries and redeliveries send (and sign) the same bytes.
 *
 * URLs that resolve to private, loopback or link-local addresses are refused (checked on save and again at
 * connect time, so DNS tricks don't get around it) unless WEBHOOK_ALLOW_PRIVATE=true.
 */
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const config = require('../config');
const M = require('../models');
const { accessProblem } = require('../modules');
const tenants = require('./tenants');
const errorlog = require('./errorlog');
const { seal, unseal } = require('./providers');

const TIMEOUT_MS = 10e3;
const RESPONSE_MAX = 2000; // characters of the receiver's reply kept on the delivery
const RETRY_MINUTES = [1, 5, 30, 120, 480];
const MAX_ATTEMPTS = RETRY_MINUTES.length + 1;
const LEASE_MS = 10 * 60e3; // a delivery being tried is not picked up by the scheduler; after a crash it is, 10 min later
const TEST_EVENT = 'webhook.test';
// Event entities whose saved record is added to the payload as data.record.
const RECORD_MODELS = ['Lead', 'Customer', 'Deal', 'Task', 'AdCampaign', 'AdAccount'];

// ---------- secrets & signatures ----------
const newSecret = () => 'whsec_' + crypto.randomBytes(24).toString('hex');
const sealSecret = (s) => seal({ s });
// Webhooks created before secrets were sealed hold them in plain text.
const readSecret = (v) => (v ? unseal(v).s ?? v : '');
const sign = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');

// ---------- private address guard ----------
const PRIVATE = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) PRIVATE.addSubnet(a, p, 'ipv4');
// ::/96 covers :: and ::1. IPv4-mapped addresses (::ffff:7f00:1) are matched against the IPv4 rules by BlockList itself.
for (const [a, p] of [['::', 96], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) PRIVATE.addSubnet(a, p, 'ipv6');

function privateIp(ip) {
  const v = net.isIP(ip);
  return !v || PRIVATE.check(ip, v === 4 ? 'ipv4' : 'ipv6');
}

const bareHost = (u) => u.hostname.replace(/^\[|\]$/g, '');

// A reason the URL can't be used, or null.
function urlProblem(url) {
  let u;
  try { u = url instanceof URL ? url : new URL(String(url)); } catch { return 'URL is not a valid web address'; }
  if (!/^https?:$/.test(u.protocol)) return 'URL must start with http:// or https://';
  if (config.webhookAllowPrivate) return null;
  const host = bareHost(u).toLowerCase();
  if (host === 'localhost' || /\.(localhost|local|internal)$/.test(host) || (net.isIP(host) && privateIp(host))) {
    return 'URL points to a private or local address. Use a public URL (set WEBHOOK_ALLOW_PRIVATE=true to allow internal receivers)';
  }
  return null;
}

// dns.lookup that refuses private addresses, so a public name can't resolve to an internal host at send time.
function publicLookup(hostname, options, cb) {
  dns.lookup(hostname, options, (err, address, family) => {
    if (err) return cb(err);
    const bad = (Array.isArray(address) ? address : [{ address }]).find((a) => privateIp(a.address));
    if (bad) return cb(Object.assign(new Error(`${hostname} resolves to a private address (${bad.address}); webhooks only go to public URLs`), { code: 'EPRIVATE' }));
    cb(null, address, family);
  });
}

// POSTs body; never throws. Redirects are not followed. -> { status?, response?, error?, durationMs }
function post(url, body, headers) {
  return new Promise((resolve) => {
    const started = Date.now();
    let settled = false, req;
    const done = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...r, durationMs: Date.now() - started });
    };
    const timer = setTimeout(() => { done({ error: `No response within ${TIMEOUT_MS / 1000} s` }); req?.destroy(); }, TIMEOUT_MS);
    const problem = urlProblem(url);
    if (problem) return done({ error: problem });
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    try {
      req = lib.request(u, {
        method: 'POST',
        headers: { ...headers, 'Content-Length': Buffer.byteLength(body) },
        ...(config.webhookAllowPrivate ? {} : { lookup: publicLookup }),
      }, (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (c) => {
          text += c;
          if (text.length > RESPONSE_MAX) { done({ status: res.statusCode, response: text.slice(0, RESPONSE_MAX) }); res.destroy(); }
        });
        res.on('end', () => done({ status: res.statusCode, response: text }));
        res.on('error', (e) => done({ status: res.statusCode, response: text, error: e.message }));
      });
    } catch (e) {
      return done({ error: e.message });
    }
    req.on('error', (e) => done({ error: e.code === 'ENOTFOUND' ? `${u.hostname} not found (DNS)` : e.message }));
    req.end(body);
  });
}

// ---------- deliveries ----------
async function snapshot(company, entity) {
  if (!entity?.id || !RECORD_MODELS.includes(entity.kind)) return undefined;
  return (await M[entity.kind].findOne({ _id: entity.id, company }).select('-__v -phoneKey').lean().catch(() => null)) || undefined;
}

const payload = (company, event, data) => {
  const id = crypto.randomUUID();
  return { eventId: id, body: JSON.stringify({ id, event, at: new Date().toISOString(), company: String(company), data }) };
};

// One POST of delivery d to hook (selected with +secret). retry=false: a failure is final.
async function attempt(d, hook, { retry = true } = {}) {
  const secret = readSecret(hook.secret);
  const r = await post(hook.url, d.body, {
    'Content-Type': 'application/json',
    'User-Agent': 'SmartCRM-Webhooks/1.0',
    'X-CRM-Event': d.event,
    'X-CRM-Delivery': String(d._id),
    ...(secret ? { 'X-CRM-Signature': sign(secret, d.body) } : {}),
  });
  const ok = r.status >= 200 && r.status < 300;
  const attempts = (d.attempts || 0) + 1;
  const final = ok || !retry || attempts >= MAX_ATTEMPTS;
  const upd = {
    attempts, lastAttemptAt: new Date(), durationMs: r.durationMs,
    responseStatus: r.status ?? null, response: r.response ? r.response.slice(0, RESPONSE_MAX) : null,
    error: ok ? null : r.error || `Receiver answered HTTP ${r.status}`,
    status: ok ? 'success' : final ? 'failed' : 'pending',
    nextAttemptAt: final ? null : new Date(Date.now() + RETRY_MINUTES[attempts - 1] * 60e3),
  };
  await M.WebhookDelivery.updateOne({ _id: d._id }, upd);
  await M.Webhook.updateOne({ _id: hook._id }, {
    lastDeliveryAt: upd.lastAttemptAt, lastStatus: ok ? 'success' : 'failed', lastResponseStatus: upd.responseStatus, lastError: upd.error,
  });
  if (!ok && final && retry) {
    errorlog.background('webhook', `webhook ${hook.name || hook.url}`, new Error(`Gave up delivering ${d.event} after ${attempts} attempts: ${upd.error}`),
      { company: d.company, context: { webhook: String(hook._id), url: hook.url, delivery: String(d._id), event: d.event } });
  }
  return { ...(d.toObject ? d.toObject() : d), ...upd };
}

// Called by events.emit for every event: one delivery per subscribed webhook, first try straight away.
async function dispatch(company, event, data) {
  const hooks = await M.Webhook.find({ company, active: true, $or: [{ events: event }, { events: '*' }] }).select('+secret');
  if (!hooks.length) return;
  const record = await snapshot(company, data.entity);
  const { eventId, body } = payload(company, event, record && !('record' in data) ? { ...data, record } : data);
  const lease = new Date(Date.now() + LEASE_MS);
  const ds = await M.WebhookDelivery.insertMany(hooks.map((h) => ({ company, webhook: h._id, event, eventId, body, nextAttemptAt: lease })));
  // Not awaited: a slow receiver must not hold up the request or scheduler job that raised the event.
  ds.forEach((d, i) => attempt(d, hooks[i]).catch((e) => errorlog.background('webhook', `webhook ${event}`, e, { company })));
}

// Scheduler: retries that are due. Claims each delivery first so overlapping ticks don't send it twice.
async function processDue() {
  const due = await M.WebhookDelivery.find({ status: 'pending', nextAttemptAt: { $lte: new Date() } }).sort('nextAttemptAt').limit(100);
  const one = async (d) => {
    const claimed = await M.WebhookDelivery.findOneAndUpdate({ _id: d._id, status: 'pending', nextAttemptAt: d.nextAttemptAt },
      { nextAttemptAt: new Date(Date.now() + LEASE_MS) }, { returnDocument: 'after' });
    if (!claimed) return;
    const hook = await M.Webhook.findOne({ _id: d.webhook, company: d.company }).select('+secret');
    const stop = !hook ? 'Webhook was deleted' : !hook.active ? 'Webhook was paused'
      : accessProblem(await tenants.getCompany(d.company).catch(() => null)) ? 'Workspace is suspended or expired' : null;
    if (stop) return M.WebhookDelivery.updateOne({ _id: d._id }, { status: 'failed', nextAttemptAt: null, error: stop });
    return attempt(claimed, hook);
  };
  for (let i = 0; i < due.length; i += 10) await Promise.allSettled(due.slice(i, i + 10).map(one));
  return due.length;
}

// "Send test": a webhook.test event, tried once; the result goes back to the panel.
async function sendTest(hook) {
  const { eventId, body } = payload(hook.company, TEST_EVENT, {
    message: 'Test delivery from Smart CRM. If you can read this, your endpoint works.',
    webhook: { id: String(hook._id), name: hook.name || null },
  });
  const d = await M.WebhookDelivery.create({ company: hook.company, webhook: hook._id, event: TEST_EVENT, eventId, body, kind: 'test', nextAttemptAt: new Date(Date.now() + LEASE_MS) });
  return attempt(d, hook, { retry: false });
}

// "Resend": the same body (and event id) again, signed with the current secret, tried once.
async function redeliver(hook, orig) {
  const d = await M.WebhookDelivery.create({
    company: hook.company, webhook: hook._id, event: orig.event, eventId: orig.eventId, body: orig.body, kind: 'redelivery', nextAttemptAt: new Date(Date.now() + LEASE_MS),
  });
  return attempt(d, hook, { retry: false });
}

module.exports = {
  dispatch, processDue, sendTest, redeliver, urlProblem, newSecret, sealSecret, readSecret, sign,
  TEST_EVENT, RETRY_MINUTES, MAX_ATTEMPTS, TIMEOUT_MS,
};
