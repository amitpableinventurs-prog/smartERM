const express = require('express');
const bcrypt = require('bcryptjs');
const crypto = require('crypto');
const { z } = require('zod');
const M = require('../models');
const { crud, escapeRe } = require('../utils/crud');
const errorlog = require('../services/errorlog');
const { authorize } = require('../middleware/auth');
const { validate, audit } = require('../middleware/common');
const { HttpError, pick, assertValid } = require('../utils/helpers');
const Rules = require('../../public/rules');
const tenants = require('../services/tenants');
const { MODULES, MODULE_KEYS, modulesOf } = require('../modules');
const webhookSvc = require('../services/webhooks');
const automation = require('../services/automation');

// ---- Users ----
const users = express.Router();
users.use(audit('users'));

const ADMIN_ROLES = ['super_admin', 'admin'];
const fieldError = (path, message) => new HttpError(400, message, { fields: [{ path, message }] });

// Seat limit set by the platform owner (company.maxUsers); only active users count.
async function assertSeatFree(req) {
  const max = req.company?.maxUsers;
  if (max && (await M.User.countDocuments({ company: req.companyId, active: true })) >= max) {
    throw new HttpError(403, `Your plan allows ${max} active users. Deactivate a user or contact your provider.`);
  }
}
// Admins may manage everyone except super admins; only a super admin can mint admins.
function assertCanGrant(actor, role) {
  if (role === 'super_admin' && actor.role !== 'super_admin') throw new HttpError(403, 'Only a super admin can grant super_admin');
  if (role === 'admin' && actor.role !== 'super_admin') throw new HttpError(403, 'Only a super admin can grant admin');
}

// Module access per user: only a super admin assigns it, and only from the company licence.
// null = every licensed module (also modules licensed later). Returns the value to store.
const modulesRule = z.array(z.enum(MODULE_KEYS)).max(MODULE_KEYS.length).nullable().optional();
function moduleGrant(req, role) {
  const want = req.body.modules;
  if (want === undefined) return undefined;
  if (req.user.role !== 'super_admin') throw new HttpError(403, 'Only a super admin can assign modules');
  if (role === 'super_admin') {
    if (want !== null) throw fieldError('modules', 'A super admin always has every licensed module');
    return null;
  }
  if (want === null) return null;
  const licensed = modulesOf(req.company);
  const missing = want.filter((k) => !licensed.includes(k));
  if (missing.length) throw fieldError('modules', `Your plan does not include ${missing.map((k) => MODULES[k].label).join(', ')}`);
  return [...new Set(want)];
}
const userOut = (u) => ({ id: u._id, name: u.name, email: u.email, role: u.role, branch: u.branch, active: u.active, modules: u.modules ?? null });

users.get('/', authorize('users', 'r'), async (req, res) => {
  const f = { company: req.companyId };
  if (req.query.role) f.role = req.query.role;
  res.json((await M.User.find(f).select('name email role branch active modules createdAt').sort('name').lean()).map((u) => ({ ...u, modules: u.modules ?? null })));
});

users.post('/', authorize('users', 'c'), validate(z.object({
  name: z.string().min(2), email: z.string().email(), password: z.string().min(8).max(128),
  role: z.enum(M.ROLES).default('sales'), branch: z.string().optional(), modules: modulesRule,
})), async (req, res) => {
  assertValid(req.body, 'user');
  assertCanGrant(req.user, req.body.role);
  const modules = moduleGrant(req, req.body.role);
  if (await M.User.exists({ email: req.body.email.toLowerCase() })) throw new HttpError(409, 'Email already registered');
  await assertSeatFree(req);
  const u = await M.User.create({ ...req.body, modules: modules || undefined, password: await bcrypt.hash(req.body.password, 10), company: req.companyId });
  res.status(201).json(userOut(u));
});

users.patch('/:id', authorize('users', 'u'), validate(z.object({
  name: z.string().min(2).optional(), role: z.enum(M.ROLES).optional(), branch: z.string().optional(),
  active: z.boolean().optional(), password: z.string().min(8).max(128).optional(), fcmToken: z.string().optional(), modules: modulesRule,
}).strict()), async (req, res) => {
  const u = await M.User.findOne({ _id: req.params.id, company: req.companyId });
  if (!u) throw new HttpError(404, 'User not found');
  assertValid(req.body, 'user', { partial: true, current: u.toObject() });
  if (ADMIN_ROLES.includes(u.role) && req.user.role !== 'super_admin' && String(u._id) !== String(req.user._id)) throw new HttpError(403, 'Cannot modify an admin');
  if (req.body.role) assertCanGrant(req.user, req.body.role);
  if (String(u._id) === String(req.user._id) && (req.body.role || req.body.active === false)) throw new HttpError(400, 'You cannot change your own role or deactivate yourself');
  if (req.body.active === true && !u.active) await assertSeatFree(req);
  const modules = moduleGrant(req, req.body.role || u.role);
  const { password, modules: _m, ...rest } = req.body;
  u.set(rest);
  if (modules !== undefined) u.modules = modules || undefined;
  if (u.role === 'super_admin') u.modules = undefined; // a super admin always has everything licensed
  if (password) { u.password = await bcrypt.hash(password, 10); u.refreshTokens = []; }
  if (req.body.active === false) u.refreshTokens = [];
  await u.save();
  res.json(userOut(u));
});

// ---- Company ----
const company = express.Router();
company.use(audit('company'));
company.get('/', authorize('company', 'r'), async (req, res) => {
  const co = await M.Company.findById(req.companyId);
  res.json({
    id: co._id, name: co.name, branches: co.branches, settings: co.settings, apiKey: ['super_admin', 'admin'].includes(req.user.role) ? co.apiKey : undefined,
    // Read-only here: the platform owner sets these.
    licence: { modules: co.modules, validUntil: co.validUntil, maxUsers: co.maxUsers, maxDevices: co.maxDevices, domains: co.domains.filter((d) => d.verified).map((d) => d.host) },
  });
});
// Only the name, branches and the ad approval limit are edited here; other settings (HR, ...) have their own pages.
company.patch('/', authorize('company', 'u'), async (req, res) => {
  const co = await M.Company.findById(req.companyId);
  const b = req.body || {};
  const d = pick(b, ['name']);
  if (b.settings !== undefined) {
    if (!b.settings || typeof b.settings !== 'object' || Array.isArray(b.settings)) throw fieldError('settings', 'Settings must be a set of named values');
    if (b.settings.adApprovalLimit !== undefined) d.settings = { adApprovalLimit: b.settings.adApprovalLimit };
  }
  assertValid(d, 'company', { partial: true, current: co.toObject() });
  if (b.branches !== undefined) {
    if (!Array.isArray(b.branches) || b.branches.length > 50) throw fieldError('branches', 'Branches must be a list of at most 50');
    co.branches = b.branches.map((x, i) => {
      const br = typeof x === 'string' ? { name: x } : pick(x || {}, ['name', 'address']);
      const errs = Rules.validate(br, 'branch');
      if (errs.length) throw fieldError('branches', `Branch ${i + 1}: ${errs[0].message}`);
      return br;
    });
  }
  if (d.name !== undefined) co.name = d.name;
  if (d.settings) { co.settings = { ...(co.settings || {}), adApprovalLimit: d.settings.adApprovalLimit === '' || d.settings.adApprovalLimit == null ? undefined : Number(d.settings.adApprovalLimit) }; co.markModified('settings'); }
  await co.save();
  tenants.invalidate(co);
  res.json(co);
});
company.post('/rotate-api-key', authorize('company', 'u'), async (req, res) => {
  const co = await M.Company.findById(req.companyId);
  co.apiKey = crypto.randomBytes(24).toString('hex');
  await co.save();
  res.json({ apiKey: co.apiKey });
});

// ---- Pipelines, outbound webhook subscriptions ----
const pipelines = crud({
  Model: M.Pipeline, resource: 'pipelines', scope: false, spec: 'pipeline',
  hooks: {
    async beforeCreate(req, d) { if (d.isDefault) await M.Pipeline.updateMany({ company: req.companyId }, { isDefault: false }); },
    async beforeUpdate(req, doc, d) { if (d.isDefault) await M.Pipeline.updateMany({ company: req.companyId }, { isDefault: false }); },
    async beforeDelete(req, doc) {
      if (doc.isDefault) throw new HttpError(409, 'Cannot delete the default pipeline');
      if (await M.Deal.exists({ pipeline: doc._id })) throw new HttpError(409, 'Pipeline still has deals');
    },
  },
}).finish();

// Outbound webhooks (Admin > Webhooks). Delivery, signing and retries: services/webhooks.js.
function webhookData(body, isNew) {
  const d = pick(body, ['name', 'url', 'events', 'active', 'secret']);
  if (d.url !== undefined) {
    const p = webhookSvc.urlProblem(d.url);
    if (p) throw fieldError('url', p);
  }
  if (isNew || d.events !== undefined) {
    const list = [...new Set([].concat(d.events ?? []).map(String))];
    if (!list.length) throw fieldError('events', 'Choose at least one event');
    const unknown = list.filter((e) => e !== '*' && !automation.EVENTS.includes(e));
    if (unknown.length) throw fieldError('events', `Unknown event: ${unknown.join(', ')}`);
    d.events = list.includes('*') ? ['*'] : list;
  }
  if (d.secret) d.secret = webhookSvc.sealSecret(d.secret);
  else if (isNew) d.secret = webhookSvc.sealSecret(webhookSvc.newSecret());
  else delete d.secret; // a blank secret on edit keeps the current one
  return d;
}
const wh = crud({
  Model: M.Webhook, resource: 'webhooks', scope: false, spec: 'webhook',
  hooks: {
    beforeCreate: (req, d) => webhookData(d, true),
    beforeUpdate: (req, doc, d) => webhookData(d, false),
    beforeDelete: (req, doc) => M.WebhookDelivery.deleteMany({ company: req.companyId, webhook: doc._id }),
  },
});
async function hookFor(req, withSecret) {
  const q = M.Webhook.findOne({ _id: req.params.id, company: req.companyId });
  const doc = await (withSecret ? q.select('+secret') : q);
  if (!doc) throw new HttpError(404, 'Webhook not found');
  return doc;
}
wh.router.get('/meta', authorize('webhooks', 'r'), (_req, res) => res.json({
  events: automation.EVENTS, testEvent: webhookSvc.TEST_EVENT, retryMinutes: webhookSvc.RETRY_MINUTES,
  maxAttempts: webhookSvc.MAX_ATTEMPTS, timeoutSeconds: webhookSvc.TIMEOUT_MS / 1000,
}));
wh.router.post('/:id/test', authorize('webhooks', 'u'), async (req, res) => res.json(await webhookSvc.sendTest(await hookFor(req, true))));
// POST so that revealing a secret is in the audit log.
wh.router.post('/:id/reveal-secret', authorize('webhooks', 'u'), async (req, res) => res.json({ secret: webhookSvc.readSecret((await hookFor(req, true)).secret) }));
wh.router.post('/:id/rotate-secret', authorize('webhooks', 'u'), async (req, res) => {
  const hook = await hookFor(req);
  const secret = webhookSvc.newSecret();
  await M.Webhook.updateOne({ _id: hook._id }, { secret: webhookSvc.sealSecret(secret) });
  res.json({ secret });
});
wh.router.get('/:id/deliveries', authorize('webhooks', 'r'), async (req, res) => {
  const hook = await hookFor(req);
  const page = Math.max(1, +req.query.page || 1);
  const f = { company: req.companyId, webhook: hook._id };
  if (['pending', 'success', 'failed'].includes(req.query.status)) f.status = req.query.status;
  const [data, total] = await Promise.all([
    M.WebhookDelivery.find(f).select('-body -response').sort('-createdAt').skip((page - 1) * 25).limit(25),
    M.WebhookDelivery.countDocuments(f),
  ]);
  res.json({ data, page, total, pages: Math.ceil(total / 25) });
});
async function deliveryFor(req) {
  const d = await M.WebhookDelivery.findOne({ _id: req.params.did, webhook: req.params.id, company: req.companyId });
  if (!d) throw new HttpError(404, 'Delivery not found');
  return d;
}
wh.router.get('/:id/deliveries/:did', authorize('webhooks', 'r'), async (req, res) => res.json(await deliveryFor(req)));
wh.router.post('/:id/deliveries/:did/redeliver', authorize('webhooks', 'u'), async (req, res) => {
  const [hook, d] = await Promise.all([hookFor(req, true), deliveryFor(req)]);
  res.json(await webhookSvc.redeliver(hook, d));
});
const webhooks = wh.finish();

// ---- Audit log & notifications ----
const auditRouter = express.Router();
auditRouter.get('/', authorize('audit', 'r'), async (req, res) => {
  const page = Math.max(1, +req.query.page || 1);
  const f = { company: req.companyId };
  if (req.query.user) f.user = req.query.user;
  if (req.query.resource) f.resource = req.query.resource;
  const [data, total] = await Promise.all([
    M.AuditLog.find(f).sort('-createdAt').skip((page - 1) * 50).limit(50).populate('user', 'name'),
    M.AuditLog.countDocuments(f),
  ]);
  res.json({ data, page, total });
});

// ---- Error log (admins only: resource 'errors' is in no other role's ACL) ----
const errorLogs = express.Router();
errorLogs.get('/', authorize('errors', 'r'), async (req, res) => {
  const page = Math.max(1, +req.query.page || 1);
  const f = { company: req.companyId };
  if (req.query.source) f.source = String(req.query.source);
  if (req.query.status === '5xx') f.status = { $gte: 500 };
  else if (/^\d{3}$/.test(req.query.status || '')) f.status = +req.query.status;
  if (req.query.resolved !== 'all') f.resolved = req.query.resolved === 'true'; // default: open errors only
  if (req.query.q) {
    const q = String(req.query.q).trim();
    f.$or = [{ requestIds: q }, { message: new RegExp(escapeRe(q), 'i') }, { path: new RegExp(escapeRe(q), 'i') }];
  }
  const [data, total, open] = await Promise.all([
    M.ErrorLog.find(f).select('-stack -context -fingerprint').sort('-lastSeenAt').skip((page - 1) * 25).limit(25).populate('user', 'name'),
    M.ErrorLog.countDocuments(f),
    M.ErrorLog.countDocuments({ company: req.companyId, resolved: false }),
  ]);
  res.json({ data, page, total, pages: Math.ceil(total / 25), unresolved: open });
});
errorLogs.get('/:id', authorize('errors', 'r'), async (req, res) => {
  const e = await M.ErrorLog.findOne({ _id: req.params.id, company: req.companyId }).populate('user', 'name email role');
  if (!e) throw new HttpError(404, 'Error not found');
  res.json(e);
});
errorLogs.post('/:id/resolve', authorize('errors', 'u'), async (req, res) => {
  const e = await M.ErrorLog.findOneAndUpdate({ _id: req.params.id, company: req.companyId }, { resolved: req.body?.resolved !== false }, { returnDocument: 'after' });
  if (!e) throw new HttpError(404, 'Error not found');
  res.json(e);
});
// Removes the resolved entries; unresolved ones stay until they are dealt with.
errorLogs.delete('/', authorize('errors', 'd'), async (req, res) => {
  const r = await M.ErrorLog.deleteMany({ company: req.companyId, resolved: true });
  res.json({ deleted: r.deletedCount });
});

// The web panels report their own failures here: script errors, and failed responses that never reached the
// app (a proxy's 502/504 has no X-Request-Id). Any signed-in user may report; only admins can read the log.
const clientErrors = express.Router();
clientErrors.post('/', validate(z.object({
  kind: z.enum(['js', 'api']), message: z.string().min(1).max(2000), stack: z.string().max(8000).optional(),
  page: z.string().max(500).optional(), line: z.number().int().optional(), col: z.number().int().optional(),
  method: z.string().max(10).optional(), path: z.string().max(500).optional(), status: z.number().int().min(0).max(999).optional(),
})), async (req, res) => {
  const b = req.body;
  await errorlog.record({
    source: 'client', company: req.companyId, user: req.user._id, requestId: req.id,
    status: b.status, method: b.method, path: b.kind === 'api' ? b.path : b.page, message: b.message, stack: b.stack,
    context: { kind: b.kind, page: b.page, line: b.line, col: b.col, ip: req.ip, userAgent: req.get('user-agent'), role: req.user.role },
  });
  res.status(204).end();
});

const notifications = express.Router();
notifications.get('/', authorize('notifications', 'r'), async (req, res) => {
  const f = { company: req.companyId, user: req.user._id };
  if (req.query.unread === 'true') f.read = false;
  res.json({ unread: await M.Notification.countDocuments({ ...f, read: false }), data: await M.Notification.find(f).sort('-createdAt').limit(50) });
});
notifications.post('/read-all', authorize('notifications', 'u'), async (req, res) => {
  await M.Notification.updateMany({ company: req.companyId, user: req.user._id, read: false }, { read: true });
  res.status(204).end();
});
notifications.post('/:id/read', authorize('notifications', 'u'), async (req, res) => {
  const n = await M.Notification.findOneAndUpdate({ _id: req.params.id, company: req.companyId, user: req.user._id }, { read: true }, { returnDocument: 'after' });
  if (!n) throw new HttpError(404, 'Notification not found');
  res.json(n);
});

module.exports = { users, company, pipelines, webhooks, auditRouter, errorLogs, clientErrors, notifications };
