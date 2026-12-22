const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const ADMIN_PASSWORD = 'test-admin-pass-123';
const ADMIN_SECRET = 'test-secret-0123456789abcdef';
const EMPLOYEE_SECRET = 'SI_SECRET_EMPLOYEE_Q8ZK4WM2';

let server;
let base;
let adminCookie = '';
let tmpDir;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHealth() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch { }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('test server did not become ready');
}

async function api(method, urlPath, body, { admin = true } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (admin) headers.Cookie = adminCookie;
  const res = await fetch(base + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { }
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && setCookie.startsWith('pure_admin_session=')) {
    adminCookie = setCookie.split(';')[0];
  }
  return { status: res.status, json, text };
}

function makeEmail(label) {
  return `pw-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
}

async function createEmployee(email, password) {
  const body = { firstName: 'Pw', lastName: 'Test', email, availableDays: ['mon'] };
  if (password !== undefined) body.password = password;
  return api('POST', '/api/crm/employees', body);
}

async function inviteEmployee(employeeId) {
  const res = await api('POST', `/api/crm/employees/${employeeId}/invite`, {});
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.ok(res.json.inviteToken, 'invite token must be returned');
  return res.json.inviteToken;
}

async function redeem(token, password) {
  return api('POST', '/api/portal/auth/redeem-invite', { inviteToken: token, password }, { admin: false });
}

async function login(email, password) {
  return api('POST', '/api/portal/auth/login', { email, password }, { admin: false });
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-password-test-'));
  fs.writeFileSync(path.join(tmpDir, 'crm.json'), JSON.stringify({
    customers: [], leads: [], quotes: [], jobs: [], payments: [], employees: [],
  }, null, 2));
  fs.writeFileSync(path.join(tmpDir, 'submissions.json'), '[]');

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    ADMIN_PASSWORD,
    ADMIN_SESSION_SECRET: ADMIN_SECRET,
    EMPLOYEE_SESSION_SECRET: EMPLOYEE_SECRET,
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
    SUBMISSIONS_DATA_FILE: path.join(tmpDir, 'submissions.json'),
    CRM_DATA_FILE: path.join(tmpDir, 'crm.json'),
    NODE_ENV: 'test',
  };
  delete env.VERCEL;
  delete env.UPSTASH_REDIS_REST_URL;
  delete env.UPSTASH_REDIS_REST_TOKEN;

  server = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  server.stdout.on('data', (chunk) => { output += chunk; });
  server.stderr.on('data', (chunk) => { output += chunk; });
  try {
    await waitForHealth();
  } catch (err) {
    throw new Error(`server failed to start: ${output}`);
  }

  const login = await api('POST', '/api/admin/login', { password: ADMIN_PASSWORD }, { admin: false });
  assert.equal(login.status, 200, JSON.stringify(login.json));
  assert.ok(adminCookie.startsWith('pure_admin_session='), 'admin session cookie must be set');
});

after(async () => {
  if (server) server.kill();
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('M4 createEmployee enforces the 8-200 password boundary', async () => {
  const shortEmail = makeEmail('short-create');
  const short = await api('POST', '/api/crm/employees', {
    firstName: 'Short', lastName: 'Create', email: shortEmail, password: '1234567',
  });
  assert.equal(short.status, 400, JSON.stringify(short.json));
  assert.equal(short.json.error, 'Validation failed.');
  assert.equal(short.json.errors.password, 'Password must be at least 8 characters.');

  const longEmail = makeEmail('long-create');
  const long = await api('POST', '/api/crm/employees', {
    firstName: 'Long', lastName: 'Create', email: longEmail, password: 'a'.repeat(201),
  });
  assert.equal(long.status, 400, JSON.stringify(long.json));
  assert.equal(long.json.error, 'Validation failed.');
  assert.equal(long.json.errors.password, 'Password must be between 8 and 200 characters.');

  // Rejected creations must not leave partial records behind.
  for (const [email, password] of [[shortEmail, 'ValidShort123'], [longEmail, 'ValidLong12345']]) {
    const retry = await api('POST', '/api/crm/employees', {
      firstName: 'Retry', lastName: 'Create', email, password,
    });
    assert.equal(retry.status, 201, `retry for ${email} should succeed: ${JSON.stringify(retry.json)}`);
  }

  const minEmail = makeEmail('min-create');
  const min = await api('POST', '/api/crm/employees', {
    firstName: 'Min', lastName: 'Create', email: minEmail, password: 'a'.repeat(8),
  });
  assert.equal(min.status, 201, JSON.stringify(min.json));
  const minLogin = await login(minEmail, 'a'.repeat(8));
  assert.equal(minLogin.status, 200, '8-character password must be usable');

  const maxEmail = makeEmail('max-create');
  const max = await api('POST', '/api/crm/employees', {
    firstName: 'Max', lastName: 'Create', email: maxEmail, password: 'b'.repeat(200),
  });
  assert.equal(max.status, 201, JSON.stringify(max.json));
  const maxLogin = await login(maxEmail, 'b'.repeat(200));
  assert.equal(maxLogin.status, 200, '200-character password must be usable');
});

test('M4 rejects non-string passwords without creating partial records or consuming invites', async () => {
  const createEmail = makeEmail('nonstring-create');
  for (const password of [12345678, {}, ['12345678'], null]) {
    const res = await api('POST', '/api/crm/employees', {
      firstName: 'NonString', lastName: 'Create', email: createEmail, password,
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.error, 'Validation failed.');
    assert.equal(res.json.errors.password, 'Password is required.');
  }

  const retry = await api('POST', '/api/crm/employees', {
    firstName: 'Retry', lastName: 'Create', email: createEmail, password: 'Valid12345',
  });
  assert.equal(retry.status, 201, `retry for ${createEmail} should succeed: ${JSON.stringify(retry.json)}`);

  const inviteEmp = await createEmployee(makeEmail('nonstring-redeem'));
  assert.equal(inviteEmp.status, 201);
  const token = await inviteEmployee(inviteEmp.json.employee.id);

  for (const password of [12345678, {}, ['12345678'], null]) {
    const res = await redeem(token, password);
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.error, 'Password is required.');
  }

  const fixed = await redeem(token, 'Valid12345');
  assert.equal(fixed.status, 200, 'rejected attempts must not consume the invitation');
  const loginRes = await login(inviteEmp.json.employee.email, 'Valid12345');
  assert.equal(loginRes.status, 200);
});

test('M4 redeemInvite enforces the 8-200 boundary without consuming the invitation', async () => {
  const shortEmp = await createEmployee(makeEmail('redeem-short'));
  assert.equal(shortEmp.status, 201);
  const shortToken = await inviteEmployee(shortEmp.json.employee.id);

  const tooShort = await redeem(shortToken, '1234567');
  assert.equal(tooShort.status, 400, JSON.stringify(tooShort.json));
  assert.equal(tooShort.json.error, 'Password must be at least 8 characters.');

  const fixedShort = await redeem(shortToken, 'Valid12345');
  assert.equal(fixedShort.status, 200, 'rejected attempt must not consume the invitation');
  const shortLogin = await login(shortEmp.json.employee.email, 'Valid12345');
  assert.equal(shortLogin.status, 200);

  const longEmp = await createEmployee(makeEmail('redeem-long'));
  assert.equal(longEmp.status, 201);
  const longToken = await inviteEmployee(longEmp.json.employee.id);

  const tooLong = await redeem(longToken, 'a'.repeat(201));
  assert.equal(tooLong.status, 400, JSON.stringify(tooLong.json));
  assert.equal(tooLong.json.error, 'Password must be between 8 and 200 characters.');

  const fixedLong = await redeem(longToken, 'b'.repeat(200));
  assert.equal(fixedLong.status, 200, 'rejected attempt must not consume the invitation');
  const longLogin = await login(longEmp.json.employee.email, 'b'.repeat(200));
  assert.equal(longLogin.status, 200);

  const minEmp = await createEmployee(makeEmail('redeem-min'));
  assert.equal(minEmp.status, 201);
  const minToken = await inviteEmployee(minEmp.json.employee.id);
  const minRedeem = await redeem(minToken, 'c'.repeat(8));
  assert.equal(minRedeem.status, 200);
  const minLogin = await login(minEmp.json.employee.email, 'c'.repeat(8));
  assert.equal(minLogin.status, 200);

  const maxEmp = await createEmployee(makeEmail('redeem-max'));
  assert.equal(maxEmp.status, 201);
  const maxToken = await inviteEmployee(maxEmp.json.employee.id);
  const maxRedeem = await redeem(maxToken, 'd'.repeat(200));
  assert.equal(maxRedeem.status, 200);
  const maxLogin = await login(maxEmp.json.employee.email, 'd'.repeat(200));
  assert.equal(maxLogin.status, 200);
});