const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const run = promisify(execFile);
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-delete-test-'));
const submissionsFile = path.join(tmpDir, 'submissions.json');
const crmFile = path.join(tmpDir, 'crm.json');

// Must run before the app is required, so tests never touch data/ or real storage.
Object.assign(process.env, {
  SUBMISSIONS_DATA_FILE: submissionsFile,
  CRM_DATA_FILE: crmFile,
  ADMIN_PASSWORD: 'delete-test-password',
  ADMIN_SESSION_SECRET: 'delete-test-secret-0123456789abcdef',
  SMTP_HOST: '',
});
for (const key of ['VERCEL', 'VERCEL_ENV', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) delete process.env[key];
const app = require('../server');
const crmStore = require('../models/crmStore');
const { UPSTASH_KEY } = require('../models/submissionStore');
const { eraseRecord, planErasure, RETENTION_YEARS } = require('../models/recordEraser');

const NOW = new Date().toISOString();
const PERSON = { contactName: 'Private Petra', email: 'petra@customer.test', phone: '6135550177' };
const rec = (id, extra = {}) => ({ id, createdAt: NOW, updatedAt: NOW, version: 1, ...extra });

// Petra enquired, became customer c1 and got a draft quote. c2 is unrelated.
// s3 is a request nobody has converted; l4/s4 is a lead without a quote.
function seed(extra = {}) {
  const data = {
    submissions: [
      { id: 's1', receivedAt: NOW, updatedAt: NOW, status: 'new', name: 'Private Petra', email: PERSON.email, crmLeadId: 'l1' },
      { id: 's2', receivedAt: NOW, updatedAt: NOW, status: 'new', name: 'Other Otto' },
      { id: 's3', receivedAt: NOW, updatedAt: NOW, status: 'new', name: 'Request Rita', email: 'rita@customer.test' },
      { id: 's4', receivedAt: NOW, updatedAt: NOW, status: 'new', name: 'Lead Lena' },
    ],
    customers: [rec('c1', { name: 'Private Petra' }), rec('c2', { name: 'Other Otto' })],
    leads: [
      rec('l1', { ...PERSON, status: 'converted', source: 'website', customerId: null, legacySubmissionId: 's1' }),
      rec('l2', { status: 'new', source: 'website', customerId: 'c2', legacySubmissionId: 's2' }),
      rec('l4', { contactName: 'Lead Lena', status: 'new', source: 'website', customerId: null, legacySubmissionId: 's4' }),
    ],
    quotes: [rec('q1', { customerId: 'c1', originLeadId: 'l1', legacySubmissionId: 's1', status: 'draft' }), rec('q2', { customerId: 'c2', status: 'draft' })],
    jobs: [],
    payments: [],
    contracts: [],
    assignments: [],
  };
  for (const [name, records] of Object.entries(extra)) data[name].push(...records);
  return data;
}

function writeLocal({ submissions, ...crm }) {
  fs.writeFileSync(submissionsFile, JSON.stringify(submissions));
  fs.writeFileSync(crmFile, JSON.stringify(crm));
}
function readLocal() {
  return { submissions: JSON.parse(fs.readFileSync(submissionsFile, 'utf8')), ...JSON.parse(fs.readFileSync(crmFile, 'utf8')) };
}
const idsOf = (data) => Object.fromEntries(Object.entries(data).filter(([name]) => name !== 'deletions').map(([name, list]) => [name, list.map((item) => item.id).sort()]));

let server;
let base;
let cookie;

before(async () => {
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: process.env.ADMIN_PASSWORD }),
  });
  cookie = login.headers.get('set-cookie').split(';')[0];
});
after(() => {
  server.close();
  server.closeAllConnections();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
beforeEach(() => writeLocal(seed()));

async function call(method, url, body, auth = cookie) {
  const res = await fetch(base + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(auth ? { Cookie: auth } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}
const CONFIRM = { confirm: 'DELETE' };

test('permanent delete: every route requires a valid admin session', async () => {
  const before = readLocal();
  for (const auth of [null, 'cleaning_company_admin=forged', cookie.replace(/.$/, (c) => (c === 'a' ? 'b' : 'a'))]) {
    for (const target of ['/api/crm/customers/c1', '/api/crm/leads/l4', '/api/crm/leads/legacy:s3', '/api/contact/s3']) {
      assert.equal((await call('POST', `${target}/permanent-delete`, CONFIRM, auth)).status, 401);
      assert.equal((await call('GET', `${target}/delete-preview`, undefined, auth)).status, 401);
    }
    assert.equal((await call('GET', '/api/crm/deletions', undefined, auth)).status, 401);
  }
  assert.deepEqual(readLocal(), before);
});

test('permanent delete: needs exact confirmation, and unknown records are 404', async () => {
  const before = readLocal();
  for (const body of [undefined, {}, { confirm: 'delete' }, { confirm: true }, { confirm: ['DELETE'] }]) {
    assert.equal((await call('POST', '/api/crm/customers/c1/permanent-delete', body)).status, 400);
  }
  for (const target of ['/api/crm/customers/nope', '/api/crm/leads/nope', '/api/crm/leads/c1', '/api/contact/nope']) {
    assert.equal((await call('POST', `${target}/permanent-delete`, CONFIRM)).status, 404);
    assert.equal((await call('GET', `${target}/delete-preview`)).status, 404);
  }
  assert.deepEqual(readLocal(), before);
});

test('permanent delete: a customer goes with everything linked, and nobody else is touched', async () => {
  const preview = await call('GET', '/api/crm/customers/c1/delete-preview');
  assert.equal(preview.json.canDelete, true);
  const res = await call('POST', '/api/crm/customers/c1/permanent-delete', CONFIRM);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.deepEqual(res.json.deleted, { submissions: 1, customers: 1, leads: 1, quotes: 1 });
  assert.deepEqual(res.json.deleted, preview.json.counts);
  const left = readLocal();
  assert.deepEqual(idsOf(left), {
    submissions: ['s2', 's3', 's4'], customers: ['c2'], leads: ['l2', 'l4'], quotes: ['q2'],
    jobs: [], payments: [], contracts: [], assignments: [], employees: [], notifications: [],
  });
  assert.doesNotMatch(JSON.stringify(left), /Petra|petra@/);
  assert.equal((await call('POST', '/api/crm/customers/c1/permanent-delete', CONFIRM)).status, 404);
});

test('permanent delete: a lead and its website request go together and do not come back', async () => {
  assert.equal((await call('POST', '/api/crm/leads/l4/permanent-delete', CONFIRM)).status, 200);
  assert.equal((await call('POST', '/api/crm/leads/legacy:s3/permanent-delete', CONFIRM)).status, 200);
  const leads = await call('GET', '/api/crm/leads');
  assert.doesNotMatch(JSON.stringify(leads.json), /Lena|Rita/);
  assert.deepEqual(readLocal().submissions.map((item) => item.id), ['s1', 's2']);
});

test('permanent delete: hiding a quote request stays separate and reversible', async () => {
  assert.equal((await call('DELETE', '/api/contact/s3')).status, 200);
  assert.equal((await call('POST', '/api/contact/s3/restore')).status, 200);
  assert.ok(readLocal().submissions.some((item) => item.id === 's3'));
  assert.equal((await call('POST', '/api/contact/s3/permanent-delete', CONFIRM)).status, 200);
  assert.equal((await call('POST', '/api/contact/s3/restore')).status, 404);
});

test('permanent delete: open work, tax records and shared links block it with a reason', async () => {
  const cases = [
    ['active_work', { jobs: [rec('j1', { customerId: 'c1', status: 'scheduled' })] }],
    ['active_work', { contracts: [rec('k1', { customerId: 'c1', status: 'active' })] }],
    ['legal_retention', { payments: [rec('p1', { customerId: 'c1', paymentDate: '2026-01-01' })] }],
    ['legal_retention', { payments: [rec('p1', { quoteId: 'q1' })] }],
    ['legal_retention', { jobs: [rec('j1', { customerId: 'c1', status: 'completed' })] }],
    ['legal_retention', { quotes: [rec('q9', { customerId: 'c1', status: 'accepted' })] }],
    ['legal_retention', { contracts: [rec('k1', { customerId: 'c1', status: 'completed' })] }],
    ['other_customer', { quotes: [rec('q9', { customerId: 'c2', originLeadId: 'l1', status: 'draft' })] }],
  ];
  for (const [code, extra] of cases) {
    writeLocal(seed(extra));
    const before = readLocal();
    const res = await call('POST', '/api/crm/customers/c1/permanent-delete', CONFIRM);
    assert.equal(res.status, 409, code);
    assert.ok(res.json.blockers.some((blocker) => blocker.code === code), `${code}: ${JSON.stringify(res.json)}`);
    assert.doesNotMatch(JSON.stringify(res.json), /Petra|petra@/);
    assert.equal((await call('GET', '/api/crm/customers/c1/delete-preview')).json.canDelete, false);
    assert.deepEqual(readLocal(), before, `${code}: nothing may change`);
  }
  writeLocal(seed());
  const quoted = await call('POST', '/api/crm/leads/l1/permanent-delete', CONFIRM);
  assert.equal(quoted.status, 409);
  assert.equal(quoted.json.blockers[0].code, 'has_quote');
});

test('permanent delete: tax records are released only after the full retention period', () => {
  const paid = (paymentDate) => {
    const old = { createdAt: `${paymentDate}T12:00:00.000Z`, updatedAt: `${paymentDate}T12:00:00.000Z` };
    return seed({ payments: [rec('p1', { ...old, customerId: 'c1', paymentDate })] });
  };
  const codes = (data, now) => planErasure(data, 'customers', 'c1', new Date(now)).blockers.map((blocker) => blocker.code);
  assert.equal(RETENTION_YEARS, 7);
  assert.deepEqual(codes(paid('2020-02-01'), '2027-12-31T23:59:59Z'), ['legal_retention']);
  assert.deepEqual(codes(paid('2020-02-01'), '2028-01-01T00:00:00Z'), []);
  const undated = seed({ payments: [{ id: 'p1', customerId: 'c1' }] });
  assert.deepEqual(codes(undated, '2090-01-01T00:00:00Z'), ['legal_retention']);
});

test('permanent delete: the deletion log and server output hold no customer details', async (t) => {
  const output = [];
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, (...args) => output.push(args.map(String).join(' ')));
  await call('POST', '/api/crm/customers/c1/permanent-delete', CONFIRM);
  const { json } = await call('GET', '/api/crm/deletions');
  assert.equal(json.items.length, 1);
  assert.deepEqual(Object.keys(json.items[0]).sort(), ['at', 'counts', 'id', 'recordId', 'type']);
  assert.equal(json.items[0].recordId, 'c1');
  assert.doesNotMatch(JSON.stringify(json) + output.join(), /Petra|petra@|6135550177/);
});

// The production path: the real Lua script on a real server, reached over HTTP
// the way Upstash is.
test('permanent delete: Upstash path is atomic', async (t) => {
  const probe = net.createServer();
  const port = await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(probe.address().port)));
  await new Promise((resolve) => probe.close(resolve));
  const db = spawn('redis-server', ['--port', String(port), '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'], { stdio: 'ignore' });
  const cli = async (args) => JSON.parse((await run('redis-cli', ['-p', String(port), '--json', ...args], { maxBuffer: 1e7 })).stdout);
  let beforeEval = null;
  let failing = false;
  const upstash = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', async () => {
      const command = JSON.parse(raw);
      try {
        if (failing && command[0] === 'EVAL') throw new Error('down');
        if (command[0] === 'EVAL' && beforeEval) await beforeEval();
        res.end(JSON.stringify({ result: await cli(command.map(String)) }));
      } catch (err) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: err.message }));
      }
    });
  });
  await new Promise((resolve) => upstash.listen(0, '127.0.0.1', resolve));
  Object.assign(process.env, { VERCEL: '1', UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${upstash.address().port}`, UPSTASH_REDIS_REST_TOKEN: 'local' });
  t.after(() => {
    for (const key of ['VERCEL', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) delete process.env[key];
    upstash.close();
    upstash.closeAllConnections();
    db.kill();
  });
  for (let attempt = 0; ; attempt += 1) {
    try { await cli(['PING']); break; } catch (err) { if (attempt > 50) throw err; await new Promise((r) => setTimeout(r, 100)); }
  }

  const keyOf = (name) => (name === 'submissions' ? UPSTASH_KEY : crmStore.COLLECTIONS[name].key);
  const load = async (data) => {
    await cli(['FLUSHALL']);
    for (const [name, records] of Object.entries(data)) for (const record of records) await cli(['RPUSH', keyOf(name), JSON.stringify(record)]);
  };
  const dump = async () => {
    const out = {};
    for (const name of [...Object.keys(seed()), 'deletions']) out[name] = await cli(['LRANGE', keyOf(name), '0', '-1']);
    return out;
  };

  await load(seed({ jobs: [{ id: 'j1', customerId: 'c1', status: 'cancelled', updatedAt: null }], assignments: [rec('a1', { jobId: 'j1' })] }));
  assert.deepEqual(await eraseRecord('customers', 'c1'), { submissions: 1, customers: 1, leads: 1, quotes: 1, jobs: 1, assignments: 1 });
  let left = await dump();
  assert.doesNotMatch(JSON.stringify(left), /Petra|petra@/);
  assert.deepEqual(left.submissions.map((item) => JSON.parse(item).id), ['s2', 's3', 's4']);
  assert.equal(left.customers.length, 1);
  assert.equal(left.deletions.length, 1);

  for (const race of [
    () => cli(['RPUSH', keyOf('payments'), JSON.stringify(rec('p1', { customerId: 'c1' }))]),
    () => cli(['LSET', keyOf('customers'), '0', JSON.stringify(rec('c1', { name: 'Edited', updatedAt: 'later' }))]),
    () => cli(['LPOP', keyOf('quotes')]),
  ]) {
    await load(seed());
    let snapshot;
    beforeEval = async () => { await race(); snapshot = await dump(); };
    await assert.rejects(eraseRecord('customers', 'c1'), (err) => err.statusCode === 409 && /Nothing was deleted/.test(err.message));
    beforeEval = null;
    assert.deepEqual(await dump(), snapshot, 'a race must not delete anything');
  }

  await load(seed());
  const snapshot = await dump();
  failing = true;
  await assert.rejects(eraseRecord('leads', 'l4'), (err) => err.code === 'STORAGE_UPSTREAM');
  const res = await call('POST', '/api/crm/leads/l4/permanent-delete', CONFIRM);
  assert.equal(res.status, 503);
  assert.deepEqual(await dump(), snapshot);
});
