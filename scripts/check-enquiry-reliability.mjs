#!/usr/bin/env node
/**
 * Tests for the enquiry reliability work (Cumulus design, Dec 2026): the enquiry store
 * (src/lib/enquiryStore.ts), /api/contact's success rule and test mode, and /api/enquiries/health.
 * Run: npm run test:enquiries
 *
 * SMTP2GO and YourTradeQuotes are local node:http stubs on 127.0.0.1, and global fetch refuses any other host,
 * so nothing can reach a real provider or the live site. The store writes to a temp folder.
 */
import http from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' ? input : input.url);
  if (url.hostname !== '127.0.0.1') throw new Error(`blocked non-loopback fetch to ${url.hostname}`);
  return realFetch(input, init);
};

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`ok   ${name}`);
  } catch (err) {
    failures.push(name);
    console.error(`FAIL ${name}\n     ${err && err.message}`);
  }
}
const assert = (c, m) => { if (!c) throw new Error(m); };
const eq = (a, e, m) => { if (JSON.stringify(a) !== JSON.stringify(e)) throw new Error(`${m}: expected ${JSON.stringify(e)}, got ${JSON.stringify(a)}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function startStub(path) {
  const stub = { requests: [], handler: (req, res) => res.end('{}') };
  stub.server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      stub.requests.push({ headers: req.headers, body });
      stub.handler(req, res);
    });
  });
  return new Promise((resolve) => stub.server.listen(0, '127.0.0.1', () => {
    stub.url = `http://127.0.0.1:${stub.server.address().port}${path}`;
    stub.reset = (h) => { stub.requests = []; stub.handler = h; };
    stub.close = () => { stub.server.closeAllConnections?.(); return new Promise((r) => stub.server.close(r)); };
    resolve(stub);
  }));
}
const reply = (status, body) => (req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

const smtp = await startStub('/v3/email/send');
const ytq = await startStub('/submitEnquiry');
const hook = await startStub('/alert');
const TOKEN = 'monitor-token-for-tests-only-0123456789';
const DATA = mkdtempSync(join(tmpdir(), 'enquiries-'));
Object.assign(process.env, {
  SMTP2GO_API_KEY: 'dummy-smtp-key-for-tests', SMTP2GO_ENDPOINT: smtp.url,
  YTQ_SECRET_KEY: 'dummy-ytq-key-for-tests', YTQ_ENDPOINT: ytq.url,
  CONTACT_TO: 'client@example.com', MONITOR_TOKEN: TOKEN, MONITOR_EMAIL: 'monitor@example.com',
  ENQUIRY_DATA_DIR: DATA,
});
process.env.ALERT_WEBHOOK_URL = hook.url;

const { POST } = await import('../src/pages/api/contact.ts');
const { GET } = await import('../src/pages/api/enquiries/health.ts');
const { POST: MAINT } = await import('../src/pages/api/enquiries/maintenance.ts');
const { purgeTestLines } = await import('../src/lib/enquiryStore.ts');

const visitor = { name: 'Jane Smith', email: 'jane@example.com', phone: '07700 900123', postcode: 'GU1 1AA', message: 'New slab', page: '/contact', _honeypot: '' };
function req(fields = visitor, headers = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  return new Request('http://127.0.0.1/api/contact', { method: 'POST', body: fd, headers });
}
const lines = () => {
  let text = '';
  try { text = readFileSync(join(DATA, 'enquiries.jsonl'), 'utf8'); } catch { return []; }
  return text.trim().split('\n').filter(Boolean).flatMap((l) => { try { return [JSON.parse(l)]; } catch { return []; } });
};
const ofId = (id) => lines().filter((l) => l.id === id);
const smtpOk = reply(200, { data: { succeeded: 1, failed: 0, email_id: 'smtp-abc' } });
const logs = [];
const origErr = console.error, origLog = console.log;
const health = (q = '', auth = `Bearer ${TOKEN}`) =>
  GET({ request: new Request(`http://127.0.0.1/api/enquiries/health${q}`, { headers: auth ? { authorization: auth } : {} }) });
// Capture the handler's console output (checked at the end for personal data), restored before each result line.
const quiet = () => { console.error = (...a) => logs.push(a.join(' ')); console.log = (...a) => logs.push(a.join(' ')); };
const loud = () => { console.error = origErr; console.log = origLog; };
let testId;

await test('success: stored before the email, then marked sent with the SMTP2GO id; {ok:true}', async () => {
  smtp.reset(smtpOk); ytq.reset(reply(200, { success: true }));
  quiet();
  const res = await POST({ request: req() });
  const data = await res.json();
  await sleep(300);
  loud();
  eq(res.status, 200, 'status');
  eq([data.ok, data.success], [true, true], 'flags');
  const l = ofId(data.id);
  eq(l[0].type, 'enquiry', 'first line is the enquiry'); eq(l[0].email_status, 'pending', 'written as pending');
  eq(l[0].name, 'Jane Smith', 'fields stored'); eq(l[0].is_test, false, 'not a test');
  const st = l.find((x) => x.type === 'status' && x.email_status);
  eq(st.email_status, 'sent', 'then sent'); eq(st.provider_id, 'smtp-abc', 'provider id');
  assert(l.some((x) => x.ytq_status === 'delivered'), 'YTQ outcome recorded');
  const sent = JSON.parse(smtp.requests[0].body);
  eq(sent.to, ['client@example.com'], 'to'); eq(sent.bcc, ['elaycock@cumulusdigital.co.uk'], 'bcc kept on real enquiries');
});

await test('provider error (HTTP 500): stored, marked failed, 502 with phone and email', async () => {
  smtp.reset(reply(500, { data: { error: 'boom' } })); ytq.reset(reply(200, { success: true }));
  quiet();
  const res = await POST({ request: req() });
  const data = await res.json();
  await sleep(100);
  loud();
  eq(res.status, 502, 'status'); eq(data.ok, false, 'ok'); eq(data.stored, true, 'stored');
  assert(/01483 323568/.test(data.error) && /info@surreycontracting\.co\.uk/.test(data.error), 'phone and email in the message');
  eq(ofId(data.id).find((l) => l.type === 'status' && l.email_status).email_status, 'failed', 'marked failed');
});

await test('provider HTTP 200 with failure body (succeeded 0, failed 1): failure', async () => {
  smtp.reset(reply(200, { data: { succeeded: 0, failed: 1, failures: ['rejected'] } }));
  quiet();
  const res = await POST({ request: req() });
  loud();
  eq(res.status, 502, 'status'); eq((await res.json()).ok, false, 'ok');
});

await test('provider HTTP 200 with partial failure (succeeded 1, failed 1): failure', async () => {
  smtp.reset(reply(200, { data: { succeeded: 1, failed: 1 } }));
  quiet();
  const res = await POST({ request: req() });
  loud();
  eq(res.status, 502, 'status');
});

await test('provider HTTP 200 with a non-JSON body: failure', async () => {
  smtp.reset((r, res) => { res.writeHead(200); res.end('<html>gateway</html>'); });
  quiet();
  const res = await POST({ request: req() });
  loud();
  eq(res.status, 502, 'status');
});

await test('provider unreachable: stored, 502', async () => {
  const saved = process.env.SMTP2GO_ENDPOINT;
  process.env.SMTP2GO_ENDPOINT = 'http://127.0.0.1:9/v3/email/send';
  quiet();
  const res = await POST({ request: req() });
  const data = await res.json();
  loud();
  process.env.SMTP2GO_ENDPOINT = saved;
  eq(res.status, 502, 'status'); eq(data.stored, true, 'stored');
});

await test('missing SMTP2GO_API_KEY: still stored, 503 with phone and email', async () => {
  const saved = process.env.SMTP2GO_API_KEY;
  delete process.env.SMTP2GO_API_KEY;
  smtp.reset(smtpOk);
  quiet();
  const res = await POST({ request: req() });
  const data = await res.json();
  loud();
  process.env.SMTP2GO_API_KEY = saved;
  eq(res.status, 503, 'status'); eq(data.stored, true, 'stored'); eq(smtp.requests.length, 0, 'no SMTP call');
  assert(/01483 323568/.test(data.error), 'phone');
});

await test('store failure (data dir unwritable), email accepted: 200, STORE_FAILED logged, alert sent', async () => {
  const blocker = join(DATA, 'not-a-dir');
  writeFileSync(blocker, 'x');
  process.env.ENQUIRY_DATA_DIR = join(blocker, 'sub');
  smtp.reset(smtpOk); hook.reset(reply(200, {}));
  quiet();
  const res = await POST({ request: req() });
  const data = await res.json();
  await sleep(200);
  loud();
  process.env.ENQUIRY_DATA_DIR = DATA;
  eq(res.status, 200, 'status'); eq([data.ok, data.success, data.stored], [true, true, false], 'flags');
  eq(smtp.requests.length, 1, 'email sent');
  assert(JSON.parse(smtp.requests[0].body).text_body.includes('NOT stored'), 'email says it was not stored');
  assert(logs.includes(`STORE_FAILED ${data.id}`), 'STORE_FAILED <id> logged');
  const mine = hook.requests.filter((r) => JSON.parse(r.body).id === data.id);
  eq(mine.length, 1, 'one alert for this enquiry');
  eq(JSON.parse(mine[0].body).event, 'store_failed', 'alert event');
  assert(!mine[0].body.includes('Jane'), 'alert carries no enquiry content');
});

await test('store failure and email failure: 502 with phone, alert sent', async () => {
  const blocker = join(DATA, 'not-a-dir-2');
  writeFileSync(blocker, 'x');
  process.env.ENQUIRY_DATA_DIR = join(blocker, 'sub');
  smtp.reset(reply(500, {})); hook.reset(reply(200, {}));
  quiet();
  const res = await POST({ request: req() });
  const data = await res.json();
  await sleep(200);
  loud();
  process.env.ENQUIRY_DATA_DIR = DATA;
  eq(res.status, 502, 'status'); eq(data.ok, false, 'ok');
  assert(/01483 323568/.test(data.error), 'phone');
  eq(hook.requests.map((r) => JSON.parse(r.body)).find((a) => a.id === data.id).event, 'email_failed', 'alert event');
});

await test('provider error alerts via ALERT_WEBHOOK_URL', async () => {
  smtp.reset(reply(500, {})); hook.reset(reply(200, {}));
  quiet();
  const { id } = await (await POST({ request: req() })).json();
  await sleep(200);
  loud();
  const mine = hook.requests.map((r) => JSON.parse(r.body)).filter((a) => a.id === id);
  eq(mine.length, 1, 'one alert'); eq([mine[0].event, mine[0].stored], ['email_failed', true], 'alert body');
});

await test('honeypot: stored as spam, not emailed, not relayed, 200', async () => {
  smtp.reset(smtpOk); ytq.reset(reply(200, {}));
  quiet();
  const res = await POST({ request: req({ ...visitor, _honeypot: 'http://spam.example', email: 'not-an-email' }) });
  const data = await res.json();
  await sleep(200);
  loud();
  eq(res.status, 200, 'status'); eq(data.ok, true, 'ok');
  const l = ofId(data.id);
  eq(l.length, 1, 'one line'); eq([l[0].is_spam, l[0].email_status], [true, 'skipped'], 'spam row');
  eq(smtp.requests.length, 0, 'no email'); eq(ytq.requests.length, 0, 'no YTQ');
});

await test('test header: monitor recipient, [TEST] subject, no BCC, no YTQ, stored as is_test', async () => {
  smtp.reset(smtpOk); ytq.reset(reply(200, { success: true }));
  quiet();
  const res = await POST({ request: req({ ...visitor, name: 'Cumulus Monitor' }, { 'x-enquiry-test': TOKEN }) });
  const data = await res.json();
  await sleep(300);
  loud();
  eq(res.status, 200, 'status'); eq(data.success, true, 'success');
  const m = JSON.parse(smtp.requests[0].body);
  eq(m.to, ['monitor@example.com'], 'to'); eq(m.bcc, undefined, 'no bcc'); eq(m.custom_headers, undefined, 'no reply-to');
  assert(m.subject.startsWith('[TEST] '), 'subject prefix');
  eq(ytq.requests.length, 0, 'never relayed to YTQ');
  eq(ofId(data.id)[0].is_test, true, 'is_test stored');
  testId = data.id;
});

await test('test header with a wrong token: 403, nothing sent or stored', async () => {
  smtp.reset(smtpOk); ytq.reset(reply(200, {}));
  const before = lines().length;
  const res = await POST({ request: req(visitor, { 'x-enquiry-test': 'wrong' }) });
  await sleep(100);
  eq(res.status, 403, 'status'); eq(smtp.requests.length, 0, 'no email'); eq(ytq.requests.length, 0, 'no YTQ');
  eq(lines().length, before, 'nothing stored');
});

await test('test header when MONITOR_TOKEN is unset: 403', async () => {
  const saved = process.env.MONITOR_TOKEN;
  delete process.env.MONITOR_TOKEN;
  const res = await POST({ request: req(visitor, { 'x-enquiry-test': saved }) });
  process.env.MONITOR_TOKEN = saved;
  eq(res.status, 403, 'status');
});

await test('health: 401 without or with a wrong token', async () => {
  eq((await health('', '')).status, 401, 'no token');
  eq((await health('', 'Bearer nope')).status, 401, 'wrong token');
});

await test('health: reports the test enquiry and real figures, never content', async () => {
  const res = await health(`?id=${testId}`);
  const h = await res.json();
  eq(res.status, 200, 'status');
  eq(h.storeWritable, true, 'storeWritable'); eq(h.emailKeyPresent, true, 'emailKeyPresent');
  eq(h.test, { found: true, emailStatus: 'sent', providerId: 'smtp-abc' }, 'test block');
  assert(h.realLast7d >= 5, 'real enquiries counted');
  assert(h.unsentCount >= 4, 'failed enquiries counted as unsent');
  assert(!JSON.stringify(h).includes('Jane') && !JSON.stringify(h).includes('jane@'), 'no content');
});

await test('health: a real enquiry id is not reported as a test', async () => {
  const realId = lines().find((l) => l.type === 'enquiry' && !l.is_test).id;
  eq((await (await health(`?id=${realId}`)).json()).test.found, false, 'found');
});

await test('validation failure: nothing stored', async () => {
  const before = lines().length;
  quiet();
  await POST({ request: req({ ...visitor, email: 'bad' }) });
  loud();
  eq(lines().length, before, 'nothing stored');
});

await test('health: spamCount counts honeypot hits; spam is not a real enquiry', async () => {
  const h = await (await health()).json();
  eq(h.spamCount, 1, 'spamCount');
  const real = lines().filter((l) => l.type === 'enquiry' && !l.is_test && !l.is_spam).length;
  eq(h.realLast7d, real, 'realLast7d excludes spam and tests');
});

await test('maintenance: 401 without token; purges test lines older than 7 days, keeps real, spam and recent tests', async () => {
  eq((await MAINT({ request: new Request('http://127.0.0.1/api/enquiries/maintenance', { method: 'POST' }) })).status, 401, 'no token');
  const old = new Date(Date.now() - 8 * 864e5).toISOString();
  const oldReal = new Date(Date.now() - 400 * 864e5).toISOString();
  const extra = [
    { type: 'enquiry', id: 'old-test', created_at: old, is_test: true, email_status: 'pending' },
    { type: 'status', id: 'old-test', at: old, email_status: 'sent' },
    { type: 'enquiry', id: 'old-real', created_at: oldReal, is_test: false, email_status: 'pending' },
  ].map((o) => JSON.stringify(o)).join('\n') + '\nnot json\n';
  writeFileSync(join(DATA, 'enquiries.jsonl'), readFileSync(join(DATA, 'enquiries.jsonl'), 'utf8') + extra);
  const total = readFileSync(join(DATA, 'enquiries.jsonl'), 'utf8').trim().split('\n').length;
  const res = await MAINT({ request: new Request('http://127.0.0.1/api/enquiries/maintenance', { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } }) });
  eq(await res.json(), { ok: true, testPurged: 1 }, 'body');
  const after = readFileSync(join(DATA, 'enquiries.jsonl'), 'utf8').trim().split('\n');
  eq(after.length, total - 2, 'two lines removed');
  assert(!after.some((l) => l.includes('old-test')), 'old test lines gone');
  assert(after.some((l) => l.includes('old-real')), 'old real line kept (retention TODO)');
  assert(after.includes('not json'), 'unparseable line kept');
  assert(ofId(testId).length >= 2, 'recent test kept');
  eq(await purgeTestLines(), 0, 'second run removes nothing');
});

await test('purge and appends interleave without losing lines', async () => {
  smtp.reset(smtpOk);
  quiet();
  const before = lines().length;
  const results = await Promise.all([POST({ request: req() }), purgeTestLines(), POST({ request: req() }), purgeTestLines()]);
  await sleep(300);
  loud();
  const ids = await Promise.all([results[0].json(), results[2].json()]);
  for (const { id } of ids) eq(ofId(id).filter((l) => l.type === 'enquiry').length, 1, 'enquiry kept');
  assert(lines().length >= before + 4, 'appends survived');
});

await test('no log line carries visitor details', () => {
  assert(logs.every((l) => !l.includes('jane@example.com') && !l.includes('07700')), 'a log line carried personal data');
});

await smtp.close();
await ytq.close();
await hook.close();
rmSync(DATA, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.error('check-enquiry-reliability: FAILED');
  process.exit(1);
}
console.log('check-enquiry-reliability: all checks passed');
