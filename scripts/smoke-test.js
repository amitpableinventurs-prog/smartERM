// End-to-end smoke test against an in-memory MongoDB. Run: npm test
process.env.NODE_ENV = 'test';
process.env.SCHEDULER_ENABLED = 'false';
process.env.WEBHOOK_SECRET = 'dev-webhook-secret';
// Ad network calls are answered by a fake fetch below; never use real credentials from .env.
process.env.GOOGLE_ADS_DEVELOPER_TOKEN = 'test-dev-token';
process.env.GOOGLE_ADS_CLIENT_ID = 'test-client';
process.env.GOOGLE_ADS_CLIENT_SECRET = 'test-secret';
process.env.GOOGLE_ADS_LOGIN_CUSTOMER_ID = '';
process.env.META_APP_ID = 'test-meta-app';
process.env.META_APP_SECRET = 'test-meta-secret';
process.env.META_LOGIN_CONFIG_ID = '';
process.env.META_WA_PHONE_NUMBER_ID = '';
process.env.META_WA_BUSINESS_ACCOUNT_ID = '';
process.env.META_WA_ACCESS_TOKEN = '';
process.env.META_WA_VERIFY_TOKEN = '';
// Messages stay simulated and the AI uses its built-in rules, so the run is deterministic and sends nothing real.
// Live AI flows are covered by scripts/ai-live-test.js.
process.env.TWILIO_ACCOUNT_SID = '';
process.env.PUBLIC_URL = '';
process.env.SMTP_HOST = '';
process.env.OPENAI_API_KEY = '';
process.env.GEMINI_API_KEY = '';
process.env.GROQ_API_KEY = '';
// Acme's super admins below manage every client from their panel (Clients & Modules).
process.env.PLATFORM_ADMINS = 'ann@acme.test, pat@acme.test';

const assert = require('assert');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

let base, passed = 0;
async function call(method, path, body, token, raw) {
  const res = await fetch(base + path, {
    method,
    headers: { ...(raw ? { 'Content-Type': 'text/csv' } : body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: raw ? body : body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok   ${name}`); }
  catch (e) { console.log(`  FAIL ${name}\n       ${e.message}`); process.exitCode = 1; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Workflows run in the background after the request returns, so poll instead of sleeping a fixed time.
async function waitFor(fn, ms = 8000) {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timed out waiting for background work'); await sleep(100); }
}

(async () => {
  // Windows can take well over the default 10 s to start mongod (antivirus scan), so allow 60 s.
  const mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 60e3 } });
  await mongoose.connect(mongod.getUri());
  const app = require('../src/app');
  const scheduler = require('../src/services/scheduler');
  const server = app.listen(0);
  base = `http://localhost:${server.address().port}`;

  let admin, salesTok, refresh, apiKey, leadId, salesId;

  await test('register company + login', async () => {
    const r = await call('POST', '/api/auth/register', { companyName: 'Acme', name: 'Ann Admin', email: 'ann@acme.test', password: 'password123' });
    assert.equal(r.status, 201);
    admin = r.body.accessToken; refresh = r.body.refreshToken; apiKey = r.body.company.apiKey;
    assert.equal((await call('POST', '/api/auth/login', { email: 'ann@acme.test', password: 'wrong-pass' })).status, 401);
  });

  await test('refresh token rotates and old one is rejected', async () => {
    const r = await call('POST', '/api/auth/refresh', { refreshToken: refresh });
    assert.equal(r.status, 200);
    assert.equal((await call('POST', '/api/auth/refresh', { refreshToken: refresh })).status, 401);
  });

  await test('web panel is served', async () => {
    const r = await fetch(base + '/');
    assert(r.ok && (await r.text()).includes('Smart CRM'));
    assert((await fetch(base + '/app.js')).ok);
  });

  await test('unauthenticated requests are rejected', async () => assert.equal((await call('GET', '/api/leads')).status, 401));

  await test('create sales user and login', async () => {
    const r = await call('POST', '/api/users', { name: 'Sam Sales', email: 'sam@acme.test', password: 'password123', role: 'sales' }, admin);
    assert.equal(r.status, 201);
    salesId = r.body.id;
    salesTok = (await call('POST', '/api/auth/login', { email: 'sam@acme.test', password: 'password123' })).body.accessToken;
    assert(salesTok);
  });

  await test('automation: lead.created workflow assigns, messages, tasks, waits, then resumes', async () => {
    const wf = await call('POST', '/api/workflows', {
      name: 'Welcome', trigger: { event: 'lead.created' },
      steps: [
        { type: 'assign', strategy: 'least_loaded' },
        { type: 'send_whatsapp', body: 'Hi {{person.name}}!' },
        { type: 'create_task', title: 'Call {{person.name}}', dueInDays: 1 },
        { type: 'wait', minutes: 0 },
        { type: 'condition', if: { type: 'no_reply' }, then: [{ type: 'notify', to: 'owner', title: 'No reply from {{person.name}}' }], else: [] },
      ],
    }, admin);
    assert.equal(wf.status, 201, JSON.stringify(wf.body));
    const lead = await call('POST', '/api/leads', { name: 'Lola Lead', email: 'lola@x.test', phone: '+15550001', source: 'website', budget: 8000 }, admin);
    assert.equal(lead.status, 201);
    leadId = lead.body._id;
    assert(lead.body.score > 0, 'lead should be scored');
    let runs = await waitFor(async () => { const r = (await call('GET', `/api/workflows/${wf.body._id}/runs`, null, admin)).body; return r[0]?.status === 'waiting' && r; });
    assert.equal(runs[0].status, 'waiting', JSON.stringify(runs[0]));
    await scheduler.tick();
    runs = (await call('GET', `/api/workflows/${wf.body._id}/runs`, null, admin)).body;
    assert.equal(runs[0].status, 'completed', JSON.stringify(runs[0]));
    assert(runs[0].log.some((l) => l.step === 'condition' && l.detail === 'then'));
    const l = (await call('GET', `/api/leads/${leadId}`, null, admin)).body;
    assert.equal(l.assignedTo._id, salesId);
    const tl = (await call('GET', `/api/leads/${leadId}/timeline`, null, admin)).body;
    assert(tl.some((t) => t.type === 'whatsapp.outbound') && tl.some((t) => t.kind === 'task'));
    const notes = (await call('GET', '/api/notifications', null, salesTok)).body;
    assert(notes.data.some((n) => n.title.startsWith('No reply from Lola')));
  });

  await test('inbound reply makes no_reply condition false', async () => {
    const r = await call('POST', '/api/workflows', {
      name: 'Reply check', trigger: { event: 'lead.created' },
      steps: [{ type: 'wait', minutes: 0 }, { type: 'condition', if: { type: 'no_reply' }, then: [{ type: 'add_tag', tag: 'silent' }], else: [{ type: 'add_tag', tag: 'engaged' }] }],
    }, admin);
    const lead = (await call('POST', '/api/leads', { name: 'Rita Reply', phone: '+15550002' }, admin)).body;
    await waitFor(async () => (await call('GET', '/api/workflows', null, admin)).body.data.find((w) => w.name === 'Reply check')?.stats.runs >= 1);
    const hook = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-webhook-secret': 'dev-webhook-secret' },
      body: JSON.stringify({ apiKey, from: 'whatsapp:+15550002', body: 'Great, I am interested!' }),
    });
    assert.equal(hook.status, 201);
    await scheduler.tick();
    const got = (await call('GET', `/api/leads/${lead._id}`, null, admin)).body;
    assert(got.tags.includes('engaged'), `tags: ${got.tags}`);
    assert.equal(r.status, 201);
  });

  await test('duplicate lead detection', async () => {
    const r = await call('POST', '/api/leads', { name: 'Lola Again', email: 'LOLA@x.test' }, admin);
    assert.equal(r.status, 409);
    assert.equal((await call('POST', '/api/leads?force=true', { name: 'Lola Again', email: 'lola@x.test' }, admin)).status, 201);
    assert.equal((await call('GET', '/api/leads/duplicates', null, admin)).body.byEmail.length, 1);
  });

  await test('RBAC: sales cannot delete, only sees own leads, cannot reassign', async () => {
    // let the lead.created workflow finish assigning every lead first
    await waitFor(async () => { const a = (await call('GET', '/api/leads?limit=100', null, admin)).body.data; return a.every((l) => l.assignedTo); });
    assert.equal((await call('DELETE', `/api/leads/${leadId}`, null, salesTok)).status, 403);
    const mine = (await call('GET', '/api/leads', null, salesTok)).body;
    const me = (await call('GET', '/api/auth/me', null, admin)).body;
    const first = mine.data[0]._id;
    assert.equal((await call('POST', `/api/leads/${first}/assign`, { userId: me.id }, admin)).status, 200);
    const all = (await call('GET', '/api/leads', null, admin)).body;
    const mine2 = (await call('GET', '/api/leads', null, salesTok)).body;
    assert.equal(mine2.total, mine.total - 1);
    assert(mine2.total < all.total, 'sales should see only assigned leads');
    assert(mine2.data.every((x) => x.assignedTo._id === salesId));
    assert.equal((await call('POST', `/api/leads/${leadId}/assign`, { userId: salesId }, salesTok)).status, 403);
    assert.equal((await call('GET', '/api/audit-logs', null, salesTok)).status, 403);
    // The audit log is for super admins and admins only, not managers.
    await call('POST', '/api/users', { name: 'Mia Manager', email: 'mia@acme.test', password: 'password123', role: 'manager' }, admin);
    const mia = (await call('POST', '/api/auth/login', { email: 'mia@acme.test', password: 'password123' })).body.accessToken;
    assert.equal((await call('GET', '/api/audit-logs', null, mia)).status, 403);
    assert.equal((await call('GET', '/api/audit-logs', null, admin)).status, 200);
  });

  await test('status change, convert, deal pipeline, win, payment', async () => {
    assert.equal((await call('PATCH', `/api/leads/${leadId}`, { status: 'qualified' }, salesTok)).status, 200);
    const conv = await call('POST', `/api/leads/${leadId}/convert`, {}, admin);
    assert.equal(conv.status, 201);
    const deal = await call('POST', '/api/deals', { title: 'Big deal', value: 5000, customer: conv.body.customer._id, lead: leadId }, admin);
    assert.equal(deal.status, 201);
    assert.equal(deal.body.stage, 'new');
    const pipelines = (await call('GET', '/api/pipelines', null, admin)).body.data;
    const board = await call('GET', `/api/deals/board/${pipelines[0]._id}`, null, admin);
    assert.equal(board.body[0].count, 1);
    assert.equal((await call('POST', `/api/deals/${deal.body._id}/payments`, { amount: 1000 }, admin)).status, 201);
    assert.equal((await call('POST', `/api/deals/${deal.body._id}/win`, {}, admin)).status, 200);
    assert.equal((await call('POST', `/api/deals/${deal.body._id}/win`, {}, admin)).status, 409);
  });

  await test('tasks: recurring completion spawns next', async () => {
    const t = await call('POST', '/api/tasks', { title: 'Weekly sync', dueAt: new Date().toISOString(), recurrence: 'weekly' }, admin);
    const done = await call('POST', `/api/tasks/${t.body._id}/complete`, {}, admin);
    assert.equal(done.status, 200);
    assert(done.body.nextTask);
  });

  await test('csv import skips duplicates; export neutralises formulas', async () => {
    // Formula probe goes in a free-text column: "=EVIL()" is no longer accepted as a person's name.
    const csv = 'name,email,phone,source,organization\nIvan Import,ivan@x.test,,import,\nLola Dup,lola@x.test,,import,\nEve Evil,evil@x.test,,import,=EVIL()\n';
    const r = await call('POST', '/api/data/import/leads', csv, admin, true);
    assert.equal(r.status, 201, JSON.stringify(r.body));
    assert.equal(r.body.imported, 2);
    assert.equal(r.body.skipped, 1);
    const exp = await call('GET', '/api/data/export/leads', null, admin);
    assert(exp.body.includes("'=EVIL()"));
  });

  await test('validation: bad names, emails, phones, numbers and missing due dates are refused with readable messages', async () => {
    const bad = await call('POST', '/api/leads', { name: '12345', email: 'wrong.com', phone: 'abc12' }, admin);
    assert.equal(bad.status, 400);
    assert(/Name cannot contain numbers/.test(bad.body.error) && /valid email/.test(bad.body.error) && /valid phone/.test(bad.body.error), bad.body.error);
    assert.deepEqual(bad.body.details.fields.map((f) => f.path), ['name', 'email', 'phone']);
    assert.equal((await call('POST', '/api/leads', { name: 'Neha Negative', budget: -50 }, admin)).status, 400);
    const nan = await call('POST', '/api/leads', { name: 'Nina Nan', score: 'abc' }, admin);
    assert.equal(nan.status, 400);
    assert(!/Cast to/.test(nan.body.error), nan.body.error);
    assert.equal((await call('POST', '/api/customers', { name: '98765432', email: 'galatemail.com' }, admin)).status, 400);
    const t = await call('POST', '/api/tasks', { title: 'asxsacxsca' }, admin);
    assert.equal(t.status, 400);
    assert(/Due date is required/.test(t.body.error), t.body.error);
    assert.equal((await call('POST', '/api/templates', { name: '123', channel: 'sms', body: '456' }, admin)).status, 400);
    assert.equal((await call('POST', '/api/pipelines', { name: 'Flow', stages: ['New', 'new'] }, admin)).status, 400);
    assert.equal((await call('POST', '/api/hub/broadcasts', { name: 'Empty', channel: 'whatsapp' }, admin)).status, 400);
    assert.equal((await call('POST', '/api/hr/employees', { name: 'Ravi Kumar', joinDate: '2026-01-01', bank: { ifsc: 'X1' } }, admin)).status, 400);
    // Editing one field does not re-check the others; changing a field to a bad value is refused.
    const ok = (await call('POST', '/api/leads?force=true', { name: 'Vera Valid', email: 'vera@x.test' }, admin)).body;
    assert.equal((await call('PATCH', `/api/leads/${ok._id}`, { status: 'contacted' }, admin)).status, 200);
    assert.equal((await call('PATCH', `/api/leads/${ok._id}`, { email: 'nope' }, admin)).status, 400);
    await call('DELETE', `/api/leads/${ok._id}`, null, admin);
  });

  await test('web form webhook creates a lead once', async () => {
    const post = () => fetch(`${base}/api/webhooks/form/${apiKey}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Web Wendy', email: 'wendy@x.test' }) });
    assert.equal((await post()).status, 201);
    assert.equal((await post()).status, 200);
    assert.equal((await fetch(`${base}/api/webhooks/form/bad`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
  });

  await test('JustDial lead push: GET and POST, RECEIVED reply, dedupe by leadid and phone', async () => {
    const q = new URLSearchParams({ leadid: 'JD-1001', leadtype: 'company', prefix: 'Mr', name: 'Ravi Kumar', mobile: '9876500011', email: 'Ravi@jd.test', category: 'Interior Designers', city: 'Pune', area: 'Baner', date: '2026-10-23', time: '10:15' });
    let r = await fetch(`${base}/api/webhooks/justdial/${apiKey}?${q}`);
    assert.equal(r.status, 200);
    assert.equal(await r.text(), 'RECEIVED');
    const leads = (await call('GET', '/api/leads?q=Ravi Kumar', null, admin)).body.data;
    assert.equal(leads.length, 1);
    const l = leads[0];
    assert.deepEqual([l.name, l.phone, l.email, l.source], ['Mr Ravi Kumar', '+919876500011', 'ravi@jd.test', 'justdial']);
    assert.equal(l.customFields.justdial.category, 'Interior Designers');
    assert(l.tags.includes('justdial'));
    // JustDial retries the same lead: ignored.
    assert.equal(await (await fetch(`${base}/api/webhooks/justdial/${apiKey}?${q}`)).text(), 'RECEIVED');
    // New enquiry from the same number as a form POST: note on the existing lead, no duplicate.
    r = await fetch(`${base}/api/webhooks/justdial/${apiKey}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'leadid=JD-1002&name=Ravi&mobile=09876500011&category=Modular+Kitchen&city=Pune' });
    assert.equal(await r.text(), 'RECEIVED');
    const again = (await call('GET', '/api/leads?q=Ravi', null, admin)).body.data;
    assert.equal(again.length, 1);
    assert(again[0].notes.some((n) => n.text.includes('Modular Kitchen')));
    assert.equal((await call('POST', `/api/webhooks/justdial/${apiKey}`, { leadid: 'x', name: 'No phone' })).status, 400);
    assert.equal((await fetch(`${base}/api/webhooks/justdial/wrong-key?mobile=9876500012`)).status, 401);
  });

  await test('campaign: drip enrolls audience and sends step 1', async () => {
    const c = await call('POST', '/api/campaigns', {
      name: 'Nurture', channel: 'email', audience: { model: 'Lead', filter: { source: 'import' } },
      steps: [{ delayDays: 0, subject: 'Hi {{person.name}}', body: 'Hello' }, { delayDays: 3, subject: 'Still there?', body: 'Ping' }],
    }, admin);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    const l = await call('POST', `/api/campaigns/${c.body._id}/launch`, {}, admin);
    assert.equal(l.status, 200, JSON.stringify(l.body));
    assert.equal(l.body.stats.enrolled, 2); // Ivan + Eve
    const a = (await call('GET', `/api/campaigns/${c.body._id}/analytics`, null, admin)).body;
    assert.equal(a.sent + a.failed, 2);
  });

  await test('validation: users, company, notes, links, payments, messages, campaigns, hub and web forms refuse bad input', async () => {
    const refused = async (method, path, body, re, tok = admin) => {
      const r = await call(method, path, body, tok);
      assert.equal(r.status, 400, `${method} ${path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
      if (re) assert(re.test(r.body.error), r.body.error);
    };
    const lead = (await call('POST', '/api/leads?force=true', { name: 'Val Lead', email: 'val@x.test', phone: '+919800000011' }, admin)).body;
    const cust = (await call('POST', '/api/customers', { name: 'Val Cust', email: 'valc@x.test' }, admin)).body;
    const deal = (await call('POST', '/api/deals', { title: 'Val deal', value: 100 }, admin)).body;

    // Sign-up, team members and Company Settings use the same name/email rules as leads.
    await refused('POST', '/api/auth/register', { companyName: '!!!', name: 'Nora Name', email: 'nora@acme.test', password: 'password123' }, /Company name must contain letters/);
    await refused('POST', '/api/auth/register', { companyName: 'Nora Co', name: '12345', email: 'nora@acme.test', password: 'password123' }, /Name cannot contain numbers/);
    await refused('POST', '/api/users', { name: '<b>Bob</b>', email: 'bob@acme.test', password: 'password123', role: 'sales' }, /Name can only contain letters/);
    await refused('PATCH', `/api/users/${salesId}`, { name: '99999' }, /Name cannot contain numbers/);
    await refused('PATCH', `/api/users/${salesId}`, { branch: 'x'.repeat(61) }, /Branch is too long/);
    await refused('PATCH', '/api/company', { name: '12345' }, /Company name must contain letters/);
    await refused('PATCH', '/api/company', { settings: { adApprovalLimit: -1 } }, /Ad approval limit/);
    // Only the ad approval limit is set here; the HR settings are left alone.
    assert.equal((await call('PATCH', '/api/hr/settings', { graceMinutes: 15 }, admin)).status, 200);
    assert.equal((await call('PATCH', '/api/company', { settings: { adApprovalLimit: 8000, hr: { graceMinutes: 'abc' } } }, admin)).status, 200);
    assert.equal((await call('GET', '/api/hr/settings', null, admin)).body.graceMinutes, 15);
    assert.equal((await call('GET', '/api/company', null, admin)).body.settings.adApprovalLimit, 8000);

    // Notes, attachments and documents.
    await refused('POST', `/api/leads/${lead._id}/notes`, { text: '   ' }, /Note is required/);
    await refused('POST', `/api/leads/${lead._id}/notes`, { text: 'x'.repeat(5001) }, /Note is too long/);
    assert.equal((await call('POST', `/api/leads/${lead._id}/notes`, { text: '  Called, will revert  ' }, admin)).body.text, 'Called, will revert');
    await refused('POST', `/api/leads/${lead._id}/attachments`, { name: 'Quote', url: 'javascript:alert(1)' }, /full web address/);
    await refused('POST', `/api/customers/${cust._id}/documents`, { name: 'KYC', url: 'hello' }, /full web address/);
    assert.equal((await call('POST', `/api/customers/${cust._id}/documents`, { name: 'KYC', url: 'https://files.example.com/kyc.pdf' }, admin)).status, 201);
    await refused('PATCH', `/api/leads/${lead._id}`, { customFields: { blob: 'x'.repeat(20000) } }, /Custom fields is too large/);
    await refused('PATCH', `/api/leads/${lead._id}`, { status: 'lost', lostReason: 'x'.repeat(501) }, /Lost reason is too long/);

    // Deal payments and close reasons.
    await refused('POST', `/api/deals/${deal._id}/payments`, { amount: 0 }, /Amount must be more than 0/);
    await refused('POST', `/api/deals/${deal._id}/payments`, { amount: 1e20 }, /Amount must be at most/);
    await refused('POST', `/api/deals/${deal._id}/payments`, { amount: 10, method: 'x'.repeat(41) }, /Payment method is too long/);
    await refused('POST', `/api/deals/${deal._id}/lose`, { reason: 'x'.repeat(501) }, /Reason is too long/);
    assert.equal((await call('POST', `/api/deals/${deal._id}/payments`, { amount: 250, method: 'UPI' }, admin)).status, 201);

    // Messages and logged calls/notes.
    await refused('POST', '/api/communications/send', { channel: 'sms', kind: 'Lead', id: lead._id, body: '   ' }, /Write a message or choose a template/);
    await refused('POST', '/api/communications/send', { channel: 'sms', kind: 'Lead', id: lead._id, body: 'x'.repeat(4097) }, /Message is too long/);
    await refused('POST', '/api/communications/send', { channel: 'email', kind: 'Lead', id: lead._id, body: 'Hello' }, /Subject is required/);
    await refused('POST', '/api/communications', { channel: 'note', body: '  ' }, /Write the note/);
    await refused('POST', '/api/communications', { channel: 'call', body: 'x'.repeat(10001) }, /too long/);

    // Drip campaign steps.
    await refused('POST', '/api/campaigns', { name: 'Drip', channel: 'sms', steps: 'hello' }, /Steps must be a list/);
    await refused('POST', '/api/campaigns', { name: 'Drip', channel: 'sms', steps: [{ delayDays: -3, body: '' }] }, /delay days must be a whole number.*write the message/);
    await refused('POST', '/api/campaigns', { name: 'Drip', channel: 'email', steps: [{ body: 'Hello' }] }, /enter a subject/);

    // Hub, ads and HR.
    await refused('POST', '/api/hub/conversations', { channel: 'sms', phone: '12345678901234567890', body: 'Hi' }, /valid phone number/);
    await refused('POST', '/api/hub/conversations', { channel: 'sms', phone: '+919800000011', body: '   ' }, /Write a message/);
    await refused('PUT', '/api/hub/bot', { knowledge: [{ q: ' ', a: 'Yes' }] }, /needs a question/);
    await refused('POST', '/api/ads/ai/copy', { product: 'Kitchens', landingUrl: 'javascript:alert(1)' }, /Landing page URL/);
    // zod's messages are rewritten in the panels' words.
    await refused('POST', '/api/hr/attendance/mark', { employee: '0'.repeat(24), date: '2026-13-45', status: 'present' }, /^Date must be a valid date$/);

    // Public web form: the same checks as a lead typed into the panel.
    for (const [body, re] of [
      [{ name: 'Web Visitor', email: 'not-an-email' }, /valid email/], [{ name: 'Web Visitor', phone: '123' }, /valid phone/],
      [{ name: '777777', email: 'v777@x.test' }, /Name cannot contain numbers/], [{ name: 'Web Visitor' }, /Email or phone is required/],
    ]) await refused('POST', `/api/webhooks/form/${apiKey}`, body, re, null);
    // JustDial: a malformed email is dropped, the enquiry is still taken.
    const jd = await fetch(`${base}/api/webhooks/justdial/${apiKey}?${new URLSearchParams({ leadid: 'JD-VAL', name: 'Jai Dev', mobile: '9876500099', email: 'nope' })}`);
    assert.equal(await jd.text(), 'RECEIVED');
    const jdLead = (await call('GET', '/api/leads?q=Jai Dev', null, admin)).body.data[0];
    assert(jdLead && jdLead.phone === '+919876500099' && !jdLead.email, JSON.stringify(jdLead));
  });

  await test('AI: next best action, nl search, forecast, sentiment', async () => {
    const nba = await call('GET', `/api/ai/next-best-action/${leadId}`, null, admin);
    assert.equal(nba.status, 200);
    assert(nba.body.action);
    const s = await call('POST', '/api/ai/search', { query: 'import', model: 'Lead' }, admin);
    assert(s.body.results.length >= 2);
    assert.equal((await call('GET', '/api/ai/forecast', null, admin)).status, 200);
    assert.equal((await call('POST', '/api/ai/sentiment', { text: 'terrible, I want a refund' }, admin)).body.sentiment, 'negative');
  });

  await test('dashboard & reports', async () => {
    const d = (await call('GET', '/api/reports/dashboard', null, admin)).body;
    assert(d.totalLeads >= 4 && d.wonDeals === 1 && d.salesRevenue === 5000, JSON.stringify(d));
    for (const p of ['leads-by-source', 'funnel', 'revenue', 'conversion', 'team', 'campaigns', 'automation']) {
      assert.equal((await call('GET', `/api/reports/${p}`, null, admin)).status, 200, p);
    }
  });

  await test('ads: approval flow, metrics, auto-pause, attribution, creatives, insights, RBAC', async () => {
    const mk = await call('POST', '/api/users', { name: 'Ada Ads', email: 'ads@acme.test', password: 'password123', role: 'ads_manager' }, admin);
    assert.equal(mk.status, 201, JSON.stringify(mk.body));
    const adsTok = (await call('POST', '/api/auth/login', { email: 'ads@acme.test', password: 'password123' })).body.accessToken;

    const acc = (await call('POST', '/api/ads/accounts', { platform: 'google', name: 'Google Ads', monthlyBudget: 100000 }, adsTok)).body;
    assert(acc._id);
    const big = (await call('POST', '/api/ads/campaigns', { account: acc._id, name: 'Big Spend', dailyBudget: 20000, totalBudget: 1000 }, adsTok)).body;
    assert.equal(big.status, 'draft');
    assert(big.utm.campaign, 'utm code generated');
    const launched = await call('POST', `/api/ads/campaigns/${big._id}/launch`, {}, adsTok);
    assert.equal(launched.body.status, 'pending_approval');
    assert.equal((await call('POST', `/api/ads/campaigns/${big._id}/approve`, {}, adsTok)).status, 403);
    assert.equal((await call('POST', `/api/ads/campaigns/${big._id}/approve`, {}, admin)).body.status, 'active');

    const camp = (await call('POST', '/api/ads/campaigns', { account: acc._id, name: 'Summer Sale', dailyBudget: 1000, objective: 'leads' }, adsTok)).body;
    assert.equal((await call('POST', `/api/ads/campaigns/${camp._id}/launch`, {}, adsTok)).body.status, 'active');

    const today = new Date().toISOString().slice(0, 10);
    const row = { campaign: camp._id, date: today, impressions: 1000, clicks: 50, spend: 400, leads: 5, revenue: 2000 };
    assert.equal((await call('POST', '/api/ads/metrics', row, adsTok)).status, 201);
    assert.equal((await call('POST', '/api/ads/metrics', { ...row, spend: 450 }, adsTok)).status, 201); // same day = update, not duplicate
    assert.equal((await call('POST', '/api/ads/metrics', { ...row, clicks: 5000 }, adsTok)).status, 400); // clicks > impressions
    let ov = (await call('GET', '/api/ads/overview?days=7', null, adsTok)).body;
    assert.equal(ov.totals.spend, 450);
    assert.equal(ov.totals.ctr, 5);
    assert.equal(ov.totals.cpl, 90);
    assert.equal(ov.totals.roas, 4.44);

    const d1 = new Date(Date.now() - 864e5).toISOString().slice(0, 10);
    const csv = `date,campaign,impressions,clicks,spend,leads,conversions,revenue\n${d1},Summer Sale,2000,40,300,2,1,500\n${d1},Nope,1,1,1,0,0,0\n`;
    const imp = await call('POST', '/api/ads/metrics/import', csv, adsTok, true);
    assert.equal(imp.status, 201, JSON.stringify(imp.body));
    assert.equal(imp.body.saved, 1);
    assert.equal(imp.body.failed, 1);

    // lifetime budget (1000) exceeded -> auto-pause
    await call('POST', '/api/ads/metrics', { campaign: big._id, date: today, impressions: 10, clicks: 1, spend: 1200 }, adsTok);
    const bigNow = (await call('GET', `/api/ads/campaigns/${big._id}`, null, adsTok)).body;
    assert.equal(bigNow.status, 'paused');

    // attribution via tracked form post
    const post = await fetch(`${base}/api/webhooks/form/${apiKey}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Ad Aarti', email: 'aarti@x.test', utm_campaign: camp.utm.campaign }) });
    assert.equal(post.status, 201);
    const attr = (await call('GET', '/api/ads/attribution', null, adsTok)).body;
    const mine = attr.find((a) => a.id === camp._id);
    assert.equal(mine.crmLeads, 1);
    assert((await call('GET', `/api/leads?adCampaign=${camp._id}`, null, adsTok)).body.total === 1);

    const utm = (await call('GET', `/api/ads/campaigns/${camp._id}/utm?url=https://acme.test/lp`, null, adsTok)).body;
    assert(utm.url.includes('utm_campaign=' + camp.utm.campaign));
    assert.equal((await call('GET', `/api/ads/campaigns/${camp._id}/utm?url=javascript:alert(1)`, null, adsTok)).status, 400);

    // A/B creatives
    const a = (await call('POST', '/api/ads/creatives', { campaign: camp._id, name: 'Img A', variant: 'A', headline: 'Save 20%' }, adsTok)).body;
    const b = (await call('POST', '/api/ads/creatives', { campaign: camp._id, name: 'Vid B', variant: 'B', type: 'video' }, adsTok)).body;
    const d2 = new Date(Date.now() - 2 * 864e5).toISOString().slice(0, 10);
    await call('POST', '/api/ads/metrics', { campaign: camp._id, creative: a._id, date: d2, impressions: 1000, clicks: 20, spend: 100 }, adsTok);
    await call('POST', '/api/ads/metrics', { campaign: camp._id, creative: b._id, date: d2, impressions: 1000, clicks: 60, spend: 100 }, adsTok);
    const cmp = (await call('GET', `/api/ads/creatives/compare/${camp._id}`, null, adsTok)).body;
    assert.equal(cmp.winner.variant, 'B');

    const ins = await call('GET', '/api/ads/insights', null, adsTok);
    assert.equal(ins.status, 200);
    assert(Array.isArray(ins.body.insights));
    const perf = await call('GET', `/api/ads/campaigns/${camp._id}/performance?days=7`, null, adsTok);
    assert.equal(perf.status, 200);
    assert.equal(perf.body.crmLeads, 1);

    // permissions
    assert.equal((await call('GET', '/api/ads/overview', null, salesTok)).status, 403);
    assert.equal((await call('POST', '/api/users', { name: 'X Y', email: 'x@y.test', password: 'password123', role: 'sales' }, adsTok)).status, 403);
    assert.equal((await call('POST', '/api/leads', { name: 'Nope' }, adsTok)).status, 403);
    assert.equal((await call('GET', '/api/leads', null, adsTok)).status, 200);
    const cl = await call('POST', `/api/ads/campaigns/${camp._id}/clone`, {}, adsTok);
    assert.equal(cl.status, 201);
    assert.notEqual(cl.body.utm.campaign, camp.utm.campaign);
  });

  await test('ads API sync: Google + Meta pull campaigns and metrics, push pause/budget, auto-pause, secrets masked', async () => {
    const realFetch = global.fetch;
    const today = new Date().toISOString().slice(0, 10);
    const sent = [];
    let gStatus = 'ENABLED';
    const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    global.fetch = async (url, opt = {}) => {
      const u = String(url);
      if (u.startsWith('https://oauth2.googleapis.com/token')) return reply({ access_token: 'ya29.test', expires_in: 3600 });
      if (u.startsWith('https://googleads.googleapis.com/')) {
        sent.push({ u, h: opt.headers, b: opt.body && JSON.parse(opt.body) });
        if (u.endsWith('/googleAds:searchStream')) {
          const q = JSON.parse(opt.body).query;
          if (q.includes('FROM customer')) return reply([{ results: [{ customer: { id: '1234567890' } }] }]);
          if (q.includes('segments.date')) return reply([{ results: [{ campaign: { id: '111' }, segments: { date: today }, metrics: { impressions: '2000', clicks: '80', costMicros: '1500000000', conversions: 3.4, conversionsValue: 9000 } }] }]);
          return reply([{ results: [
            { campaign: { id: '111', name: 'G Search', status: gStatus, campaignBudget: 'customers/1234567890/campaignBudgets/9' }, campaignBudget: { amountMicros: '2500000000' } },
            { campaign: { id: '222', name: 'Old removed', status: 'REMOVED', campaignBudget: 'customers/1234567890/campaignBudgets/8' }, campaignBudget: { amountMicros: '1000000' } },
          ] }]);
        }
        return reply({ results: [{}] }); // mutate
      }
      if (u.startsWith('https://graph.facebook.com/')) {
        sent.push({ u, h: opt.headers, b: opt.body && String(opt.body), m: opt.method });
        if (u.includes('/act_555?')) return reply({ name: 'Meta acc', currency: 'INR' });
        if (u.includes('/act_555/campaigns')) return reply({ data: [{ id: '777', name: 'FB Leads', status: 'ACTIVE', daily_budget: '200000', objective: 'OUTCOME_LEADS' }] });
        if (u.includes('/act_555/ads?')) return reply({ data: [{ id: '888', campaign_id: '777' }, { id: '889', campaign_id: '999-not-ours' }] });
        if (u.includes('/888/leads?')) return reply({ data: [{ id: 'L1', created_time: new Date().toISOString(), campaign_id: '777', form_id: 'F1', field_data: [
          { name: 'full_name', values: ['Meta Mona'] }, { name: 'phone_number', values: ['+919876512345'] }, { name: 'email', values: ['Mona@X.test'] }, { name: 'which_service?', values: ['Modular kitchen'] }] }] });
        if (u.includes('/act_555/insights')) return reply({ data: [{ campaign_id: '777', date_start: today, impressions: '5000', clicks: '100', spend: '3000.50', actions: [{ action_type: 'lead', value: '0' }, { action_type: 'onsite_conversion.lead_grouped', value: '0' }] }] });
        if ((opt.method || 'GET') === 'POST') return reply({ success: true });
        return reply({ error: { message: 'unexpected ' + u } }, 400);
      }
      return realFetch(url, opt);
    };
    try {
      const g = (await call('POST', '/api/ads/accounts', { platform: 'google', name: 'G API', accountId: '123-456-7890', currency: 'INR', credentials: 'x', connected: true }, admin)).body;
      assert.equal(g.connected, false, 'cannot fake a connection through plain CRUD');
      assert.equal((await call('POST', `/api/ads/accounts/${g._id}/sync`, {}, admin)).status, 400, 'not connected yet');
      assert.equal((await call('PUT', `/api/ads/accounts/${g._id}/connection`, { config: {} }, admin)).status, 400, 'refresh token required');
      let con = (await call('PUT', `/api/ads/accounts/${g._id}/connection`, { config: { refreshToken: '1//refresh-secret-token' }, autoSync: true }, admin)).body;
      assert.equal(con.connected, true);
      assert(!con.lastSyncError, con.lastSyncError);
      assert.equal(con.config.refreshToken, '••••oken', 'secret masked');
      assert(!JSON.stringify((await call('GET', '/api/ads/accounts?limit=100', null, admin)).body).includes('refresh-secret'));
      assert.equal(sent.at(-1).h['developer-token'], 'test-dev-token', 'server default developer token used');
      assert(sent.at(-1).u.includes('/customers/1234567890/'), 'dashes stripped from customer ID');
      // Saving again with the masked value keeps the stored token.
      con = (await call('PUT', `/api/ads/accounts/${g._id}/connection`, { config: { refreshToken: '••••oken', loginCustomerId: '999-000-1111' } }, admin)).body;
      assert.equal(con.config.loginCustomerId, '999-000-1111');

      let s = (await call('POST', `/api/ads/accounts/${g._id}/sync`, { days: 7 }, admin)).body;
      assert.deepEqual([s.campaignsCreated, s.metricRows], [1, 1], JSON.stringify(s));
      assert.equal(sent.at(-1).h['login-customer-id'], '9990001111');
      const gc = (await call('GET', `/api/ads/campaigns?account=${g._id}`, null, admin)).body.data;
      assert.equal(gc.length, 1, 'removed campaigns are not imported');
      assert.deepEqual([gc[0].name, gc[0].status, gc[0].dailyBudget, gc[0].externalId], ['G Search', 'active', 2500, '111']);
      const perf = (await call('GET', `/api/ads/campaigns/${gc[0]._id}/performance?days=7`, null, admin)).body;
      assert.deepEqual([perf.totals.spend, perf.totals.impressions, perf.totals.leads], [1500, 2000, 3], 'cost micros -> currency, conversions -> leads');
      s = (await call('POST', `/api/ads/accounts/${g._id}/sync`, { days: 7 }, admin)).body;
      assert.deepEqual([s.campaignsCreated, s.campaignsUpdated], [0, 1], 'second sync updates, no duplicates');

      // CRM actions go to Google first.
      sent.length = 0;
      assert.equal((await call('POST', `/api/ads/campaigns/${gc[0]._id}/pause`, {}, admin)).body.status, 'paused');
      assert(sent[0].u.endsWith('/campaigns:mutate') && sent[0].b.operations[0].update.status === 'PAUSED');
      assert.equal((await call('PATCH', `/api/ads/campaigns/${gc[0]._id}`, { dailyBudget: 3000 }, admin)).status, 200);
      assert.equal(sent.at(-1).b.operations[0].update.amountMicros, '3000000000');
      assert.equal(sent.at(-1).b.operations[0].update.resourceName, 'customers/1234567890/campaignBudgets/9');
      gStatus = 'PAUSED';

      // A refused change is not applied in the CRM.
      const failing = global.fetch;
      global.fetch = async (url, opt) => (String(url).endsWith('/campaigns:mutate') ? reply({ error: { message: 'bad', details: [{ errors: [{ message: 'Campaign is not editable' }] }] } }, 400) : failing(url, opt));
      const refused = await call('POST', `/api/ads/campaigns/${gc[0]._id}/resume`, {}, admin);
      global.fetch = failing;
      assert.equal(refused.status, 424);
      assert(refused.body.error.includes('Campaign is not editable'), refused.body.error);
      assert.equal((await call('GET', `/api/ads/campaigns/${gc[0]._id}`, null, admin)).body.status, 'paused');

      // Meta: no leads after real spend -> auto-pause pushes PAUSED to Meta.
      const m = (await call('POST', '/api/ads/accounts', { platform: 'meta', name: 'Meta API', accountId: 'act_555', currency: 'INR' }, admin)).body;
      con = (await call('PUT', `/api/ads/accounts/${m._id}/connection`, { config: { accessToken: 'EAAtest' }, autoPause: true }, admin)).body;
      assert(con.connected && !con.lastSyncError, con.lastSyncError);
      sent.length = 0;
      s = (await call('POST', `/api/ads/accounts/${m._id}/sync`, {}, admin)).body;
      assert.equal(s.campaignsCreated, 1);
      assert.equal(s.autoPaused, 1, JSON.stringify(s));
      assert.equal(sent[0].h.Authorization, 'Bearer EAAtest', 'token in header, not in the URL');
      assert(!sent.some((x) => x.u.includes('EAAtest')));
      assert(sent.some((x) => x.u.endsWith('/777') && x.m === 'POST' && x.b.includes('status=PAUSED')));
      const mc = (await call('GET', `/api/ads/campaigns?account=${m._id}`, null, admin)).body.data[0];
      assert.deepEqual([mc.status, mc.dailyBudget, mc.objective], ['paused', 2000, 'leads'], 'paise -> rupees');
      // Lead-form leads are imported once, attributed to the campaign, with the form answers.
      assert.equal(s.leadsImported, 1, JSON.stringify(s));
      assert(!sent.some((x) => x.u.includes('/889/leads')), 'only ads of CRM campaigns are read');
      const mona = (await call('GET', '/api/leads?q=Meta Mona', null, admin)).body.data[0];
      assert.deepEqual([mona.source, mona.email, String(mona.adCampaign?._id || mona.adCampaign), mona.customFields.adLeadId, mona.customFields['which_service?']], ['ads', 'mona@x.test', mc._id, 'L1', 'Modular kitchen']);
      assert.equal((await call('POST', `/api/ads/accounts/${m._id}/sync`, {}, admin)).body.leadsImported, 0, 'no duplicate on the next sync');
      assert((await call('GET', `/api/ads/accounts/${m._id}/connection`, null, admin)).body.lastLeadSyncAt);

      // Disconnect keeps data; one-click sign-in needs the server OAuth app + PUBLIC_URL.
      assert.equal((await call('DELETE', `/api/ads/accounts/${m._id}/connection`, null, admin)).body.connected, false);
      const off = await call('GET', `/api/ads/accounts/signin/google?account=${g._id}`, null, admin);
      assert.equal(off.status, 400);
      assert(/PUBLIC_URL/.test(off.body.error), off.body.error);
      assert.equal((await call('GET', '/api/oauth/google-ads/callback?state=bad&code=x')).status, 400);
    } finally { global.fetch = realFetch; }
  });

  await test('ads one-click connect: Facebook and Google sign-in find ad accounts, save them and start syncing', async () => {
    const config = require('../src/config');
    const realFetch = global.fetch;
    const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    const seen = [];
    global.fetch = async (url, opt = {}) => {
      const u = String(url);
      if (u.startsWith('https://graph.facebook.com/')) {
        seen.push(u);
        if (u.includes('/oauth/access_token') && u.includes('code=fb-code')) return reply({ access_token: 'EAAshort', token_type: 'bearer', expires_in: 5000 });
        if (u.includes('/oauth/access_token') && u.includes('fb_exchange_token=EAAshort')) return reply({ access_token: 'EAAlong', token_type: 'bearer', expires_in: 5184000 });
        if (u.includes('/me/adaccounts')) return reply({ data: [
          { account_id: '9001', name: 'Acme FB Main', currency: 'INR', account_status: 1 },
          { account_id: '9002', name: 'Acme FB Promo', currency: 'USD', account_status: 1 },
          { account_id: '9003', name: 'Closed one', currency: 'INR', account_status: 101 },
        ] });
        if (u.includes('/campaigns') || u.includes('/insights') || u.includes('/ads?') || u.includes('/leads')) return reply({ data: [] });
        return reply({ error: { message: 'unexpected ' + u } }, 400);
      }
      if (u.startsWith('https://oauth2.googleapis.com/token')) {
        const body = String(opt.body);
        if (body.includes('grant_type=authorization_code')) return reply({ access_token: 'ya29.x', refresh_token: '1//google-refresh', expires_in: 3600 });
        return reply({ access_token: 'ya29.y', expires_in: 3600 });
      }
      if (u.startsWith('https://googleads.googleapis.com/')) {
        seen.push(u + ' login=' + (opt.headers || {})['login-customer-id']);
        if (u.endsWith('/customers:listAccessibleCustomers')) return reply({ resourceNames: ['customers/4153881360'] });
        if (u.includes('/customers/4153881360/googleAds:searchStream') && JSON.parse(opt.body).query.includes('customer_client')) {
          return reply([{ results: [
            { customerClient: { id: '4153881360', descriptiveName: 'Agency MCC', manager: true, status: 'ENABLED' } },
            { customerClient: { id: '7778889990', descriptiveName: 'Client Shop', currencyCode: 'INR', manager: false, status: 'ENABLED' } },
            { customerClient: { id: '1112223330', descriptiveName: 'Old client', manager: false, status: 'CANCELED' } },
          ] }]);
        }
        return reply([{ results: [] }]);
      }
      return realFetch(url, opt);
    };
    const prevUrl = config.publicUrl;
    config.publicUrl = 'http://crm.test';
    const follow = async (url) => {
      const st = new URL(url).searchParams.get('state');
      return st;
    };
    try {
      // The demo-style account with a made-up ID is the one the user starts from.
      const demo = (await call('POST', '/api/ads/accounts', { platform: 'meta', name: 'Meta Ads – Demo', accountId: '644-783-2724' }, admin)).body;
      const view = (await call('GET', `/api/ads/accounts/${demo._id}/connection`, null, admin)).body;
      assert.equal(view.serverDefaults.signIn, true);
      assert.equal((await call('GET', `/api/ads/accounts/signin/google?account=${demo._id}`, null, admin)).status, 400, 'platform must match');

      const s1 = (await call('GET', `/api/ads/accounts/signin/meta?account=${demo._id}`, null, admin)).body;
      const fbUrl = new URL(s1.url);
      assert.equal(fbUrl.host, 'www.facebook.com');
      assert.equal(fbUrl.searchParams.get('client_id'), 'test-meta-app');
      assert.equal(fbUrl.searchParams.get('redirect_uri'), 'http://crm.test/api/oauth/meta/callback');
      assert(fbUrl.searchParams.get('scope').includes('ads_management') && fbUrl.searchParams.get('scope').includes('leads_retrieval'));
      const state = await follow(s1.url);
      assert.equal((await fetch(`${base}/api/oauth/google-ads/callback?code=x&state=${state}`)).status, 400, 'a Facebook state cannot finish a Google login');

      const page = await fetch(`${base}/api/oauth/meta/callback?code=fb-code&state=${state}`);
      const html = await page.text();
      assert.equal(page.status, 200, html);
      assert(html.includes('2 ad accounts connected') && html.includes('Acme FB Promo'), html);
      assert(seen.some((x) => x.includes('fb_exchange_token=EAAshort')), 'short token swapped for a 60-day one');
      const metaAccs = (await call('GET', '/api/ads/accounts?platform=meta&limit=100', null, admin)).body.data;
      const main = metaAccs.find((a) => a._id === demo._id);
      assert.equal(main.accountId, 'act_9001', 'demo account took the first real account');
      assert.equal(main.connected, true);
      const promo = metaAccs.find((a) => a.accountId === 'act_9002');
      assert(promo && promo.connected && promo.currency === 'USD');
      assert(!metaAccs.some((a) => a.accountId === 'act_9003'), 'closed accounts are skipped');
      const con = (await call('GET', `/api/ads/accounts/${demo._id}/connection`, null, admin)).body;
      assert.equal(con.config.accessToken, '••••long');
      assert(new Date(con.tokenExpiresAt) > new Date(Date.now() + 50 * 864e5));
      assert(!JSON.stringify(metaAccs).includes('EAAlong'), 'token never sent to the browser');
      // First sync starts by itself.
      await waitFor(async () => (await call('GET', `/api/ads/accounts/${promo._id}/connection`, null, admin)).body.lastSyncAt);
      // Signing in again updates the same records instead of adding duplicates.
      const again = (await call('GET', '/api/ads/accounts/signin/meta', null, admin)).body;
      assert.equal((await fetch(`${base}/api/oauth/meta/callback?code=fb-code&state=${await follow(again.url)}`)).status, 200);
      assert.equal((await call('GET', '/api/ads/accounts?platform=meta&limit=100', null, admin)).body.data.filter((a) => /^act_900/.test(a.accountId)).length, 2);
      await waitFor(async () => (await call('GET', `/api/ads/accounts/${promo._id}/connection`, null, admin)).body.lastSyncAt);

      // Google: client accounts under the manager are found; the manager itself and cancelled ones are not added.
      const gs = (await call('GET', '/api/ads/accounts/signin/google', null, admin)).body;
      assert.equal(new URL(gs.url).searchParams.get('access_type'), 'offline');
      const gpage = await fetch(`${base}/api/oauth/google-ads/callback?code=g-code&state=${await follow(gs.url)}`);
      const ghtml = await gpage.text();
      assert.equal(gpage.status, 200, ghtml);
      assert(ghtml.includes('1 ad account connected: Client Shop'), ghtml);
      const shop = (await call('GET', '/api/ads/accounts?platform=google&limit=100', null, admin)).body.data.find((a) => a.accountId === '777-888-9990');
      assert(shop && shop.connected, 'customer ID filled in automatically');
      assert.equal((await call('GET', `/api/ads/accounts/${shop._id}/connection`, null, admin)).body.config.loginCustomerId, '415-388-1360', 'reached through the manager account');
      await waitFor(async () => (await call('GET', `/api/ads/accounts/${shop._id}/connection`, null, admin)).body.lastSyncAt);
      assert(seen.some((x) => x.includes('/customers/7778889990/') && x.endsWith('login=4153881360')), 'sync goes through the manager');

      // Expiring logins are announced once, a week ahead.
      const M = require('../src/models');
      await M.AdAccount.updateOne({ _id: promo._id }, { tokenExpiresAt: new Date(Date.now() + 3 * 864e5), lastSyncAt: new Date() });
      await M.AdAccount.updateMany({ company: main.company }, { lastSyncAt: new Date(), lastLeadSyncAt: new Date() });
      await require('../src/services/adsync').processDue();
      await require('../src/services/adsync').processDue();
      const n = (await call('GET', '/api/notifications', null, admin)).body.data.filter((x) => x.title === 'Reconnect Acme FB Promo');
      assert.equal(n.length, 1);
    } finally {
      config.publicUrl = prevUrl;
      global.fetch = realFetch;
    }
  });

  await test('ads automation: workflow templates pause high-CPL campaigns, scale winners, react to no leads', async () => {
    const meta = (await call('GET', '/api/workflows/meta', null, admin)).body;
    assert(meta.events.includes('ad.performance_updated') && meta.stepTypes.includes('ad_set_budget'));
    const install = async (name) => {
      const i = meta.templates.findIndex((t) => t.name === name);
      assert(i >= 0, name);
      const wf = (await call('POST', `/api/workflows/from-template/${i}`, null, admin)).body;
      assert.equal((await call('POST', `/api/workflows/${wf._id}/toggle`, null, admin)).body.active, true);
      return wf;
    };
    const highCpl = await install('Ads: pause when cost per lead is too high');
    const winners = await install('Ads: scale winners by 20% (capped)');
    const noLeads = await install('Ads: spending with no leads');

    const acc = (await call('POST', '/api/ads/accounts', { platform: 'other', name: 'Manual acc' }, admin)).body;
    const mk = async (name, dailyBudget) => {
      const c = (await call('POST', '/api/ads/campaigns', { account: acc._id, name, dailyBudget, objective: 'leads' }, admin)).body;
      assert.equal((await call('POST', `/api/ads/campaigns/${c._id}/launch`, {}, admin)).body.status, 'active');
      return c;
    };
    const today = new Date().toISOString().slice(0, 10);
    const pricey = await mk('Pricey', 1000), star = await mk('Star', 2000), dud = await mk('Dud', 1000);

    // CPL 1000 (> 800) on 4 leads -> paused by the workflow, managers notified.
    await call('POST', '/api/ads/metrics', { campaign: pricey._id, date: today, impressions: 9000, clicks: 300, spend: 4000, leads: 4 }, admin);
    assert.equal((await call('GET', `/api/ads/campaigns/${pricey._id}`, null, admin)).body.status, 'paused');
    const runs = (await call('GET', `/api/workflows/${highCpl._id}/runs`, null, admin)).body;
    assert.equal(runs[0].status, 'completed', JSON.stringify(runs[0]));
    assert(runs[0].log.some((l) => l.step === 'ad_pause' && l.ok));
    const notes = (await call('GET', '/api/notifications', null, admin)).body.data;
    assert(notes.some((n) => n.title === 'Paused Pricey' && n.body.includes('1000')), 'payload rendered in the message');

    // ROAS 4x on 2500 spend -> budget +20% (2000 -> 2400).
    await call('POST', '/api/ads/metrics', { campaign: star._id, date: today, impressions: 9000, clicks: 300, spend: 2500, leads: 10, revenue: 10000 }, admin);
    assert.equal((await call('GET', `/api/ads/campaigns/${star._id}`, null, admin)).body.dailyBudget, 2400);
    // ...but never above the template cap of 5000 / the approval limit.
    await call('PATCH', `/api/ads/campaigns/${star._id}`, { dailyBudget: 4800 }, admin);
    const r = (await call('POST', `/api/ads/campaigns/${star._id}/run-automation`, null, admin)).body;
    assert.equal(r.campaign.dailyBudget, 5000, '4800 * 1.2 is capped at the template max');
    assert(r.runs.some((w) => w.log.some((l) => l.includes('4800 -> 5000'))), JSON.stringify(r.runs));
    // A step asking for more than the approval limit fails instead of spending.
    const big = (await call('POST', '/api/workflows', { name: 'too big', active: false, trigger: { event: 'ad.performance_updated' }, steps: [{ type: 'ad_set_budget', value: 9000 }] }, admin)).body;
    const run = (await call('POST', `/api/workflows/${big._id}/test`, { kind: 'AdCampaign', id: star._id }, admin)).body[0];
    assert.equal(run.status, 'failed');
    assert(/approval limit/.test(run.error), run.error);
    assert.equal((await call('GET', `/api/ads/campaigns/${star._id}`, null, admin)).body.dailyBudget, 5000);
    await call('DELETE', `/api/workflows/${big._id}`, null, admin);
    assert.equal(r.stats.roas, 4);

    // Spend with no leads -> ad.no_leads workflow pauses it; the event fires once a day, not on every update.
    await call('POST', '/api/ads/metrics', { campaign: dud._id, date: today, impressions: 9000, clicks: 300, spend: 5000, leads: 0 }, admin);
    assert.equal((await call('GET', `/api/ads/campaigns/${dud._id}`, null, admin)).body.status, 'paused');
    assert.equal((await call('GET', `/api/workflows/${noLeads._id}/runs`, null, admin)).body.length, 1);

    // Manual test run on a campaign uses its real numbers.
    const t = (await call('POST', `/api/workflows/${winners._id}/test`, { kind: 'AdCampaign', id: star._id }, admin)).body;
    assert(Array.isArray(t));
    assert.equal((await call('POST', `/api/workflows/${winners._id}/test`, { kind: 'AdCampaign', id: '0123456789abcdef01234567' }, admin)).status, 404);

    for (const wf of [highCpl, winners, noLeads]) await call('DELETE', `/api/workflows/${wf._id}`, null, admin);
  });

  await test('AI ads (rules engine): suggestions wait for a manager, insights, ad copy, AI follow-up of ad leads', async () => {
    const meta = (await call('GET', '/api/workflows/meta', null, admin)).body;
    assert(['ai_message', 'ai_ad_review'].every((t) => meta.stepTypes.includes(t)));
    const install = async (prefix) => {
      const i = meta.templates.findIndex((t) => t.name.startsWith(prefix));
      assert(i >= 0, prefix);
      const wf = (await call('POST', `/api/workflows/from-template/${i}`, null, admin)).body;
      await call('POST', `/api/workflows/${wf._id}/toggle`, null, admin);
      return wf;
    };
    const review = await install('AI: review ad campaigns');
    const acc = (await call('POST', '/api/ads/accounts', { platform: 'other', name: 'AI acc' }, admin)).body;
    const mk = async (name) => {
      const c = (await call('POST', '/api/ads/campaigns', { account: acc._id, name, dailyBudget: 1000, objective: 'leads' }, admin)).body;
      await call('POST', `/api/ads/campaigns/${c._id}/launch`, {}, admin);
      return c;
    };
    const today = new Date().toISOString().slice(0, 10);
    const pending = async (c) => waitFor(async () => (await call('GET', '/api/ads/recommendations?status=pending', null, admin)).body.data.find((r) => r.campaign?._id === c._id));

    // Spend with no leads: the AI review (rules here) suggests a pause; nothing changes until a manager approves.
    const waste = await mk('AI Waste');
    await call('POST', '/api/ads/metrics', { campaign: waste._id, date: today, impressions: 9000, clicks: 300, spend: 6000, leads: 0 }, admin);
    const rec = await pending(waste);
    assert.deepEqual([rec.action, rec.engine, rec.source], ['pause', 'heuristic', 'workflow']);
    assert.equal((await call('GET', `/api/ads/campaigns/${waste._id}`, null, admin)).body.status, 'active', 'not paused before approval');
    await call('POST', '/api/ads/metrics', { campaign: waste._id, date: new Date(Date.now() - 864e5).toISOString().slice(0, 10), impressions: 10, clicks: 1, spend: 10, leads: 0 }, admin);
    assert.equal((await call('GET', '/api/ads/recommendations?status=pending', null, admin)).body.data.filter((r) => r.campaign?._id === waste._id).length, 1, 'no duplicate while one is pending');
    assert.equal((await call('POST', `/api/ads/recommendations/${rec._id}/approve`, null, salesTok)).status, 403);
    const done = (await call('POST', `/api/ads/recommendations/${rec._id}/approve`, null, admin)).body;
    assert.equal(done.status, 'applied', JSON.stringify(done));
    assert.equal((await call('GET', `/api/ads/campaigns/${waste._id}`, null, admin)).body.status, 'paused');
    assert.equal((await call('POST', `/api/ads/recommendations/${rec._id}/approve`, null, admin)).status, 409);
    assert.equal((await call('POST', '/api/ads/ai/review', { campaignId: waste._id }, admin)).body.results[0].action, 'keep', 'rules never resume a bad campaign');

    // A winner gets a capped budget increase; a rejected suggestion changes nothing.
    const star = await mk('AI Star');
    await call('POST', '/api/ads/metrics', { campaign: star._id, date: today, impressions: 9000, clicks: 300, spend: 2500, leads: 10, revenue: 10000 }, admin);
    const up = await pending(star);
    assert.deepEqual([up.action, up.currentBudget, up.dailyBudget], ['budget', 1000, 1200]);
    assert.equal((await call('POST', `/api/ads/recommendations/${up._id}/reject`, null, admin)).body.status, 'rejected');
    assert.equal((await call('GET', `/api/ads/campaigns/${star._id}`, null, admin)).body.dailyBudget, 1000);

    const ins = (await call('GET', '/api/ads/insights?ai=1', null, admin)).body;
    assert(ins.ai.summary && Array.isArray(ins.ai.priorities) && ins.ai.engine === 'heuristic', JSON.stringify(ins.ai));
    assert.equal((await call('GET', '/api/ads/insights', null, admin)).body.ai, undefined, 'the LLM is only asked on request');

    const copy = (await call('POST', '/api/ads/ai/copy', { product: 'Modular kitchen', offer: 'Free design visit', count: 2 }, admin)).body;
    assert.equal(copy.variants.length, 2);
    const saved = (await call('POST', '/api/ads/ai/copy', { product: 'Modular kitchen', campaignId: star._id, save: true, variants: copy.variants }, admin)).body;
    assert.deepEqual(saved.saved.map((x) => [x.variant, x.headline]), copy.variants.map((v, i) => ['AB'[i], v.headline]), 'the variants shown are the ones saved');
    assert.equal((await call('POST', '/api/ads/ai/copy', { product: 'x', save: true }, admin)).status, 400);

    // New ad lead: AI score + AI-written WhatsApp, then a wait for the no-reply follow-up.
    const follow = await install('AI: follow up new ad leads');
    const lead = (await call('POST', '/api/leads', { name: 'Ad Anil', phone: '+919811000111', source: 'ads', customFields: { service: 'Wardrobe' } }, admin)).body;
    const run = await waitFor(async () => (await call('GET', `/api/workflows/${follow._id}/runs`, null, admin)).body.find((r) => r.status === 'waiting'));
    assert(run.log.some((l) => l.step === 'ai_score' && l.ok) && run.log.some((l) => l.step === 'ai_message' && l.ok && /whatsapp simulated.*heuristic/.test(l.detail)), JSON.stringify(run.log));
    const tl = (await call('GET', `/api/leads/${lead._id}/timeline`, null, admin)).body;
    assert(tl.some((t) => t.type === 'whatsapp.outbound' && t.message.includes('Ad Anil')), JSON.stringify(tl.slice(0, 4)));
    // A step missing what it needs is refused when saving, not left to fail mid-run.
    const bad = await call('POST', '/api/workflows', { name: 'no purpose', trigger: { event: 'lead.created' }, steps: [{ type: 'ai_message' }] }, admin);
    assert.equal(bad.status, 400);
    assert(/describe what the message should do/.test(bad.body.error), bad.body.error);

    for (const wf of [review, follow]) await call('DELETE', `/api/workflows/${wf._id}`, null, admin);
  });

  await test('hr: employees, punching, attendance, leave, payroll, self-service, RBAC', async () => {
    const M = require('../src/models');
    const mk = await call('POST', '/api/users', { name: 'Hema HR', email: 'hr@acme.test', password: 'password123', role: 'hr_manager' }, admin);
    assert.equal(mk.status, 201, JSON.stringify(mk.body));
    const hrTok = (await call('POST', '/api/auth/login', { email: 'hr@acme.test', password: 'password123' })).body.accessToken;

    // every day is a working day and local day == UTC day, so the test does not depend on weekdays or timezone
    assert.equal((await call('PATCH', '/api/hr/settings', { weekOff: [], tzOffsetMinutes: 0 }, hrTok)).status, 200);
    assert.equal((await call('PATCH', '/api/hr/settings', { pfRate: 500 }, hrTok)).status, 400);

    const now = new Date();
    const pm = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    const daysInPrev = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).getUTCDate();
    const dstr = (d) => `${pm}-${String(d).padStart(2, '0')}`;
    const joined = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 3, 1)).toISOString();
    const salary = { basic: 30000, hra: 12000, allowances: 8000 }; // gross 50,000

    const A = (await call('POST', '/api/hr/employees', { name: 'Sam Sales', email: 'sam@acme.test', department: 'Sales', joinDate: joined, salary }, hrTok)).body;
    const B = (await call('POST', '/api/hr/employees', { name: 'Bela Backoffice', department: 'Ops', joinDate: joined, salary, bank: { account: '1234567890', ifsc: 'HDFC0000001' } }, hrTok)).body;
    assert(A.employeeCode && B.employeeCode && A.employeeCode !== B.employeeCode);
    assert(A.user, 'employee is linked to the login with the same email');
    assert.equal((await call('GET', '/api/hr/employees', null, salesTok)).status, 403);

    // self-service punching
    assert.equal((await call('GET', '/api/me/profile', null, admin)).status, 404); // admin has no employee record
    assert.equal((await call('POST', '/api/me/punch-in', {}, salesTok)).status, 201);
    assert.equal((await call('POST', '/api/me/punch-in', {}, salesTok)).status, 409);
    const out = await call('POST', '/api/me/punch-out', {}, salesTok);
    assert.equal(out.status, 200);
    assert.equal(out.body.status, 'half_day'); // seconds worked is far below a full day
    assert.equal((await call('POST', '/api/me/punch-out', {}, salesTok)).status, 409);
    const roster = (await call('GET', '/api/hr/attendance/roster', null, hrTok)).body;
    assert.equal(roster.summary.half_day, 1);
    assert.equal(roster.summary.not_marked, 1);

    // manual entry with times
    const today = now.toISOString().slice(0, 10);
    assert.equal((await call('POST', '/api/hr/attendance/mark', { employee: B._id, date: today, checkIn: `${today}T03:00:00Z`, checkOut: `${today}T12:00:00Z` }, hrTok)).status, 201);
    const rb = (await call('GET', '/api/hr/attendance/roster', null, hrTok)).body.rows.find((r) => r.employee.name === 'Bela Backoffice');
    assert.equal(rb.status, 'present');
    assert.equal(rb.hours, 9);
    assert.equal((await call('POST', '/api/hr/attendance/mark', { employee: B._id, date: today, checkIn: `${today}T12:00:00Z`, checkOut: `${today}T03:00:00Z` }, hrTok)).status, 400);

    // holiday + leave (Sam: 2 paid casual days in the previous month)
    assert.equal((await call('POST', '/api/hr/holidays', { date: dstr(10), name: 'Test Holiday' }, hrTok)).status, 201);
    assert.equal((await call('POST', '/api/hr/holidays', { date: dstr(10), name: 'Dup' }, hrTok)).status, 409);
    const lv = await call('POST', '/api/me/leaves', { type: 'casual', from: dstr(3), to: dstr(4), reason: 'family' }, salesTok);
    assert.equal(lv.status, 201, JSON.stringify(lv.body));
    assert.equal(lv.body.days, 2);
    assert.equal((await call('POST', '/api/me/leaves', { type: 'sick', from: dstr(4), to: dstr(5) }, salesTok)).status, 409); // overlap
    assert.equal((await call('POST', '/api/me/leaves', { type: 'casual', from: dstr(12), to: dstr(28) }, salesTok)).status, 400); // beyond balance
    assert.equal((await call('POST', '/api/me/leaves', { type: 'casual', from: dstr(10), to: dstr(10) }, salesTok)).status, 400); // holiday only
    const bal = (await call('GET', '/api/me/balances', null, salesTok)).body;
    assert.equal(bal.casual.pending, 2);
    assert.equal((await call('POST', `/api/hr/leaves/${lv.body._id}/approve`, {}, hrTok)).body.status, 'approved');
    assert.equal((await call('POST', `/api/hr/leaves/${lv.body._id}/approve`, {}, hrTok)).status, 409);
    assert((await call('GET', '/api/me/attendance?month=' + pm, null, salesTok)).body.summary.paidLeave === 2);
    assert.equal((await call('POST', `/api/me/leaves/${lv.body._id}/cancel`, {}, salesTok)).status, 409); // already started: HR only

    // Bela is present every working day of last month except 4 absent days
    const workingDays = daysInPrev - 1; // minus the holiday
    const absentDays = [2, 5, 6, 7];
    const rows = [];
    for (let d = 1; d <= daysInPrev; d++) if (d !== 10 && !absentDays.includes(d)) rows.push({ company: A.company, employee: B._id, date: new Date(dstr(d)), status: 'present', source: 'manual' });
    await M.Attendance.insertMany(rows);

    // payroll
    assert.equal((await call('POST', '/api/hr/payroll/run', { month: '2999-01' }, hrTok)).status, 400);
    const run = await call('POST', '/api/hr/payroll/run', { month: pm }, hrTok);
    assert.equal(run.status, 201, JSON.stringify(run.body));
    let detail = (await call('GET', `/api/hr/payroll/runs/${run.body._id}`, null, hrTok)).body;
    const sb = detail.payslips.find((s) => s.snapshot.name === 'Bela Backoffice');
    const sa = detail.payslips.find((s) => s.snapshot.name === 'Sam Sales');
    assert.equal(sb.workingDays, workingDays);
    assert.equal(sb.paidDays, workingDays - 4);
    const ratio = (workingDays - 4) / workingDays;
    assert(Math.abs(sb.earned - 50000 * ratio) < 0.02, `earned ${sb.earned}`);
    assert(Math.abs(sb.pf - 30000 * ratio * 0.12) < 0.02);
    assert(Math.abs(sb.netPay - (50000 * ratio - 30000 * ratio * 0.12)) < 0.03);
    assert.equal(sa.paidLeaveDays, 2); // approved leave is paid; Sam has no other attendance last month
    assert.equal(sa.paidDays, 2);
    // re-running a draft replaces it
    const run2 = await call('POST', '/api/hr/payroll/run', { month: pm }, hrTok);
    assert.equal(run2.status, 201);
    detail = (await call('GET', `/api/hr/payroll/runs/${run2.body._id}`, null, hrTok)).body;
    assert.equal(detail.payslips.length, 2);
    // adjustments (bonus) while draft
    const slipB = detail.payslips.find((s) => s.snapshot.name === 'Bela Backoffice');
    const adj = await call('PATCH', `/api/hr/payroll/payslips/${slipB._id}`, { adjustments: [{ label: 'Bonus', amount: 1000 }] }, hrTok);
    assert.equal(adj.status, 200);
    assert(Math.abs(adj.body.netPay - (slipB.baseNet + 1000)) < 0.02);
    // employees cannot see payslips until the run is finalized
    assert.equal((await call('GET', '/api/me/payslips', null, salesTok)).body.length, 0);
    assert.equal((await call('POST', `/api/hr/payroll/runs/${run2.body._id}/paid`, {}, hrTok)).status, 409);
    assert.equal((await call('POST', `/api/hr/payroll/runs/${run2.body._id}/finalize`, {}, hrTok)).body.status, 'finalized');
    assert.equal((await call('PATCH', `/api/hr/payroll/payslips/${slipB._id}`, { adjustments: [] }, hrTok)).status, 409);
    assert.equal((await call('POST', '/api/hr/payroll/run', { month: pm }, hrTok)).status, 409);
    const mine = (await call('GET', '/api/me/payslips', null, salesTok)).body;
    assert.equal(mine.length, 1);
    assert.equal(mine[0].snapshot.name, 'Sam Sales');
    assert.equal((await call('GET', `/api/me/payslips/${slipB._id}`, null, salesTok)).status, 404); // someone else's
    assert.equal((await call('GET', `/api/me/payslips/${mine[0]._id}`, null, salesTok)).status, 200);
    assert.equal((await call('POST', `/api/hr/payroll/runs/${run2.body._id}/paid`, {}, hrTok)).body.status, 'paid');
    const csv = await call('GET', `/api/hr/payroll/runs/${run2.body._id}/export`, null, hrTok);
    assert(typeof csv.body === 'string' && csv.body.includes('Bela Backoffice') && csv.body.includes('1234567890'));

    // views
    const month = (await call('GET', `/api/hr/attendance/monthly?month=${pm}`, null, hrTok)).body;
    assert.equal(month.grid.length, 2);
    const cellsB = month.grid.find((g) => g.employee.name === 'Bela Backoffice');
    assert.equal(cellsB.absent, 4);
    assert.equal(cellsB.cells[9], 'O'); // 10th = holiday
    const ov = (await call('GET', '/api/hr/overview', null, hrTok)).body;
    assert.equal(ov.headcount, 2);
    assert.equal((await call('GET', `/api/hr/employees/${B._id}/summary?month=${pm}`, null, hrTok)).status, 200);

    // permissions
    assert.equal((await call('GET', '/api/ads/overview', null, hrTok)).status, 403);
    assert.equal((await call('POST', '/api/leads', { name: 'No' }, hrTok)).status, 403);
    assert.equal((await call('GET', '/api/hr/overview', null, salesTok)).status, 403);
    assert.equal((await call('DELETE', `/api/hr/employees/${B._id}`, null, hrTok)).status, 409); // has payslips
  });

  // ================= Communication Hub =================
  const hookPath = (url) => new URL(url).pathname;
  const postJson = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const postForm = (path, body) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }).then(async (r) => ({ status: r.status, text: await r.text() }));
  let smsHook, waHook, voiceHook, hubFlow;

  await test('hub: providers default to simulated and secrets are encrypted + masked', async () => {
    const list = (await call('GET', '/api/hub/providers', null, admin)).body;
    assert.deepEqual(list.map((p) => p.provider), ['simulated', 'simulated', 'simulated', 'simulated']);
    const r = await call('PUT', '/api/hub/providers/sms', { provider: 'twilio', from: '+15550000', config: { accountSid: 'AC123', authToken: 'supersecret99' } }, admin);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.config.authToken, '••••et99');
    assert.equal(r.body.config.accountSid, 'AC123');
    // sending the masked value back keeps the stored secret
    assert.equal((await call('PUT', '/api/hub/providers/sms', { provider: 'twilio', from: '+15550000', config: { accountSid: 'AC123', authToken: '••••et99' } }, admin)).status, 200);
    const stored = await mongoose.model('ChannelProvider').findOne({ channel: 'sms' }).select('+credentials');
    assert(!stored.credentials.includes('supersecret'));
    assert.equal(require('../src/services/providers').unseal(stored.credentials).authToken, 'supersecret99');
    assert.equal((await call('PUT', '/api/hub/providers/sms', { provider: 'meta', config: {} }, admin)).status, 400); // Meta is WhatsApp-only
    assert.equal((await call('PUT', '/api/hub/providers/whatsapp', { provider: 'meta', config: { phoneNumberId: '1' } }, admin)).status, 400); // token missing
    smsHook = hookPath((await call('PUT', '/api/hub/providers/sms', { provider: 'simulated' }, admin)).body.webhooks.inbound);
    waHook = hookPath((await call('PUT', '/api/hub/providers/whatsapp', { provider: 'simulated' }, admin)).body.webhooks.inbound);
    voiceHook = hookPath((await call('PUT', '/api/hub/providers/voice', { provider: 'simulated' }, admin)).body.webhooks.inbound);
    assert.equal((await postJson('/api/webhooks/comm/not-a-token/sms', { from: '+15551', body: 'x' })).status, 404);
  });

  await test('hub: SMTP settings are encrypted, masked, and used for test email', async () => {
    const config = { host: 'smtp.example.test', port: '465', user: 'mailer@example.test', pass: 'smtp-secret' };
    const saved = await call('PUT', '/api/hub/providers/email', { provider: 'smtp', from: 'sales@example.test', config }, admin);
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    assert.equal(saved.body.config.pass, '••••cret');
    assert.equal(saved.body.config.user, '••••test');
    assert.equal((await call('PUT', '/api/hub/providers/email', {
      provider: 'smtp', from: 'sales@example.test', config: { ...config, user: '••••test', pass: '••••cret' },
    }, admin)).status, 200);
    assert.equal((await call('PUT', '/api/hub/providers/email', {
      provider: 'smtp', from: 'sales@example.test', config: { ...config, port: '70000' },
    }, admin)).status, 400);
    const stored = await mongoose.model('ChannelProvider').findOne({ channel: 'email' }).select('+credentials');
    assert(!stored.credentials.includes('smtp-secret'));
    assert.equal(require('../src/services/providers').unseal(stored.credentials).pass, 'smtp-secret');

    const nodemailer = require('nodemailer');
    const createTransport = nodemailer.createTransport;
    let delivery;
    nodemailer.createTransport = (options) => ({
      sendMail: async (message) => { delivery = { options, message }; return { messageId: 'smtp-test-id' }; },
    });
    try {
      const sent = await call('POST', '/api/hub/providers/email/test', { to: 'buyer@example.test', body: 'SMTP test' }, admin);
      assert.equal(sent.status, 200, JSON.stringify(sent.body));
      assert.equal(sent.body.provider, 'smtp');
      assert.equal(sent.body.status, 'sent');
      assert.equal(delivery.options.host, config.host);
      assert.equal(delivery.options.port, 465);
      assert.equal(delivery.options.secure, true);
      assert.deepEqual(delivery.options.auth, { user: config.user, pass: config.pass });
      assert.equal(delivery.message.from, 'sales@example.test');
      assert.equal(delivery.message.to, 'buyer@example.test');
      assert.equal((await call('POST', '/api/hub/providers/email/test', { to: 'not-an-email', body: 'test' }, admin)).status, 400);
    } finally {
      nodemailer.createTransport = createTransport;
    }
  });

  await test('hub: bulk SMS maps CSV numbers to CRM leads, skips DND, tracks delivery and replies', async () => {
    // existing lead stored with a different number format must be matched, not duplicated
    const existing = (await call('POST', '/api/leads?force=true', { name: 'Bulk Bina', phone: '98765 43210' }, admin)).body;
    assert.equal((await call('POST', '/api/hub/optouts', { phone: '+91 9000000003' }, admin)).status, 201);
    const b = (await call('POST', '/api/hub/broadcasts', { name: 'Diwali SMS', channel: 'sms', body: 'Hi {{person.name}}, {{vars.offer}} off today!' }, admin)).body;
    const csv = 'Phone,Name,Offer\n+91-98765-43210,Bina B,20%\n9000000002,New Nikhil,15%\n9000000003,Dnd Dev,10%\nnot-a-number,Bad,1%\n9000000002,Dup,1%';
    const up = await call('POST', `/api/hub/broadcasts/${b._id}/recipients/csv`, csv, admin, true);
    assert.equal(up.status, 201, JSON.stringify(up.body));
    assert.deepEqual([up.body.added, up.body.created, up.body.matched, up.body.invalid], [3, 2, 1, 1]);
    const nikhil = (await call('GET', '/api/leads?q=New Nikhil', null, admin)).body.data[0];
    assert(nikhil && nikhil.tags.includes('bulk:Diwali SMS') && nikhil.source === 'bulk', JSON.stringify(nikhil));
    assert.equal((await call('GET', '/api/leads?q=Bina B', null, admin)).body.total, 0); // no duplicate lead

    const launched = await call('POST', `/api/hub/broadcasts/${b._id}/launch`, null, admin);
    assert.equal(launched.status, 200, JSON.stringify(launched.body));
    assert.equal(launched.body.status, 'completed');
    assert.equal(launched.body.stats.sent, 2);
    assert.equal(launched.body.stats.skipped, 1);
    const tl = (await call('GET', `/api/leads/${existing._id}/timeline`, null, admin)).body;
    assert(tl.some((t) => t.type === 'sms.outbound' && t.message === 'Hi Bulk Bina, 20% off today!'), JSON.stringify(tl.slice(0, 3)));

    // delivery receipt + a reply both land on the broadcast
    const sent = (await call('GET', `/api/hub/broadcasts/${b._id}/recipients?status=sent`, null, admin)).body.data;
    const bina = sent.find((r) => r.phone === '+919876543210');
    const smsStatus = smsHook.replace(/\/sms$/, '/status');
    assert.equal((await postJson(smsStatus, { id: bina.providerId, status: 'delivered' })).status, 200);
    const reply = await postJson(smsHook, { from: '9876543210', body: 'YES interested' });
    assert.equal(reply.status, 201);
    assert.equal(reply.body.contact.id, existing._id); // mapped to the existing lead
    const rep = (await call('GET', `/api/hub/broadcasts/${b._id}/report`, null, admin)).body;
    assert.equal(rep.stats.delivered, 1);
    assert.equal(rep.stats.replied, 1);
    assert.equal((await call('POST', `/api/hub/broadcasts/${b._id}/launch`, null, admin)).status, 409);
  });

  await test('hub: AI bot answers from knowledge base, maps intents to CRM, hands off, honours STOP', async () => {
    const put = await call('PUT', '/api/hub/bot', { channels: { whatsapp: true, sms: true }, knowledge: [{ q: 'What is the price of your plans?', a: 'Plans start at Rs 999 per user per month.' }] }, admin);
    assert.equal(put.status, 200, JSON.stringify(put.body));
    const sandbox = (await call('POST', '/api/hub/bot/test', { text: 'kitna price hai?' }, admin)).body;
    assert.equal(sandbox.intent, 'pricing');
    assert(sandbox.reply.includes('999'));

    const send = (body, name) => postJson(waHook, { from: '+919111100001', body, name }).then((r) => r.body);
    let r = await send('Hi, what is the price?', 'Priya Prospect');
    assert.equal(r.intent, 'pricing');
    assert(r.reply.includes('999'), r.reply);
    assert.equal(r.createdLead, true);
    assert.equal(r.handoff, false);
    const leadId = r.contact.id;
    let lead = (await call('GET', `/api/leads/${leadId}`, null, admin)).body;
    assert.equal(lead.name, 'Priya Prospect');
    assert.equal(lead.source, 'whatsapp');
    assert(lead.tags.includes('asked-pricing'));

    r = await send('Yes, I am interested');
    assert.equal(r.intent, 'interested');
    lead = (await call('GET', `/api/leads/${leadId}`, null, admin)).body;
    assert.equal(lead.status, 'qualified');
    assert(lead.tags.includes('hot'));

    r = await send('Please call me tomorrow 11 am');
    assert.equal(r.intent, 'callback');
    const tasks = (await call('GET', '/api/tasks?limit=100', null, admin)).body.data;
    assert(tasks.some((t) => t.title.startsWith('Call back Priya Prospect') && t.title.includes('tomorrow')), tasks.map((t) => t.title).join(' | '));

    r = await send('This is terrible, I want a refund');
    assert.equal(r.intent, 'complaint');
    assert.equal(r.handoff, true);
    const conv = (await call('GET', `/api/hub/conversations/${r.conversation}`, null, admin)).body;
    assert.equal(conv.conversation.mode, 'human');
    assert(conv.conversation.assignedTo, 'assigned to an agent');
    assert(conv.messages.filter((m) => m.bot).length >= 4);

    r = await send('Hello?'); // a human owns the chat now: the bot stays quiet
    assert.equal(r.reply, null);
    assert.equal((await call('POST', `/api/hub/conversations/${conv.conversation._id}/reply`, { body: 'Sorry! Fixing it now.' }, admin)).status, 201);
    const mine = (await call('GET', '/api/hub/conversations?view=all', null, salesTok)).body;
    assert(mine.data.every((c) => String(c.assignedTo?._id || c.assignedTo) === String(salesId)));

    r = await send('STOP');
    assert.equal(r.intent, 'opt_out');
    assert.equal((await call('GET', '/api/hub/optouts?q=9111100001', null, admin)).body.total, 1);
    const blocked = await call('POST', '/api/communications/send', { channel: 'whatsapp', kind: 'Lead', id: leadId, body: 'promo' }, admin);
    assert.equal(blocked.status, 409); // DND enforced everywhere
  });

  await test('hub: IVR flow validation, simulator, intent mapping and call log', async () => {
    const sample = (await call('GET', '/api/hub/ivr/flows/meta/sample', null, admin)).body.sample;
    assert.equal((await call('POST', '/api/hub/ivr/flows', { ...sample, nodes: [...sample.nodes, { id: 'x', type: 'say', next: 'missing' }] }, admin)).status, 400);
    hubFlow = (await call('POST', '/api/hub/ivr/flows', { ...sample, isDefaultInbound: true }, admin)).body;
    assert(hubFlow._id, JSON.stringify(hubFlow));

    let s = (await call('POST', '/api/hub/ivr/simulate', { flowId: hubFlow._id, phone: '9222200002' }, admin)).body;
    const id = s.call._id;
    assert(s.verbs.some((v) => v.gather?.input === 'dtmf'));
    s = (await call('POST', `/api/hub/ivr/simulate/${id}`, { digits: '7' }, admin)).body;
    assert(s.verbs.some((v) => v.say?.includes('not a valid')));
    s = (await call('POST', `/api/hub/ivr/simulate/${id}`, { digits: '1' }, admin)).body;
    assert.equal(s.call.intent, 'interested');
    assert(s.verbs.some((v) => v.gather?.input === 'speech'));
    s = (await call('POST', `/api/hub/ivr/simulate/${id}`, { speech: 'Please call me back tomorrow evening' }, admin)).body;
    assert.equal(s.done, true);
    assert.equal(s.call.intent, 'callback');
    const c = (await call('GET', `/api/hub/ivr/calls/${id}`, null, admin)).body;
    assert.equal(c.status, 'completed');
    assert(c.summary);
    assert.equal(c.contact.kind, 'Lead');
    const lead = (await call('GET', `/api/leads/${c.contact.id}`, null, admin)).body;
    assert.equal(lead.source, 'ivr');
    assert.equal(lead.status, 'qualified'); // callback does not move it backwards
    assert((await call('GET', `/api/leads/${lead._id}/timeline`, null, admin)).body.some((t) => t.type === 'call.inbound'));

    // press 9 = opt out
    s = (await call('POST', '/api/hub/ivr/simulate', { flowId: hubFlow._id, phone: '9222200009' }, admin)).body;
    s = (await call('POST', `/api/hub/ivr/simulate/${s.call._id}`, { digits: '9' }, admin)).body;
    assert.equal(s.done, true);
    assert.equal((await call('GET', '/api/hub/optouts?q=9222200009', null, admin)).body.total, 1);
  });

  await test('hub: voice webhooks speak TwiML and IVR broadcasts place calls', async () => {
    let r = await postForm(voiceHook, { From: '+919444400004', CallSid: 'CA1' });
    assert.equal(r.status, 200);
    assert(r.text.includes('<Gather input="dtmf"') && r.text.includes('/voice/step?call='), r.text);
    const callId = /call=([a-f\d]{24})/.exec(r.text)[1];
    r = await postForm(`${voiceHook}/step?call=${callId}&node=menu`, { Digits: '3', CallSid: 'CA1' });
    assert(r.text.includes('<Hangup/>'), r.text);
    await postForm(`${voiceHook}/status`, { CallSid: 'CA1', CallStatus: 'completed', CallDuration: '42' });
    const logged = (await call('GET', `/api/hub/ivr/calls/${callId}`, null, admin)).body;
    assert.equal(logged.durationSec, 42);
    assert.equal(logged.intent, 'callback');

    const ib = (await call('POST', '/api/hub/broadcasts', { name: 'IVR blast', channel: 'ivr', ivrFlow: hubFlow._id }, admin)).body;
    await call('POST', `/api/hub/broadcasts/${ib._id}/recipients/csv`, 'phone\n9333300001\n9333300002', admin, true);
    const l = (await call('POST', `/api/hub/broadcasts/${ib._id}/launch`, null, admin)).body;
    assert.equal(l.stats.sent, 2, JSON.stringify(l.stats));
    const calls = (await call('GET', `/api/hub/ivr/calls?broadcast=${ib._id}`, null, admin)).body;
    assert.equal(calls.total, 2);
    assert(calls.data.every((x) => x.status === 'simulated'));
  });

  await test('hub: voice connects the .env Twilio account in one click, dials and answers signed calls', async () => {
    const config = require('../src/config');
    const crypto = require('crypto');
    const realFetch = global.fetch, realTwilio = { ...config.twilio };
    const reply = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
    const sent = [];
    let pointedAt = '';
    global.fetch = async (url, opt = {}) => {
      const u = String(url);
      if (!u.startsWith('https://api.twilio.com/')) return realFetch(url, opt);
      sent.push({ u, auth: opt.headers?.Authorization, form: opt.body && new URLSearchParams(opt.body) });
      if (u.endsWith('/Accounts/ACtest.json')) return reply({ friendly_name: 'Test account', type: 'Trial' });
      if (u.includes('/IncomingPhoneNumbers.json')) return reply({ incoming_phone_numbers: [
        { sid: 'PN1', phone_number: '+15005550006', friendly_name: 'Main', capabilities: { voice: true }, voice_url: pointedAt },
        { sid: 'PN2', phone_number: '+15005550007', friendly_name: 'SMS only', capabilities: { voice: false } },
      ] });
      if (u.includes('/OutgoingCallerIds.json')) return reply({ outgoing_caller_ids: [{ phone_number: '+919800000001', friendly_name: 'My mobile' }] });
      if (u.endsWith('/Balance.json')) return reply({ balance: '12.50', currency: 'USD' });
      if (u.endsWith('/IncomingPhoneNumbers/PN1.json')) { pointedAt = new URLSearchParams(opt.body).get('VoiceUrl'); return reply({ sid: 'PN1' }); }
      if (u.endsWith('/Calls.json')) return reply({ sid: 'CAlive1', status: 'queued' });
      return reply({ message: 'unexpected Twilio call ' + u }, 500);
    };
    try {
      assert.equal((await call('GET', '/api/hub/providers/meta', null, admin)).body.serverTwilio, false);
      assert.equal((await call('GET', '/api/hub/providers/voice/twilio', null, admin)).status, 404);
      Object.assign(config.twilio, { sid: 'ACtest', token: 'tok-secret' });
      config.publicUrl = 'http://localhost:5077';
      assert.equal((await call('GET', '/api/hub/providers/meta', null, admin)).body.serverTwilio, true);

      const acct = (await call('GET', '/api/hub/providers/voice/twilio', null, admin)).body;
      assert.deepEqual(acct.numbers.map((n) => [n.number, n.owned]), [['+15005550006', true], ['+919800000001', false]]); // SMS-only number left out
      assert.deepEqual([acct.trial, acct.balance, acct.publicUrlOk], [true, '12.50 USD', false]);
      assert.equal(sent[0].auth, 'Basic ' + Buffer.from('ACtest:tok-secret').toString('base64'));
      assert.equal((await call('POST', '/api/hub/providers/voice/twilio', { from: '+15005550007' }, admin)).status, 400);

      // localhost PUBLIC_URL: saved for outbound, the number is not pointed, and calls explain why they can't work
      let r = await call('POST', '/api/hub/providers/voice/twilio', { from: '+15005550006' }, admin);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual([r.body.provider, r.body.from, r.body.inbound], ['twilio', '+15005550006', 'needs_public_url']);
      assert(!sent.some((x) => x.u.endsWith('/PN1.json')));
      const t = await call('POST', '/api/hub/providers/voice/test', { to: '+919800000001' }, admin);
      assert.equal(t.status, 424);
      assert(t.body.error.includes('npm run tunnel'), t.body.error);

      config.publicUrl = 'https://crm.example.com';
      r = await call('POST', '/api/hub/providers/voice/twilio', { from: '+15005550006', inboundFlow: hubFlow._id }, admin);
      assert.equal(r.body.inbound, 'on');
      assert.equal(pointedAt, r.body.webhooks.inbound);
      assert.equal(hookPath(pointedAt), voiceHook); // same provider record, same webhook token
      assert.equal(sent.find((x) => x.u.endsWith('/PN1.json')).form.get('StatusCallback'), r.body.webhooks.status);
      assert.equal(r.body.lastError, undefined);
      const stored = await mongoose.model('ChannelProvider').findOne({ channel: 'voice', provider: 'twilio' }).select('+credentials');
      assert.equal(require('../src/services/providers').unseal(stored.credentials).authToken, 'tok-secret');

      // real outbound IVR call
      const c = await call('POST', '/api/hub/ivr/call', { flowId: hubFlow._id, phone: '+919800000001' }, admin);
      assert.equal(c.status, 201, JSON.stringify(c.body));
      assert.deepEqual([c.body.status, c.body.providerId, c.body.simulated], ['queued', 'CAlive1', false]);
      const placed = sent.find((x) => x.u.endsWith('/Calls.json')).form;
      assert.equal(placed.get('From'), '+15005550006');
      assert.equal(placed.get('Url'), `${r.body.webhooks.inbound}?call=${c.body._id}`);

      // incoming calls must carry Twilio's signature (HMAC of PUBLIC_URL + path + sorted params with the auth token)
      const params = { From: '+919555500005', CallSid: 'CAin1' };
      const sig = crypto.createHmac('sha1', 'tok-secret').update(config.publicUrl + voiceHook + Object.keys(params).sort().map((k) => k + params[k]).join('')).digest('base64');
      const ring = (signature) => fetch(base + voiceHook, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(signature && { 'X-Twilio-Signature': signature }) }, body: new URLSearchParams(params) });
      assert.equal((await ring()).status, 403);
      const answered = await ring(sig);
      assert.equal(answered.status, 200);
      assert((await answered.text()).includes('<Gather input="dtmf"'));

      // the shared .env account: another company cannot take over a number that already answers for this one
      const rival = (await call('POST', '/api/auth/register', { companyName: 'Rival', name: 'Rita', email: 'rita@rival.test', password: 'password123' })).body.accessToken;
      assert.equal((await call('POST', '/api/hub/providers/voice/twilio', { from: '+15005550006' }, rival)).status, 409);
      assert.equal((await call('POST', '/api/hub/providers/voice/twilio', { from: '+919800000001' }, rival)).body.inbound, 'off'); // caller ID: outbound only
    } finally {
      global.fetch = realFetch;
      Object.assign(config.twilio, realTwilio);
      config.publicUrl = '';
      await call('PUT', '/api/hub/providers/voice', { provider: 'simulated' }, admin);
    }
  });

  // ---- Complete WhatsApp and IVR flows through the real provider adapters; only the provider APIs are faked. ----
  const fakeJson = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
  const twilioSigned = (authToken) => {
    const config = require('../src/config');
    const sign = (path, params) => require('crypto').createHmac('sha1', authToken).update(config.publicUrl + path + Object.keys(params).sort().map((k) => k + params[k]).join('')).digest('base64');
    return (path, params, signature = sign(path, params)) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': signature }, body: new URLSearchParams(params) })
      .then(async (r) => ({ status: r.status, text: await r.text() }));
  };

  await test('WhatsApp (Meta Cloud API): connect from .env, webhook handshake, signed messages in, AI and agent replies out, receipts, templates, token errors', async () => {
    const config = require('../src/config');
    const crypto = require('crypto');
    const M = require('../src/models');
    const realFetch = global.fetch, realMeta = { ...config.metaWhatsApp };
    const graph = [];
    let n = 0, tokenDead = false;
    global.fetch = async (url, opt = {}) => {
      const u = String(url);
      if (!u.startsWith('https://graph.facebook.com/')) return realFetch(url, opt);
      graph.push({ u, auth: opt.headers?.Authorization, json: opt.body ? JSON.parse(opt.body) : undefined });
      if (tokenDead) return fakeJson({ error: { message: 'Error validating access token: Session has expired', type: 'OAuthException', code: 190 } }, 401);
      if (u.includes('/debug_token?')) return fakeJson({ data: { is_valid: true, type: 'SYSTEM_USER', expires_at: 0, scopes: ['whatsapp_business_messaging', 'whatsapp_business_management'] } });
      if (u.includes('/1098765432?fields=')) return fakeJson({ id: '1098765432', display_phone_number: '+91 98000 55555', verified_name: 'Acme Sales', quality_rating: 'GREEN' });
      if (u.includes('/2233445566/message_templates')) return fakeJson({ data: [{ name: 'hello_world', language: 'en_US', status: 'APPROVED' }, { name: 'diwali_offer', language: 'en', status: 'PENDING' }] });
      if (u.endsWith('/2233445566/subscribed_apps')) return fakeJson({ success: true });
      if (u.endsWith('/1098765432/messages')) return fakeJson({ messaging_product: 'whatsapp', messages: [{ id: `wamid.OUT${++n}` }] });
      return fakeJson({ error: { message: 'unexpected Graph call ' + u } }, 500);
    };
    const sends = () => graph.filter((g) => g.u.endsWith('/messages'));
    try {
      assert.equal((await call('GET', '/api/hub/providers/meta', null, admin)).body.serverMeta, false);
      assert.equal((await call('GET', '/api/hub/providers/whatsapp/meta', null, admin)).status, 404);
      Object.assign(config.metaWhatsApp, { phoneNumberId: '1098765432', businessAccountId: '2233445566', accessToken: 'EAAtest', verifyToken: '' });
      config.publicUrl = 'https://crm.example.com';
      assert.equal((await call('GET', '/api/hub/providers/meta', null, admin)).body.serverMeta, true);
      const acct = (await call('GET', '/api/hub/providers/whatsapp/meta', null, admin)).body;
      assert.deepEqual([acct.number, acct.name, acct.quality, acct.appSecretSet, acct.publicUrlOk], ['+919800055555', 'Acme Sales', 'GREEN', true, true]);
      assert.deepEqual(acct.templates.map((t) => t.name), ['hello_world', 'diwali_offer']);

      // Connect: saved as this company's WhatsApp provider, webhook token unchanged, app subscribed to the business account.
      const con = await call('POST', '/api/hub/providers/whatsapp/meta', null, admin);
      assert.equal(con.status, 200, JSON.stringify(con.body));
      assert.deepEqual([con.body.provider, con.body.from, con.body.setup.subscribed], ['meta', '+919800055555', true]);
      assert.equal(hookPath(con.body.setup.callbackUrl), waHook);
      assert(!JSON.stringify(con.body.config).includes('EAAtest'), 'the token is masked');
      const { verifyToken } = con.body.setup;
      assert.match(verifyToken, /^[a-f\d]{32}$/);
      assert.equal((await call('POST', '/api/hub/providers/whatsapp/meta', null, admin)).body.setup.verifyToken, verifyToken, 'connecting again keeps the token typed into Meta');

      // Meta's webhook verification handshake.
      const handshake = (tok) => fetch(`${base}${waHook}?hub.mode=subscribe&hub.verify_token=${tok}&hub.challenge=8341`);
      const hs = await handshake(verifyToken);
      assert.deepEqual([hs.status, await hs.text()], [200, '8341']);
      assert.equal((await handshake('wrong')).status, 403);

      // Webhook POSTs are signed with the app secret.
      const metaPost = (payload, secret = 'test-meta-secret') => {
        const raw = JSON.stringify(payload);
        return fetch(base + waHook, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Hub-Signature-256': 'sha256=' + crypto.createHmac('sha256', secret).update(raw).digest('hex') }, body: raw });
      };
      const envelope = (value) => ({ object: 'whatsapp_business_account', entry: [{ id: '2233445566', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { phone_number_id: '1098765432' }, ...value } }] }] });
      const textIn = (id, from, body, name) => envelope({ contacts: [{ profile: { name }, wa_id: from }], messages: [{ from, id, timestamp: '1764000000', type: 'text', text: { body } }] });
      const receipt = (id, status, errors) => envelope({ statuses: [{ id, status, recipient_id: '919777700001', ...(errors && { errors }) }] });
      const unsigned = await fetch(base + waHook, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(textIn('wamid.X', '919777700001', 'hi', 'X')) });
      assert.equal(unsigned.status, 403);
      assert.equal((await metaPost(textIn('wamid.X', '919777700001', 'hi', 'X'), 'not-the-secret')).status, 403);

      // A new number asks the price: a lead is created and the AI answers through the Cloud API.
      assert.equal((await metaPost(textIn('wamid.IN1', '919777700001', 'Hi, what is the price?', 'Meera Meta'))).status, 200);
      const out1 = await waitFor(() => sends().find((x) => x.json.text?.body.includes('999')));
      assert.equal(out1.auth, 'Bearer EAAtest');
      assert.deepEqual([out1.json.messaging_product, out1.json.to, out1.json.type], ['whatsapp', '919777700001', 'text']);
      const lead = await waitFor(() => M.Lead.findOne({ phone: '+919777700001' }));
      assert.deepEqual([lead.name, lead.source], ['Meera Meta', 'whatsapp']);
      // The new lead also starts the "Welcome" lead.created workflow from the automation test, which greets on WhatsApp.
      await waitFor(() => sends().some((x) => x.json.text?.body === 'Hi Meera Meta!'));
      // Meta retries a webhook it thinks failed: the message is handled once.
      const before = sends().length;
      await metaPost(textIn('wamid.IN1', '919777700001', 'Hi, what is the price?', 'Meera Meta'));
      await sleep(300);
      assert.equal(await M.Communication.countDocuments({ providerId: 'wamid.IN1' }), 1, 'inbound stored once');
      assert.equal(sends().length, before, 'no second reply');

      // Delivery and read receipts; a late "delivered" never moves a read message back.
      const msg = await M.Communication.findOne({ channel: 'whatsapp', direction: 'outbound', to: '+919777700001', body: /999/ });
      assert.match(msg.providerId, /^wamid\.OUT\d+$/);
      const statusOf = async (id) => (await M.Communication.findById(id)).status;
      await metaPost(receipt(msg.providerId, 'delivered'));
      await waitFor(async () => (await statusOf(msg._id)) === 'delivered');
      await metaPost(receipt(msg.providerId, 'read'));
      await waitFor(async () => (await statusOf(msg._id)) === 'read');
      await metaPost(receipt(msg.providerId, 'delivered'));
      await sleep(300);
      assert.equal(await statusOf(msg._id), 'read');

      // An agent replies from the inbox; outside the 24-hour window Meta reports it failed.
      const conv = await M.Conversation.findOne({ channel: 'whatsapp', phone: '+919777700001' });
      const ar = await call('POST', `/api/hub/conversations/${conv._id}/reply`, { body: 'Hi Meera, sharing the brochure now.' }, admin);
      assert.equal(ar.status, 201, JSON.stringify(ar.body));
      assert.deepEqual([sends().at(-1).json.to, sends().at(-1).json.text.body], ['919777700001', 'Hi Meera, sharing the brochure now.']);
      await metaPost(receipt(ar.body.providerId, 'failed', [{ code: 131047, title: 'Re-engagement message' }]));
      await waitFor(async () => (await statusOf(ar.body._id)) === 'failed');
      assert.match((await M.Communication.findById(ar.body._id)).summary, /Re-engagement/);

      // An approved template reaches anyone (the provider test sends one).
      const t = await call('POST', '/api/hub/providers/whatsapp/test', { to: '+91 97777 00002', template: 'hello_world' }, admin);
      assert.equal(t.status, 200, JSON.stringify(t.body));
      const tpl = sends().at(-1).json;
      assert.deepEqual([tpl.to, tpl.type, tpl.template.name, tpl.template.language.code], ['919777700002', 'template', 'hello_world', 'en_US']);

      // Check connection: ready; a localhost PUBLIC_URL is flagged because receipts and replies could not arrive.
      let chk = (await call('GET', '/api/hub/providers/whatsapp/check', null, admin)).body;
      assert.equal(chk.ok, true, JSON.stringify(chk));
      assert.deepEqual([chk.details.number, chk.details.templates, chk.details.token.type], ['+919800055555', ['hello_world (en_US)'], 'SYSTEM_USER']);
      config.publicUrl = 'http://localhost:5077';
      chk = (await call('GET', '/api/hub/providers/whatsapp/check', null, admin)).body;
      assert(chk.ok && chk.notes.some((x) => x.includes('PUBLIC_URL')), JSON.stringify(chk));
      config.publicUrl = 'https://crm.example.com';

      // The token dies (user logged out / expired): sends, the check and Connect explain what to do.
      tokenDead = true;
      const dead = await call('POST', '/api/hub/providers/whatsapp/test', { to: '+919777700002', body: 'hello' }, admin);
      assert.equal(dead.status, 424);
      assert(dead.body.error.includes('Meta access token is no longer valid'), dead.body.error);
      assert((await call('GET', '/api/hub/providers', null, admin)).body.find((x) => x.channel === 'whatsapp').lastError.includes('System User token'));
      chk = (await call('GET', '/api/hub/providers/whatsapp/check', null, admin)).body;
      assert(!chk.ok && chk.problems[0].includes('Meta access token is no longer valid'), JSON.stringify(chk));
      assert.equal((await call('GET', '/api/hub/providers/whatsapp/meta', null, admin)).status, 424);
      tokenDead = false;

      // One number, one company: Meta sends all of an app's webhooks to one Callback URL.
      const rival = (await call('POST', '/api/auth/login', { email: 'rita@rival.test', password: 'password123' })).body.accessToken;
      assert.equal((await call('POST', '/api/hub/providers/whatsapp/meta', null, rival)).status, 409);
    } finally {
      global.fetch = realFetch;
      Object.assign(config.metaWhatsApp, realMeta);
      config.publicUrl = '';
      await call('PUT', '/api/hub/providers/whatsapp', { provider: 'simulated' }, admin);
    }
  });

  await test('WhatsApp (Twilio): signed messages in, AI and agent replies out through Twilio, delivery callbacks', async () => {
    const config = require('../src/config');
    const M = require('../src/models');
    const realFetch = global.fetch;
    const sent = [];
    global.fetch = async (url, opt = {}) => {
      const u = String(url);
      if (!u.startsWith('https://api.twilio.com/')) return realFetch(url, opt);
      const x = { u, auth: opt.headers?.Authorization, form: new URLSearchParams(opt.body || ''), sid: `SMout${sent.length + 1}` };
      sent.push(x);
      if (u.endsWith('/Accounts/ACwa/Messages.json')) return fakeJson({ sid: x.sid, status: 'queued' }, 201);
      return fakeJson({ message: 'unexpected Twilio call ' + u }, 500);
    };
    const post = twilioSigned('wa-secret');
    try {
      config.publicUrl = 'https://crm.example.com';
      const creds = { accountSid: 'ACwa', authToken: 'wa-secret' };
      const bad = await call('PUT', '/api/hub/providers/whatsapp', { provider: 'twilio', from: 'my number', config: creds }, admin);
      assert.equal(bad.status, 400);
      assert.match(bad.body.error, /international format/);
      const saved = await call('PUT', '/api/hub/providers/whatsapp', { provider: 'twilio', from: 'whatsapp:+1 415 523 8886', config: creds }, admin);
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      assert.equal(saved.body.from, 'whatsapp:+14155238886');
      const hook = hookPath(saved.body.webhooks.inbound), statusHook = hookPath(saved.body.webhooks.status);
      assert.equal(hook, waHook);

      const inbound = { From: 'whatsapp:+919777700003', Body: 'What is the price?', ProfileName: 'Tara Twilio', MessageSid: 'SMin1', NumMedia: '0' };
      assert.equal((await post(hook, inbound, 'forged')).status, 403);
      const r = await post(hook, inbound);
      assert.equal(r.status, 200);
      assert(r.text.includes('<Response></Response>'), r.text); // acknowledged at once; the reply goes out through the API
      const out = await waitFor(() => sent.find((x) => x.form.get('Body')?.includes('999'))); // the lead.created workflow may greet first
      assert.equal(out.auth, 'Basic ' + Buffer.from('ACwa:wa-secret').toString('base64'));
      assert.deepEqual([out.form.get('To'), out.form.get('From'), out.form.get('StatusCallback')], ['whatsapp:+919777700003', 'whatsapp:+14155238886', saved.body.webhooks.status]);
      assert(out.form.get('Body').includes('999'), out.form.get('Body'));
      assert.equal((await waitFor(() => M.Lead.findOne({ phone: '+919777700003' }))).name, 'Tara Twilio');

      // Status callbacks are signed too.
      const msg = await waitFor(() => M.Communication.findOne({ providerId: out.sid }));
      assert.equal((await post(statusHook, { MessageSid: out.sid, MessageStatus: 'delivered' }, 'forged')).status, 403);
      assert.equal((await post(statusHook, { MessageSid: out.sid, MessageStatus: 'delivered' })).status, 200);
      assert.equal((await M.Communication.findById(msg._id)).status, 'delivered');
      await post(statusHook, { MessageSid: out.sid, MessageStatus: 'read' });
      assert.equal((await M.Communication.findById(msg._id)).status, 'read');

      // Agent reply; Twilio reports it undelivered with an error code.
      const conv = await M.Conversation.findOne({ channel: 'whatsapp', phone: '+919777700003' });
      const ar = await call('POST', `/api/hub/conversations/${conv._id}/reply`, { body: 'Sending the details now' }, admin);
      assert.equal(ar.status, 201, JSON.stringify(ar.body));
      assert.equal(sent.at(-1).form.get('Body'), 'Sending the details now');
      await post(statusHook, { MessageSid: ar.body.providerId, MessageStatus: 'undelivered', ErrorCode: '63016' });
      const failed = await M.Communication.findById(ar.body._id);
      assert.deepEqual([failed.status, failed.summary], ['failed', '63016']);
    } finally {
      global.fetch = realFetch;
      config.publicUrl = '';
      await call('PUT', '/api/hub/providers/whatsapp', { provider: 'simulated' }, admin);
    }
  });

  await test('IVR (Twilio): inbound menu, transfer, voicemail and AI speech, outbound calls, no-answer, DND, connection check', async () => {
    const config = require('../src/config');
    const realFetch = global.fetch;
    const sent = [];
    let account = 'good';
    global.fetch = async (url, opt = {}) => {
      const u = String(url);
      if (!u.startsWith('https://api.twilio.com/')) return realFetch(url, opt);
      sent.push({ u, form: new URLSearchParams(opt.body || '') });
      const good = account === 'good';
      if (u.endsWith('/Accounts/ACivr.json')) return fakeJson({ friendly_name: 'IVR account', type: good ? 'Full' : 'Trial', status: 'active' });
      if (u.includes('/IncomingPhoneNumbers.json')) return fakeJson({ incoming_phone_numbers: good ? [{ sid: 'PN9', phone_number: '+15005550006', capabilities: { voice: true, sms: true }, voice_url: '' }] : [] });
      if (u.includes('/OutgoingCallerIds.json')) return fakeJson({ outgoing_caller_ids: [] });
      if (u.endsWith('/Balance.json')) return fakeJson({ balance: good ? '20.00' : '0.0', currency: 'USD' });
      if (u.endsWith('/Calls.json')) {
        return good ? fakeJson({ sid: `CAout${sent.length}`, status: 'queued' }, 201)
          : fakeJson({ code: 20003, message: 'Your Trial account has expired. Please upgrade your account to gain access.' }, 401);
      }
      return fakeJson({ message: 'unexpected Twilio call ' + u }, 500);
    };
    const post = twilioSigned('ivr-secret');
    const callId = (twiml) => /call=([a-f\d]{24})/.exec(twiml)?.[1];
    try {
      config.publicUrl = 'https://crm.example.com';
      const saved = await call('PUT', '/api/hub/providers/voice', { provider: 'twilio', from: '+15005550006', config: { accountSid: 'ACivr', authToken: 'ivr-secret' }, inboundFlow: hubFlow._id }, admin);
      assert.equal(saved.status, 200, JSON.stringify(saved.body));
      const voice = hookPath(saved.body.webhooks.inbound);
      const step = (id, node, extra = '') => `${voice}/step?call=${id}&node=${node}${extra}`;

      // Inbound: welcome + menu; 2 = support transfer; nobody answers -> voicemail -> thanks.
      let r = await post(voice, { From: '+919666600001', To: '+15005550006', CallSid: 'CAin7', CallStatus: 'ringing' }, 'forged');
      assert.equal(r.status, 403);
      r = await post(voice, { From: '+919666600001', To: '+15005550006', CallSid: 'CAin7', CallStatus: 'ringing' });
      assert(r.text.includes('Welcome!') && r.text.includes('<Gather input="dtmf"'), r.text);
      const c1 = callId(r.text);
      r = await post(step(c1, 'menu'), { Digits: '2', CallSid: 'CAin7' });
      assert(r.text.includes('Connecting you to our support team') && r.text.includes('<Dial action=') && r.text.includes('+910000000000</Dial>'), r.text);
      r = await post(step(c1, 'support', '&dial=1'), { DialCallStatus: 'no-answer', CallSid: 'CAin7' });
      assert(r.text.includes('leave a message') && r.text.includes('<Record action='), r.text);
      r = await post(step(c1, 'voicemail'), { RecordingUrl: 'https://api.twilio.com/recordings/RE1', RecordingDuration: '9', CallSid: 'CAin7' });
      assert(r.text.includes('Thank you for calling') && r.text.includes('<Hangup/>'), r.text);
      assert.equal((await post(`${voice}/status`, { CallSid: 'CAin7', CallStatus: 'completed', CallDuration: '58' })).status, 200);
      const done = (await call('GET', `/api/hub/ivr/calls/${c1}`, null, admin)).body;
      assert.deepEqual([done.direction, done.status, done.durationSec, done.recordingUrl], ['inbound', 'completed', 58, 'https://api.twilio.com/recordings/RE1']);
      assert(done.transcript.some((x) => x.text === 'transfer to +910000000000: no-answer'), JSON.stringify(done.transcript));
      assert.equal(done.contact.kind, 'Lead');
      assert((await call('GET', `/api/leads/${done.contact.id}/timeline`, null, admin)).body.some((x) => x.type === 'call.inbound'));

      // Inbound: 1 = sales AI; the caller speaks, the AI answers from the knowledge base, a call-back ends the call.
      r = await post(voice, { From: '+919666600002', CallSid: 'CAin8' });
      const c2 = callId(r.text);
      r = await post(step(c2, 'menu'), { Digits: '1', CallSid: 'CAin8' });
      assert(r.text.includes('<Gather input="speech"'), r.text);
      r = await post(step(c2, 'sales_ai'), { SpeechResult: 'What is the price of your plans?', Confidence: '0.92', CallSid: 'CAin8' });
      assert(r.text.includes('999') && r.text.includes('<Gather input="speech"'), r.text);
      r = await post(step(c2, 'sales_ai'), { SpeechResult: 'Please call me back tomorrow evening', CallSid: 'CAin8' });
      assert(r.text.includes('<Hangup/>'), r.text);
      const ai = (await call('GET', `/api/hub/ivr/calls/${c2}`, null, admin)).body;
      assert.deepEqual([ai.intent, ai.status], ['callback', 'completed']);
      assert(ai.summary && ai.transcript.some((x) => x.role === 'caller' && x.text.includes('price')));

      // Outbound: Twilio gets the IVR URL and status callback; the person answers and presses 9 (stop calling).
      const ob = await call('POST', '/api/hub/ivr/call', { flowId: hubFlow._id, phone: '+91 96666 00003' }, admin);
      assert.equal(ob.status, 201, JSON.stringify(ob.body));
      const placed = sent.filter((x) => x.u.endsWith('/Calls.json')).at(-1).form;
      assert.deepEqual([placed.get('To'), placed.get('From'), placed.get('Url'), placed.get('StatusCallback')],
        ['+919666600003', '+15005550006', `${config.publicUrl}${voice}?call=${ob.body._id}`, `${config.publicUrl}${voice}/status?call=${ob.body._id}`]);
      r = await post(`${voice}?call=${ob.body._id}`, { CallSid: ob.body.providerId, CallStatus: 'in-progress' });
      assert(r.text.includes('Welcome!'), r.text);
      r = await post(step(ob.body._id, 'menu'), { Digits: '9', CallSid: ob.body.providerId });
      assert(r.text.includes('You will not receive further calls'), r.text);
      await post(`${voice}/status?call=${ob.body._id}`, { CallSid: ob.body.providerId, CallStatus: 'completed', CallDuration: '21' });
      const c3 = (await call('GET', `/api/hub/ivr/calls/${ob.body._id}`, null, admin)).body;
      assert.deepEqual([c3.direction, c3.status, c3.intent, c3.durationSec], ['outbound', 'completed', 'opt_out', 21]);
      assert.equal((await call('POST', '/api/hub/ivr/call', { flowId: hubFlow._id, phone: '+919666600003' }, admin)).status, 409); // now on the DND list

      // Outbound, nobody answers.
      const na = (await call('POST', '/api/hub/ivr/call', { flowId: hubFlow._id, phone: '+919666600004' }, admin)).body;
      await post(`${voice}/status?call=${na._id}`, { CallSid: na.providerId, CallStatus: 'no-answer' });
      assert.equal((await call('GET', `/api/hub/ivr/calls/${na._id}`, null, admin)).body.status, 'no_answer');

      // Check connection: ready, but the number does not answer incoming calls for this CRM yet.
      let chk = (await call('GET', '/api/hub/providers/voice/check', null, admin)).body;
      assert.equal(chk.ok, true, JSON.stringify(chk));
      assert(chk.notes.some((x) => x.includes('not answered by this CRM')), JSON.stringify(chk.notes));
      // The live setup this was written for: an expired trial with no credit, no voice number, PUBLIC_URL on localhost.
      account = 'expired';
      config.publicUrl = 'http://localhost:5077';
      chk = (await call('GET', '/api/hub/providers/voice/check', null, admin)).body;
      assert.equal(chk.ok, false);
      for (const re of [/PUBLIC_URL/, /balance is 0\.0 USD/, /not a voice number or verified caller ID/]) assert(chk.problems.some((x) => re.test(x)), `${re} in ${JSON.stringify(chk.problems)}`);
      config.publicUrl = 'https://crm.example.com';
      const exp = await call('POST', '/api/hub/ivr/call', { flowId: hubFlow._id, phone: '+919666600005' }, admin);
      assert.equal(exp.status, 424);
      assert(exp.body.error.includes('Twilio trial account has expired'), exp.body.error);
    } finally {
      global.fetch = realFetch;
      config.publicUrl = '';
      await call('PUT', '/api/hub/providers/voice', { provider: 'simulated' }, admin);
    }
  });

  await test('hub: panels & permissions for comm_manager, telecaller and sales', async () => {
    const tok = {};
    for (const [role, name] of [['comm_manager', 'Cora Comms'], ['telecaller', 'Tara Caller']]) {
      assert.equal((await call('POST', '/api/users', { name, email: `${role}@acme.test`, password: 'password123', role }, admin)).status, 201);
      tok[role] = (await call('POST', '/api/auth/login', { email: `${role}@acme.test`, password: 'password123' })).body.accessToken;
    }
    const ov = await call('GET', '/api/hub/overview?days=7', null, tok.comm_manager);
    assert.equal(ov.status, 200);
    assert(ov.body.messages.outbound > 0 && ov.body.calls.total > 0 && ov.body.intents.length, JSON.stringify(ov.body.messages));
    assert.equal((await call('GET', '/api/hub/providers', null, tok.comm_manager)).status, 200);
    assert.equal((await call('POST', '/api/leads', { name: 'Nope' }, tok.comm_manager)).status, 403);
    assert.equal((await call('GET', '/api/hub/conversations', null, tok.telecaller)).status, 200);
    assert.equal((await call('GET', '/api/hub/providers', null, tok.telecaller)).status, 403);
    assert.equal((await call('POST', '/api/hub/broadcasts', { name: 'x', channel: 'sms', body: 'x' }, tok.telecaller)).status, 403);
    assert.equal((await call('GET', '/api/hub/broadcasts', null, salesTok)).status, 403);
    assert.equal((await call('POST', `/api/hub/ivr/simulate`, { flowId: hubFlow._id, phone: '9000' }, salesTok)).status, 403);
  });

  await test('tenant isolation', async () => {
    const other = (await call('POST', '/api/auth/register', { companyName: 'Other', name: 'Olga', email: 'olga@o.test', password: 'password123' })).body.accessToken;
    assert.equal((await call('GET', `/api/leads/${leadId}`, null, other)).status, 404);
    assert.equal((await call('GET', '/api/leads', null, other)).body.total, 0);
    assert.equal((await call('GET', '/api/hub/conversations?view=all', null, other)).body.total, 0);
    assert.equal((await call('GET', '/api/hub/broadcasts', null, other)).body.total, 0);
  });

  await test('error log: failures are traceable by Ref, secrets masked, repeats counted, admins only', async () => {
    const M = require('../src/models');
    const reg = (await call('POST', '/api/auth/register', { companyName: 'Errco', name: 'Eva', email: 'eva@err.test', password: 'password123' })).body;
    const eva = reg.accessToken;
    await call('POST', '/api/users', { name: 'Sid', email: 'sid@err.test', password: 'password123', role: 'sales' }, eva);
    const sid = (await call('POST', '/api/auth/login', { email: 'sid@err.test', password: 'password123' })).body.accessToken;
    const logged = (q, tok = eva) => waitFor(async () => { const r = (await call('GET', `/api/error-logs?resolved=all&q=${encodeURIComponent(q)}`, null, tok)).body; return r.data?.length && r; });
    const quiet = console.error;
    const realCreate = M.Template.create;
    console.error = () => {};
    try {
      // a 500 on a POST: the response carries a Ref, the log has the stack and the body with secrets masked
      M.Template.create = async () => { throw new Error('disk full while saving template'); };
      const r1 = await call('POST', '/api/templates?from=test', { name: 'Promo', channel: 'sms', body: 'Hi', password: 'hunter22', apiToken: 'tok-123' }, eva);
      assert.equal(r1.status, 500);
      assert.match(r1.body.requestId, /^[a-f\d]{12}$/);
      const list = await logged(r1.body.requestId);
      assert.equal(list.data.length, 1);
      const row = list.data[0];
      assert.equal(row.source, 'api'); assert.equal(row.status, 500); assert.equal(row.path, '/api/templates'); assert.equal(row.user.name, 'Eva');
      assert.equal(row.stack, undefined, 'list must not ship stacks');
      const d = (await call('GET', `/api/error-logs/${row._id}`, null, eva)).body;
      assert.match(d.stack, /disk full/);
      assert.equal(d.context.body.password, '••••'); assert.equal(d.context.body.apiToken, '••••'); assert.equal(d.context.body.name, 'Promo');
      assert.equal(d.context.query.from, 'test');
      // the same failure again is counted on the same row, and both Refs find it
      const r2 = await call('POST', '/api/templates', { name: 'Promo 2', channel: 'sms', body: 'Hi' }, eva);
      const again = await waitFor(async () => { const x = (await call('GET', `/api/error-logs/${row._id}`, null, eva)).body; return x.count === 2 && x; });
      assert.deepEqual(again.requestIds, [r1.body.requestId, r2.body.requestId]);
      assert.equal((await logged(r2.body.requestId)).data[0]._id, row._id);
    } finally { M.Template.create = realCreate; console.error = quiet; }

    // a provider that refuses the call (424) is logged as an integration error
    const gw = await call('PUT', '/api/hub/providers/sms', { provider: 'http', from: 'ERRCO', config: { url: 'http://127.0.0.1:9/send', method: 'POST', contentType: 'json', bodyTemplate: '{"to":"{{to}}","text":"{{body}}"}' } }, eva);
    assert.equal(gw.status, 200, JSON.stringify(gw.body));
    const t = await call('POST', '/api/hub/providers/sms/test', { to: '9820011111' }, eva);
    assert.equal(t.status, 424);
    assert.match(t.body.error, /Test failed/);
    assert.equal((await logged(t.body.requestId)).data[0].source, 'integration');

    // the browser reports a proxy's 502 that never reached the app
    assert.equal((await call('POST', '/api/client-errors', { kind: 'api', status: 502, method: 'POST', path: '/hub/providers/whatsapp/test', message: '502 Bad Gateway from the server or a proxy in front of it', page: 'http://x/#/providers' }, sid)).status, 204);
    const c = (await logged('Bad Gateway')).data[0];
    assert.equal(c.source, 'client'); assert.equal(c.status, 502); assert.equal(c.user.name, 'Sid');

    // only admins read it, and only their own company's errors
    assert.equal((await call('GET', '/api/error-logs', null, sid)).status, 403);
    assert.equal((await call('GET', '/api/error-logs', null, admin)).body.data.every((e) => e.path !== '/api/templates' || e.user?.name !== 'Eva'), true);
    assert.equal((await call('GET', `/api/error-logs/${c._id}`, null, admin)).status, 404);

    // resolve, then clear resolved
    assert.equal((await call('POST', `/api/error-logs/${c._id}/resolve`, {}, eva)).body.resolved, true);
    assert.equal((await call('GET', '/api/error-logs', null, eva)).body.data.some((e) => e._id === c._id), false, 'resolved hidden by default');
    assert.equal((await call('DELETE', '/api/error-logs', null, eva)).body.deleted, 1);
    assert.equal((await call('GET', `/api/error-logs/${c._id}`, null, eva)).status, 404);
  });

  await test('webhooks: signed deliveries with the record, retries, test, resend, secrets, private URLs refused', async () => {
    const http = require('http');
    const crypto = require('crypto');
    const dns = require('dns');
    const M = require('../src/models');
    const config = require('../src/config');
    const webhooks = require('../src/services/webhooks');
    const { emit } = require('../src/services/events');
    const W = '/api/webhook-subscriptions';
    const hana = (await call('POST', '/api/auth/register', { companyName: 'Hookco', name: 'Hana', email: 'hana@hook.test', password: 'password123' })).body.accessToken;
    const got = []; let reply = 200;
    const rcv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (x) => { b += x; });
      req.on('end', () => { got.push({ headers: req.headers, body: b }); res.writeHead(reply, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: reply < 300 })); });
    }).listen(0);
    const port = rcv.address().port, url = `http://127.0.0.1:${port}/crm-hook`;
    const sig = (secret, body) => crypto.createHmac('sha256', secret).update(body).digest('hex');
    const allowPrivate = config.webhookAllowPrivate, realLookup = dns.lookup;
    try {
      // private and local addresses are refused, on save and when a public name resolves to one at send time
      config.webhookAllowPrivate = false;
      const priv = await call('POST', W, { url, events: ['lead.created'] }, hana);
      assert.equal(priv.status, 400);
      assert.match(priv.body.error, /private or local/);
      assert.equal(priv.body.details.fields[0].path, 'url');
      assert.equal((await call('POST', W, { url: 'http://169.254.169.254/latest/meta-data', events: ['*'] }, hana)).status, 400);
      assert.equal((await call('POST', W, { url: 'https://hooks.example.com/crm', events: ['*'] }, hana)).status, 201);
      const sneaky = await M.Webhook.findOne({ url: 'https://hooks.example.com/crm' });
      await M.Webhook.updateOne({ _id: sneaky._id }, { url: `http://rebind.example.com:${port}/x` });
      dns.lookup = (host, opts, cb) => (host === 'rebind.example.com' ? (opts.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)) : realLookup(host, opts, cb));
      const blocked = (await call('POST', `${W}/${sneaky._id}/test`, null, hana)).body;
      assert.equal(blocked.status, 'failed');
      assert.match(blocked.error, /resolves to a private address \(127\.0\.0\.1\)/);
      assert.equal(got.length, 0, 'nothing may reach the private address');
      dns.lookup = realLookup;
      assert.equal((await call('DELETE', `${W}/${sneaky._id}`, null, hana)).status, 204);
      config.webhookAllowPrivate = true;

      // validation
      const meta = (await call('GET', `${W}/meta`, null, hana)).body;
      assert(meta.events.includes('lead.created') && meta.events.includes('deal.stage_changed'));
      assert.equal(meta.maxAttempts, 6);
      assert.equal((await call('POST', W, { url, events: [] }, hana)).status, 400);
      const unknown = await call('POST', W, { url, events: ['lead.exploded'] }, hana);
      assert.equal(unknown.status, 400);
      assert.match(unknown.body.error, /Unknown event: lead\.exploded/);
      assert.equal((await call('POST', W, { url: 'ftp://files.example.com/a', events: ['*'] }, hana)).status, 400);
      assert.equal((await call('POST', W, { url, events: ['*'], secret: 'short' }, hana)).status, 400);

      // create: a secret is generated, encrypted at rest, and never listed
      const c = await call('POST', W, { name: 'Zap leads', url, events: ['lead.created', 'lead.status_changed'] }, hana);
      assert.equal(c.status, 201, JSON.stringify(c.body));
      const hook = c.body;
      assert.equal(hook.secret, undefined);
      const listed = (await call('GET', W, null, hana)).body;
      assert.equal(listed.total, 1);
      assert.equal(listed.data[0].secret, undefined);
      const { secret } = (await call('POST', `${W}/${hook._id}/reveal-secret`, null, hana)).body;
      assert.match(secret, /^whsec_[a-f\d]{48}$/);
      const stored = await M.Webhook.findById(hook._id).select('+secret');
      assert(!stored.secret.includes(secret), 'secret must be encrypted at rest');

      // an event arrives signed, with the saved record; unsubscribed events are not sent
      const lead = (await call('POST', '/api/leads', { name: 'Hook Lead', email: 'hook@lead.test', phone: '+919811100011' }, hana)).body;
      const first = await waitFor(() => got.find((g) => JSON.parse(g.body).event === 'lead.created'));
      const payload = JSON.parse(first.body);
      assert.equal(first.headers['x-crm-event'], 'lead.created');
      assert.equal(first.headers['x-crm-signature'], sig(secret, first.body));
      assert.equal(payload.data.entity.id, lead._id);
      assert.equal(payload.data.record.name, 'Hook Lead');
      assert.equal(payload.data.record.email, 'hook@lead.test');
      assert.equal(payload.company, String(stored.company));
      const ok = await waitFor(async () => { const r = (await call('GET', `${W}/${hook._id}/deliveries`, null, hana)).body; return r.data[0]?.status === 'success' && r.data[0]; });
      assert.equal(ok.responseStatus, 200);
      assert.equal(ok.body, undefined, 'the list leaves out bodies');
      assert.equal(first.headers['x-crm-delivery'], ok._id);
      await emit(stored.company, 'payment.received', { kind: 'Deal', id: lead._id }, { amount: 5 });
      assert.equal(await M.WebhookDelivery.countDocuments({ webhook: hook._id, event: 'payment.received' }), 0);

      // the receiver fails: a retry is scheduled, and the scheduler sends the same bytes again
      reply = 503;
      await call('PATCH', `/api/leads/${lead._id}`, { status: 'contacted' }, hana);
      const failing = await waitFor(() => M.WebhookDelivery.findOne({ webhook: hook._id, event: 'lead.status_changed', status: 'pending', attempts: 1 }));
      assert.equal(failing.responseStatus, 503);
      assert.match(failing.error, /HTTP 503/);
      assert(failing.nextAttemptAt - Date.now() > 50e3, 'first retry about a minute later');
      assert.equal((await call('GET', W, null, hana)).body.data[0].lastStatus, 'failed');
      reply = 200;
      await M.WebhookDelivery.updateOne({ _id: failing._id }, { nextAttemptAt: new Date(Date.now() - 1000) });
      await webhooks.processDue();
      const retried = await M.WebhookDelivery.findById(failing._id);
      assert.equal(retried.status, 'success');
      assert.equal(retried.attempts, 2);
      const copies = got.filter((g) => JSON.parse(g.body).id === failing.eventId);
      assert.equal(copies.length, 2);
      assert.equal(copies[0].body, copies[1].body, 'retries send the same bytes');

      // after the last attempt it gives up and says so in the Error Log
      reply = 500;
      await call('PATCH', `/api/leads/${lead._id}`, { status: 'qualified' }, hana);
      const doomed = await waitFor(() => M.WebhookDelivery.findOne({ webhook: hook._id, event: 'lead.status_changed', status: 'pending', attempts: 1 }));
      await M.WebhookDelivery.updateOne({ _id: doomed._id }, { attempts: webhooks.MAX_ATTEMPTS - 1, nextAttemptAt: new Date(Date.now() - 1000) });
      await webhooks.processDue();
      const gaveUp = await M.WebhookDelivery.findById(doomed._id);
      assert.equal(gaveUp.status, 'failed');
      assert.equal(gaveUp.nextAttemptAt, null);
      const logged = await waitFor(async () => (await call('GET', '/api/error-logs?source=webhook', null, hana)).body.data[0]);
      assert.match(logged.message, /Gave up delivering lead\.status_changed after 6 attempts/);

      // send test: one try, no retries, result returned
      reply = 200;
      const t = (await call('POST', `${W}/${hook._id}/test`, null, hana)).body;
      assert.equal(t.status, 'success');
      assert.equal(t.kind, 'test');
      assert.equal(JSON.parse(t.body).event, 'webhook.test');
      reply = 410;
      const tf = (await call('POST', `${W}/${hook._id}/test`, null, hana)).body;
      assert.equal(tf.status, 'failed');
      assert.equal(tf.nextAttemptAt, null, 'tests are not retried');
      assert.match(tf.response, /"ok":false/);

      // resend: same event id and body, new delivery
      reply = 200;
      const re = (await call('POST', `${W}/${hook._id}/deliveries/${gaveUp._id}/redeliver`, null, hana)).body;
      assert.equal(re.status, 'success');
      assert.equal(re.kind, 'redelivery');
      assert.equal(re.eventId, gaveUp.eventId);
      assert.equal(re.body, gaveUp.body);
      assert.equal((await call('GET', `${W}/${hook._id}/deliveries/${re._id}`, null, hana)).body.responseStatus, 200);
      assert.equal((await call('GET', `${W}/${hook._id}/deliveries?status=failed`, null, hana)).body.total, 2);

      // a rotated secret signs from the next request; a secret saved in plain text before encryption still works
      const rotated = (await call('POST', `${W}/${hook._id}/rotate-secret`, null, hana)).body.secret;
      assert.notEqual(rotated, secret);
      got.length = 0;
      await call('POST', `${W}/${hook._id}/test`, null, hana);
      assert.equal(got[0].headers['x-crm-signature'], sig(rotated, got[0].body));
      await M.Webhook.updateOne({ _id: hook._id }, { secret: 'legacy-plain-secret-123' });
      got.length = 0;
      await call('POST', `${W}/${hook._id}/test`, null, hana);
      assert.equal(got[0].headers['x-crm-signature'], sig('legacy-plain-secret-123', got[0].body));

      // "*" stands alone; a paused webhook gets nothing
      assert.deepEqual((await call('PATCH', `${W}/${hook._id}`, { events: ['lead.created', '*'] }, hana)).body.events, ['*']);
      assert.equal((await call('PATCH', `${W}/${hook._id}`, { active: false }, hana)).body.active, false);
      await emit(stored.company, 'lead.created', { kind: 'Lead', id: lead._id });
      assert.equal(await M.WebhookDelivery.countDocuments({ webhook: hook._id, event: 'lead.created' }), 1);

      // admins only, own company only
      await call('POST', '/api/users', { name: 'Sal Hook', email: 'sal@hook.test', password: 'password123', role: 'sales' }, hana);
      const sal = (await call('POST', '/api/auth/login', { email: 'sal@hook.test', password: 'password123' })).body.accessToken;
      assert.equal((await call('GET', W, null, sal)).status, 403);
      assert.equal((await call('POST', `${W}/${hook._id}/reveal-secret`, null, sal)).status, 403);
      assert.equal((await call('GET', `${W}/${hook._id}/deliveries`, null, admin)).status, 404);
      assert.equal((await call('POST', `${W}/${hook._id}/test`, null, admin)).status, 404);

      // deleting removes its delivery history
      assert.equal((await call('DELETE', `${W}/${hook._id}`, null, hana)).status, 204);
      assert.equal(await M.WebhookDelivery.countDocuments({ webhook: hook._id }), 0);
    } finally {
      dns.lookup = realLookup;
      config.webhookAllowPrivate = allowPrivate;
      rcv.close(); rcv.closeAllConnections();
    }
  });

  await test('owner console: create client with modules, gates, seats, suspend, login-as', async () => {
    const bcrypt = require('bcryptjs');
    const M = require('../src/models');
    await M.Owner.create({ name: 'Boss', email: 'boss@platform.test', password: await bcrypt.hash('ownerpass1', 10) });
    assert.equal((await call('POST', '/api/owner/login', { email: 'boss@platform.test', password: 'nope' })).status, 401);
    const own = (await call('POST', '/api/owner/login', { email: 'boss@platform.test', password: 'ownerpass1' })).body.token;
    assert(own);
    assert.equal((await call('GET', '/api/owner/companies', null, admin)).status, 401); // company token is not an owner token
    assert.equal((await call('GET', '/api/leads', null, own)).status, 401); // owner token is not a company token

    const c = await call('POST', '/api/owner/companies', { companyName: 'HR Only Ltd', name: 'Hina', email: 'hina@hr.test', password: 'password123', modules: ['hr'], maxUsers: 2 }, own);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.match(c.body.activationKey, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
    // Client and admin names follow the sign-up rules.
    assert.equal((await call('POST', '/api/owner/companies', { companyName: '???', name: 'Ola Owner', email: 'q1@hr.test', password: 'password123' }, own)).status, 400);
    assert.equal((await call('POST', '/api/owner/companies', { companyName: 'Good Co', name: '42', email: 'q2@hr.test', password: 'password123' }, own)).status, 400);
    assert.equal((await call('PATCH', `/api/owner/companies/${c.body.id}`, { name: '12345' }, own)).status, 400);
    const login = await call('POST', '/api/auth/login', { email: 'hina@hr.test', password: 'password123' });
    assert.deepEqual(login.body.workspace.modules, ['hr']);
    const hina = login.body.accessToken;
    assert.equal((await call('GET', '/api/leads', null, hina)).status, 403);
    assert.equal((await call('GET', '/api/hub/overview', null, hina)).status, 403);
    assert.equal((await call('GET', '/api/reports/funnel', null, hina)).status, 403);
    assert.equal((await call('GET', '/api/reports/dashboard', null, hina)).status, 200);
    assert.equal((await call('GET', '/api/hr/employees', null, hina)).status, 200);
    assert.deepEqual((await call('GET', '/api/auth/me', null, hina)).body.workspace.modules, ['hr']);

    // Seat limit of 2 active users.
    assert.equal((await call('POST', '/api/users', { name: 'Two', email: 'two@hr.test', password: 'password123', role: 'hr_manager' }, hina)).status, 201);
    assert.equal((await call('POST', '/api/users', { name: 'Three', email: 'three@hr.test', password: 'password123', role: 'hr_manager' }, hina)).status, 403);

    // Owner adds CRM: takes effect on the next request.
    assert.equal((await call('PATCH', `/api/owner/companies/${c.body.id}`, { modules: ['hr', 'crm'] }, own)).status, 200);
    assert.equal((await call('GET', '/api/leads', null, hina)).status, 200);

    // Suspend: API, login and the public form webhook all stop.
    const coKey = (await call('GET', '/api/company', null, hina)).body.apiKey;
    assert.equal((await call('PATCH', `/api/owner/companies/${c.body.id}`, { status: 'suspended', suspendReason: 'Payment due' }, own)).status, 200);
    const blocked = await call('GET', '/api/leads', null, hina);
    assert.equal(blocked.status, 403);
    assert.match(blocked.body.error, /Payment due/);
    assert.equal((await call('POST', '/api/auth/login', { email: 'hina@hr.test', password: 'password123' })).status, 403);
    assert.equal((await call('POST', `/api/webhooks/form/${coKey}`, { name: 'X', email: 'x@x.test' })).status, 403);
    assert.equal((await call('POST', `/api/owner/companies/${c.body.id}/login-as`, null, own)).status, 409);

    // Expired licence behaves like suspension.
    await call('PATCH', `/api/owner/companies/${c.body.id}`, { status: 'active', validUntil: '2020-01-01' }, own);
    assert.equal((await call('GET', '/api/leads', null, hina)).status, 403);
    await call('PATCH', `/api/owner/companies/${c.body.id}`, { validUntil: '' }, own);
    assert.equal((await call('GET', '/api/leads', null, hina)).status, 200);

    const as = await call('POST', `/api/owner/companies/${c.body.id}/login-as`, null, own);
    assert.equal(as.status, 200);
    assert.equal((await call('GET', '/api/hr/employees', null, as.body.accessToken)).status, 200);
    const list = (await call('GET', '/api/owner/companies', null, own)).body;
    assert.equal(list.find((x) => x.id === c.body.id).users, 2);
    assert.equal((await call('GET', '/api/owner/overview', null, own)).body.companies, list.length);
  });

  await test('per-user modules: super admin assigns from the licence, API and workspace follow', async () => {
    const own = (await call('POST', '/api/owner/login', { email: 'boss@platform.test', password: 'ownerpass1' })).body.token;
    const c = (await call('POST', '/api/owner/companies', { companyName: 'Module Co', name: 'Mona', email: 'mona@mod.test', password: 'password123', modules: ['crm', 'hr', 'reports'] }, own)).body;
    const login = (email) => call('POST', '/api/auth/login', { email, password: 'password123' });
    const mona = (await login('mona@mod.test')).body.accessToken;

    // A new user limited to CRM: the workspace lists only CRM, and the rest of the plan is refused.
    const u = await call('POST', '/api/users', { name: 'Sam Sales', email: 'sam@mod.test', password: 'password123', role: 'sales', modules: ['crm'] }, mona);
    assert.equal(u.status, 201, JSON.stringify(u.body));
    assert.deepEqual(u.body.modules, ['crm']);
    const sl = (await login('sam@mod.test')).body;
    assert.deepEqual(sl.workspace.modules, ['crm']);
    assert.deepEqual(sl.workspace.licensed.map((m) => m.key), ['crm', 'hr', 'reports']);
    const sam = sl.accessToken;
    assert.equal((await call('GET', '/api/leads', null, sam)).status, 200);
    const denied = await call('GET', '/api/reports/funnel', null, sam);
    assert.equal(denied.status, 403);
    assert.equal(denied.body.details.code, 'module_not_assigned');
    assert.match(denied.body.error, /Reports.*super admin/);
    assert.equal((await call('GET', '/api/reports/dashboard', null, sam)).status, 200); // part of every plan

    // Only modules in the plan, only by a super admin, never narrowing a super admin.
    const bad = await call('PATCH', `/api/users/${u.body.id}`, { modules: ['crm', 'ads'] }, mona);
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /Ads Manager/);
    const ad = (await call('POST', '/api/users', { name: 'Ari Admin', email: 'ari@mod.test', password: 'password123', role: 'admin', modules: ['hr'] }, mona)).body;
    const ari = (await login('ari@mod.test')).body.accessToken;
    assert.equal((await call('PATCH', `/api/users/${u.body.id}`, { modules: null }, ari)).status, 403);
    assert.equal((await call('GET', '/api/leads', null, ari)).status, 403); // admin limited to HR
    assert.equal((await call('GET', '/api/hr/employees', null, ari)).status, 200);
    assert.equal((await call('GET', '/api/users', null, ari)).status, 200); // user management is not a module
    const monaId = (await call('GET', '/api/auth/me', null, mona)).body.id;
    assert.equal((await call('PATCH', `/api/users/${monaId}`, { modules: ['hr'] }, mona)).status, 400);

    // Changes apply on the next request: all modules (null), then none.
    assert.equal((await call('PATCH', `/api/users/${u.body.id}`, { modules: null }, mona)).status, 200);
    assert.equal((await call('GET', '/api/reports/funnel', null, sam)).status, 200);
    assert.deepEqual((await call('GET', '/api/auth/me', null, sam)).body.workspace.modules, ['crm', 'hr', 'reports']);
    assert.equal((await call('GET', '/api/users', null, mona)).body.find((x) => x.email === 'sam@mod.test').modules, null);
    assert.deepEqual((await call('PATCH', `/api/users/${u.body.id}`, { modules: [] }, mona)).body.modules, []);
    assert.equal((await call('GET', '/api/leads', null, sam)).status, 403);

    // The owner's licence still wins: a module taken off the plan is gone even for users given it.
    assert.equal((await call('PATCH', `/api/users/${ad.id}`, { modules: ['hr', 'crm'] }, mona)).status, 200);
    assert.equal((await call('GET', '/api/leads', null, ari)).status, 200);
    assert.equal((await call('PATCH', `/api/owner/companies/${c.id}`, { modules: ['hr', 'reports'] }, own)).status, 200);
    const gone = await call('GET', '/api/leads', null, ari);
    assert.equal(gone.status, 403);
    assert.equal(gone.body.details.code, 'module_disabled');
    assert.deepEqual((await call('GET', '/api/auth/me', null, ari)).body.workspace.modules, ['hr']);
  });

  await test('platform admins manage clients and their modules from inside the panel', async () => {
    assert.equal((await call('GET', '/api/auth/me', null, admin)).body.platformAdmin, true);
    assert.equal((await call('GET', '/api/auth/me', null, salesTok)).body.platformAdmin, false);
    // Not listed, or not a super admin: no client console.
    assert.equal((await call('POST', '/api/auth/owner-token', null, salesTok)).status, 403);
    const mona = (await call('POST', '/api/auth/login', { email: 'mona@mod.test', password: 'password123' })).body.accessToken;
    assert.equal((await call('POST', '/api/auth/owner-token', null, mona)).status, 403);

    const own = (await call('POST', '/api/auth/owner-token', null, admin)).body.token;
    assert.deepEqual((await call('GET', '/api/owner/me', null, own)).body, { name: 'Ann Admin', email: 'ann@acme.test', viaPanel: true });
    assert.equal((await call('GET', '/api/leads', null, own)).status, 401); // an owner token is not a company token
    assert.equal((await call('POST', '/api/owner/change-password', { currentPassword: 'password123', newPassword: 'password456' }, own)).status, 400);
    const c = await call('POST', '/api/owner/companies', { companyName: 'Panel Client', name: 'Pia Panel', email: 'pia@panel.test', password: 'password123', modules: ['crm', 'reports'] }, own);
    assert.equal(c.status, 201, JSON.stringify(c.body));
    assert.deepEqual((await call('POST', '/api/auth/login', { email: 'pia@panel.test', password: 'password123' })).body.workspace.modules, ['crm', 'reports']);
    assert.deepEqual((await call('PATCH', `/api/owner/companies/${c.body.id}`, { modules: ['crm'] }, own)).body.modules, ['crm']);

    // Demoting a platform admin ends their client access straight away, even with a token already issued.
    const pat = await call('POST', '/api/users', { name: 'Pat Platform', email: 'pat@acme.test', password: 'password123', role: 'super_admin' }, admin);
    assert.equal(pat.status, 201);
    const patTok = (await call('POST', '/api/auth/login', { email: 'pat@acme.test', password: 'password123' })).body.accessToken;
    const patOwn = (await call('POST', '/api/auth/owner-token', null, patTok)).body.token;
    assert.equal((await call('GET', '/api/owner/companies', null, patOwn)).status, 200);
    assert.equal((await call('PATCH', `/api/users/${pat.body.id}`, { role: 'manager' }, admin)).status, 200);
    assert.equal((await call('GET', '/api/owner/companies', null, patOwn)).status, 401);
  });

  await test('desktop activation: key, device limit, check-in, revoke, key rotation', async () => {
    const own = (await call('POST', '/api/owner/login', { email: 'boss@platform.test', password: 'ownerpass1' })).body.token;
    const c = (await call('POST', '/api/owner/companies', { companyName: 'Desk Co', name: 'Dev', email: 'dev@desk.test', password: 'password123', modules: ['crm'], maxDevices: 1 }, own)).body;
    assert.equal((await call('POST', '/api/activate', { key: 'AAAA-BBBB-CCCC-DDDD', deviceId: 'pc-00000001' })).status, 404);
    const act = await call('POST', '/api/activate', { key: c.activationKey.toLowerCase(), deviceId: 'pc-00000001', deviceName: 'Front desk' });
    assert.equal(act.status, 201, JSON.stringify(act.body));
    assert.deepEqual(act.body.company.modules, ['crm']);
    assert.equal((await call('POST', '/api/activate', { key: c.activationKey, deviceId: 'pc-00000002' })).status, 403); // maxDevices 1
    const check = (secret = act.body.deviceSecret) => call('POST', '/api/activate/check', { companyId: c.id, deviceId: 'pc-00000001', deviceSecret: secret }).then((r) => r.body.status);
    assert.equal(await check(), 'ok');
    assert.equal(await check('wrong'), 'unknown');

    // Rotating the key keeps activated computers working but the old key stops activating new ones.
    const rotated = (await call('POST', `/api/owner/companies/${c.id}/activation-key`, null, own)).body.activationKey;
    assert.notEqual(rotated, c.activationKey);
    assert.equal(await check(), 'ok');
    assert.equal((await call('POST', '/api/activate', { key: c.activationKey, deviceId: 'pc-00000003' })).status, 404);

    const detail = (await call('GET', `/api/owner/companies/${c.id}`, null, own)).body;
    assert.equal(detail.deviceList.length, 1);
    assert.equal(detail.deviceList[0].name, 'Front desk');
    await call('PATCH', `/api/owner/devices/${detail.deviceList[0]._id}`, { revoked: true }, own);
    assert.equal(await check(), 'revoked');
    // A revoked computer cannot sign in either.
    const r = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Device-Id': 'pc-00000001' }, body: JSON.stringify({ email: 'dev@desk.test', password: 'password123' }) });
    assert.equal(r.status, 403);
    await call('PATCH', `/api/owner/companies/${c.id}`, { status: 'suspended' }, own);
    await call('PATCH', `/api/owner/devices/${detail.deviceList[0]._id}`, { revoked: false }, own);
    assert.equal(await check(), 'blocked');
  });

  await test('custom domains: DNS records, verification, branding and login restricted to the tenant', async () => {
    const http = require('http');
    const M = require('../src/models');
    // Node fetch cannot set Host, so use http.request for host-based checks.
    const hostCall = (method, path, host, body) => new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : undefined;
      const req = http.request(base + path, { method, headers: { Host: host, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (res) => {
        let t = ''; res.on('data', (d) => { t += d; }); res.on('end', () => resolve({ status: res.statusCode, body: t ? JSON.parse(t) : null }));
      });
      req.on('error', reject); req.end(data);
    });
    const own = (await call('POST', '/api/owner/login', { email: 'boss@platform.test', password: 'ownerpass1' })).body.token;
    const c = (await call('POST', '/api/owner/companies', { companyName: 'Domain Co', name: 'Dee', email: 'dee@dom.test', password: 'password123', branding: { appName: 'Dee CRM' } }, own)).body;
    assert.equal((await call('POST', `/api/owner/companies/${c.id}/domains`, { host: 'not a domain' }, own)).status, 400);
    const d = await call('POST', `/api/owner/companies/${c.id}/domains`, { host: 'https://CRM.Dee-Client.test/login' }, own);
    assert.equal(d.status, 201);
    assert.equal(d.body.host, 'crm.dee-client.test');
    assert.deepEqual(d.body.records.map((x) => x.type), ['CNAME', 'TXT']);
    assert.equal((await call('POST', `/api/owner/companies/${c.id}/domains`, { host: 'crm.dee-client.test' }, own)).status, 201); // idempotent
    const other = (await call('POST', '/api/owner/companies', { companyName: 'Other Dom', name: 'Ola', email: 'ola@dom.test', password: 'password123' }, own)).body;
    assert.equal((await call('POST', `/api/owner/companies/${other.id}/domains`, { host: 'crm.dee-client.test' }, own)).status, 409);
    // No TXT record exists for a .test domain, so verification fails.
    assert.equal((await call('POST', `/api/owner/companies/${c.id}/domains/crm.dee-client.test/verify`, null, own)).status, 400);
    assert.equal((await call('GET', '/api/domains/allowed?domain=crm.dee-client.test')).status, 404);

    // Simulate a passed DNS check.
    await M.Company.updateOne({ _id: c.id, 'domains.host': 'crm.dee-client.test' }, { $set: { 'domains.$.verified': true } });
    require('../src/services/tenants').invalidate(c.id);
    assert.equal((await call('GET', '/api/domains/allowed?domain=crm.dee-client.test')).status, 200);
    const t = await hostCall('GET', '/api/tenant', 'crm.dee-client.test');
    assert.equal(t.body.tenant.branding.appName, 'Dee CRM');
    assert.equal(t.body.signup, false);
    assert.equal((await hostCall('POST', '/api/auth/register', 'crm.dee-client.test', { companyName: 'Sneaky', name: 'Sam', email: 'sam@x.test', password: 'password123' })).status, 403);
    assert.equal((await hostCall('POST', '/api/auth/login', 'crm.dee-client.test', { email: 'dee@dom.test', password: 'password123' })).status, 200);
    assert.equal((await hostCall('POST', '/api/auth/login', 'crm.dee-client.test', { email: 'ann@acme.test', password: 'password123' })).status, 401);
    assert.equal((await call('GET', '/api/tenant')).body.tenant, null);
    assert.equal((await call('DELETE', `/api/owner/companies/${c.id}/domains/crm.dee-client.test`, null, own)).status, 204);
    assert.equal((await call('GET', '/api/domains/allowed?domain=crm.dee-client.test')).status, 404);
  });

  console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
  server.close();
  await mongoose.disconnect();
  await mongod.stop();
})().catch((e) => { console.error(e); process.exit(1); });
