const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-contact-test-'));
const submissionsFile = path.join(tmpDir, 'submissions.json');

const ISOLATED_ENV = {
  SUBMISSIONS_DATA_FILE: submissionsFile,
  CRM_DATA_FILE: path.join(tmpDir, 'crm.json'),
  SMTP_HOST: '',
  SMTP_USER: '',
  SMTP_PASS: '',
};
const REMOVED_ENV = ['VERCEL', 'VERCEL_ENV', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN'];

// Must run before the controller is required: the stores resolve their data
// files at load time, and tests must never touch data/ or remote storage.
Object.assign(process.env, ISOLATED_ENV);
for (const key of REMOVED_ENV) delete process.env[key];
const { submitQuoteRequest } = require('../controllers/contactController');

const VALID = {
  name: 'Valid Vera',
  email: 'vera@example.com',
  phone: '4165550123',
  service: 'Commercial Cleaning',
  message: 'Please quote our office.',
};

const NON_STRINGS = [
  ['number', 123],
  ['zero', 0],
  ['boolean', false],
  ['object', { trim: 'x' }],
  ['array', ['a', 'b']],
];

function readSubmissions() {
  return fs.existsSync(submissionsFile) ? JSON.parse(fs.readFileSync(submissionsFile, 'utf8')) : [];
}

// The matrix calls the handler directly so it is not subject to the public
// rate limit (10 per 15 minutes); real HTTP behaviour is covered at the end.
async function submit(body) {
  const result = { status: 200, json: null };
  const res = {
    status(code) { result.status = code; return res; },
    json(payload) { result.json = payload; return res; },
  };
  await submitQuoteRequest({ body }, res);
  return result;
}

async function assertRejected(body, field, pattern) {
  const countBefore = readSubmissions().length;
  const res = await submit(body);
  assert.equal(res.status, 400, JSON.stringify(res.json));
  assert.equal(res.json.ok, false);
  assert.deepEqual(Object.keys(res.json.errors), [field]);
  assert.match(res.json.errors[field], pattern);
  assert.equal(readSubmissions().length, countBefore, 'rejected input must not be stored');
}

async function assertAccepted(body) {
  const res = await submit(body);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  assert.deepEqual(Object.keys(res.json).sort(), ['emailSent', 'id', 'ok']);
  assert.equal(res.json.ok, true);
  assert.equal(res.json.emailSent, false);
  return readSubmissions().find((item) => item.id === res.json.id);
}

let server;
let base;
let output = '';

before(async () => {
  const port = await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address();
      probe.close(() => resolve(free));
    });
  });
  base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    ...ISOLATED_ENV,
    SUBMISSIONS_DATA_FILE: path.join(tmpDir, 'http-submissions.json'),
    CRM_DATA_FILE: path.join(tmpDir, 'http-crm.json'),
    PORT: String(port),
    NODE_ENV: 'test',
  };
  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', (chunk) => { output += chunk; });
  server.stderr.on('data', (chunk) => { output += chunk; });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) return;
    } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`server failed to start: ${output}`);
});

after(async () => {
  if (server && server.exitCode === null && server.signalCode === null) {
    const exited = new Promise((resolve) => server.once('exit', resolve));
    server.kill();
    await exited;
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

for (const [field, label] of [
  ['name', 'Name'],
  ['email', 'Email'],
  ['phone', 'Phone number'],
  ['service', 'Service'],
  ['message', 'Message'],
]) {
  test(`contact: non-string ${field} returns a field error`, async () => {
    for (const [, value] of NON_STRINGS) {
      await assertRejected({ ...VALID, [field]: value }, field, new RegExp(`^${label} must be text\\.$`));
    }
  });
}

test('contact: null, missing, empty and whitespace-only required fields are rejected', async () => {
  for (const value of [null, undefined, '', '   ', '\t\n']) {
    await assertRejected({ ...VALID, name: value }, 'name', /^Name is required\.$/);
    await assertRejected({ ...VALID, email: value }, 'email', /^A valid email is required\.$/);
  }
});

test('contact: null, missing or blank optional fields are still accepted', async () => {
  for (const value of [null, undefined, '', '   ']) {
    const stored = await assertAccepted({ ...VALID, phone: value, service: value, message: value });
    assert.equal(stored.phone, '');
    assert.equal(stored.service, 'Not specified');
    assert.equal(stored.message, '');
  }
});

test('contact: maximum lengths are enforced exactly', async () => {
  const domain = '@example.com';
  const atLimit = {
    name: 'n'.repeat(160),
    email: 'e'.repeat(254 - domain.length) + domain,
    phone: '1'.repeat(40),
    message: 'm'.repeat(2000),
  };
  for (const [field, value] of Object.entries(atLimit)) {
    const stored = await assertAccepted({ ...VALID, [field]: `  ${value}  ` });
    assert.equal(stored[field], value, 'length is measured after trimming');
    await assertRejected({ ...VALID, [field]: `x${value}` }, field, new RegExp(`too long \\(max ${value.length} characters\\)`));
  }
  // No accepted service is 100 characters, so at the limit it is unrecognized.
  await assertRejected({ ...VALID, service: 's'.repeat(100) }, 'service', /^Unrecognized service selected\.$/);
  await assertRejected({ ...VALID, service: 's'.repeat(101) }, 'service', /too long \(max 100 characters\)/);
});

test('contact: every malformed field is reported together', async () => {
  const res = await submit({ name: 1, email: {}, phone: [], service: true, message: 5 });
  assert.equal(res.status, 400);
  assert.deepEqual(Object.keys(res.json.errors).sort(), ['email', 'message', 'name', 'phone', 'service']);
});

test('contact: non-object bodies are rejected without throwing', async () => {
  for (const body of [undefined, null, [], ['name'], 'text', 42]) {
    const res = await submit(body);
    assert.equal(res.status, 400);
    assert.deepEqual(Object.keys(res.json.errors).sort(), ['email', 'name']);
  }
});

test('contact: existing five-field submissions are stored unchanged for every service', async () => {
  for (const service of ['Residential Cleaning', 'Commercial Cleaning', 'Deep Cleaning', 'Move In / Move Out', 'Recurring Plan']) {
    const payload = { ...VALID, service };
    const stored = await assertAccepted(payload);
    for (const [key, value] of Object.entries(payload)) assert.equal(stored[key], value);
    assert.equal(stored.status, 'new');
  }
});

test('contact: server survives malformed HTTP requests and then accepts a valid one', async () => {
  const post = async (body) => {
    const res = await fetch(`${base}/api/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal: AbortSignal.timeout(5000),
    });
    return { status: res.status, json: await res.json() };
  };

  // Stays under the limit of 10 requests, which this test leaves in force.
  for (const field of Object.keys(VALID)) {
    const res = await post(JSON.stringify({ ...VALID, [field]: 123 }));
    assert.equal(res.status, 400);
    assert.deepEqual(Object.keys(res.json.errors), [field]);
  }
  const badJson = await post('{"name":');
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.ok, false);

  const good = await post(JSON.stringify(VALID));
  assert.equal(good.status, 201, JSON.stringify(good.json));
  assert.deepEqual(Object.keys(good.json).sort(), ['emailSent', 'id', 'ok']);
  assert.equal(good.json.ok, true);
  assert.equal(typeof good.json.id, 'string');
  assert.equal(good.json.emailSent, false);
  assert.equal(server.exitCode, null, output);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});
