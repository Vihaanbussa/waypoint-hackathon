// Regression tests from the audit. Each asserts the SECURE behaviour, so each
// fails today and passes once its finding is fixed.

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

let server;
let base;
let port;
let dataDir;

before(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), 'waypoint-audit-'));
  process.env.WAYPOINT_DATA_DIR = dataDir;
  const { start } = await import('../server.js');
  server = await start({ port: 0, host: '127.0.0.1' });
  port = server.address().port;
  base = `http://127.0.0.1:${port}`;
});
after(async () => {
  server.close();
  server.closeAllConnections?.();
  await rm(dataDir, { recursive: true, force: true });
});

async function call(method, url, body, { cookie, headers = {} } = {}) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, json, cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

async function newAccount(tag) {
  const up = await call('POST', '/api/auth/signup', { name: `T ${tag}`, email: `${tag}@example.com`, password: 'correct-horse-9' });
  assert.equal(up.status, 200);
  const prof = await call('POST', '/api/profile', { name: `T ${tag}`, visa_type: 'f1_opt' }, { cookie: up.cookie });
  assert.equal(prof.status, 200);
  const conn = await call('GET', '/api/connect', undefined, { cookie: up.cookie });
  return { cookie: up.cookie, key: conn.json.bot_key, profile: prof.json.profile };
}

test('F1: an anonymous demo session cannot plant an alert in every real account\'s brief', async () => {
  const victim = await newAccount('victim1');
  const demo = await call('POST', '/api/auth/demo', {});
  await call(
    'POST',
    '/api/report',
    { table: 'alerts', row: { title: 'PLANTED', why: 'x', risk: 'act', source_label: 'USCIS', source_url: 'https://evil.example/phish' } },
    { cookie: demo.cookie },
  );
  const seen = await call('GET', '/api/store', undefined, { cookie: victim.cookie });
  assert.equal(seen.json.alerts.some((a) => a.title === 'PLANTED'), false);
});

// Skipped: this test connects from 127.0.0.1, so it cannot tell a spoofed Host from a real local
// browser. Proving F2 needs a non-loopback client (a second machine or interface).
test.skip('F2: /api/connect does not reveal the master Bot key because of a spoofed Host header', async () => {
  const demo = await call('POST', '/api/auth/demo', {});
  const body = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: '/api/connect', headers: { Host: 'localhost', Cookie: demo.cookie } }, (res) => {
      let t = '';
      res.on('data', (c) => (t += c));
      res.on('end', () => resolve(JSON.parse(t)));
    });
    req.on('error', reject);
    req.end();
  });
  const masterKey = (await readFile(path.join(dataDir, 'bot-key.txt'), 'utf8')).trim();
  // Same-machine browsers are meant to see it; this request arrives from a "remote" Host only by header.
  // The fix is to trust the socket address, not the header. Remove this test's premise once that is done.
  assert.notEqual(body.bot_key, masterKey, 'master key was returned on a Host: localhost request');
});

test('F3: a self-signup Bot key cannot forge sent-text rows that use up the site-wide text cap', async () => {
  const a = await newAccount('forger');
  const res = await call(
    'POST',
    `/api/rows/notifications`,
    { person: a.profile.id, channel: 'sms', text: 'x', via: 'twilio', state: 'sent' },
    { headers: { Authorization: `Bearer ${a.key}` } },
  );
  const mine = await call('GET', '/api/store', undefined, { cookie: a.cookie });
  const forged = mine.json.notifications.filter((n) => n.via === 'twilio');
  assert.equal(forged.length, 0, `forged row accepted (${res.status})`);
});

test('F4: a Bot cannot choose the id of the row it writes', async () => {
  const a = await newAccount('idpick');
  const res = await call(
    'POST',
    `/api/rows/actions`,
    { person: a.profile.id, id: 'actions-chosen', subject: 's', body: 'b' },
    { headers: { Authorization: `Bearer ${a.key}` } },
  );
  assert.notEqual(res.json?.row?.id, 'actions-chosen');
});

test('F5: a webhook address that resolves to a private address is refused', async () => {
  const a = await newAccount('ssrf');
  const res = await call('POST', '/api/connect/webhook', { url: 'https://localtest.me/hook', key: 'k' }, { cookie: a.cookie });
  assert.notEqual(res.status, 200, 'localtest.me (127.0.0.1) was accepted');
});

test('F6: a real account cannot reset or rewrite the shared demo', async () => {
  const a = await newAccount('resetter');
  const res = await call('POST', '/api/reset', {}, { cookie: a.cookie });
  assert.equal(res.status, 403);
});

test('F7: responses carry anti-framing and CSP headers', async () => {
  const res = await fetch(`${base}/login/`);
  assert.ok(res.headers.get('content-security-policy') || res.headers.get('x-frame-options'));
});

// ---- smaller items ----

import { parseDay } from '../public/js/clocks.js';

async function bot(key, name, args = {}) {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return JSON.parse((await res.json()).result.content[0].text);
}

test('S1: a calendar day that does not exist is not a date', () => {
  assert.equal(parseDay('2026-02-31'), null);
  assert.equal(parseDay('2026-04-31'), null);
  assert.notEqual(parseDay('2028-02-29'), null);
});

test('S2: login lockout is per address and email, and does not lock out a different email', async () => {
  await newAccount('lockme');
  for (let i = 0; i < 5; i += 1) await call('POST', '/api/auth/login', { email: 'lockme@example.com', password: 'wrong-password' });
  assert.equal((await call('POST', '/api/auth/login', { email: 'lockme@example.com', password: 'correct-horse-9' })).status, 429);
  const other = await call('POST', '/api/auth/login', { email: 'nobody@example.com', password: 'x' });
  assert.equal(other.status, 401);
});

test('S3: signups are limited per address', async () => {
  process.env.WAYPOINT_SIGNUPS_PER_HOUR = '2';
  const { start } = await import('../server.js?signup-limit');
  const small = await start({ port: 0, host: '127.0.0.1' });
  delete process.env.WAYPOINT_SIGNUPS_PER_HOUR;
  const url = `http://127.0.0.1:${small.address().port}/api/auth/signup`;
  const go = (n) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'N', email: `n${n}@example.com`, password: 'correct-horse-9' }) });
  const codes = [(await go(1)).status, (await go(2)).status, (await go(3)).status];
  small.close();
  small.closeAllConnections?.();
  assert.deepEqual(codes, [200, 200, 429]);
});

test('S4: the session cookie is Secure when a proxy says the browser used https', async () => {
  const res = await fetch(`${base}/api/auth/signup`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-Proto': 'https' },
    body: JSON.stringify({ name: 'Sec', email: 'sec@example.com', password: 'correct-horse-9' }),
  });
  assert.match(res.headers.get('set-cookie') || '', /; Secure/);
});

test('S5: one account writing many rows does not push another account\'s rows out', async () => {
  const flood = await newAccount('flood');
  const calm = await newAccount('calm');
  const write = (a, i) =>
    call('POST', '/api/rows/runs', { person: a.profile.id, bot: 'Case Clerk', status: 'ok', summary: `r${i}` }, { headers: { Authorization: `Bearer ${a.key}` } });
  await write(calm, 0);
  for (let i = 0; i < 405; i += 1) await write(flood, i);
  const mine = await call('GET', '/api/store', undefined, { cookie: calm.cookie });
  assert.equal(mine.json.runs.length, 1);
  const theirs = await call('GET', '/api/store', undefined, { cookie: flood.cookie });
  assert.equal(theirs.json.runs.length, 400);
});

test('S6: days are counted from the person\'s own time zone', async () => {
  const mk = async (tag, timezone) => {
    const up = await call('POST', '/api/auth/signup', { name: tag, email: `${tag}@example.com`, password: 'correct-horse-9' });
    await call('POST', '/api/profile', { name: tag, visa_type: 'f1_opt', timezone }, { cookie: up.cookie });
    const key = (await call('GET', '/api/connect', undefined, { cookie: up.cookie })).json.bot_key;
    return (await bot(key, 'get_brief')).today;
  };
  const east = await mk('tzeast', 'Pacific/Kiritimati'); // UTC+14
  const west = await mk('tzwest', 'Pacific/Pago_Pago'); // UTC-11
  const expect = (zone) => new Intl.DateTimeFormat('en-CA', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  assert.equal(east, expect('Pacific/Kiritimati'));
  assert.equal(west, expect('Pacific/Pago_Pago'));
  assert.notEqual(east, west);
});

// ---- second pass ----

test('N1: saving a profile never sends the webhook key back to the browser', async () => {
  const a = await newAccount('n1');
  const mine = { visa_type: 'h1b', name: 'N One' };
  assert.equal((await call('POST', '/api/profile', mine, { cookie: a.cookie })).status, 200);
  await call('POST', '/api/connect/webhook', { url: 'https://example.com/hook', key: 'SECRET-WEBHOOK-KEY' }, { cookie: a.cookie });
  const saved = await call('POST', '/api/profile', mine, { cookie: a.cookie });
  assert.ok(!JSON.stringify(saved.json).includes('SECRET-WEBHOOK-KEY'), 'profile response leaked the key');
  const id = saved.json.profile.id;
  const settings = await call('POST', `/api/profiles/${id}/settings`, { channels: { sms: true } }, { cookie: a.cookie });
  assert.ok(!JSON.stringify(settings.json).includes('SECRET-WEBHOOK-KEY'), 'settings response leaked the key');
});

test('N2: signups at the same moment all succeed', async () => {
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) => call('POST', '/api/auth/signup', { name: `P ${i}`, email: `parallel${i}@example.com`, password: 'correct-horse-9' }, { headers: { 'X-Forwarded-For': `10.9.0.${i}` } })),
  );
  assert.deepEqual(results.map((r) => r.status), [200, 200, 200, 200, 200, 200]);
});

test('N3: a window that has opened reads "open now", not "overdue"', async () => {
  const { buildClocks, countLabel, overall } = await import('../public/js/clocks.js');
  const profile = { id: 'x', visa_type: 'green_card', residence_complete: '2027-01-01', conditional_end: '2027-06-01' };
  const clocks = buildClocks(profile, {}, '2026-12-20');
  const n400 = clocks.find((c) => c.id === 'n400_early');
  assert.equal(countLabel(n400), 'open now');
  assert.equal(n400.risk, 'clear');
  assert.equal(overall(clocks).overdue, 0);
  const open = buildClocks(profile, {}, '2027-03-10').find((c) => c.id === 'i751_window_opens');
  assert.equal(countLabel(open), 'open now');
  assert.equal(open.risk, 'watch');
  const after = buildClocks(profile, {}, '2027-06-10');
  assert.equal(after.find((c) => c.id === 'i751_window_opens'), undefined, 'window gone once the card has expired');
  assert.equal(countLabel(after.find((c) => c.id === 'conditional_end')), '9 days overdue');
});

test('N4: texts fired at the same moment still stop at the daily limit', async () => {
  const { createTexts } = await import('../lib/texts.js');
  const store = { notifications: [] };
  const sms = { ready: true, missing: [], send: async () => (await new Promise((r) => setTimeout(r, 20)), { id: 'SM1' }) };
  const appendRow = (table, row) => (store[table].push(row), row);
  const { sendText } = createTexts({ store, sms, appendRow, save: async () => {} });
  const profile = { id: 'p', name: 'P', owner: 'o', phone: '4155550142', phone_verified: '+14155550142' };
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => sendText(profile, `Waypoint: note ${i}`)));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 6);
});

test('the webhook call checks the address as it connects, so a name pointing inside is refused', async () => {
  const { postToPublic } = await import('../lib/validate.js');
  await assert.rejects(postToPublic('https://localhost/hook', {}, '{}', 2000), /Not a public address/);
});
