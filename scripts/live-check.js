// Checks the real WhatsApp, IVR and Meta setup against the providers' live APIs, using .env and the database.
// Read-only unless you ask it to send:
//   npm run test:live
//   npm run test:live -- --whatsapp +919876543210   also sends a real WhatsApp (template hello_world on Meta)
//   npm run test:live -- --call +919876543210       also places a real test call through Twilio
//   add --company "Acme" to pick the company whose providers are used for sending (default: the first configured one)
require('dotenv').config({ quiet: true });
const mongoose = require('mongoose');
const config = require('../src/config');
const M = require('../src/models');
const providers = require('../src/services/providers');
const { normalize } = require('../src/utils/phone');

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
let failures = 0;
const line = (mark, text) => console.log(`  ${mark} ${text}`);
const head = (text) => console.log(`\n${text}`);
function report(label, r) {
  line(r.ok ? '✓' : '✗', `${label}${r.from ? ` (${r.from})` : ''}: ${r.ok ? 'ready' : 'NOT ready'}`);
  const d = r.details || {};
  const facts = Object.entries(d).map(([k, v]) => `${k} ${Array.isArray(v) ? v.join(', ') || '—' : v && typeof v === 'object' ? JSON.stringify(v) : v}`);
  if (facts.length) line(' ', `  ${facts.join(' · ')}`);
  for (const p of r.problems) line(' ', `  ✗ ${p}`);
  for (const n of r.notes) line(' ', `  • ${n}`);
  if (!r.ok) failures++;
}

(async () => {
  head('Server (.env)');
  const publicOk = providers.isPublicUrl(config.publicUrl);
  line(publicOk ? '✓' : '✗', `PUBLIC_URL ${config.publicUrl || '(not set)'}${publicOk ? '' : ': not reachable from the internet, so incoming WhatsApp messages, delivery receipts and every IVR call fail. Use your public https address, or "npm run tunnel" while testing locally.'}`);
  if (!publicOk) failures++;

  const tw = providers.serverTwilio();
  if (tw) report('Twilio (TWILIO_ACCOUNT_SID) for WhatsApp', await providers.check({ type: 'twilio', from: config.twilio.waFrom, cfg: tw }, 'whatsapp'));
  else line('•', 'Twilio: TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN not set');

  const wa = providers.serverMetaWhatsApp();
  if (wa) report('WhatsApp Cloud API (META_WA_*)', await providers.check({ type: 'meta', cfg: { ...wa, verifyToken: wa.verifyToken || 'made when you click Connect WhatsApp' } }, 'whatsapp'));
  else line('•', 'WhatsApp Cloud API: META_WA_PHONE_NUMBER_ID / META_WA_ACCESS_TOKEN not set');

  if (config.metaApp.appId && config.metaApp.appSecret) {
    try {
      const r = await fetch(`https://graph.facebook.com/${config.metaGraphVersion}/${config.metaApp.appId}?fields=name`, { headers: { Authorization: `Bearer ${config.metaApp.appId}|${config.metaApp.appSecret}` }, signal: AbortSignal.timeout(15000) });
      const j = await r.json();
      if (r.ok) line('✓', `Meta app "${j.name}" (META_APP_ID / META_APP_SECRET) accepted${config.publicUrl ? '' : '; "Connect with Facebook" also needs PUBLIC_URL'}`);
      else { line('✗', `Meta app (META_APP_ID / META_APP_SECRET): ${j.error?.message || r.status}`); failures++; }
    } catch (e) { line('✗', `Meta app: ${e.message}`); failures++; }
  } else line('•', 'Meta app: META_APP_ID / META_APP_SECRET not set (needed for "Connect with Facebook" and webhook signatures)');

  head('Companies (database)');
  await mongoose.connect(config.mongoUri);
  const provs = await M.ChannelProvider.find({ channel: { $in: ['whatsapp', 'sms', 'voice'] } }).select('+credentials');
  const companies = await M.Company.find({ _id: { $in: [...new Set(provs.map((p) => String(p.company)))] } }).select('name');
  const nameOf = (id) => companies.find((c) => String(c._id) === String(id))?.name || String(id);
  for (const c of companies) {
    console.log(`  ${c.name}`);
    for (const channel of ['whatsapp', 'sms', 'voice']) {
      const p = provs.find((x) => String(x.company) === String(c._id) && x.channel === channel);
      if (!p) continue;
      const prov = await providers.resolve(c._id, channel);
      report(`  ${channel} via ${p.active ? p.provider : 'simulated (switched off)'}`, await providers.check(prov, channel, { webhookToken: p.webhookToken }));
      if (p.lastError) line(' ', `    last send error: ${p.lastError.slice(0, 200)}`);
    }
    const flows = await M.IvrFlow.find({ company: c._id, active: true }).select('name isDefaultInbound');
    line(flows.length ? '✓' : '✗', `  IVR flows: ${flows.map((f) => f.name + (f.isDefaultInbound ? ' (answers inbound)' : '')).join(', ') || 'none active'}`);
    for (const a of await M.AdAccount.find({ company: c._id, platform: 'meta', connected: true }).select('name lastSyncAt lastSyncError tokenExpiresAt')) {
      const ok = !a.lastSyncError;
      line(ok ? '✓' : '✗', `  Meta ad account "${a.name}": last sync ${a.lastSyncAt ? a.lastSyncAt.toISOString().slice(0, 16).replace('T', ' ') : 'never'}${ok ? '' : ` failed: ${a.lastSyncError.slice(0, 160)}`}${a.tokenExpiresAt ? `; token expires ${a.tokenExpiresAt.toISOString().slice(0, 10)}` : ''}`);
      if (!ok) failures++;
    }
  }
  if (!companies.length) line('•', 'No company has connected a WhatsApp, SMS or voice provider yet (Communication Hub > Channel providers).');

  // ---- optional real sends ----
  const pick = (channel) => {
    const want = opt('company');
    const list = provs.filter((p) => p.channel === channel && p.active && p.provider !== 'simulated' && (!want || nameOf(p.company).toLowerCase() === want.toLowerCase()));
    return list[0];
  };
  const waTo = opt('whatsapp');
  if (waTo) {
    head(`Real WhatsApp to ${waTo}`);
    const p = pick('whatsapp');
    if (!p) { line('✗', 'No company has an active WhatsApp provider to send with.'); failures++; } else {
      const prov = await providers.resolve(p.company, 'whatsapp');
      const to = normalize(waTo);
      try {
        const r = await providers.sendMessage(prov, 'whatsapp', to, `Test message from ${nameOf(p.company)} CRM (live check)`, prov.type === 'meta' ? { waTemplate: { name: opt('template') || 'hello_world', language: opt('language') || 'en_US' } } : {});
        line('✓', `Accepted by ${prov.type} for ${nameOf(p.company)}: id ${r.providerId}. Check the phone; reply to it to test the inbound flow (needs a public PUBLIC_URL).`);
      } catch (e) { line('✗', `${prov.type} refused it: ${e.message}`); failures++; }
    }
  }
  const callTo = opt('call');
  if (callTo) {
    head(`Real IVR test call to ${callTo}`);
    const p = pick('voice');
    if (!p) { line('✗', 'No company has an active voice provider to call with.'); failures++; } else {
      const prov = await providers.resolve(p.company, 'voice');
      try {
        const r = await providers.placeCall(prov, normalize(callTo), { answerUrl: `${config.publicUrl}/api/webhooks/comm/${p.webhookToken}/voice?test=1` });
        line('✓', `Call ${r.status} via ${prov.type} for ${nameOf(p.company)}: id ${r.providerId}. Answer it: you should hear "This is a test call from your CRM".`);
      } catch (e) { line('✗', `${prov.type} could not place it: ${e.message}`); failures++; }
    }
  }

  console.log(failures ? `\n${failures} problem(s) found: WhatsApp / IVR will not work end to end until they are fixed.` : '\nEverything checked is ready.');
  await mongoose.disconnect();
  process.exit(failures ? 1 : 0);
})().catch(async (e) => { console.error(e); await mongoose.disconnect().catch(() => {}); process.exit(1); });
