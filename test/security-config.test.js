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

async function waitForHealth(base) {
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

async function startServer({ allowedOrigins, vercel = false, nodeEnv = 'production' }) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-security-test-'));
  fs.writeFileSync(path.join(tmpDir, 'crm.json'), JSON.stringify({
    customers: [], leads: [], quotes: [], jobs: [], payments: [], employees: [],
  }, null, 2));
  fs.writeFileSync(path.join(tmpDir, 'submissions.json'), '[]');

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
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
    NODE_ENV: nodeEnv,
  };
  delete env.VERCEL;
  delete env.UPSTASH_REDIS_REST_URL;
  delete env.UPSTASH_REDIS_REST_TOKEN;
  if (allowedOrigins === null) delete env.ALLOWED_ORIGINS;
  else env.ALLOWED_ORIGINS = allowedOrigins;
  if (vercel) env.VERCEL = '1';

  const child = spawn(process.execPath, ['server.js'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { output += chunk; });

  try {
    await waitForHealth(base);
  } catch (err) {
    child.kill();
    throw new Error(`server failed to start: ${output}`);
  }

  return {
    base,
    async stop() {
      child.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
      });
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

async function request(base, method, urlPath, opts = {}) {
  const headers = { ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(opts.headers || {}) };
  if (opts.origin) headers.Origin = opts.origin;
  if (opts.preflight) {
    headers['Access-Control-Request-Method'] = 'POST';
    headers['Access-Control-Request-Headers'] = 'content-type';
  }
  const res = await fetch(base + urlPath, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { }
  return { status: res.status, json, text, headers: res.headers };
}

test('M2 production fails closed when ALLOWED_ORIGINS is empty', async (t) => {
  const server = await startServer({ allowedOrigins: '' });
  t.after(() => server.stop());

  const evil = 'http://evil.test';

  const blocked = await request(server.base, 'GET', '/api/health', { origin: evil });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error, 'Origin not allowed.');
  assert.equal(blocked.headers.get('access-control-allow-origin'), null);

  const blockedSlash = await request(server.base, 'GET', '/api/health', { origin: `${evil}/` });
  assert.equal(blockedSlash.status, 403);

  const blockedPreflight = await request(server.base, 'OPTIONS', '/api/admin/login', { origin: evil, preflight: true });
  assert.equal(blockedPreflight.status, 403);

  const blockedLogin = await request(server.base, 'POST', '/api/admin/login', {
    origin: evil,
    body: { password: 'wrong-password' },
  });
  assert.equal(blockedLogin.status, 403, 'state-changing endpoint must be blocked before auth/limiter');

  const noOrigin = await request(server.base, 'GET', '/api/health');
  assert.equal(noOrigin.status, 200);
  assert.equal(noOrigin.json.ok, true);

  const sameOrigin = await request(server.base, 'GET', '/api/health', { origin: server.base });
  assert.equal(sameOrigin.status, 200);
});

test('M2 production fails closed when ALLOWED_ORIGINS is missing', async (t) => {
  const server = await startServer({ allowedOrigins: null });
  t.after(() => server.stop());

  const blocked = await request(server.base, 'GET', '/api/health', { origin: 'http://evil.test' });
  assert.equal(blocked.status, 403);
  assert.equal(blocked.json.error, 'Origin not allowed.');

  const noOrigin = await request(server.base, 'GET', '/api/health');
  assert.equal(noOrigin.status, 200);

  const sameOrigin = await request(server.base, 'GET', '/api/health', { origin: server.base });
  assert.equal(sameOrigin.status, 200);
});

test('M2 production allows only configured origins, including same-origin', async (t) => {
  const server = await startServer({ allowedOrigins: ' http://trusted.test/// ' });
  t.after(() => server.stop());

  const trusted = 'http://trusted.test';

  const allowed = await request(server.base, 'GET', '/api/health', { origin: trusted });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), trusted);
  assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');

  const wrongScheme = await request(server.base, 'GET', '/api/health', { origin: 'https://trusted.test' });
  assert.equal(wrongScheme.status, 403);

  const evil = await request(server.base, 'GET', '/api/health', { origin: 'http://evil.test' });
  assert.equal(evil.status, 403);
  assert.equal(evil.headers.get('access-control-allow-origin'), null);

  const preflightAllowed = await request(server.base, 'OPTIONS', '/api/admin/login', { origin: trusted, preflight: true });
  assert.equal(preflightAllowed.status, 204);
  assert.equal(preflightAllowed.headers.get('access-control-allow-origin'), trusted);
  assert.equal(preflightAllowed.headers.get('access-control-allow-credentials'), 'true');

  const preflightBlocked = await request(server.base, 'OPTIONS', '/api/admin/login', { origin: 'http://evil.test', preflight: true });
  assert.equal(preflightBlocked.status, 403);

  const noOrigin = await request(server.base, 'GET', '/api/health');
  assert.equal(noOrigin.status, 200);

  const sameOrigin = await request(server.base, 'GET', '/api/health', { origin: server.base });
  assert.equal(sameOrigin.status, 200);
});

test('M2 non-production remains permissive with an empty allowlist', async (t) => {
  const server = await startServer({ allowedOrigins: '', nodeEnv: 'development' });
  t.after(() => server.stop());

  const evil = 'http://evil.test';
  const permissive = await request(server.base, 'GET', '/api/health', { origin: evil });
  assert.equal(permissive.status, 200);
  assert.equal(permissive.headers.get('access-control-allow-origin'), evil);
  assert.equal(permissive.headers.get('access-control-allow-credentials'), 'true');

  const noOrigin = await request(server.base, 'GET', '/api/health');
  assert.equal(noOrigin.status, 200);
});

test('M2 non-production preserves configured allowlist behavior', async (t) => {
  const server = await startServer({ allowedOrigins: 'http://allowed.test', nodeEnv: 'development' });
  t.after(() => server.stop());

  const allowed = await request(server.base, 'GET', '/api/health', { origin: 'http://allowed.test' });
  assert.equal(allowed.status, 200);
  assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://allowed.test');
});

test('M1 Vercel trust proxy honors X-Forwarded-For for rate-limit buckets', async (t) => {
  const server = await startServer({ allowedOrigins: '', vercel: true });
  t.after(() => server.stop());

  const wrong = { password: 'wrong-password' };
  const ipA = '203.0.113.10';

  const statuses = [];
  for (let i = 0; i < 10; i += 1) {
    const res = await request(server.base, 'POST', '/api/admin/login', {
      body: wrong,
      headers: { 'X-Forwarded-For': ipA },
    });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, Array(10).fill(401));

  const limited = await request(server.base, 'POST', '/api/admin/login', {
    body: wrong,
    headers: { 'X-Forwarded-For': ipA },
  });
  assert.equal(limited.status, 429);

  const otherIp = await request(server.base, 'POST', '/api/admin/login', {
    body: wrong,
    headers: { 'X-Forwarded-For': '203.0.113.11' },
  });
  assert.equal(otherIp.status, 401, 'a different forwarded client IP must get its own bucket');

  const success = await request(server.base, 'POST', '/api/admin/login', {
    body: { password: ADMIN_PASSWORD },
    headers: { 'X-Forwarded-For': '203.0.113.12' },
  });
  assert.equal(success.status, 200);
  assert.match(success.headers.get('set-cookie') || '', /^pure_admin_session=/);
});

test('M1 default (no VERCEL) keeps the login limiter on the direct socket', async (t) => {
  const server = await startServer({ allowedOrigins: '', vercel: false });
  t.after(() => server.stop());

  const statuses = [];
  for (let i = 0; i < 10; i += 1) {
    const res = await request(server.base, 'POST', '/api/admin/login', {
      body: { password: 'wrong-password' },
    });
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, Array(10).fill(401));

  const limited = await request(server.base, 'POST', '/api/admin/login', {
    body: { password: 'wrong-password' },
  });
  assert.equal(limited.status, 429);
});