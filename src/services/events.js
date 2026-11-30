const { Activity, Notification } = require('../models');
const { accessProblem } = require('../modules');
const tenants = require('./tenants');
const errorlog = require('./errorlog');
const webhooks = require('./webhooks');

const logActivity = (company, entity, type, message, meta, by) =>
  Activity.create({ company, entity, type, message, meta, by }).catch(() => {});

const notify = (company, user, title, body, link) =>
  user ? Notification.create({ company, user, title, body, link }).catch(() => {}) : null;

// Fire-and-forget: feeds the automation engine and outbound webhooks. Never throws into the request path.
async function emit(company, event, entity, payload = {}) {
  const automation = require('./automation'); // lazy: automation depends on this module
  // Suspended/expired companies: no automation and no outbound webhooks (scheduler events still fire for them).
  if (accessProblem(await tenants.getCompany(company).catch(() => null))) return;
  return Promise.allSettled([
    automation.trigger(company, event, entity, payload),
    webhooks.dispatch(company, event, { entity, ...payload }),
  ]).then((r) => r.forEach((x) => {
    if (x.status !== 'rejected') return;
    console.error(`[emit ${event}]`, x.reason?.message);
    errorlog.background('automation', `event ${event}`, x.reason, { company, context: { entity, payload } });
  }));
}

module.exports = { logActivity, notify, emit };
