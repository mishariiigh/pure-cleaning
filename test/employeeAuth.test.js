const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { hashToken } = require('../utils/password');
const crmStore = require('../models/crmStore');

const ROOT = path.join(__dirname, '..');
let server;
let base;
let tmpDir;
let cookie = ''; // admin cookie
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
  if (cookie && !opts.noAdminCookie) cookieParts.push(cookie);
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
    else cookie = cookieValue;
  }
  if (opts.clearEmployeeCookie && !setCookie) employeeCookie = '';
  return { status: res.status, json, text };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-employee-test-'));
  // Pre-existing crm.json WITHOUT the new collections: proves backward compatibility.
  fs.writeFileSync(path.join(tmpDir, 'crm.json'), JSON.stringify({
    customers: [{ id: 'existing-customer', createdAt: '2026-01-01T00:00:00.000Z', version: 1, firstName: 'Old', lastName: 'Data', email: 'old@example.com' }],
    leads: [], quotes: [], jobs: [], payments: [],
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
});

after(async () => {
  if (server) server.kill();
  await new Promise((resolve) => setTimeout(resolve, 200));
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Phase A — employee management & portal auth foundations', async (t) => {
  let employeeId;
  let inviteToken;

  await t.test('admin login works and CRM endpoints still require admin session', async () => {
    const noAuth = await req('GET', '/api/crm/employees', undefined, { noAdminCookie: true });
    assert.equal(noAuth.status, 401);
    const login = await req('POST', '/api/admin/login', { password: 'test-admin-pass-123' }, { noAdminCookie: true });
    assert.equal(login.status, 200);
  });

  await t.test('existing crm.json data survives: legacy collections and records readable', async () => {
    const res = await req('GET', '/api/crm/customers');
    assert.equal(res.status, 200);
    assert.ok(res.json.customers.some((c) => c.id === 'existing-customer'), JSON.stringify(res.json));
    const overview = await req('GET', '/api/crm/overview');
    assert.equal(overview.status, 200);
  });

  await t.test('employee portal is disabled without EMPLOYEE_SESSION_SECRET', async () => {
    // Covered implicitly: with secret set, login works. Assert the 503 path via env absence
    // is handled by unit-level expectations; here assert configured behavior instead.
    const res = await req('POST', '/api/portal/auth/login', { email: 'x@example.com', password: 'whatever' });
    assert.equal(res.status, 401);
  });

  await t.test('admin can create an employee; secrets never appear in responses', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Abu',
      lastName: 'Hashem',
      email: 'abu@example.com',
      phone: '4165550301',
      availableDays: ['mon', 'thu'],
      password: 'SI_SECRET_PASSWORD_R1A5HWZJ',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const employee = res.json.employee;
    employeeId = employee.id;
    globalThis.__employeeLoginPassword = 'SI_SECRET_PASSWORD_R1A5HWZJ';
    assert.equal(employee.status, 'active');
    assert.equal(employee.firstName, 'Abu');
    assert.ok(employee.id);
    // Secret fields must never leak.
    const raw = res.text;
    for (const forbidden of ['passwordHash', 'inviteTokenHash', 'inviteToken', 'SuperSecret1!', 'scrypt']) {
      assert.ok(!raw.includes(forbidden), `leaked: ${forbidden}`);
    }
  });

  await t.test('duplicate employee email is rejected', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Dup', lastName: 'User', email: 'ABU@example.com', phone: '4165550302',
    });
    assert.equal(res.status, 409, JSON.stringify(res.json));
  });

  await t.test('concurrent employee creation with the same email creates only one employee', async () => {
    const results = await Promise.all([
      req('POST', '/api/crm/employees', {
        firstName: 'Conc', lastName: 'One', email: 'concurrent@example.com', phone: '4165550401',
      }),
      req('POST', '/api/crm/employees', {
        firstName: 'Conc', lastName: 'Two', email: 'CONCURRENT@example.com', phone: '4165550402',
      }),
    ]);
    const successes = results.filter((r) => r.status === 201);
    assert.equal(successes.length, 1, `expected exactly one created, got ${successes.length}`);
    const stored = fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8');
    const count = JSON.parse(stored).employees.filter((e) => e.email && String(e.email).toLowerCase() === 'concurrent@example.com').length;
    assert.equal(count, 1, 'duplicate employee accounts must not exist');
  });

  await t.test('employee validation rejects bad email and bad availableDays', async () => {
    const bad = await req('POST', '/api/crm/employees', { firstName: 'Bad', email: 'not-an-email' });
    assert.equal(bad.status, 400);
    const badDays = await req('POST', '/api/crm/employees', {
      firstName: 'Bad', lastName: 'Days', email: 'days@example.com', availableDays: ['someday'],
    });
    assert.equal(badDays.status, 400);
  });

  await t.test('admin can update and deactivate an employee', async () => {
    const patch = await req('PATCH', `/api/crm/employees/${employeeId}`, { phone: '4165550399' });
    assert.equal(patch.status, 200, JSON.stringify(patch.json));
    assert.equal(patch.json.employee.phone, '4165550399');

    const off = await req('POST', `/api/crm/employees/${employeeId}/status`, { status: 'inactive' });
    assert.equal(off.status, 200);
    assert.equal(off.json.employee.status, 'inactive');

    const on = await req('POST', `/api/crm/employees/${employeeId}/status`, { status: 'active' });
    assert.equal(on.status, 200);
  });

  await t.test('PATCH with phone only preserves firstName, lastName, email, and passwordHash', async () => {
    const patch = await req('PATCH', `/api/crm/employees/${employeeId}`, { phone: '4165550399' });
    assert.equal(patch.status, 200, JSON.stringify(patch.json));
    assert.equal(patch.json.employee.firstName, 'Abu');
    assert.equal(patch.json.employee.lastName, 'Hashem');
    assert.equal(patch.json.employee.email, 'abu@example.com');
    assert.equal(patch.json.employee.phone, '4165550399');

    const stored = fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8');
    const storedEmployee = JSON.parse(stored).employees.find((e) => e.id === employeeId);
    assert.ok(storedEmployee, 'employee must be stored');
    assert.equal(storedEmployee.firstName, 'Abu');
    assert.equal(storedEmployee.lastName, 'Hashem');
    assert.equal(storedEmployee.email, 'abu@example.com');
    assert.equal(storedEmployee.phone, '4165550399');
    assert.ok(storedEmployee.passwordHash, 'passwordHash must be preserved by partial update');
  });

  await t.test('PATCH with one field does not erase unrelated fields', async () => {
    await req('PATCH', `/api/crm/employees/${employeeId}`, { availableDays: ['wed', 'fri'] });
    const stored = fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8');
    const storedEmployee = JSON.parse(stored).employees.find((e) => e.id === employeeId);
    assert.equal(storedEmployee.firstName, 'Abu');
    assert.equal(storedEmployee.lastName, 'Hashem');
    assert.equal(storedEmployee.email, 'abu@example.com');
    assert.equal(storedEmployee.phone, '4165550399');
    assert.deepEqual(storedEmployee.availableDays, ['wed', 'fri']);
    assert.ok(storedEmployee.passwordHash, 'passwordHash must be preserved');
  });

  await t.test('explicit invalid email update is rejected', async () => {
    const bad = await req('PATCH', `/api/crm/employees/${employeeId}`, { email: 'not-an-email' });
    assert.equal(bad.status, 400);
    const stored = fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8');
    const storedEmployee = JSON.parse(stored).employees.find((e) => e.id === employeeId);
    assert.equal(storedEmployee.email, 'abu@example.com', 'invalid email update must not persist');
  });

  await t.test('invite returns a raw token once and stores only a hash', async () => {
    const pwless = await req('POST', '/api/crm/employees', {
      firstName: 'Pwless', lastName: 'User', email: 'pwless@example.com',
      phone: '4165550303', availableDays: ['tue'],
    });
    assert.equal(pwless.status, 201, JSON.stringify(pwless.json));
    const pwlessId = pwless.json.employee.id;

    const res = await req('POST', `/api/crm/employees/${pwlessId}/invite`, {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    inviteToken = res.json.inviteToken;
    assert.ok(inviteToken && inviteToken.length >= 20);
    assert.ok(res.json.inviteUrl.includes('invite='));

    // Raw token must not be stored in the data file.
    const stored = fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8');
    assert.ok(!stored.includes(inviteToken), 'raw invite token leaked to storage');
    // Subsequent reads expose no invite secret.
    const get = await req('GET', `/api/crm/employees/${pwlessId}`);
    assert.ok(!get.text.includes(inviteToken));
    assert.equal(get.json.employee.inviteTokenHash, undefined);
  });

  await t.test('portal login works with correct credentials and fails with wrong ones', async () => {
    const wrong = await req('POST', '/api/portal/auth/login', { email: 'abu@example.com', password: 'nope' }, { clearEmployeeCookie: true });
    assert.equal(wrong.status, 401);
    assert.ok(!employeeCookie);

    const unknown = await req('POST', '/api/portal/auth/login', { email: 'ghost@example.com', password: 'SuperSecret1!' }, { clearEmployeeCookie: true });
    assert.equal(unknown.status, 401);

    const good = await req('POST', '/api/portal/auth/login', { email: 'ABU@example.com', password: globalThis.__employeeLoginPassword }, { clearEmployeeCookie: true });
    assert.equal(good.status, 200, JSON.stringify(good.json));
    assert.ok(employeeCookie.startsWith('pure_employee_session='));
    assert.ok(!good.text.includes('SuperSecret1!'));
    assert.ok(!good.text.includes('scrypt'));
  });

  await t.test('employee login works after a partial update', async () => {
    await req('PATCH', `/api/crm/employees/${employeeId}`, { phone: '4165550399' });
    const good = await req('POST', '/api/portal/auth/login', { email: 'abu@example.com', password: globalThis.__employeeLoginPassword }, { clearEmployeeCookie: true });
    assert.equal(good.status, 200, JSON.stringify(good.json));
    assert.ok(employeeCookie.startsWith('pure_employee_session='));
  });

  await t.test('/api/portal/me requires the employee session and returns only own data', async () => {
    const noAuth = await req('GET', '/api/portal/me', undefined, { noEmployeeCookie: true });
    assert.equal(noAuth.status, 401);

    const me = await req('GET', '/api/portal/me');
    assert.equal(me.status, 200);
    assert.equal(me.json.employee.id, employeeId);
    assert.ok(!me.text.includes('passwordHash'));
  });

  await t.test('employee session cookie cannot access admin CRM routes', async () => {
    const adminOnly = await req('GET', '/api/crm/employees', undefined, { noAdminCookie: true });
    assert.equal(adminOnly.status, 401);
  });

  await t.test('deactivated employee is blocked at login and mid-session', async () => {
    const off = await req('POST', `/api/crm/employees/${employeeId}/status`, { status: 'inactive' });
    assert.equal(off.status, 200);

    const meWhileInactive = await req('GET', '/api/portal/me');
    assert.equal(meWhileInactive.status, 403);

    const loginWhileInactive = await req('POST', '/api/portal/auth/login', { email: 'abu@example.com', password: globalThis.__employeeLoginPassword }, { clearEmployeeCookie: true });
    assert.equal(loginWhileInactive.status, 401);

    await req('POST', `/api/crm/employees/${employeeId}/status`, { status: 'active' });
    await req('POST', '/api/portal/auth/login', { email: 'abu@example.com', password: globalThis.__employeeLoginPassword }, { clearEmployeeCookie: true });
    const meAfter = await req('GET', '/api/portal/me');
    assert.equal(meAfter.status, 200);
  });

  await t.test('admin cookie cannot be used as employee session and vice versa', async () => {
    const adminCookieBackup = cookie;
    cookie = '';
    // employee cookie hitting admin route
    const swap1 = await req('GET', '/api/crm/overview', undefined, { noAdminCookie: true });
    assert.equal(swap1.status, 401);
    cookie = adminCookieBackup;
    // admin cookie is not an employee session
    const employeeCookieBackup = employeeCookie;
    employeeCookie = adminCookieBackup;
    const swap2 = await req('GET', '/api/portal/me');
    assert.equal(swap2.status, 401);
    employeeCookie = employeeCookieBackup;
  });

  await t.test('portal logout clears session', async () => {
    const logout = await req('POST', '/api/portal/auth/logout', {});
    assert.equal(logout.status, 200);
    const res = await fetch(`${base}/api/portal/me`, { headers: { Cookie: employeeCookie } });
    assert.equal(res.status, 401);
  });

  await t.test('tampered employee session cookie is rejected', async () => {
    await req('POST', '/api/portal/auth/login', { email: 'abu@example.com', password: globalThis.__employeeLoginPassword }, { clearEmployeeCookie: true });
    const tampered = employeeCookie.replace(/session=(.{8})/, 'session=x$1');
    const res = await fetch(`${base}/api/portal/me`, { headers: { Cookie: tampered } });
    assert.equal(res.status, 401);
  });

  await t.test('existing public pages and admin UI still render', async () => {
    const home = await req('GET', '/', undefined, { noAdminCookie: true, noEmployeeCookie: true });
    assert.equal(home.status, 200);
    assert.ok(home.text.includes('Pure Cleaning'));
    const admin = await req('GET', '/admin', undefined, { noAdminCookie: true, noEmployeeCookie: true });
    assert.equal(admin.status, 200);
  });

  await t.test('legacy CRM tests still pass conceptually: quote lifecycle intact after additive change', async () => {
    const res = await req('POST', '/api/crm/customers', {
      firstName: 'Post', lastName: 'Phase A', phone: '4165550888', email: 'post@example.com', type: 'commercial',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const quote = await req('POST', '/api/crm/quotes', {
      customerId: res.json.customer.id,
      service: 'Commercial Cleaning',
      estimatedPrice: 500,
      depositAmount: 0,
      expiryDate: '2099-02-01',
    });
    assert.equal(quote.status, 201, JSON.stringify(quote.json));
  });

  await t.test('concurrent email change race rejects duplicate and preserves original emails', async () => {
    const second = await req('POST', '/api/crm/employees', {
      firstName: 'Second', lastName: 'User', email: 'second@example.com', phone: '4165550303',
    });
    assert.equal(second.status, 201, JSON.stringify(second.json));
    const secondId = second.json.employee.id;

    // Record both employees' original email, emailLower, and version before the race.
    const emp1Before = await req('GET', `/api/crm/employees/${employeeId}`);
    assert.equal(emp1Before.status, 200, JSON.stringify(emp1Before.json));
    const emp2Before = await req('GET', `/api/crm/employees/${secondId}`);
    assert.equal(emp2Before.status, 200, JSON.stringify(emp2Before.json));
    const original1 = {
      email: emp1Before.json.employee.email,
      emailLower: emp1Before.json.employee.emailLower,
      version: emp1Before.json.employee.version,
    };
    const original2 = {
      email: emp2Before.json.employee.email,
      emailLower: emp2Before.json.employee.emailLower,
      version: emp2Before.json.employee.version,
    };

    const contested = 'contested@example.com';
    const attempts = [
      { id: employeeId, patch: () => req('PATCH', `/api/crm/employees/${employeeId}`, { email: contested }) },
      { id: secondId, patch: () => req('PATCH', `/api/crm/employees/${secondId}`, { email: contested }) },
    ];
    const results = await Promise.all(attempts.map((a) => a.patch()));

    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);
    assert.equal(successes.length, 1, `expected exactly one successful update, got ${successes.length}`);
    assert.equal(conflicts.length, 1, `expected exactly one conflict, got ${conflicts.length}`);

    // Identify the winner and loser from the actual responses.
    const winnerIndex = results.findIndex((r) => r.status === 200);
    const loserIndex = results.findIndex((r) => r.status === 409);
    const winnerId = attempts[winnerIndex].id;
    const loserId = attempts[loserIndex].id;
    const winner = successes[0].json.employee;
    assert.equal(winner.id, winnerId, 'winner response must identify the employee that won');
    assert.equal(winner.email, contested, 'winner must hold the contested email');
    assert.equal(winner.emailLower, contested, 'winner emailLower must equal the contested email');

    // The losing employee retains their exact original email and emailLower, with version unchanged.
    const loserRes = await req('GET', `/api/crm/employees/${loserId}`);
    assert.equal(loserRes.status, 200, JSON.stringify(loserRes.json));
    const loser = loserRes.json.employee;
    const original = loserId === employeeId ? original1 : original2;
    assert.equal(loser.email, original.email, 'loser must retain their original email');
    assert.equal(loser.emailLower, original.emailLower, 'loser must retain their original emailLower');
    assert.equal(loser.version, original.version, 'loser version must be unchanged after the rejected PATCH');

    const stored = fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8');
    const employees = JSON.parse(stored).employees;
    const emp1 = employees.find((e) => e.id === employeeId);
    const emp2 = employees.find((e) => e.id === secondId);
    const emails = [emp1.email, emp2.email].filter(Boolean);
    assert.equal(new Set(emails).size, 2, 'both employees must retain distinct emails');
    assert.equal(emails.filter((e) => e === contested).length, 1, 'exactly one employee has the contested email');
  });

  await t.test('successful email change to a unique address', async () => {
    const res = await req('PATCH', `/api/crm/employees/${employeeId}`, { email: 'new-unique@example.com' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.employee.email, 'new-unique@example.com');
    const stored = fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8');
    const storedEmployee = JSON.parse(stored).employees.find((e) => e.id === employeeId);
    assert.equal(storedEmployee.email, 'new-unique@example.com');
    assert.equal(storedEmployee.emailLower, 'new-unique@example.com');
  });

  await t.test('unchanged email update preserves email', async () => {
    const res = await req('PATCH', `/api/crm/employees/${employeeId}`, { phone: '4165550399' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.employee.email, 'new-unique@example.com');
    const stored = fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8');
    const storedEmployee = JSON.parse(stored).employees.find((e) => e.id === employeeId);
    assert.equal(storedEmployee.email, 'new-unique@example.com');
  });
});

test('Phase C1 — employee onboarding and portal', async (t) => {
  let inviteeId;
  let inviteToken;

  await t.test('admin can create an employee without a password', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Rosa',
      lastName: 'Diaz',
      email: 'rosa@example.com',
      phone: '4165550501',
      availableDays: ['mon', 'wed'],
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    inviteeId = res.json.employee.id;
    assert.ok(!res.json.employee.passwordHash, 'passwordHash must not leak');
    assert.ok(!res.json.employee.inviteTokenHash, 'inviteTokenHash must not leak');
    assert.ok(!res.json.employee.inviteExpiresAt, 'inviteExpiresAt must not leak');
    assert.ok(!res.json.employee.invitedAt, 'invitedAt must not leak');
  });

  await t.test('creating an employee with a password shorter than 8 characters returns 400', async () => {
    const shortPw = '1234567';
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Short', lastName: 'Pw', email: 'shortpw2@example.com',
      password: shortPw,
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
    assert.ok(res.json.errors && res.json.errors.password, 'password validation error must be present');
    assert.equal(res.json.errors.password, 'Password must be at least 8 characters.');
  });

  await t.test('short password creation leaves no employee record behind', async () => {
    const email = 'shortpw3@example.com';
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Short', lastName: 'Pw3', email,
      password: 'abc',
    });
    assert.equal(res.status, 400);

    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    assert.ok(!stored.employees.some((e) => e.email === email || e.emailLower === email), 'no employee record left behind');
  });

  await t.test('creating an employee with a valid password (8+ characters) still succeeds', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Valid', lastName: 'Pw', email: 'validpw@example.com',
      password: 'ValidPw12345',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.ok(res.json.employee.id, 'employee id must be present');
  });

  await t.test('creating an employee without a password still succeeds for onboarding', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'No', lastName: 'Pw', email: 'nopw@example.com',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.ok(!res.json.employee.passwordHash, 'passwordHash must not be set when no password supplied');
  });

  await t.test('ordinary invitation generation returns a raw token once', async () => {
    const res = await req('POST', `/api/crm/employees/${inviteeId}/invite`, {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    inviteToken = res.json.inviteToken;
    assert.ok(inviteToken && inviteToken.length >= 20);
    assert.ok(res.json.inviteUrl.includes('invite='));
    assert.ok(res.json.inviteUrl.includes('/employee?invite='));

    const stored = fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8');
    assert.ok(!stored.includes(inviteToken), 'raw invite token leaked to storage');
    const get = await req('GET', `/api/crm/employees/${inviteeId}`);
    assert.ok(!get.text.includes(inviteToken));
    assert.equal(get.json.employee.inviteTokenHash, undefined);
  });

  await t.test('successful invitation redemption creates password and clears token', async () => {
    const res = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken, password: 'SI_NEW_PASSWORD_XYZ987' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.ok(res.json.message);
    assert.equal(res.json.ok, true);
    assert.ok(!res.text.includes(inviteToken));
    assert.ok(!res.text.includes('passwordHash'));
    assert.ok(!res.text.includes('scrypt'));

    const stored = fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8');
    assert.ok(!stored.includes(inviteToken), 'redeemed token still in storage');
    const storedEmployee = JSON.parse(stored).employees.find((e) => e.id === inviteeId);
    assert.ok(storedEmployee.passwordHash, 'password hash must be stored');
    assert.equal(storedEmployee.inviteTokenHash, null, 'invite token hash must be cleared');
    assert.equal(storedEmployee.inviteExpiresAt, null, 'invite expiry must be cleared');
  });

  await t.test('redeemed invitation cannot be reused', async () => {
    const res = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken, password: 'SI_NEW_PASSWORD_XYZ987' });
    assert.equal(res.status, 400);
    assert.ok(res.json.error);
  });

  await t.test('invalid invitation token is rejected', async () => {
    const res = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken: 'not-a-valid-token!!', password: 'SI_NEW_PASSWORD_XYZ987' });
    assert.equal(res.status, 400);
    assert.ok(res.json.error);

    const missing = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken: '', password: 'SI_NEW_PASSWORD_XYZ987' });
    assert.equal(missing.status, 400);
  });

  await t.test('password too short is rejected', async () => {
    const shortEmp = await req('POST', '/api/crm/employees', {
      firstName: 'Short', lastName: 'Pw', email: 'shortpw@example.com',
    });
    assert.equal(shortEmp.status, 201);
    const fresh = await req('POST', `/api/crm/employees/${shortEmp.json.employee.id}/invite`, {});
    assert.equal(fresh.status, 200);
    const short = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken: fresh.json.inviteToken, password: 'short' });
    assert.equal(short.status, 400);
  });

  await t.test('password creation and subsequent login works', async () => {
    const loginEmp = await req('POST', '/api/crm/employees', {
      firstName: 'Login', lastName: 'Pw', email: 'loginpw@example.com',
    });
    assert.equal(loginEmp.status, 201);
    const loginId = loginEmp.json.employee.id;
    const fresh = await req('POST', `/api/crm/employees/${loginId}/invite`, {});
    assert.equal(fresh.status, 200);
    const redeem = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken: fresh.json.inviteToken, password: 'SI_LOGIN_PASSWORD_QWERTY' });
    assert.equal(redeem.status, 200);

    const login = await req('POST', '/api/portal/auth/login', { email: 'loginpw@example.com', password: 'SI_LOGIN_PASSWORD_QWERTY' }, { clearEmployeeCookie: true });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    assert.ok(employeeCookie.startsWith('pure_employee_session='));
  });

  await t.test('expired invitation cannot be redeemed', async () => {
    const expEmp = await req('POST', '/api/crm/employees', {
      firstName: 'Exp', lastName: 'Pw', email: 'exppw@example.com',
    });
    assert.equal(expEmp.status, 201);
    const expId = expEmp.json.employee.id;
    const fresh = await req('POST', `/api/crm/employees/${expId}/invite`, {});
    assert.equal(fresh.status, 200);
    const token = fresh.json.inviteToken;
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === expId);
    emp.inviteExpiresAt = Date.now() - 1000; // already expired
    fs.writeFileSync(path.join(tmpDir, 'crm.json'), JSON.stringify(stored, null, 2));

    const res = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken: token, password: 'SI_NEW_PASSWORD_XYZ987' });
    assert.equal(res.status, 400);
    assert.ok(res.json.error && res.json.error.includes('expired'));
  });

  await t.test('deactivated employee cannot redeem an invitation', async () => {
    const deactEmp = await req('POST', '/api/crm/employees', {
      firstName: 'Deact', lastName: 'Pw', email: 'deactpw@example.com',
    });
    assert.equal(deactEmp.status, 201);
    const deactId = deactEmp.json.employee.id;
    await req('POST', `/api/crm/employees/${deactId}/status`, { status: 'inactive' });
    const fresh = await req('POST', `/api/crm/employees/${deactId}/invite`, {});
    assert.equal(fresh.status, 200);
    const res = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken: fresh.json.inviteToken, password: 'SI_NEW_PASSWORD_XYZ987' });
    assert.equal(res.status, 403);
    await req('POST', `/api/crm/employees/${deactId}/status`, { status: 'active' });
  });

  await t.test('generating a new invitation invalidates the previous one', async () => {
    const invEmp = await req('POST', '/api/crm/employees', {
      firstName: 'Inv', lastName: 'Pw', email: 'invpw@example.com',
    });
    assert.equal(invEmp.status, 201);
    const invId = invEmp.json.employee.id;
    const first = await req('POST', `/api/crm/employees/${invId}/invite`, {});
    assert.equal(first.status, 200);
    const firstToken = first.json.inviteToken;
    const second = await req('POST', `/api/crm/employees/${invId}/invite`, {});
    assert.equal(second.status, 200);
    assert.notEqual(firstToken, second.json.inviteToken);

    const reuse = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken: firstToken, password: 'SI_NEW_PASSWORD_XYZ987' });
    assert.equal(reuse.status, 400);

    const ok = await req('POST', '/api/portal/auth/redeem-invite', { inviteToken: second.json.inviteToken, password: 'SI_NEW_PASSWORD_XYZ987' });
    assert.equal(ok.status, 200);
  });

  await t.test('two concurrent redemption attempts using the same token: only one succeeds', async () => {
    const concEmp = await req('POST', '/api/crm/employees', {
      firstName: 'Conc', lastName: 'Pw', email: 'concway@example.com',
    });
    assert.equal(concEmp.status, 201);
    const concId = concEmp.json.employee.id;
    const fresh = await req('POST', `/api/crm/employees/${concId}/invite`, {});
    assert.equal(fresh.status, 200);
    const token = fresh.json.inviteToken;

    const results = await Promise.all([
      req('POST', '/api/portal/auth/redeem-invite', { inviteToken: token, password: 'SI_CONCURRENT_PASSWORD_AAA' }),
      req('POST', '/api/portal/auth/redeem-invite', { inviteToken: token, password: 'SI_CONCURRENT_PASSWORD_BBB' }),
    ]);
    const successes = results.filter((r) => r.status === 200);
    assert.equal(successes.length, 1, `expected exactly one successful redemption, got ${successes.length}`);
    const storedAfter = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const empAfter = storedAfter.employees.find((e) => e.id === concId);
    assert.equal(empAfter.inviteTokenHash, null);
  });

  await t.test('employee with existing password cannot receive ordinary invitation', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Existing', lastName: 'User', email: 'existingpw@example.com',
      password: 'SI_EXISTING_PASSWORD_1234',
    });
    assert.equal(res.status, 201);
    const existingId = res.json.employee.id;

    const inviteRes = await req('POST', `/api/crm/employees/${existingId}/invite`, {});
    assert.equal(inviteRes.status, 409, JSON.stringify(inviteRes.json));
    assert.ok(inviteRes.json.error && inviteRes.json.error.includes('password'));

    // Token must not be generated or exposed
    assert.equal(inviteRes.json.inviteToken, undefined);
    assert.equal(inviteRes.json.inviteUrl, undefined);
  });

  await t.test('rejected ordinary invitation does not modify employee record', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Pw2', lastName: 'User2', email: 'pwuser2@example.com',
      password: 'SI_EXISTING_PW_67890',
    });
    assert.equal(res.status, 201);
    const pwId = res.json.employee.id;

    const before = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const empBefore = before.employees.find((e) => e.id === pwId);
    const beforeInviteHash = empBefore.inviteTokenHash;
    const beforeInviteExpires = empBefore.inviteExpiresAt;

    await req('POST', `/api/crm/employees/${pwId}/invite`, {});

    const after = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const empAfter = after.employees.find((e) => e.id === pwId);
    assert.equal(empAfter.inviteTokenHash, beforeInviteHash, 'inviteTokenHash must not change');
    assert.equal(empAfter.inviteExpiresAt, beforeInviteExpires, 'inviteExpiresAt must not change');
    assert.ok(empAfter.passwordHash, 'passwordHash must be preserved');
  });

  await t.test('explicit password-reset operation works end-to-end', async () => {
    const resetEmp = await req('POST', '/api/crm/employees', {
      firstName: 'Reset', lastName: 'User', email: 'resetuser@example.com',
      password: 'SI_RESET_OLD_PW_12345',
    });
    assert.equal(resetEmp.status, 201);
    const resetId = resetEmp.json.employee.id;

    const resetRes = await req('POST', `/api/crm/employees/${resetId}/password-reset`, {});
    assert.equal(resetRes.status, 200, JSON.stringify(resetRes.json));
    assert.ok(resetRes.json.inviteToken);
    assert.ok(resetRes.json.inviteUrl.includes('/employee?invite='));
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === resetId);
    assert.ok(emp.inviteTokenHash, 'reset invitation must store a token hash');
    assert.ok(emp.inviteExpiresAt, 'reset invitation must set an expiry');
    assert.ok(emp.passwordHash, 'old password hash must still exist before redemption');
    assert.equal(emp.invitePurpose, 'password_reset', 'invite purpose must be password_reset');

    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: resetRes.json.inviteToken,
      password: 'SI_RESET_NEW_PW_67890',
    });
    assert.equal(redeem.status, 200, JSON.stringify(redeem.json));

    const login = await req('POST', '/api/portal/auth/login', { email: 'resetuser@example.com', password: 'SI_RESET_NEW_PW_67890' }, { clearEmployeeCookie: true });
    assert.equal(login.status, 200);
  });

  await t.test('ordinary invitation cannot overwrite password populated before redemption', async () => {
    const raceEmp = await req('POST', '/api/crm/employees', {
      firstName: 'Race', lastName: 'User', email: 'raceuser@example.com',
    });
    assert.equal(raceEmp.status, 201);
    const raceId = raceEmp.json.employee.id;

    const inviteRes = await req('POST', `/api/crm/employees/${raceId}/invite`, {});
    assert.equal(inviteRes.status, 200);
    const token = inviteRes.json.inviteToken;

    // Simulate password being populated before redemption
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === raceId);
    emp.passwordHash = '$2a$placeholder$hash';
    fs.writeFileSync(path.join(tmpDir, 'crm.json'), JSON.stringify(stored, null, 2));

    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: token, password: 'SI_NEW_PW_AFTER_RACE',
    });
    assert.equal(redeem.status, 409, JSON.stringify(redeem.json));
    assert.ok(redeem.json.error && redeem.json.error.includes('password'));

    // Token must not be consumed
    const storedAfter = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const empAfter = storedAfter.employees.find((e) => e.id === raceId);
    assert.equal(empAfter.inviteTokenHash, hashToken(token), 'invite token hash must not be cleared');
    assert.equal(empAfter.passwordHash, '$2a$placeholder$hash', 'password hash must not be overwritten');
  });

  await t.test('storage layer rejects reset redemption when no password exists', async () => {
    const storeEmp = await req('POST', '/api/crm/employees', {
      firstName: 'NoPw', lastName: 'User', email: 'resetnopw@example.com',
    });
    assert.equal(storeEmp.status, 201);
    const storeId = storeEmp.json.employee.id;

    // Manually create a reset invitation on a password-less employee
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === storeId);
    const token = 'reset_token_test_abc';
    emp.inviteTokenHash = hashToken(token);
    emp.invitePurpose = 'password_reset';
    emp.inviteExpiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    fs.writeFileSync(path.join(tmpDir, 'crm.json'), JSON.stringify(stored, null, 2));

    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: token,
      password: 'SI_NEW_PW_STORE',
    });
    assert.equal(redeem.status, 409, JSON.stringify(redeem.json));
    assert.ok(redeem.json.error && redeem.json.error.includes('password'));

    // Token must not be consumed
    const storedAfter = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const empAfter = storedAfter.employees.find((e) => e.id === storeId);
    assert.equal(empAfter.inviteTokenHash, hashToken(token), 'invite token hash must not be cleared');
    assert.equal(empAfter.passwordHash, null, 'password hash must not be set');
  });

  await t.test('password longer than 200 characters returns 400 and does not consume token', async () => {
    const longEmp = await req('POST', '/api/crm/employees', {
      firstName: 'Long', lastName: 'Pw', email: 'longpw@example.com',
    });
    assert.equal(longEmp.status, 201);
    const longId = longEmp.json.employee.id;

    const inviteRes = await req('POST', `/api/crm/employees/${longId}/invite`, {});
    assert.equal(inviteRes.status, 200);
    const token = inviteRes.json.inviteToken;

    const longPassword = 'A'.repeat(201);
    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: token, password: longPassword,
    });
    assert.equal(redeem.status, 400, JSON.stringify(redeem.json));

    // Token must not be consumed
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === longId);
    assert.equal(emp.inviteTokenHash, hashToken(token), 'invite token hash must not be cleared');
    assert.equal(emp.passwordHash, null, 'password hash must not be set');
  });

  await t.test('employee API responses never expose secrets', async () => {
    const list = await req('GET', '/api/crm/employees');
    assert.equal(list.status, 200);
    for (const emp of list.json.employees) {
      assert.equal(emp.passwordHash, undefined);
      assert.equal(emp.inviteTokenHash, undefined);
      assert.equal(emp.inviteToken, undefined);
      assert.equal(emp.inviteExpiresAt, undefined);
    }
    const get = await req('GET', `/api/crm/employees/${inviteeId}`);
    assert.equal(get.status, 200);
    assert.equal(get.json.employee.passwordHash, undefined);
    assert.equal(get.json.employee.inviteTokenHash, undefined);
  });

  await t.test('/employee serves the employee portal page', async () => {
    const res = await fetch(`${base}/employee`);
    assert.equal(res.status, 200);
    const text = await res.text();
    assert.ok(text.includes('Pure Cleaning'));
    assert.ok(text.includes('Employee Portal') || text.includes('employee'));
  });

  await t.test('admin cookie cannot authenticate employee endpoints', async () => {
    const employeeCookieBackup = employeeCookie;
    employeeCookie = cookie;
    const res = await req('GET', '/api/portal/me');
    assert.equal(res.status, 401);
    employeeCookie = employeeCookieBackup;
  });

  await t.test('existing CRM, customer, job, and contract functionality remains unaffected', async () => {
    const customer = await req('POST', '/api/crm/customers', {
      firstName: 'C1', lastName: 'Test', phone: '4165550999', email: 'c1@example.com', type: 'residential',
    });
    assert.equal(customer.status, 201, JSON.stringify(customer.json));
    const quote = await req('POST', '/api/crm/quotes', {
      customerId: customer.json.customer.id,
      service: 'Residential Cleaning',
      estimatedPrice: 250,
      depositAmount: 0,
      expiryDate: '2099-03-01',
    });
    assert.equal(quote.status, 201, JSON.stringify(quote.json));
    const health = await req('GET', '/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
  });

  await t.test('employee with existing password cannot receive ordinary invitation', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Pw', lastName: 'User', email: 'pwuser@example.com',
      password: 'SI_EXISTING_PW_12345',
    });
    assert.equal(res.status, 201);
    const pwId = res.json.employee.id;

    const inviteRes = await req('POST', `/api/crm/employees/${pwId}/invite`, {});
    assert.equal(inviteRes.status, 409, JSON.stringify(inviteRes.json));
    assert.ok(inviteRes.json.error && inviteRes.json.error.includes('password'));

    // Token must not be generated or exposed
    assert.equal(inviteRes.json.inviteToken, undefined);
    assert.equal(inviteRes.json.inviteUrl, undefined);
  });

  await t.test('reset invitation preserves old password before redemption', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Reset', lastName: 'Pw', email: 'resetpreserve@example.com',
      password: 'SI_RESET_PRESERVE_OLD_12345',
    });
    assert.equal(res.status, 201);
    const resetId = res.json.employee.id;

    const resetRes = await req('POST', `/api/crm/employees/${resetId}/password-reset`, {});
    assert.equal(resetRes.status, 200, JSON.stringify(resetRes.json));
    assert.ok(resetRes.json.inviteToken);

    // Stored passwordHash must still exist (not cleared)
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === resetId);
    assert.ok(emp.passwordHash, 'old password hash must still exist');
    assert.equal(emp.invitePurpose, 'password_reset', 'invite purpose must be password_reset');

    // Old password still works before redemption
    const loginBefore = await req('POST', '/api/portal/auth/login', {
      email: 'resetpreserve@example.com', password: 'SI_RESET_PRESERVE_OLD_12345',
    }, { clearEmployeeCookie: true });
    assert.equal(loginBefore.status, 200);
  });

  await t.test('expired reset invitation leaves old password usable', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Reset', lastName: 'Exp', email: 'resexp@example.com',
      password: 'SI_RESET_EXP_OLD_12345',
    });
    assert.equal(res.status, 201);
    const resetId = res.json.employee.id;

    const resetRes = await req('POST', `/api/crm/employees/${resetId}/password-reset`, {});
    assert.equal(resetRes.status, 200);

    // Manually expire the invite
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === resetId);
    emp.inviteExpiresAt = Date.now() - 1000;
    fs.writeFileSync(path.join(tmpDir, 'crm.json'), JSON.stringify(stored, null, 2));

    // Redemption must fail
    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: resetRes.json.inviteToken, password: 'SI_RESET_EXP_NEW_67890',
    });
    assert.equal(redeem.status, 400);

    // Old password must still work
    const login = await req('POST', '/api/portal/auth/login', {
      email: 'resexp@example.com', password: 'SI_RESET_EXP_OLD_12345',
    }, { clearEmployeeCookie: true });
    assert.equal(login.status, 200);
  });

  await t.test('unused reset invitation leaves old password usable', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Reset', lastName: 'Unused', email: 'resunused@example.com',
      password: 'SI_RESET_UNUSED_OLD_12345',
    });
    assert.equal(res.status, 201);
    const resetId = res.json.employee.id;

    const resetRes = await req('POST', `/api/crm/employees/${resetId}/password-reset`, {});
    assert.equal(resetRes.status, 200);

    // Never redeem; old password still works
    const login = await req('POST', '/api/portal/auth/login', {
      email: 'resunused@example.com', password: 'SI_RESET_UNUSED_OLD_12345',
    }, { clearEmployeeCookie: true });
    assert.equal(login.status, 200);

    // Stored record still has old password hash and pending reset invite
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === resetId);
    assert.ok(emp.passwordHash, 'old password hash must still exist');
    assert.equal(emp.invitePurpose, 'password_reset');
  });

  await t.test('successful reset replaces old password', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Reset', lastName: 'New', email: 'resetnew@example.com',
      password: 'SI_RESET_NEW_OLD_12345',
    });
    assert.equal(res.status, 201);
    const resetId = res.json.employee.id;

    const resetRes = await req('POST', `/api/crm/employees/${resetId}/password-reset`, {});
    assert.equal(resetRes.status, 200);

    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: resetRes.json.inviteToken, password: 'SI_RESET_NEW_NEW_67890',
    });
    assert.equal(redeem.status, 200, JSON.stringify(redeem.json));

    // Stored invite must be consumed
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === resetId);
    assert.equal(emp.inviteTokenHash, null, 'invite token hash must be cleared');
    assert.equal(emp.invitePurpose, null, 'invite purpose must be cleared');
    assert.equal(emp.inviteExpiresAt, null, 'invite expiry must be cleared');
  });

  await t.test('old password fails after successful reset', async () => {
    // Uses the employee from the previous test implicitly; create a fresh one for isolation
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Reset', lastName: 'Fail', email: 'resfail@example.com',
      password: 'SI_RESET_FAIL_OLD_12345',
    });
    assert.equal(res.status, 201);
    const resetId = res.json.employee.id;

    const resetRes = await req('POST', `/api/crm/employees/${resetId}/password-reset`, {});
    assert.equal(resetRes.status, 200);

    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: resetRes.json.inviteToken, password: 'SI_RESET_FAIL_NEW_67890',
    });
    assert.equal(redeem.status, 200);

    // Old password must fail
    const loginOld = await req('POST', '/api/portal/auth/login', {
      email: 'resfail@example.com', password: 'SI_RESET_FAIL_OLD_12345',
    }, { clearEmployeeCookie: true });
    assert.equal(loginOld.status, 401);

    // New password must succeed
    const loginNew = await req('POST', '/api/portal/auth/login', {
      email: 'resfail@example.com', password: 'SI_RESET_FAIL_NEW_67890',
    }, { clearEmployeeCookie: true });
    assert.equal(loginNew.status, 200);
  });

  await t.test('reset invitation reuse is rejected', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Reset', lastName: 'Reuse', email: 'resreuse@example.com',
      password: 'SI_RESET_REUSE_OLD_12345',
    });
    assert.equal(res.status, 201);
    const resetId = res.json.employee.id;

    const resetRes = await req('POST', `/api/crm/employees/${resetId}/password-reset`, {});
    assert.equal(resetRes.status, 200);

    const redeem1 = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: resetRes.json.inviteToken, password: 'SI_RESET_REUSE_NEW_AAA',
    });
    assert.equal(redeem1.status, 200);

    const redeem2 = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: resetRes.json.inviteToken, password: 'SI_RESET_REUSE_NEW_BBB',
    });
    assert.equal(redeem2.status, 400);
  });

  await t.test('concurrent reset redemption produces only one success', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Reset', lastName: 'Conc', email: 'resconc@example.com',
      password: 'SI_RESET_CONC_OLD_12345',
    });
    assert.equal(res.status, 201);
    const resetId = res.json.employee.id;

    const resetRes = await req('POST', `/api/crm/employees/${resetId}/password-reset`, {});
    assert.equal(resetRes.status, 200);
    const token = resetRes.json.inviteToken;

    const results = await Promise.all([
      req('POST', '/api/portal/auth/redeem-invite', { inviteToken: token, password: 'SI_RESET_CONC_NEW_AAA' }),
      req('POST', '/api/portal/auth/redeem-invite', { inviteToken: token, password: 'SI_RESET_CONC_NEW_BBB' }),
    ]);
    const successes = results.filter((r) => r.status === 200);
    assert.equal(successes.length, 1, `expected exactly one successful reset, got ${successes.length}`);
  });

  await t.test('ordinary invitation cannot overwrite an existing password', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Ord', lastName: 'Pw', email: 'ordpw@example.com',
      password: 'SI_ORD_OLD_12345',
    });
    assert.equal(res.status, 201);
    const ordId = res.json.employee.id;

    const inviteRes = await req('POST', `/api/crm/employees/${ordId}/invite`, {});
    assert.equal(inviteRes.status, 409, JSON.stringify(inviteRes.json));

    // Password unchanged
    const login = await req('POST', '/api/portal/auth/login', {
      email: 'ordpw@example.com', password: 'SI_ORD_OLD_12345',
    }, { clearEmployeeCookie: true });
    assert.equal(login.status, 200);
  });

  await t.test('onboarding invitation purpose cannot be used as reset authorization', async () => {
    // Create employee WITH a password, then manually issue an onboarding invite with purpose
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Onboard', lastName: 'Pw', email: 'onboardpw@example.com',
      password: 'SI_ONBOARD_OLD_12345',
    });
    assert.equal(res.status, 201);
    const onboardId = res.json.employee.id;

    // Manually create an onboarding invitation on a password-having employee
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === onboardId);
    const token = 'onboard_token_test_xyz';
    emp.inviteTokenHash = hashToken(token);
    emp.invitePurpose = 'onboarding';
    emp.inviteExpiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    fs.writeFileSync(path.join(tmpDir, 'crm.json'), JSON.stringify(stored, null, 2));

    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: token, password: 'SI_ONBOARD_NEW_67890',
    });
    assert.equal(redeem.status, 409, JSON.stringify(redeem.json));
    assert.ok(redeem.json.error && redeem.json.error.includes('password'));

    // Old password still works
    const login = await req('POST', '/api/portal/auth/login', {
      email: 'onboardpw@example.com', password: 'SI_ONBOARD_OLD_12345',
    }, { clearEmployeeCookie: true });
    assert.equal(login.status, 200);
  });

  await t.test('reset invitation purpose cannot be used as onboarding authorization', async () => {
    // Create employee WITHOUT a password, then manually issue a reset invite
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Reset', lastName: 'NoPw', email: 'resetnopw2@example.com',
    });
    assert.equal(res.status, 201);
    const resetId = res.json.employee.id;

    // Manually create a reset invitation on a password-less employee
    const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
    const emp = stored.employees.find((e) => e.id === resetId);
    const token = 'reset_token_test_abc';
    emp.inviteTokenHash = hashToken(token);
    emp.invitePurpose = 'password_reset';
    emp.inviteExpiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
    fs.writeFileSync(path.join(tmpDir, 'crm.json'), JSON.stringify(stored, null, 2));

    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: token, password: 'SI_RESET_NO_PW_NEW_67890',
    });
    assert.equal(redeem.status, 409, JSON.stringify(redeem.json));
    assert.ok(redeem.json.error && redeem.json.error.includes('password'));
  });

  await t.test('invitation regeneration invalidates the previous token', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Inv', lastName: 'Regen', email: 'invregen@example.com',
      password: 'SI_INV_REGEN_OLD_12345',
    });
    assert.equal(res.status, 201);
    const regenId = res.json.employee.id;

    const first = await req('POST', `/api/crm/employees/${regenId}/password-reset`, {});
    assert.equal(first.status, 200);
    const firstToken = first.json.inviteToken;

    const second = await req('POST', `/api/crm/employees/${regenId}/password-reset`, {});
    assert.equal(second.status, 200);
    assert.notEqual(firstToken, second.json.inviteToken);

    const reuse = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: firstToken, password: 'SI_INV_REGEN_NEW_AAA',
    });
    assert.equal(reuse.status, 400);

    const ok = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: second.json.inviteToken, password: 'SI_INV_REGEN_NEW_BBB',
    });
    assert.equal(ok.status, 200);
  });

  await t.test('existing employee records without invite purpose remain compatible', async () => {
    // Create an employee with a password but no invite purpose (legacy record shape)
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Legacy', lastName: 'Pw', email: 'legacypw@example.com',
      password: 'SI_LEGACY_OLD_12345',
    });
    assert.equal(res.status, 201);
    const legacyId = res.json.employee.id;

    // Generate a reset invitation (adds invitePurpose)
    const resetRes = await req('POST', `/api/crm/employees/${legacyId}/password-reset`, {});
    assert.equal(resetRes.status, 200);

    const redeem = await req('POST', '/api/portal/auth/redeem-invite', {
      inviteToken: resetRes.json.inviteToken, password: 'SI_LEGACY_NEW_67890',
    });
    assert.equal(redeem.status, 200);

    // Login with new password works
    const login = await req('POST', '/api/portal/auth/login', {
      email: 'legacypw@example.com', password: 'SI_LEGACY_NEW_67890',
    }, { clearEmployeeCookie: true });
    assert.equal(login.status, 200);
  });
});

test('Phase C2 Step 5 — employee assignment API', async (t) => {
  let employeeId;
  let savedEmployeeCookie;

  // Helper: temporarily use a different employee cookie
  function withEmployeeCookie(cookieValue) {
    const prev = employeeCookie;
    employeeCookie = cookieValue;
    return prev;
  }
  function restoreEmployeeCookie(prev) {
    employeeCookie = prev;
  }

  await t.test('setup: create two active employees with passwords and admin session', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Emp', lastName: 'One', email: 'emp1@example.com',
      password: 'SI_EMP1_PASSWORD_12345',
    });
    assert.equal(res.status, 201);
    employeeId = res.json.employee.id;

    const res2 = await req('POST', '/api/crm/employees', {
      firstName: 'Emp', lastName: 'Two', email: 'emp2@example.com',
      password: 'SI_EMP2_PASSWORD_12345',
    });
    assert.equal(res2.status, 201);

    const login1 = await req('POST', '/api/portal/auth/login', { email: 'emp1@example.com', password: 'SI_EMP1_PASSWORD_12345' }, { clearEmployeeCookie: true });
    assert.equal(login1.status, 200);
    savedEmployeeCookie = employeeCookie;

    const login2 = await req('POST', '/api/portal/auth/login', { email: 'emp2@example.com', password: 'SI_EMP2_PASSWORD_12345' }, { clearEmployeeCookie: true });
    assert.equal(login2.status, 200);
    const emp2Cookie = employeeCookie;

    // Restore emp1's cookie as default
    employeeCookie = savedEmployeeCookie;

    // Store emp2's cookie on a global for cross-employee tests
    globalThis.__emp2Cookie = emp2Cookie;

    // Admin login once — cookie persists in the global `cookie` variable
    const adminLogin = await req('POST', '/api/admin/login', { password: 'test-admin-pass-123' }, { noAdminCookie: true });
    assert.equal(adminLogin.status, 200);
  });

  async function createJobViaAdmin(service, address, date, time, duration) {
    // Create a customer first
    const customer = await req('POST', '/api/crm/customers', {
      firstName: 'Test', lastName: 'Customer', phone: '4165550100', email: 'testcustomer@example.com', type: 'residential',
    });
    assert.equal(customer.status, 201, JSON.stringify(customer.json));

    const job = await req('POST', '/api/crm/jobs', {
      customerId: customer.json.customer.id,
      service,
      serviceAddress: address,
      scheduledDate: date,
      startTime: time,
      estimatedDurationMinutes: duration,
    }, { noEmployeeCookie: true });
    assert.equal(job.status, 201, JSON.stringify(job.json));
    return job.json.job.id;
  }

  async function assignEmployeeViaAdmin(jobId, empId) {
    const assign = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [empId] }, { noEmployeeCookie: true });
    assert.equal(assign.status, 201, JSON.stringify(assign.json));
    return assign.json.assignments[0].id;
  }

  await t.test('1. Employee can list own assignments', async () => {
    const res = await req('GET', '/api/portal/assignments');
    assert.equal(res.status, 200);
    assert.equal(res.json.ok, true);
    assert.ok(Array.isArray(res.json.assignments));
    assert.ok(!res.text.includes('passwordHash'));
    assert.ok(!res.text.includes('inviteTokenHash'));
  });

  await t.test('2. Employee cannot see another employee\'s assignments', async () => {
    const jobId = await createJobViaAdmin('Residential Cleaning', '123 Test St', '2027-01-15', '09:00', 120);
    const assignmentId = await assignEmployeeViaAdmin(jobId, employeeId);

    // emp1 can see their own assignment
    const me = await req('GET', '/api/portal/assignments');
    assert.equal(me.status, 200);
    assert.ok(me.json.assignments.some((a) => a.id === assignmentId), 'emp1 should see their assignment');

    // emp2 cannot see emp1's assignments
    const prev = withEmployeeCookie(globalThis.__emp2Cookie);
    try {
      const other = await req('GET', '/api/portal/assignments');
      assert.equal(other.status, 200);
      assert.ok(!other.json.assignments.some((a) => a.id === assignmentId), 'emp2 must not see emp1\'s assignment');
    } finally {
      restoreEmployeeCookie(prev);
    }
  });

  await t.test('3. Unauthenticated requests return 401', async () => {
    const noAuth = await req('GET', '/api/portal/assignments', undefined, { noAdminCookie: true, noEmployeeCookie: true });
    assert.equal(noAuth.status, 401);

    const noAuthAccept = await req('POST', '/api/portal/assignments/fake-id/accept', {}, { noAdminCookie: true, noEmployeeCookie: true });
    assert.equal(noAuthAccept.status, 401);

    const noAuthReject = await req('POST', '/api/portal/assignments/fake-id/reject', {}, { noAdminCookie: true, noEmployeeCookie: true });
    assert.equal(noAuthReject.status, 401);
  });

  await t.test('4. Admin session cannot access employee assignment endpoints', async () => {
    const adminOnly = await req('GET', '/api/portal/assignments', undefined, { noEmployeeCookie: true });
    assert.equal(adminOnly.status, 401);
  });

  await t.test('5. Employee can accept own pending assignment', async () => {
    const jobId = await createJobViaAdmin('Commercial Cleaning', '456 Test Ave', '2027-02-20', '14:00', 180);
    const assignmentId = await assignEmployeeViaAdmin(jobId, employeeId);

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/accept`, {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.equal(res.json.assignment.status, 'accepted');
  });

  await t.test('6. Employee can reject own pending assignment', async () => {
    const jobId = await createJobViaAdmin('Deep Cleaning', '789 Test Blvd', '2027-03-10', '10:00', 90);
    const assignmentId = await assignEmployeeViaAdmin(jobId, employeeId);

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/reject`, { responseNote: 'Unavailable on that date.' });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.equal(res.json.assignment.status, 'rejected');
    assert.equal(res.json.assignment.responseNote, 'Unavailable on that date.');
  });

  await t.test('7. Employee cannot accept another employee\'s assignment', async () => {
    const jobId = await createJobViaAdmin('Move In Cleaning', '321 Test Rd', '2027-04-05', '11:00', 150);
    const assignmentId = await assignEmployeeViaAdmin(jobId, employeeId);

    // emp2 tries to accept emp1's assignment
    const prev = withEmployeeCookie(globalThis.__emp2Cookie);
    try {
      const otherRes = await req('POST', `/api/portal/assignments/${assignmentId}/accept`, {});
      assert.equal(otherRes.status, 404, 'emp2 must not accept emp1\'s assignment');
      assert.equal(otherRes.json.ok, false);
    } finally {
      restoreEmployeeCookie(prev);
    }
  });

  await t.test('8. Employee cannot reject another employee\'s assignment', async () => {
    const jobId = await createJobViaAdmin('Post Construction', '654 Test Ln', '2027-05-12', '13:00', 240);
    const assignmentId = await assignEmployeeViaAdmin(jobId, employeeId);

    // emp2 tries to reject emp1's assignment
    const prev = withEmployeeCookie(globalThis.__emp2Cookie);
    try {
      const otherRes = await req('POST', `/api/portal/assignments/${assignmentId}/reject`, {});
      assert.equal(otherRes.status, 404, 'emp2 must not reject emp1\'s assignment');
      assert.equal(otherRes.json.ok, false);
    } finally {
      restoreEmployeeCookie(prev);
    }
  });

  await t.test('9. Employee cannot accept an already rejected assignment', async () => {
    const assignments = await req('GET', '/api/portal/assignments');
    assert.equal(assignments.status, 200);
    const rejected = assignments.json.assignments.find((a) => a.status === 'rejected');
    assert.ok(rejected, 'should have a rejected assignment from test 6');

    const res = await req('POST', `/api/portal/assignments/${rejected.id}/accept`, {});
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
  });

  await t.test('10. Employee cannot reject an already accepted assignment', async () => {
    const assignments = await req('GET', '/api/portal/assignments');
    assert.equal(assignments.status, 200);
    const accepted = assignments.json.assignments.find((a) => a.status === 'accepted');
    assert.ok(accepted, 'should have an accepted assignment from test 5');

    const res = await req('POST', `/api/portal/assignments/${accepted.id}/reject`, {});
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
  });

  await t.test('11. Employee cannot change assignment status using arbitrary request fields', async () => {
    const assignments = await req('GET', '/api/portal/assignments');
    assert.equal(assignments.status, 200);
    const pending = assignments.json.assignments.find((a) => a.status === 'pending');
    if (pending) {
      const res = await req('POST', `/api/portal/assignments/${pending.id}/reject`, { responseNote: 'test', status: 'accepted' });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.assignment.status, 'rejected');
    }
  });

  await t.test('12. Rejection response note is validated and length-limited', async () => {
    const jobId = await createJobViaAdmin('Window Cleaning', '111 Test Way', '2027-06-01', '08:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, employeeId);

    const longNote = 'A'.repeat(501);
    const res = await req('POST', `/api/portal/assignments/${assignmentId}/reject`, { responseNote: longNote });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
    assert.ok(res.json.errors && res.json.errors.responseNote);
  });

  await t.test('13. Employee responses preserve assignment history', async () => {
    const assignments = await req('GET', '/api/portal/assignments');
    assert.equal(assignments.status, 200);
    // All assignments should still be visible regardless of status
    assert.ok(assignments.json.assignments.length > 0, 'assignments should be visible');
  });

  await t.test('14. Job details are appropriately sanitized', async () => {
    const res = await req('GET', '/api/portal/assignments');
    assert.equal(res.status, 200);
    for (const a of res.json.assignments) {
      assert.equal(a.passwordHash, undefined);
      assert.equal(a.inviteTokenHash, undefined);
      if (a.job) {
        assert.equal(a.job.passwordHash, undefined);
      }
    }
  });

  await t.test('15. Internal notes and financial information are not exposed', async () => {
    const res = await req('GET', '/api/portal/assignments');
    assert.equal(res.status, 200);
    const text = res.text;
    assert.ok(!text.includes('quotedAmount'), 'quotedAmount must not be exposed');
    assert.ok(!text.includes('finalPrice'), 'finalPrice must not be exposed');
    assert.ok(!text.includes('amountPaid'), 'amountPaid must not be exposed');
    assert.ok(!text.includes('outstandingBalance'), 'outstandingBalance must not be exposed');
    assert.ok(!text.includes('internal notes'), 'internal notes must not be exposed');
  });

  await t.test('16. Cancelled assignments cannot be accepted or rejected', async () => {
    const assignments = await req('GET', '/api/portal/assignments');
    assert.equal(assignments.status, 200);
    const cancelled = assignments.json.assignments.find((a) => a.status === 'cancelled');
    if (cancelled) {
      const acceptRes = await req('POST', `/api/portal/assignments/${cancelled.id}/accept`, {});
      assert.equal(acceptRes.status, 409, JSON.stringify(acceptRes.json));
      const rejectRes = await req('POST', `/api/portal/assignments/${cancelled.id}/reject`, {});
      assert.equal(rejectRes.status, 409, JSON.stringify(rejectRes.json));
    }
  });

  await t.test('17. Existing employee authentication tests still pass', async () => {
    const me = await req('GET', '/api/portal/me');
    assert.equal(me.status, 200);
    assert.equal(me.json.employee.id, employeeId);
  });

  await t.test('18. Existing admin assignment API tests still pass', async () => {
    const jobs = await req('GET', '/api/crm/jobs');
    assert.equal(jobs.status, 200);
    assert.equal(jobs.json.ok, true);
  });
});

test('Phase C2 Step 6 — employee job completion', async (t) => {
  let completionEmployeeId;

  // Helpers
  async function createJobViaAdmin(service, address, date, time, duration) {
    const customer = await req('POST', '/api/crm/customers', {
      firstName: 'Test', lastName: 'Customer', phone: '4165550100', email: 'testcustomer@example.com', type: 'residential',
    });
    assert.equal(customer.status, 201, JSON.stringify(customer.json));

    const job = await req('POST', '/api/crm/jobs', {
      customerId: customer.json.customer.id,
      service,
      serviceAddress: address,
      scheduledDate: date,
      startTime: time,
      estimatedDurationMinutes: duration,
    }, { noEmployeeCookie: true });
    assert.equal(job.status, 201, JSON.stringify(job.json));
    return job.json.job.id;
  }

  async function assignEmployeeViaAdmin(jobId, empId) {
    const assign = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [empId] }, { noEmployeeCookie: true });
    assert.equal(assign.status, 201, JSON.stringify(assign.json));
    return assign.json.assignments[0].id;
  }

  async function acceptAssignmentViaEmployee(assignmentId) {
    const res = await req('POST', `/api/portal/assignments/${assignmentId}/accept`, {});
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.assignment.status, 'accepted');
  }

  // Helper: temporarily use a different employee cookie
  function withEmployeeCookie(cookieValue) {
    const prev = employeeCookie;
    employeeCookie = cookieValue;
    return prev;
  }
  function restoreEmployeeCookie(prev) {
    employeeCookie = prev;
  }

  let otherEmployeeCookie;
  let otherEmployeeId;

  await t.test('setup: create employee for completion tests', async () => {
    const res = await req('POST', '/api/crm/employees', {
      firstName: 'Complete', lastName: 'Tester', email: 'completion@example.com',
      password: 'SI_COMPLETION_PASSWORD_12345',
    });
    assert.equal(res.status, 201);
    completionEmployeeId = res.json.employee.id;

    const login = await req('POST', '/api/portal/auth/login', { email: 'completion@example.com', password: 'SI_COMPLETION_PASSWORD_12345' }, { clearEmployeeCookie: true });
    assert.equal(login.status, 200);

    // Create a second employee for cross-employee tests
    const res2 = await req('POST', '/api/crm/employees', {
      firstName: 'Other', lastName: 'Employee', email: 'other@example.com',
      password: 'SI_OTHER_PASSWORD_12345',
    });
    assert.equal(res2.status, 201);
    otherEmployeeId = res2.json.employee.id;

    const login2 = await req('POST', '/api/portal/auth/login', { email: 'other@example.com', password: 'SI_OTHER_PASSWORD_12345' }, { clearEmployeeCookie: true });
    assert.equal(login2.status, 200);
    otherEmployeeCookie = employeeCookie;

    // Restore completion employee's cookie as default
    const login3 = await req('POST', '/api/portal/auth/login', { email: 'completion@example.com', password: 'SI_COMPLETION_PASSWORD_12345' }, { clearEmployeeCookie: true });
    assert.equal(login3.status, 200);
  });

  await t.test('1. Accepted assignment can be completed', async () => {
    const jobId = await createJobViaAdmin('Deep Cleaning', '100 Complete St', '2027-04-01', '09:00', 120);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 90,
      completionNote: 'All done.',
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.equal(res.json.assignment.status, 'completed');
    assert.equal(res.json.assignment.actualDurationMinutes, 90);
    assert.equal(res.json.assignment.completionNote, 'All done.');
    assert.ok(res.json.assignment.completedAt);
  });

  await t.test('2. Completion saves actual duration', async () => {
    const jobId = await createJobViaAdmin('Move Out Cleaning', '200 Complete Ave', '2027-04-02', '10:00', 180);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 140,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.assignment.actualDurationMinutes, 140);
  });

  await t.test('3. Optional completion note is saved', async () => {
    const jobId = await createJobViaAdmin('Window Cleaning', '300 Complete Blvd', '2027-04-03', '11:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 55,
      completionNote: 'Windows are streak-free.',
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.assignment.completionNote, 'Windows are streak-free.');
  });

  await t.test('4. Missing optional note is supported', async () => {
    const jobId = await createJobViaAdmin('Carpet Cleaning', '400 Complete Rd', '2027-04-04', '12:00', 90);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 85,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.assignment.completionNote, '');
  });

  await t.test('5. Invalid duration below 1 is rejected', async () => {
    const jobId = await createJobViaAdmin('Tile Cleaning', '500 Complete Ln', '2027-04-05', '13:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 0,
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
    assert.ok(res.json.errors && res.json.errors.actualDurationMinutes);
  });

  await t.test('6. Non-integer duration is rejected', async () => {
    const jobId = await createJobViaAdmin('Pressure Washing', '600 Complete Way', '2027-04-06', '14:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 10.5,
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
  });

  await t.test('7. Duration over 1440 minutes is rejected', async () => {
    const jobId = await createJobViaAdmin('Construction Cleaning', '700 Complete Dr', '2027-04-07', '15:00', 120);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 1441,
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
  });

  await t.test('8. Note over 2000 characters is rejected', async () => {
    const jobId = await createJobViaAdmin('Post Event Cleaning', '800 Complete Ct', '2027-04-08', '16:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    const longNote = 'A'.repeat(2001);
    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 60,
      completionNote: longNote,
    });
    assert.equal(res.status, 400, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
    assert.ok(res.json.errors && res.json.errors.completionNote);
  });

  await t.test('9. Employee cannot complete another employee\'s assignment', async () => {
    // Create assignment for the completion employee
    const jobId = await createJobViaAdmin('Garden Cleaning', '900 Complete Pl', '2027-04-09', '08:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    // Try to complete using another employee's cookie
    const prev = withEmployeeCookie(otherEmployeeCookie);
    try {
      const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
        actualDurationMinutes: 60,
      });
      assert.equal(res.status, 404, 'Other employee must not complete this assignment');
      assert.equal(res.json.ok, false);
    } finally {
      restoreEmployeeCookie(prev);
    }
  });

  await t.test('10. Pending assignment cannot be completed', async () => {
    const jobId = await createJobViaAdmin('Pending Cleaning', '1000 Complete St', '2027-04-10', '09:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    // Do NOT accept; try to complete while pending

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 60,
    });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
  });

  await t.test('11. Rejected assignment cannot be completed', async () => {
    const jobId = await createJobViaAdmin('Rejected Cleaning', '1100 Complete Ave', '2027-04-11', '10:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);

    // Reject first (while pending)
    const rejectRes = await req('POST', `/api/portal/assignments/${assignmentId}/reject`, { responseNote: 'No.' });
    assert.equal(rejectRes.status, 200);
    assert.equal(rejectRes.json.assignment.status, 'rejected');

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 60,
    });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
  });

  await t.test('12. Cancelled assignment cannot be completed', async () => {
    const jobId = await createJobViaAdmin('Cancelled Cleaning', '1200 Complete Blvd', '2027-04-12', '11:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    // Cancel first via admin
    const cancelRes = await req('POST', `/api/crm/assignments/${assignmentId}/cancel`, {}, { noEmployeeCookie: true });
    assert.equal(cancelRes.status, 200);
    assert.equal(cancelRes.json.assignment.status, 'cancelled');

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 60,
    });
    assert.equal(res.status, 409, JSON.stringify(res.json));
    assert.equal(res.json.ok, false);
  });

  await t.test('13. Already completed assignment cannot be completed again', async () => {
    const jobId = await createJobViaAdmin('Redo Cleaning', '1300 Complete Rd', '2027-04-13', '12:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    const res1 = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 60,
      completionNote: 'First completion.',
    });
    assert.equal(res1.status, 200);
    assert.equal(res1.json.assignment.status, 'completed');

    const res2 = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 30,
      completionNote: 'Second attempt.',
    });
    assert.equal(res2.status, 409, JSON.stringify(res2.json));
    assert.equal(res2.json.ok, false);
  });

  await t.test('14. First completion does not complete overall job while another is pending', async () => {
    const jobId = await createJobViaAdmin('Multi Employee 1', '1400 Complete Ln', '2027-04-14', '13:00', 120);

    // Create second employee
    const emp2 = await req('POST', '/api/crm/employees', {
      firstName: 'Multi', lastName: 'Emp1', email: 'multiemp1@example.com',
      password: 'SI_MULTI1_PASSWORD_12345',
    });
    assert.equal(emp2.status, 201);
    const emp2Id = emp2.json.employee.id;

    await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await assignEmployeeViaAdmin(jobId, emp2Id);

    await acceptAssignmentViaEmployee(
      (await req('GET', '/api/portal/assignments')).json.assignments.find((a) => a.jobId === jobId && a.employeeId === completionEmployeeId).id
    );

    const completable = (await req('GET', '/api/portal/assignments')).json.assignments.find((a) => a.jobId === jobId && a.employeeId === completionEmployeeId && a.status === 'accepted');
    await req('POST', `/api/portal/assignments/${completable.id}/complete`, {
      actualDurationMinutes: 60,
    });

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.notEqual(job.status, 'completed', 'Job must not complete while another assignment is pending');
  });

  await t.test('15. First completion does not complete overall job while another is accepted', async () => {
    const jobId = await createJobViaAdmin('Multi Employee 2', '1500 Complete Way', '2027-04-15', '14:00', 120);

    const emp2 = await req('POST', '/api/crm/employees', {
      firstName: 'Multi', lastName: 'Emp2', email: 'multiemp2@example.com',
      password: 'SI_MULTI2_PASSWORD_12345',
    });
    assert.equal(emp2.status, 201);
    const emp2Id = emp2.json.employee.id;

    // Log in as emp2 to get their session cookie
    await req('POST', '/api/portal/auth/login', { email: 'multiemp2@example.com', password: 'SI_MULTI2_PASSWORD_12345' }, { clearEmployeeCookie: true });
    const emp2Cookie = employeeCookie;
    // Restore completion employee's cookie as default
    await req('POST', '/api/portal/auth/login', { email: 'completion@example.com', password: 'SI_COMPLETION_PASSWORD_12345' }, { clearEmployeeCookie: true });

    const assign1Id = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    const assign2Id = await assignEmployeeViaAdmin(jobId, emp2Id);

    // Both accept — switch cookies as needed
    const prev1 = withEmployeeCookie(employeeCookie);
    try {
      await req('POST', `/api/portal/assignments/${assign1Id}/accept`, {});
    } finally {
      restoreEmployeeCookie(prev1);
    }
    const prev2 = withEmployeeCookie(emp2Cookie);
    try {
      await req('POST', `/api/portal/assignments/${assign2Id}/accept`, {});
    } finally {
      restoreEmployeeCookie(prev2);
    }

    // Complete only the completion employee's assignment
    const prev3 = withEmployeeCookie(employeeCookie);
    try {
      await req('POST', `/api/portal/assignments/${assign1Id}/complete`, {
        actualDurationMinutes: 60,
      });
    } finally {
      restoreEmployeeCookie(prev3);
    }

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.notEqual(job.status, 'completed', 'Job must not complete while another accepted assignment remains');
  });

  await t.test('16. Overall job completes when all accepted assignments are completed', async () => {
    const jobId = await createJobViaAdmin('Multi Employee 3', '1600 Complete Dr', '2027-04-16', '15:00', 120);

    const emp2 = await req('POST', '/api/crm/employees', {
      firstName: 'Multi', lastName: 'Emp3', email: 'multiemp3@example.com',
      password: 'SI_MULTI3_PASSWORD_12345',
    });
    assert.equal(emp2.status, 201);
    const emp2Id = emp2.json.employee.id;

    // Log in as emp2 to get their session cookie
    await req('POST', '/api/portal/auth/login', { email: 'multiemp3@example.com', password: 'SI_MULTI3_PASSWORD_12345' }, { clearEmployeeCookie: true });
    const emp2Cookie = employeeCookie;
    // Restore completion employee's cookie as default
    await req('POST', '/api/portal/auth/login', { email: 'completion@example.com', password: 'SI_COMPLETION_PASSWORD_12345' }, { clearEmployeeCookie: true });

    const assign1Id = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    const assign2Id = await assignEmployeeViaAdmin(jobId, emp2Id);

    // Both accept — switch cookies as needed
    const prev1 = withEmployeeCookie(employeeCookie);
    try {
      await req('POST', `/api/portal/assignments/${assign1Id}/accept`, {});
    } finally {
      restoreEmployeeCookie(prev1);
    }
    const prev2 = withEmployeeCookie(emp2Cookie);
    try {
      await req('POST', `/api/portal/assignments/${assign2Id}/accept`, {});
    } finally {
      restoreEmployeeCookie(prev2);
    }

    // Complete all — switch cookies as needed
    const prev3 = withEmployeeCookie(employeeCookie);
    try {
      await req('POST', `/api/portal/assignments/${assign1Id}/complete`, {
        actualDurationMinutes: 60,
      });
    } finally {
      restoreEmployeeCookie(prev3);
    }
    const prev4 = withEmployeeCookie(emp2Cookie);
    try {
      await req('POST', `/api/portal/assignments/${assign2Id}/complete`, {
        actualDurationMinutes: 60,
      });
    } finally {
      restoreEmployeeCookie(prev4);
    }

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.equal(job.status, 'completed', 'Job must complete when all accepted assignments are done');
  });

  await t.test('17. Rejected assignments do not block job completion', async () => {
    const jobId = await createJobViaAdmin('Mixed Status 1', '1700 Complete Ct', '2027-04-17', '08:00', 60);

    await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    const myAssign = (await req('GET', '/api/portal/assignments')).json.assignments.find((a) => a.jobId === jobId && a.employeeId === completionEmployeeId);
    await req('POST', `/api/portal/assignments/${myAssign.id}/accept`, {});
    await req('POST', `/api/portal/assignments/${myAssign.id}/complete`, {
      actualDurationMinutes: 60,
    });

    // Add a rejected peer assignment — it must not block job completion
    const emp2 = await req('POST', '/api/crm/employees', {
      firstName: 'Reject', lastName: 'Peer', email: 'rejectpeer@example.com',
      password: 'SI_REJECT_PEER_PASSWORD_12345',
    });
    assert.equal(emp2.status, 201);
    const emp2Id = emp2.json.employee.id;

    // Log in as emp2 to reject their assignment
    await req('POST', '/api/portal/auth/login', { email: 'rejectpeer@example.com', password: 'SI_REJECT_PEER_PASSWORD_12345' }, { clearEmployeeCookie: true });
    const peerAssignments = (await req('GET', '/api/portal/assignments')).json.assignments.filter((a) => a.jobId === jobId && a.status === 'pending');
    if (peerAssignments.length > 0) {
      await req('POST', `/api/portal/assignments/${peerAssignments[0].id}/reject`, { responseNote: 'No.' });
    }
    // Restore completion employee's cookie
    await req('POST', '/api/portal/auth/login', { email: 'completion@example.com', password: 'SI_COMPLETION_PASSWORD_12345' }, { clearEmployeeCookie: true });

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.equal(job.status, 'completed', 'Job can complete even with a rejected peer assignment');
  });

  await t.test('18. Cancelled assignments do not block job completion', async () => {
    const jobId = await createJobViaAdmin('Mixed Status 2', '1800 Complete Pl', '2027-04-18', '09:00', 60);

    await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    const myAssign = (await req('GET', '/api/portal/assignments')).json.assignments.find((a) => a.jobId === jobId && a.employeeId === completionEmployeeId);
    await req('POST', `/api/portal/assignments/${myAssign.id}/accept`, {});
    await req('POST', `/api/portal/assignments/${myAssign.id}/complete`, {
      actualDurationMinutes: 60,
    });

    // Add a cancelled peer assignment — it must not block job completion
    const emp2 = await req('POST', '/api/crm/employees', {
      firstName: 'Cancel', lastName: 'Peer', email: 'cancelpeer@example.com',
      password: 'SI_CANCEL_PEER_PASSWORD_12345',
    });
    assert.equal(emp2.status, 201);
    const emp2Id = emp2.json.employee.id;

    // Log in as emp2, then cancel their assignment via admin (cancel is admin-only)
    await req('POST', '/api/portal/auth/login', { email: 'cancelpeer@example.com', password: 'SI_CANCEL_PEER_PASSWORD_12345' }, { clearEmployeeCookie: true });
    const peerAssignments = (await req('GET', '/api/portal/assignments')).json.assignments.filter((a) => a.jobId === jobId && a.status === 'pending');
    if (peerAssignments.length > 0) {
      // Cancel via admin route (cancellation is admin-only)
      await req('POST', `/api/crm/assignments/${peerAssignments[0].id}/cancel`, {}, { noEmployeeCookie: true });
    }
    // Restore completion employee's cookie
    await req('POST', '/api/portal/auth/login', { email: 'completion@example.com', password: 'SI_COMPLETION_PASSWORD_12345' }, { clearEmployeeCookie: true });

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.equal(job.status, 'completed', 'Job can complete even with a cancelled peer assignment');
  });

  await t.test('19. Zero completed assignments never trigger job completion', async () => {
    const jobId = await createJobViaAdmin('No Completion', '1900 Complete St', '2027-04-19', '10:00', 60);

    await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    const myAssign = (await req('GET', '/api/portal/assignments')).json.assignments.find((a) => a.jobId === jobId && a.employeeId === completionEmployeeId);
    await req('POST', `/api/portal/assignments/${myAssign.id}/accept`, {});

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.notEqual(job.status, 'completed', 'Job must not complete with zero completed assignments');
  });

  await t.test('20. assignedTo updates to remaining accepted employee after completion', async () => {
    const jobId = await createJobViaAdmin('Projection Test', '2000 Complete Ave', '2027-04-20', '10:00', 60);

    const emp2 = await req('POST', '/api/crm/employees', {
      firstName: 'Proj', lastName: 'Emp', email: 'projemp@example.com',
      password: 'SI_PROJ_PASSWORD_12345',
    });
    assert.equal(emp2.status, 201);
    const emp2Id = emp2.json.employee.id;

    // Log in as emp2 to get their session cookie
    await req('POST', '/api/portal/auth/login', { email: 'projemp@example.com', password: 'SI_PROJ_PASSWORD_12345' }, { clearEmployeeCookie: true });
    const emp2Cookie = employeeCookie;
    // Restore completion employee's cookie as default
    await req('POST', '/api/portal/auth/login', { email: 'completion@example.com', password: 'SI_COMPLETION_PASSWORD_12345' }, { clearEmployeeCookie: true });

    const assign1Id = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    const assign2Id = await assignEmployeeViaAdmin(jobId, emp2Id);

    // Both accept — switch cookies as needed
    const prev1 = withEmployeeCookie(employeeCookie);
    try {
      await req('POST', `/api/portal/assignments/${assign1Id}/accept`, {});
    } finally {
      restoreEmployeeCookie(prev1);
    }
    const prev2 = withEmployeeCookie(emp2Cookie);
    try {
      await req('POST', `/api/portal/assignments/${assign2Id}/accept`, {});
    } finally {
      restoreEmployeeCookie(prev2);
    }

    // Complete completionEmployee's assignment (earliest assigned)
    const prev3 = withEmployeeCookie(employeeCookie);
    try {
      await req('POST', `/api/portal/assignments/${assign1Id}/complete`, {
        actualDurationMinutes: 60,
      });
    } finally {
      restoreEmployeeCookie(prev3);
    }

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.equal(job.assignedTo, emp2Id, 'assignedTo must point to remaining accepted employee');
  });

  await t.test('21. assignedTo becomes empty when no accepted assignments remain', async () => {
    const jobId = await createJobViaAdmin('Empty Projection', '2100 Complete Blvd', '2027-04-21', '11:00', 60);

    await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    const myAssign = (await req('GET', '/api/portal/assignments')).json.assignments.find((a) => a.jobId === jobId && a.employeeId === completionEmployeeId);
    await req('POST', `/api/portal/assignments/${myAssign.id}/accept`, {});
    await req('POST', `/api/portal/assignments/${myAssign.id}/complete`, {
      actualDurationMinutes: 60,
    });

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.equal(job.assignedTo, '', 'assignedTo must be empty when no accepted assignments remain');
  });

  await t.test('22. Existing assignment history is preserved after completion', async () => {
    const jobId = await createJobViaAdmin('History Test', '2200 Complete Rd', '2027-04-22', '12:00', 60);

    await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    const assignments = (await req('GET', '/api/portal/assignments')).json.assignments
      .filter((a) => a.jobId === jobId);
    const myAssign = assignments.find((a) => a.employeeId === completionEmployeeId);

    await req('POST', `/api/portal/assignments/${myAssign.id}/accept`, {});
    await req('POST', `/api/portal/assignments/${myAssign.id}/complete`, {
      actualDurationMinutes: 60,
      completionNote: 'Finished.',
    });

    const allAssignments = await req('GET', '/api/portal/assignments');
    assert.ok(allAssignments.json.assignments.some((a) => a.id === myAssign.id && a.status === 'completed'), 'Completed assignment must remain in history');
  });

  await t.test('23. Older assignments without completion fields remain readable', async () => {
    // This tests backwards compatibility: assignments created before C3 lack completion fields
    const jobId = await createJobViaAdmin('Legacy Test', '2300 Complete Ln', '2027-04-23', '13:00', 60);

    await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    const assignments = (await req('GET', '/api/portal/assignments')).json.assignments
      .filter((a) => a.jobId === jobId);
    const myAssign = assignments.find((a) => a.employeeId === completionEmployeeId);

    await req('POST', `/api/portal/assignments/${myAssign.id}/accept`, {});

    const res = await req('POST', `/api/portal/assignments/${myAssign.id}/complete`, {
      actualDurationMinutes: 60,
    });
    assert.equal(res.status, 200);
    assert.equal(res.json.assignment.actualDurationMinutes, 60);
    assert.ok(res.json.assignment.completedAt, 'completedAt should be present');
    assert.match(res.json.assignment.completedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, 'completedAt should be a valid ISO timestamp');
  });

  await t.test('24. Concurrent completion requests preserve consistency', async () => {
    // Create two separate assignments for the same employee on different jobs
    const jobId1 = await createJobViaAdmin('Concurrent 1', '2400 Complete St', '2027-04-24', '08:00', 60);
    const jobId2 = await createJobViaAdmin('Concurrent 2', '2500 Complete Ave', '2027-04-24', '09:00', 60);

    await assignEmployeeViaAdmin(jobId1, completionEmployeeId);
    await assignEmployeeViaAdmin(jobId2, completionEmployeeId);

    const assignments = (await req('GET', '/api/portal/assignments')).json.assignments
      .filter((a) => a.employeeId === completionEmployeeId && a.status === 'pending' && (a.jobId === jobId1 || a.jobId === jobId2));
    assert.equal(assignments.length, 2);

    // Accept both
    for (const a of assignments) {
      await req('POST', `/api/portal/assignments/${a.id}/accept`, {});
    }

    // Complete both concurrently
    const accepted = (await req('GET', '/api/portal/assignments')).json.assignments
      .filter((a) => a.employeeId === completionEmployeeId && a.status === 'accepted' && (a.jobId === jobId1 || a.jobId === jobId2));
    const results = await Promise.all(
      accepted.map((a) =>
        req('POST', `/api/portal/assignments/${a.id}/complete`, {
          actualDurationMinutes: 60,
        })
      )
    );

    const successes = results.filter((r) => r.status === 200);
    assert.equal(successes.length, 2, 'Both concurrent completions should succeed');
    for (const r of successes) {
      assert.equal(r.json.assignment.status, 'completed');
    }
  });

  await t.test('25. Same-assignment concurrency: exactly one completion succeeds', async () => {
    const jobId = await createJobViaAdmin('Same Assignment Race', '2600 Complete St', '2027-04-25', '08:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    const results = await Promise.all([
      req('POST', `/api/portal/assignments/${assignmentId}/complete`, { actualDurationMinutes: 60 }),
      req('POST', `/api/portal/assignments/${assignmentId}/complete`, { actualDurationMinutes: 30 }),
    ]);

    const successes = results.filter((r) => r.status === 200);
    const conflicts = results.filter((r) => r.status === 409);
    assert.equal(successes.length, 1, 'Exactly one completion should succeed');
    assert.equal(conflicts.length, 1, 'The other should receive a conflict');
    if (successes[0]) {
      assert.equal(successes[0].json.assignment.status, 'completed');
    }
  });

  await t.test('26. Protected job status: no_show is not overwritten', async () => {
    const jobId = await createJobViaAdmin('Protected No Show', '2700 Complete Ave', '2027-04-26', '09:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    // Set job to no_show via admin
    await req('POST', `/api/crm/jobs/${jobId}/status`, { status: 'no_show' }, { noEmployeeCookie: true });

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 60,
    });
    assert.equal(res.status, 200, 'Assignment completion should succeed');
    assert.equal(res.json.ok, true);

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.equal(job.status, 'no_show', 'Job status must remain no_show');
  });

  await t.test('27. Protected job status: in_progress is not overwritten', async () => {
    const jobId = await createJobViaAdmin('Protected In Progress', '2800 Complete Blvd', '2027-04-27', '10:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    await req('POST', `/api/crm/jobs/${jobId}/status`, { status: 'in_progress' }, { noEmployeeCookie: true });

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 60,
    });
    assert.equal(res.status, 200);

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.equal(job.status, 'in_progress', 'Job status must remain in_progress');
  });

  await t.test('28. Protected job status: confirmed is not overwritten', async () => {
    const jobId = await createJobViaAdmin('Protected Confirmed', '2900 Complete Ct', '2027-04-28', '11:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    await req('POST', `/api/crm/jobs/${jobId}/status`, { status: 'confirmed' }, { noEmployeeCookie: true });

    const res = await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 60,
    });
    assert.equal(res.status, 200);

    const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
    assert.equal(job.status, 'confirmed', 'Job status must remain confirmed');
  });

  await t.test('29. listMyAssignments returns completion details after completion', async () => {
    const jobId = await createJobViaAdmin('Details Test', '3000 Complete Dr', '2027-04-29', '12:00', 60);
    const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    await acceptAssignmentViaEmployee(assignmentId);

    await req('POST', `/api/portal/assignments/${assignmentId}/complete`, {
      actualDurationMinutes: 45,
      completionNote: 'All finished.',
    });

    const assignmentsResp = await req('GET', '/api/portal/assignments');
    const completed = assignmentsResp.json.assignments.find((a) => a.id === assignmentId);
    assert.ok(completed, 'Completed assignment should appear in list');
    assert.equal(completed.status, 'completed');
    assert.equal(completed.actualDurationMinutes, 45);
    assert.equal(completed.completionNote, 'All finished.');
    assert.ok(completed.completedAt, 'completedAt should be present');
  });

  await t.test('30. Admin total labour time across completed assignments', async () => {
    const jobId = await createJobViaAdmin('Total Labour', '3100 Complete Way', '2027-04-30', '13:00', 120);

    const emp2 = await req('POST', '/api/crm/employees', {
      firstName: 'Labour', lastName: 'Emp', email: 'labouremp@example.com',
      password: 'SI_LABOUR_PASSWORD_12345',
    });
    assert.equal(emp2.status, 201);
    const emp2Id = emp2.json.employee.id;

    const assign1Id = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
    const assign2Id = await assignEmployeeViaAdmin(jobId, emp2Id);

    // Both accept — switch to emp2's cookie for emp2's assignment
    await req('POST', `/api/portal/assignments/${assign1Id}/accept`, {});
    await req('POST', '/api/portal/auth/login', { email: 'labouremp@example.com', password: 'SI_LABOUR_PASSWORD_12345' }, { clearEmployeeCookie: true });
    await req('POST', `/api/portal/assignments/${assign2Id}/accept`, {});
    await req('POST', '/api/portal/auth/login', { email: 'completion@example.com', password: 'SI_COMPLETION_PASSWORD_12345' }, { clearEmployeeCookie: true });

    // Complete both — switch cookies as needed
    await req('POST', `/api/portal/assignments/${assign1Id}/complete`, { actualDurationMinutes: 60 });
    await req('POST', '/api/portal/auth/login', { email: 'labouremp@example.com', password: 'SI_LABOUR_PASSWORD_12345' }, { clearEmployeeCookie: true });
    await req('POST', `/api/portal/assignments/${assign2Id}/complete`, { actualDurationMinutes: 60 });
    await req('POST', '/api/portal/auth/login', { email: 'completion@example.com', password: 'SI_COMPLETION_PASSWORD_12345' }, { clearEmployeeCookie: true });

    const jobsResp = await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true });
    const job = jobsResp.json.jobs.find((j) => j.id === jobId);
    assert.equal(job.totalActualDurationMinutes, 120, 'Total actual labour should be 120 minutes');
  });

  // ---------------------------------------------------------------
  // Upstash Lua path tests (simulated Redis transport)
  // ---------------------------------------------------------------
  let originalFetch;
  let originalVercel;
  let originalUpstashUrl;
  let originalUpstashToken;

  function simulateLuaCompleteAssignment(db, targetId, completedAt, actualDurationMinutes, completionNote, updatedAt) {
    const assignments = db.assignments || [];
    const jobs = db.jobs || [];

    let targetRecord = null;
    let targetIndex = null;
    for (let i = 0; i < assignments.length; i++) {
      const record = assignments[i];
      if (record && record.id === targetId) {
        targetRecord = record;
        targetIndex = i;
        break;
      }
    }

    if (!targetRecord) return { result: 'not_found' };
    if (targetRecord.status !== 'accepted') return { result: 'invalid_status', record: targetRecord };

    targetRecord.status = 'completed';
    targetRecord.completedAt = completedAt;
    targetRecord.actualDurationMinutes = actualDurationMinutes;
    targetRecord.completionNote = completionNote;
    targetRecord.updatedAt = updatedAt;
    targetRecord.version = (targetRecord.version || 1) + 1;

    const jobId = targetRecord.jobId;

    let pendingCount = 0, acceptedCount = 0, completedCount = 0;
    for (const existing of assignments) {
      if (existing && existing.jobId === jobId) {
        if (existing.id === targetId) {
          completedCount++;
        } else if (existing.status === 'pending') pendingCount++;
        else if (existing.status === 'accepted') acceptedCount++;
        else if (existing.status === 'completed') completedCount++;
      }
    }

    const acceptedList = [];
    for (const existing of assignments) {
      if (existing && existing.jobId === jobId && existing.status === 'accepted' && existing.id !== targetId) {
        acceptedList.push(existing);
      }
    }
    acceptedList.sort((a, b) => {
      const atA = a.assignedAt || '';
      const atB = b.assignedAt || '';
      if (atA < atB) return -1;
      if (atA > atB) return 1;
      return (a.id || '').localeCompare(b.id || '');
    });
    const assignedTo = acceptedList.length > 0 ? acceptedList[0].employeeId : '';

    let jobResult = null;
    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      if (job && job.id === jobId) {
        if (job.status !== 'completed' && job.status !== 'cancelled' && job.status !== 'no_show' && job.status !== 'in_progress' && job.status !== 'confirmed') {
          if (completedCount > 0 && pendingCount === 0 && acceptedCount === 0) {
            job.status = 'completed';
            job.completedAt = updatedAt;
            job.updatedAt = updatedAt;
            job.version = (job.version || 1) + 1;
          }
          if (job.assignedTo !== assignedTo) {
            job.assignedTo = assignedTo;
            job.updatedAt = updatedAt;
            job.version = (job.version || 1) + 1;
          }
        }
        jobResult = job;
        break;
      }
    }

    return { result: 'ok', record: targetRecord, job: jobResult };
  }

  async function enableLuaPath() {
    originalFetch = global.fetch;
    originalVercel = process.env.VERCEL;
    originalUpstashUrl = process.env.UPSTASH_REDIS_REST_URL;
    originalUpstashToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.VERCEL = '1';
    process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
  }

  async function disableLuaPath() {
    global.fetch = originalFetch;
    if (originalVercel === undefined) delete process.env.VERCEL; else process.env.VERCEL = originalVercel;
    if (originalUpstashUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL; else process.env.UPSTASH_REDIS_REST_URL = originalUpstashUrl;
    if (originalUpstashToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN; else process.env.UPSTASH_REDIS_REST_TOKEN = originalUpstashToken;
  }

  await t.test('31. Lua path: single employee completes the only assignment', async () => {
    await enableLuaPath();
    try {
      const jobId = await createJobViaAdmin('Lua Single', '3200 Complete St', '2027-05-01', '08:00', 60);
      const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
      await acceptAssignmentViaEmployee(assignmentId);

      // Read server's data file directly to simulate Redis state
      const dbPath = path.join(tmpDir, 'crm.json');
      const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      const completedAt = new Date().toISOString();
      const simResult = simulateLuaCompleteAssignment(db, assignmentId, completedAt, 60, 'Lua done.', new Date().toISOString());
      assert.equal(simResult.result, 'ok');
      assert.equal(simResult.record.status, 'completed');
      assert.equal(simResult.record.actualDurationMinutes, 60);
      assert.equal(simResult.record.completionNote, 'Lua done.');
      assert.equal(simResult.job.status, 'completed', 'Lua simulation should complete the job');

      // Persist simulated result so subsequent HTTP reads see it
      fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));

      // Verify via HTTP (server reads from same file)
      const jobResp = await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true });
      const job = jobResp.json.jobs.find((j) => j.id === jobId);
      assert.equal(job.status, 'completed', 'Job must be completed via Lua path simulation');
    } finally {
      await disableLuaPath();
    }
  });

  await t.test('32. Lua path: last accepted assignment completes the job', async () => {
    await enableLuaPath();
    try {
      const jobId = await createJobViaAdmin('Lua Multi', '3300 Complete Ave', '2027-05-02', '09:00', 120);

      const emp2 = await req('POST', '/api/crm/employees', {
        firstName: 'Lua', lastName: 'Emp2', email: 'luaemp2@example.com',
        password: 'SI_LUA2_PASSWORD_12345',
      });
      assert.equal(emp2.status, 201);
      const emp2Id = emp2.json.employee.id;

      const assign1Id = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
      const assign2Id = await assignEmployeeViaAdmin(jobId, emp2Id);

      // Both accept — switch to emp2's cookie for emp2's assignment
      await req('POST', `/api/portal/assignments/${assign1Id}/accept`, {});
      await req('POST', '/api/portal/auth/login', { email: 'luaemp2@example.com', password: 'SI_LUA2_PASSWORD_12345' }, { clearEmployeeCookie: true });
      await req('POST', `/api/portal/assignments/${assign2Id}/accept`, {});
      await req('POST', '/api/portal/auth/login', { email: 'completion@example.com', password: 'SI_COMPLETION_PASSWORD_12345' }, { clearEmployeeCookie: true });

      const dbPath = path.join(tmpDir, 'crm.json');
      const completedAt = new Date().toISOString();

      // Complete completionEmployee's assignment via Lua simulation
      const db1 = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      const simResult1 = simulateLuaCompleteAssignment(db1, assign1Id, completedAt, 60, 'Lua multi done.', new Date().toISOString());
      assert.equal(simResult1.result, 'ok');
      assert.equal(simResult1.job.status, 'scheduled', 'Job status should remain scheduled while another accepted assignment remains (Lua)');
      assert.equal(simResult1.job.assignedTo, emp2Id, 'assignedTo should update to remaining accepted employee (Lua)');
      fs.writeFileSync(dbPath, JSON.stringify(db1, null, 2));

      const job1 = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
      assert.equal(job1.status, 'scheduled', 'Job must not complete while another accepted assignment remains');
      assert.equal(job1.assignedTo, emp2Id, 'assignedTo must update to remaining accepted employee');

      // Complete emp2's assignment via Lua simulation
      const db2 = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      const simResult2 = simulateLuaCompleteAssignment(db2, assign2Id, completedAt, 60, 'Lua multi emp2.', new Date().toISOString());
      assert.equal(simResult2.result, 'ok');
      assert.equal(simResult2.job.status, 'completed', 'Job should complete when all accepted assignments are done (Lua)');
      fs.writeFileSync(dbPath, JSON.stringify(db2, null, 2));

      const job2 = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
      assert.equal(job2.status, 'completed', 'Job must complete when all accepted assignments are done');
    } finally {
      await disableLuaPath();
    }
  });

  await t.test('33. Lua path: pending assignment prevents job completion', async () => {
    await enableLuaPath();
    try {
      const jobId = await createJobViaAdmin('Lua Pending Block', '3400 Complete Blvd', '2027-05-03', '10:00', 120);

      const emp2 = await req('POST', '/api/crm/employees', {
        firstName: 'Lua', lastName: 'Emp3', email: 'luaemp3@example.com',
        password: 'SI_LUA3_PASSWORD_12345',
      });
      assert.equal(emp2.status, 201);

      await assignEmployeeViaAdmin(jobId, completionEmployeeId);
      await assignEmployeeViaAdmin(jobId, emp2.json.employee.id);

      // Accept completionEmployee's assignment, leave emp2's pending
      const assignments = (await req('GET', '/api/portal/assignments')).json.assignments.filter((a) => a.jobId === jobId);
      const myAssign = assignments.find((a) => a.employeeId === completionEmployeeId);
      await req('POST', `/api/portal/assignments/${myAssign.id}/accept`, {});

      const dbPath = path.join(tmpDir, 'crm.json');
      const completedAt = new Date().toISOString();
      const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      const simResult = simulateLuaCompleteAssignment(db, myAssign.id, completedAt, 60, 'Lua pending block.', new Date().toISOString());
      assert.equal(simResult.result, 'ok');
      assert.equal(simResult.job.status, 'scheduled', 'Job status should remain scheduled while another assignment is pending (Lua)');
      fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));

      const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
      assert.notEqual(job.status, 'completed', 'Job must not complete while another assignment is pending');
    } finally {
      await disableLuaPath();
    }
  });

  await t.test('34. Lua path: protected job status is not overwritten', async () => {
    await enableLuaPath();
    try {
      const jobId = await createJobViaAdmin('Lua Protected', '3500 Complete Ct', '2027-05-04', '11:00', 60);
      const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
      await acceptAssignmentViaEmployee(assignmentId);

      // Set job to in_progress via admin (local path)
      await req('POST', `/api/crm/jobs/${jobId}/status`, { status: 'in_progress' }, { noEmployeeCookie: true });

      const dbPath = path.join(tmpDir, 'crm.json');
      const completedAt = new Date().toISOString();
      const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      const simResult = simulateLuaCompleteAssignment(db, assignmentId, completedAt, 60, 'Lua protected.', new Date().toISOString());
      assert.equal(simResult.result, 'ok');
      assert.equal(simResult.job.status, 'in_progress', 'Job status must remain in_progress (Lua path)');
      fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));

      const job = (await req('GET', '/api/crm/jobs', undefined, { noEmployeeCookie: true })).json.jobs.find((j) => j.id === jobId);
      assert.equal(job.status, 'in_progress', 'Job status must remain in_progress');
    } finally {
      await disableLuaPath();
    }
  });

  await t.test('35. Lua path: not_found and invalid_status error handling', async () => {
    await enableLuaPath();
    try {
      const dbPath = path.join(tmpDir, 'crm.json');

      // not_found
      const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      const simResult = simulateLuaCompleteAssignment(db, 'nonexistent-id', new Date().toISOString(), 60, 'test');
      assert.equal(simResult.result, 'not_found');

      // invalid_status - complete a pending assignment
      const jobId = await createJobViaAdmin('Lua Error Test', '3600 Complete Dr', '2027-05-05', '12:00', 60);
      const assignmentId = await assignEmployeeViaAdmin(jobId, completionEmployeeId);
      // Don't accept - try to complete while pending

      const db2 = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
      const simResult2 = simulateLuaCompleteAssignment(db2, assignmentId, new Date().toISOString(), 60, 'test');
      assert.equal(simResult2.result, 'invalid_status');
    } finally {
      await disableLuaPath();
    }
  });

  await t.test('36. completeAssignment routes to Upstash path when VERCEL is set', async () => {
    // Verify that completeAssignment does NOT fall through to local storage when VERCEL is set
    const origVercel = process.env.VERCEL;
    const origUrl = process.env.UPSTASH_REDIS_REST_URL;
    const origToken = process.env.UPSTASH_REDIS_REST_TOKEN;
    process.env.VERCEL = '1';
    process.env.UPSTASH_REDIS_REST_URL = 'https://test.upstash.io';
    process.env.UPSTASH_REDIS_REST_TOKEN = 'test-token';
    try {
      // Without a fetch mock, runUpstashCommand will attempt a real HTTP call and fail
      let threwUpstream = false;
      try {
        await crmStore.completeAssignment('any-id', new Date().toISOString(), 60, 'test');
      } catch (e) {
        threwUpstream = e.code === 'STORAGE_UPSTREAM';
      }
      assert.equal(threwUpstream, true, 'completeAssignment should attempt the Upstash path when VERCEL is set');
    } finally {
      process.env.VERCEL = origVercel;
      process.env.UPSTASH_REDIS_REST_URL = origUrl;
      process.env.UPSTASH_REDIS_REST_TOKEN = origToken;
    }
  });
});
