// Regression tests for employee invitation URL generation (appBaseUrl fix).
// Verifies: fail-closed behavior, immunity to Host-header poisoning,
// Production/Preview URL selection, token lifecycle preservation, and that
// existing invitation redemption still works end-to-end.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const ADMIN_PASSWORD = 'SI_SECRET_PASSWORD_1AUDITURL9';
const ADMIN_SECRET = 'SI_SECRET_ADMIN_2AUDITURL9QW3ER4TY5UI6OP7';
const EMPLOYEE_SECRET = 'SI_SECRET_EMPLOYEE_3AUDITURL9ZXC8V7BN6MN5LK4JH2GF';

let server;
let base;
let tmpDir;
let cookie = '';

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

async function startServer(extraEnv = {}, reuseTmpDir = null) {
  const dir = reuseTmpDir || fs.mkdtempSync(path.join(os.tmpdir(), 'invite-url-'));
  tmpDir = dir;

  if (!reuseTmpDir) {
    fs.writeFileSync(path.join(dir, 'crm.json'), JSON.stringify({
      customers: [], leads: [], quotes: [], jobs: [], payments: [], employees: [],
    }, null, 2));
  }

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
    CRM_DATA_FILE: path.join(tmpDir, 'crm.json'),
    NODE_ENV: extraEnv.NODE_ENV || 'test',
  };
  // Clear inherited env BEFORE applying extraEnv so test-provided values survive.
  delete env.VERCEL;
  delete env.UPSTASH_REDIS_REST_URL;
  delete env.UPSTASH_REDIS_REST_TOKEN;
  delete env.VERCEL_URL;
  delete env.APP_URL;
  Object.assign(env, extraEnv);

  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (c) => { output += c; });
  child.stderr.on('data', (c) => { output += c; });

  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) break;
    } catch { }
    await new Promise((r) => setTimeout(r, 150));
  }
  if (Date.now() >= deadline) {
    child.kill();
    throw new Error(`server failed to start: ${output}`);
  }
  server = child;
}

async function stopServer() {
  if (!server) return;
  const child = server;
  server = null;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

// Stop the child but keep tmpDir and its data file (used when a test restarts
// the server with different env but needs the same stored records).
async function stopServerKeepData() {
  if (!server) return;
  const child = server;
  server = null;
  child.kill('SIGTERM');
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
  });
}

async function api(method, urlPath, { body, headers = {}, origin } = {}) {
  const h = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers };
  if (origin) h.Origin = origin;
  const res = await fetch(base + urlPath, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { }
  return { status: res.status, json, text, headers: res.headers };
}

async function adminLogin() {
  const res = await api('POST', '/api/admin/login', { body: { password: ADMIN_PASSWORD } });
  assert.equal(res.status, 200, `admin login failed: ${res.text}`);
  cookie = (res.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie.startsWith('pure_admin_session='));
}

let employeeSeq = 0;
async function createEmployee() {
  employeeSeq += 1;
  const email = `invite.tester.${employeeSeq}.${Date.now()}@example.test`;
  const res = await api('POST', '/api/crm/employees', {
    headers: { cookie },
    body: {
      firstName: 'Invite', lastName: 'Tester', email,
      phone: '+15550009', role: 'cleaner', status: 'active',
      availableDays: ['mon', 'tue'],
    },
  });
  assert.equal(res.status, 201, `employee creation failed: ${res.text}`);
  return { id: res.json.employee.id, email };
}

before(async () => {
  await startServer();
  await adminLogin();
});
after(async () => { await stopServer(); });

test('invite URL is absolute and uses APP_URL when configured', async (t) => {
  await stopServer();
  await startServer({ APP_URL: 'https://app.example.com/' }); // trailing slash must be normalized
  await adminLogin();
  const { id } = await createEmployee();
  const res = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const { inviteUrl, inviteToken } = res.json;
  assert.match(inviteUrl, /^https:\/\/app\.example\.com\/employee\?invite=/, `got: ${inviteUrl}`);
  assert.ok(!inviteUrl.includes('app.example.com//'), 'no double slash after trailing-slash normalization');
  const tokenInUrl = inviteUrl.split('invite=')[1];
  assert.equal(decodeURIComponent(tokenInUrl), inviteToken, 'URL token matches raw token');
  assert.match(inviteToken, /^[A-Za-z0-9_-]+$/); // base64url per utils/password.js
});

test('password-reset invite URL is absolute and uses APP_URL', async (t) => {
  const { id } = await createEmployee();
  // give the employee a password via redemption, then reset
  const inv = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(inv.status, 200);
  const redeem = await api('POST', '/api/portal/auth/redeem-invite', {
    body: { inviteToken: inv.json.inviteToken, password: 'SI_SECRET_PASSWORD_6YH8UJ2K' },
  });
  assert.equal(redeem.status, 200, `redemption failed: ${redeem.text}`);
  const reset = await api('POST', `/api/crm/employees/${id}/password-reset`, { headers: { cookie } });
  assert.equal(reset.status, 200, `reset failed: ${reset.text}`);
  assert.match(reset.json.inviteUrl, /^https:\/\/app\.example\.com\/employee\?invite=/);
});

test('fail-closed: unconfigured Production produces 503 and no inviteUrl/token', async (t) => {
  await stopServer();
  await startServer({ NODE_ENV: 'production' }); // no APP_URL, no VERCEL_URL
  await adminLogin();
  const { id } = await createEmployee();
  const res = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(res.status, 503);
  assert.equal(res.json.inviteUrl, undefined, 'no inviteUrl on fail-closed');
  assert.equal(res.json.inviteToken, undefined, 'no raw token on fail-closed');
  assert.match(res.json.error, /APP_URL/i);
  // Fail-closed must not persist an invitation record — inspect the stored
  // CRM data directly since the API sanitizes secret fields.
  const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
  const emp = stored.employees.find((e) => e.id === id);
  assert.ok(emp, 'employee record exists');
  assert.equal(emp.inviteTokenHash, null, 'no invitation hash persisted on fail-closed');
  assert.equal(emp.inviteExpiresAt, undefined, 'no invitation expiry persisted on fail-closed');
});

test('fail-closed: password-reset path also refuses to persist in unconfigured Production', async (t) => {
  // Stage 1 (non-production): create employee + set a password by redemption.
  await stopServer();
  await startServer({ APP_URL: 'https://app.example.com' });
  await adminLogin();
  const { id } = await createEmployee();
  const inv = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(inv.status, 200);
  const redeem = await api('POST', '/api/portal/auth/redeem-invite', {
    body: { inviteToken: inv.json.inviteToken, password: 'SI_SECRET_PASSWORD_3PL9OKM2' },
  });
  assert.equal(redeem.status, 200);
  // Stage 2 (production, no APP_URL): reuse the same CRM data file so the
  // employee record created in Stage 1 persists across the restart.
  await stopServerKeepData();
  await startServer({ NODE_ENV: 'production' }, tmpDir);
  await adminLogin();

  // Read the stored authVersion before the failed reset attempt.
  const before = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
  const beforeEmp = before.employees.find((e) => e.id === id);
  const beforeAuthVersion = beforeEmp.authVersion;

  const reset = await api('POST', `/api/crm/employees/${id}/password-reset`, { headers: { cookie } });
  assert.equal(reset.status, 503);
  assert.equal(reset.json.inviteUrl, undefined);

  // And nothing was persisted by the failed reset — compare stored authVersion.
  const after = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
  const afterEmp = after.employees.find((e) => e.id === id);
  assert.equal(afterEmp.authVersion, beforeAuthVersion, 'authVersion must not change on fail-closed reset');
});

test('fail-closed: invalid Production APP_URL produces 503, not a header-derived URL', async (t) => {
  await stopServer();
  await startServer({ NODE_ENV: 'production', APP_URL: 'http://app.example.com' }); // non-https
  await adminLogin();
  const { id } = await createEmployee();
  const res = await api('POST', `/api/crm/employees/${id}/invite`, {
    headers: { cookie },
  });
  assert.equal(res.status, 503);
  assert.equal(res.json.inviteUrl, undefined);
});

test('host-header poisoning has no effect on invitation URLs', async (t) => {
  await stopServer();
  await startServer({ APP_URL: 'https://app.example.com' });
  await adminLogin();
  const { id } = await createEmployee();
  const res = await api('POST', `/api/crm/employees/${id}/invite`, {
    headers: {
      cookie,
      Host: 'evil.test',
      'X-Forwarded-Host': 'evil.test',
      'X-Forwarded-Proto': 'http',
    },
  });
  assert.equal(res.status, 200, `unexpected failure: ${res.text}`);
  assert.match(res.json.inviteUrl, /^https:\/\/app\.example\.com\//);
  assert.ok(!res.json.inviteUrl.includes('evil.test'), 'attacker host must not appear in inviteUrl');
});

test('invite URL uses configured APP_URL for Preview deployment host', async (t) => {
  await stopServer();
  await startServer({ APP_URL: 'https://preview-proj-team.vercel.app' });
  await adminLogin();
  const { id } = await createEmployee();
  const res = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.match(res.json.inviteUrl, /^https:\/\/preview-proj-team\.vercel\.app\/employee\?invite=/);
});

test('invite URL uses VERCEL_URL in Vercel Preview without APP_URL', async (t) => {
  // Start a mock Upstash server that echoes records so VERCEL=1 storage works locally.
  const http = require('node:http');
  const storedEmployees = [];
  const mockServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      let cmd = [];
      try { cmd = JSON.parse(body); } catch {}
      const cmdName = Array.isArray(cmd) ? String(cmd[0] || '').toUpperCase() : '';
      if (cmdName === 'LRANGE') {
        res.end(JSON.stringify({ result: storedEmployees }));
      } else if (cmdName === 'EVAL') {
        try {
          const args = JSON.parse(body);
          // Create has 7 args (EVAL, script, '1', key, field, value, recordJson)
          // Update has 10 or 12 args with different ARGV layout.
          if (args.length === 7) {
            const recordJson = args[6];
            const record = JSON.parse(recordJson);
            storedEmployees.push(record);
            res.end(JSON.stringify({ result: JSON.stringify({ result: 'created', record }) }));
          } else {
            // Update expects result: 'ok' with record
            res.end(JSON.stringify({ result: JSON.stringify({ result: 'ok', record: null }) }));
          }
        } catch {
          res.end(JSON.stringify({ result: JSON.stringify({ result: 'created', record: null }) }));
        }
      } else {
        res.end(JSON.stringify({ result: 'OK' }));
      }
    });
  });
  const mockPort = await freePort();
  mockServer.listen(mockPort, '127.0.0.1');
  await new Promise((resolve) => mockServer.on('listening', resolve));

  await stopServer();
  await startServer({
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    NODE_ENV: 'production',
    VERCEL_URL: 'preview-proj-team.vercel.app',
    UPSTASH_REDIS_REST_URL: `http://127.0.0.1:${mockPort}`,
    UPSTASH_REDIS_REST_TOKEN: 'dummy-token',
  });
  await adminLogin();
  const { id } = await createEmployee();
  const res = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(res.status, 200);
  assert.match(res.json.inviteUrl, /^https:\/\/preview-proj-team\.vercel\.app\/employee\?invite=/);

  mockServer.close();
});

test('invalid VERCEL_URL in Production fails closed', async (t) => {
  await stopServer();
  await startServer({ NODE_ENV: 'production', VERCEL_URL: 'https://evil.test' }); // scheme embedded
  await adminLogin();
  const { id } = await createEmployee();
  const res = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(res.status, 503);
  assert.equal(res.json.inviteUrl, undefined);
  assert.ok(!res.text.includes('evil.test'), 'attacker-supplied value must not leak');
});

test('token lifecycle preserved: redeem, second use rejected, old invite invalidated', async (t) => {
  await stopServer();
  await startServer({ APP_URL: 'https://app.example.com' });
  await adminLogin();
  const { id, email } = await createEmployee();
  const first = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(first.status, 200);
  // Regenerating must invalidate the first token.
  const second = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(second.status, 200);
  const stale = await api('POST', '/api/portal/auth/redeem-invite', {
    body: { inviteToken: first.json.inviteToken, password: 'SI_SECRET_PASSWORD_4ZP7QLD1' },
  });
  assert.equal(stale.status, 400, 'superseded token must be rejected');
  const good = await api('POST', '/api/portal/auth/redeem-invite', {
    body: { inviteToken: second.json.inviteToken, password: 'SI_SECRET_PASSWORD_5WN2VFH8' },
  });
  assert.equal(good.status, 200);
  // Redemption creates a password but does not issue a session cookie.
  // Log in separately to obtain the employee session cookie.
  const login = await api('POST', '/api/portal/auth/login', {
    body: { email, password: 'SI_SECRET_PASSWORD_5WN2VFH8' },
  });
  assert.equal(login.status, 200, `employee login failed: ${login.text}`);
  assert.ok((login.headers.get('set-cookie') || '').includes('pure_employee_session='));
  // Single-use: replay is rejected (token hash cleared after consumption).
  const replay = await api('POST', '/api/portal/auth/redeem-invite', {
    body: { inviteToken: second.json.inviteToken, password: 'SI_SECRET_PASSWORD_9KM4TRB6' },
  });
  assert.equal(replay.status, 400, 'consumed token must be rejected');
});

test('raw token is never persisted: stored employee has only the hash', async (t) => {
  await stopServer();
  await startServer({ APP_URL: 'https://app.example.com' });
  await adminLogin();
  const { id } = await createEmployee();
  const inv = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(inv.status, 200);
  // Read the CRM data file directly — the API sanitizes secret fields (inviteTokenHash, authVersion).
  const stored = JSON.parse(fs.readFileSync(path.join(tmpDir, 'crm.json'), 'utf8'));
  const emp = stored.employees.find((e) => e.id === id);
  assert.ok(emp.inviteTokenHash, 'hash present in stored data');
  assert.ok(!JSON.stringify(emp).includes(inv.json.inviteToken), 'raw token absent from stored data');
  assert.equal(emp.inviteUrl, undefined, 'inviteUrl is not part of the stored record');
});

test('invite URL token is URL-encoded (special characters safe)', async (t) => {
  // Verify the encoding contract by decoding and comparing against the raw token.
  await stopServer();
  await startServer({ APP_URL: 'https://app.example.com' });
  await adminLogin();
  const { id } = await createEmployee();
  const res = await api('POST', `/api/crm/employees/${id}/invite`, { headers: { cookie } });
  assert.equal(res.status, 200);
  const { inviteUrl, inviteToken } = res.json;
  const url = new URL(inviteUrl);
  assert.equal(url.searchParams.get('invite'), inviteToken);
});
