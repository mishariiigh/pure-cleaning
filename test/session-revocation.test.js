const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const crypto = require('crypto');
const crmStore = require('../models/crmStore');
const adminSession = require('../utils/adminSession');
const { EMPLOYEE_SESSION_NAME, createEmployeeSession } = require('../utils/employeeSession');
const employeesController = require('../controllers/employeesController');

const ROOT = path.join(__dirname, '..');
let server;
let base;
let tmpDir;
let adminCookie = '';
let employeeCookie = '';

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

async function req(method, urlPath, body, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  const cookieParts = [];
  if (adminCookie && !opts.noAdminCookie) cookieParts.push(adminCookie);
  if (employeeCookie && !opts.noEmployeeCookie) cookieParts.push(employeeCookie);
  if (cookieParts.length) headers.Cookie = cookieParts.join('; ');
  const res = await fetch(base + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { }
  const setCookie = res.headers.get('set-cookie');
  const cookieValue = setCookie ? setCookie.split(';')[0] : null;
  if (cookieValue) {
    if (cookieValue.startsWith('pure_employee_session=')) employeeCookie = cookieValue;
    else adminCookie = cookieValue;
  }
  if (opts.clearEmployeeCookie && !setCookie) employeeCookie = '';
  if (opts.clearAdminCookie && !setCookie) adminCookie = '';
  return { status: res.status, json, text, headers: res.headers };
}

async function loginEmployee(email, password, opts = {}) {
  const res = await req('POST', '/api/portal/auth/login', { email, password }, {
    noEmployeeCookie: true,
    clearEmployeeCookie: true,
    ...opts,
  });
  return res;
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-session-test-'));
  fs.writeFileSync(path.join(tmpDir, 'crm.json'), JSON.stringify({
    customers: [], leads: [], quotes: [], jobs: [], payments: [],
    employees: [], contracts: [], assignments: [],
  }, null, 2));
  fs.writeFileSync(path.join(tmpDir, 'submissions.json'), '[]');

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    ADMIN_PASSWORD: 'test-admin-pass-123',
    ADMIN_SESSION_SECRET: 'test-secret-0123456789abcdef',
    EMPLOYEE_SESSION_SECRET: 'SI_SECRET_EMPLOYEE_Q8ZK4WM2',
    ADMIN_AUTH_VERSION: '1',
    SMTP_HOST: '', SMTP_USER: '', SMTP_PASS: '',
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
});

after(async () => {
  if (server) server.kill();
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Phase D — session revocation (M5)', async (t) => {
  let employeeId;

  // -------- Server-based: admin + employee flows --------

  await t.test('admin login works with authVersion configured', async () => {
    const res = await req('POST', '/api/admin/login', { password: 'test-admin-pass-123' }, { noAdminCookie: true });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.ok(adminCookie.startsWith('pure_admin_session='), 'admin cookie issued');
  });

  await t.test('admin can access CRM endpoints with a valid session', async () => {
    const res = await req('GET', '/api/crm/overview');
    assert.equal(res.status, 200, JSON.stringify(res.json));
  });

  await t.test('new employee receives a valid session and can use /me', async () => {
    const created = await req('POST', '/api/crm/employees', {
      firstName: 'Rev', lastName: 'Okee', email: 'revokee@example.com', password: 'RevokeePass1!', availableDays: ['mon'],
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    employeeId = created.json.employee.id;
    // authVersion must never leak through public employee APIs.
    assert.ok(!created.text.includes('authVersion'), 'authVersion must not be exposed in employee response');

    await loginEmployee('revokee@example.com', 'RevokeePass1!');
    assert.ok(employeeCookie.startsWith('pure_employee_session='), 'employee cookie issued');

    const me = await req('GET', '/api/portal/me');
    assert.equal(me.status, 200, JSON.stringify(me.json));
    assert.equal(me.json.employee.id, employeeId);
  });

  await t.test('old session is rejected after password-reset redemption', async () => {
    const reset = await req('POST', `/api/crm/employees/${employeeId}/password-reset`, {}, {});
    assert.equal(reset.status, 200, JSON.stringify(reset.json));
    const token = reset.json.inviteToken;
    assert.ok(token, 'reset token returned');

    const redeem = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken: token, password: 'NewRevokeePass2!' }, { noEmployeeCookie: true });
    assert.equal(redeem.status, 200, JSON.stringify(redeem.json));

    const me = await req('GET', '/api/portal/me');
    assert.equal(me.status, 401, 'old session must be rejected after password-reset redemption');

    await loginEmployee('revokee@example.com', 'NewRevokeePass2!');
    const me2 = await req('GET', '/api/portal/me');
    assert.equal(me2.status, 200, JSON.stringify(me2.json));
  });

  await t.test('old session is rejected after deactivation', async () => {
    const off = await req('POST', `/api/crm/employees/${employeeId}/status`, { status: 'inactive' }, {});
    assert.equal(off.status, 200, JSON.stringify(off.json));

    const me = await req('GET', '/api/portal/me');
    assert.equal(me.status, 403, 'deactivated session must be rejected (403)');
  });

  await t.test('reactivating an employee does not restore old sessions', async () => {
    const on = await req('POST', `/api/crm/employees/${employeeId}/status`, { status: 'active' }, {});
    assert.equal(on.status, 200, JSON.stringify(on.json));

    const me = await req('GET', '/api/portal/me');
    assert.equal(me.status, 401, 'old session must not be restored after reactivation');

    await loginEmployee('revokee@example.com', 'NewRevokeePass2!');
    const me2 = await req('GET', '/api/portal/me');
    assert.equal(me2.status, 200, JSON.stringify(me2.json));
  });

  await t.test('explicit revocation invalidates previously issued sessions and persists', async () => {
    const revoked = await req('POST', `/api/crm/employees/${employeeId}/revoke-sessions`, {}, {});
    assert.equal(revoked.status, 200, JSON.stringify(revoked.json));

    const me = await req('GET', '/api/portal/me');
    assert.equal(me.status, 401, 'session must be rejected after explicit revocation');

    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === employeeId);
    assert.ok(emp, 'employee record persisted');
    assert.ok(Number.isInteger(emp.authVersion) && emp.authVersion >= 1, `authVersion persisted, got ${JSON.stringify(emp.authVersion)}`);
  });

  await t.test('version increments are not lost across sequential revocations', async () => {
    const storedBefore = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const beforeVersion = storedBefore.employees.find((e) => e.id === employeeId).authVersion;

    await req('POST', `/api/crm/employees/${employeeId}/revoke-sessions`, {}, {});
    await req('POST', `/api/crm/employees/${employeeId}/revoke-sessions`, {}, {});

    const storedAfter = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const afterVersion = storedAfter.employees.find((e) => e.id === employeeId).authVersion;
    assert.equal(afterVersion, beforeVersion + 2, 'sequential version bumps must not be lost');
  });

  await t.test('employee logout clears the session', async () => {
    await loginEmployee('revokee@example.com', 'NewRevokeePass2!');
    const meBefore = await req('GET', '/api/portal/me');
    assert.equal(meBefore.status, 200, 'session valid before logout');

    const loggedOut = await req('POST', '/api/portal/auth/logout', undefined, { clearEmployeeCookie: true });
    assert.equal(loggedOut.status, 200, JSON.stringify(loggedOut.json));

    const meAfter = await req('GET', '/api/portal/me', undefined, { noEmployeeCookie: true });
    assert.equal(meAfter.status, 401, 'session invalid after logout');
  });

  await t.test('employee logout clears cookie but returns 503 when server-side revocation fails', async () => {
    // Unit-test employeeLogout directly so the storage mock propagates (the
    // server runs in a separate process and cannot see test-process mocks).
    const originalGetById = crmStore.getById;
    try {
      crmStore.getById = async () => { throw new Error('storage down'); };

      const res = {
        statusCode: 200,
        body: null,
        clearedCookie: null,
        status(code) { this.statusCode = code; return this; },
        json(b) { this.body = b; return this; },
        clearCookie(name, opts) { this.clearedCookie = { name, opts }; return this; },
      };
      let nextCalled = false;
      const sessionCookie = `pure_employee_session=${createEmployeeSession('employee-1', process.env.EMPLOYEE_SESSION_SECRET || 'SI_SECRET_EMPLOYEE_Q8ZK4WM2', 1)}`;
      await employeesController.employeeLogout({ headers: { cookie: sessionCookie } }, res, () => { nextCalled = true; });

      assert.equal(res.statusCode, 503, 'logout must return 503 when server-side revocation fails');
      assert.equal(res.clearedCookie.name, EMPLOYEE_SESSION_NAME, 'cookie must still be cleared when revocation fails');
      assert.equal(nextCalled, false, 'next must not be called on revocation failure');
    } finally {
      crmStore.getById = originalGetById;
    }
  });

  await t.test('onboarding invitation redemption increments authVersion and accepts new session', async () => {
    const pwless = await req('POST', '/api/crm/employees', {
      firstName: 'Invite', lastName: 'One', email: 'inviteone@example.com',
      phone: '4165550501', availableDays: ['tue'],
    });
    assert.equal(pwless.status, 201, JSON.stringify(pwless.json));
    const pwlessId = pwless.json.employee.id;

    const storedBefore = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const beforeVersion = storedBefore.employees.find((e) => e.id === pwlessId).authVersion;
    assert.ok(Number.isInteger(beforeVersion) && beforeVersion >= 1, 'employee has authVersion before invite');

    const invited = await req('POST', `/api/crm/employees/${pwlessId}/invite`, {}, {});
    assert.equal(invited.status, 200, JSON.stringify(invited.json));
    const token = invited.json.inviteToken;
    assert.ok(token, 'invite token returned');

    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: token,
      password: 'InviteOnePass1!',
    }, { noEmployeeCookie: true });
    assert.equal(redeem.status, 200, JSON.stringify(redeem.json));

    const storedAfter = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const afterVersion = storedAfter.employees.find((e) => e.id === pwlessId).authVersion;
    assert.equal(afterVersion, beforeVersion + 1, 'redemption must increment authVersion');

    // The newly issued session uses the updated version and is accepted by middleware.
    const login = await req('POST', '/api/portal/auth/login', { email: 'inviteone@example.com', password: 'InviteOnePass1!' }, { noEmployeeCookie: true, clearEmployeeCookie: true });
    assert.equal(login.status, 200, JSON.stringify(login.json));

    const me = await req('GET', '/api/portal/me');
    assert.equal(me.status, 200, JSON.stringify(me.json));
    assert.equal(me.json.employee.id, pwlessId);
  });

  await t.test('missing/malformed authVersion (legacy session) is rejected', async () => {
    employeeCookie = '';
    adminCookie = '';

    const secret = process.env.EMPLOYEE_SESSION_SECRET || 'SI_SECRET_EMPLOYEE_Q8ZK4WM2';
    const expiresAt = String(Date.now() + 1000 * 60 * 60);
    const nonce = crypto.randomBytes(32).toString('hex');
    // Legacy format: expiresAt.nonce.employeeId.signature (no authVersion).
    const legacyPayload = `${expiresAt}.${nonce}.${employeeId}`;
    const signature = crypto.createHmac('sha256', secret).update(legacyPayload).digest('hex');
    const legacyCookie = `pure_employee_session=${legacyPayload}.${signature}`;

    const me = await req('GET', '/api/portal/me', undefined, {
      noEmployeeCookie: true,
      headers: { Cookie: legacyCookie },
    });
    assert.equal(me.status, 401, 'legacy session without authVersion must be rejected');
  });

  // -------- Unit tests: admin session versioning (env-based, no server process change needed) --------

  await t.test('admin session invalidated when ADMIN_AUTH_VERSION is bumped', async () => {
    const secret = 'test-secret-0123456789abcdef';
    const original = process.env.ADMIN_AUTH_VERSION;
    try {
      process.env.ADMIN_AUTH_VERSION = '1';
      const v1 = adminSession.createAdminSession(secret, '1');
      assert.ok(adminSession.isValidAdminSession(`pure_admin_session=${v1}`, secret), 'v1 session valid at v1');

      process.env.ADMIN_AUTH_VERSION = '2';
      assert.equal(adminSession.isValidAdminSession(`pure_admin_session=${v1}`, secret), false, 'v1 session rejected at v2');

      const v2 = adminSession.createAdminSession(secret, '2');
      assert.ok(adminSession.isValidAdminSession(`pure_admin_session=${v2}`, secret), 'v2 session valid at v2');

      // Legacy session (no version) is rejected when ADMIN_AUTH_VERSION is set.
      const legacy = adminSession.createAdminSession(secret);
      assert.equal(adminSession.isValidAdminSession(`pure_admin_session=${legacy}`, secret), false, 'legacy session rejected when version configured');
    } finally {
      process.env.ADMIN_AUTH_VERSION = original;
    }
  });

  await t.test('admin session validation backward compatible without ADMIN_AUTH_VERSION', async () => {
    const secret = 'test-secret-0123456789abcdef';
    const original = process.env.ADMIN_AUTH_VERSION;
    try {
      delete process.env.ADMIN_AUTH_VERSION;
      const legacy = adminSession.createAdminSession(secret); // no version
      assert.ok(adminSession.isValidAdminSession(`pure_admin_session=${legacy}`, secret), 'legacy session valid when version not configured');
    } finally {
      process.env.ADMIN_AUTH_VERSION = original;
    }
  });

  await t.test('admin login fails closed without session secret', () => {
    const originalPassword = process.env.ADMIN_PASSWORD;
    const originalSecret = process.env.ADMIN_SESSION_SECRET;
    try {
      process.env.ADMIN_PASSWORD = 'test-admin-pass-123';
      delete process.env.ADMIN_SESSION_SECRET;
      assert.equal(adminSession.getAdminConfig(), null, 'getAdminConfig returns null without secret');
    } finally {
      process.env.ADMIN_PASSWORD = originalPassword;
      process.env.ADMIN_SESSION_SECRET = originalSecret;
    }
    assert.ok(adminSession.getAdminConfig(), 'getAdminConfig restored');
  });

  // -------- Unit test: employee storage outage fails closed --------

  await t.test('employee storage outage fails closed (503)', async () => {
    const originalSecret = process.env.EMPLOYEE_SESSION_SECRET;
    const originalGetById = crmStore.getById;
    try {
      process.env.EMPLOYEE_SESSION_SECRET = 'test-employee-secret-for-unit';
      crmStore.getById = async () => { throw new Error('storage down'); };

      const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(b) { this.body = b; return this; } };
      let nextCalled = false;
      const sessionCookie = `pure_employee_session=${createEmployeeSession('employee-1', process.env.EMPLOYEE_SESSION_SECRET, 1)}`;
      await employeesController.requireEmployee({ headers: { cookie: sessionCookie } }, res, () => { nextCalled = true; });
      // requireEmployee is callback-based (not async); flush microtasks so the
      // storage-error .catch (which sets 503) has run before we assert.
      await new Promise((resolve) => setImmediate(resolve));

      assert.equal(res.statusCode, 503, 'storage outage must return 503, not authenticate');
      assert.equal(nextCalled, false, 'next must not be called on storage outage');
    } finally {
      crmStore.getById = originalGetById;
      process.env.EMPLOYEE_SESSION_SECRET = originalSecret;
    }
  });
});
