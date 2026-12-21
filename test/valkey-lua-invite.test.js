const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = 16380;
const VALKEY_KEY = 'cleaning-company:employees';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-valkey-test-'));
let valkeyProc;

// --- Extract the exact LUA_REDEEM_INVITE script from the source file ---
const crmStoreSource = fs.readFileSync(
  path.join(__dirname, '..', 'models', 'crmStore.js'),
  'utf8'
);
const marker = "const LUA_REDEEM_INVITE = `";
const startIdx = crmStoreSource.indexOf(marker);
assert.ok(startIdx !== -1, 'LUA_REDEEM_INVITE not found in crmStore.js');
const scriptStart = startIdx + marker.length;
const endIdx = crmStoreSource.indexOf('`;\n', scriptStart);
assert.ok(endIdx !== -1, 'LUA_REDEEM_INVITE closing backtick not found');
const LUA_SCRIPT = crmStoreSource.slice(scriptStart, endIdx);
assert.ok(LUA_SCRIPT.length > 100, 'Extracted Lua script is suspiciously short');

// --- Helpers ---

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

// Build a record, omitting null fields so Lua sees missing keys as nil (falsy)
// rather than cjson.null (truthy).
function makeEmployee(overrides = {}) {
  const record = {
    id: 'test-employee-1',
    email: 'test@example.com',
    status: 'active',
    version: 1,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
  for (const key of Object.keys(record)) {
    if (record[key] === null) delete record[key];
  }
  return record;
}

function flushKey() {
  execFileSync('redis-cli', ['-p', String(PORT), 'DEL', VALKEY_KEY], {
    encoding: 'utf8',
  });
}

function rpush(record) {
  execFileSync(
    'redis-cli',
    ['-p', String(PORT), 'RPUSH', VALKEY_KEY, JSON.stringify(record)],
    { encoding: 'utf8' }
  );
}

function runEval(args) {
  const stdout = execFileSync(
    'redis-cli',
    [
      '--raw', '-p', String(PORT), 'EVAL', LUA_SCRIPT, '1', VALKEY_KEY,
      ...args,
    ],
    { encoding: 'utf8' }
  );
  return JSON.parse(stdout.trim());
}

function readList() {
  const stdout = execFileSync(
    'redis-cli',
    ['-p', String(PORT), 'LRANGE', VALKEY_KEY, '0', '-1'],
    { encoding: 'utf8' }
  );
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  return trimmed.split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function runEvalAsync(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('redis-cli', [
      '--raw', '-p', String(PORT), 'EVAL', LUA_SCRIPT, '1', VALKEY_KEY,
      ...args,
    ]);
    let stdout = '';
    proc.stdout.on('data', (d) => (stdout += d));
    proc.stderr.on('data', (d) => (stdout += d));
    proc.on('close', () => {
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (err) {
        reject(new Error(`Eval parse failed: ${stdout}`));
      }
    });
  });
}

const NOW = Date.now();
const FUTURE = NOW + 7 * 24 * 60 * 60 * 1000;
const PAST = NOW - 1000;
const UPDATED_AT = new Date().toISOString();

before(async () => {
  valkeyProc = spawn('redis-server', [
    '--port', String(PORT),
    '--bind', '127.0.0.1',
    '--save', '',
    '--appendonly', 'no',
    '--dir', tmpDir,
    '--daemonize', 'no',
  ]);

  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {
      execFileSync('redis-cli', ['-p', String(PORT), 'PING'], {
        encoding: 'utf8',
        timeout: 1000,
      });
      ready = true;
      break;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'Valkey server did not become ready on port ' + PORT);
});

after(async () => {
  if (valkeyProc) {
    valkeyProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 500));
    if (!valkeyProc.killed) {
      valkeyProc.kill('SIGKILL');
    }
  }
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {}
});

test('Valkey Lua integration: LUA_REDEEM_INVITE scenarios', async (t) => {
  await t.test('1. Successful onboarding redemption', async () => {
    flushKey();
    const token = 'onboard_token_abc123';
    const tokenHash = hashToken(token);
    const newPwHash = 'scrypt$new$hash';
    rpush(
      makeEmployee({
        inviteTokenHash: tokenHash,
        invitePurpose: 'onboarding',
        inviteExpiresAt: FUTURE,
      })
    );

    const result = runEval([tokenHash, newPwHash, String(NOW), UPDATED_AT]);
    assert.equal(result.result, 'ok', JSON.stringify(result));
    assert.equal(result.record.passwordHash, newPwHash);
    assert.equal(result.record.inviteTokenHash, undefined);
    assert.equal(result.record.inviteExpiresAt, undefined);
    assert.equal(result.record.invitePurpose, undefined);

    const stored = readList();
    assert.equal(stored.length, 1);
    assert.equal(stored[0].passwordHash, newPwHash);
    assert.equal(stored[0].inviteTokenHash, undefined);
  });

  await t.test('2. Successful password reset redemption', async () => {
    flushKey();
    const token = 'reset_token_xyz789';
    const tokenHash = hashToken(token);
    const oldPwHash = 'scrypt$old$hash';
    const newPwHash = 'scrypt$new$hash';
    rpush(
      makeEmployee({
        passwordHash: oldPwHash,
        inviteTokenHash: tokenHash,
        invitePurpose: 'password_reset',
        inviteExpiresAt: FUTURE,
      })
    );

    const result = runEval([tokenHash, newPwHash, String(NOW), UPDATED_AT]);
    assert.equal(result.result, 'ok', JSON.stringify(result));
    assert.equal(result.record.passwordHash, newPwHash, 'old password must be replaced');
    assert.equal(result.record.inviteTokenHash, undefined);
    assert.equal(result.record.invitePurpose, undefined);

    const stored = readList();
    assert.equal(stored[0].passwordHash, newPwHash);
    assert.equal(stored[0].inviteTokenHash, undefined);
  });

  await t.test('3. Expired invitation is rejected', async () => {
    flushKey();
    const token = 'expired_token_111';
    const tokenHash = hashToken(token);
    rpush(
      makeEmployee({
        inviteTokenHash: tokenHash,
        invitePurpose: 'onboarding',
        inviteExpiresAt: PAST,
      })
    );

    const result = runEval([tokenHash, 'scrypt$pw$hash', String(NOW), UPDATED_AT]);
    assert.equal(result.result, 'expired', JSON.stringify(result));

    // Record must be unchanged
    const stored = readList();
    assert.equal(stored[0].inviteTokenHash, tokenHash);
    assert.equal(stored[0].passwordHash, undefined);
  });

  await t.test('4. Deactivated employee cannot redeem', async () => {
    flushKey();
    const token = 'inactive_token_222';
    const tokenHash = hashToken(token);
    rpush(
      makeEmployee({
        inviteTokenHash: tokenHash,
        invitePurpose: 'onboarding',
        inviteExpiresAt: FUTURE,
        status: 'inactive',
      })
    );

    const result = runEval([tokenHash, 'scrypt$pw$hash', String(NOW), UPDATED_AT]);
    assert.equal(result.result, 'not_active', JSON.stringify(result));

    const stored = readList();
    assert.equal(stored[0].inviteTokenHash, tokenHash);
    assert.equal(stored[0].passwordHash, undefined);
  });

  await t.test('5. Existing password with onboarding invitation is rejected', async () => {
    flushKey();
    const token = 'onboard_with_pw_333';
    const tokenHash = hashToken(token);
    rpush(
      makeEmployee({
        passwordHash: 'scrypt$existing$hash',
        inviteTokenHash: tokenHash,
        invitePurpose: 'onboarding',
        inviteExpiresAt: FUTURE,
      })
    );

    const result = runEval([tokenHash, 'scrypt$new$hash', String(NOW), UPDATED_AT]);
    assert.equal(result.result, 'has_password', JSON.stringify(result));

    const stored = readList();
    assert.equal(stored[0].inviteTokenHash, tokenHash);
    assert.equal(stored[0].passwordHash, 'scrypt$existing$hash');
  });

  await t.test('6. Missing password with reset invitation is rejected', async () => {
    flushKey();
    const token = 'reset_no_pw_444';
    const tokenHash = hashToken(token);
    rpush(
      makeEmployee({
        inviteTokenHash: tokenHash,
        invitePurpose: 'password_reset',
        inviteExpiresAt: FUTURE,
      })
    );

    const result = runEval([tokenHash, 'scrypt$new$hash', String(NOW), UPDATED_AT]);
    assert.equal(result.result, 'no_password', JSON.stringify(result));

    const stored = readList();
    assert.equal(stored[0].inviteTokenHash, tokenHash);
    assert.equal(stored[0].passwordHash, undefined);
  });

  await t.test('7. Invalid token is not found', async () => {
    flushKey();
    const tokenHash = hashToken('nonexistent_token_555');
    rpush(
      makeEmployee({
        inviteTokenHash: hashToken('some_other_token'),
        invitePurpose: 'onboarding',
        inviteExpiresAt: FUTURE,
      })
    );

    const result = runEval([tokenHash, 'scrypt$pw$hash', String(NOW), UPDATED_AT]);
    assert.equal(result.result, 'not_found', JSON.stringify(result));
  });

  await t.test('8. Reused token is rejected after redemption', async () => {
    flushKey();
    const token = 'reuse_token_666';
    const tokenHash = hashToken(token);
    const newPwHash = 'scrypt$new$hash';
    rpush(
      makeEmployee({
        inviteTokenHash: tokenHash,
        invitePurpose: 'onboarding',
        inviteExpiresAt: FUTURE,
      })
    );

    const first = runEval([tokenHash, newPwHash, String(NOW), UPDATED_AT]);
    assert.equal(first.result, 'ok', JSON.stringify(first));

    const second = runEval([tokenHash, newPwHash, String(NOW), UPDATED_AT]);
    assert.equal(second.result, 'not_found', JSON.stringify(second));

    const stored = readList();
    assert.equal(stored[0].inviteTokenHash, undefined);
    assert.equal(stored[0].passwordHash, newPwHash);
  });

  await t.test('9. Concurrent redemption: only one succeeds', async () => {
    flushKey();
    const token = 'concurrent_token_777';
    const tokenHash = hashToken(token);
    const pwHashA = 'scrypt$pw_a$hash';
    const pwHashB = 'scrypt$pw_b$hash';
    rpush(
      makeEmployee({
        inviteTokenHash: tokenHash,
        invitePurpose: 'onboarding',
        inviteExpiresAt: FUTURE,
      })
    );

    const results = await Promise.all([
      runEvalAsync([tokenHash, pwHashA, String(NOW), UPDATED_AT]),
      runEvalAsync([tokenHash, pwHashB, String(NOW), UPDATED_AT]),
    ]);

    const successes = results.filter((r) => r.result === 'ok');
    const failures = results.filter((r) => r.result === 'not_found');
    assert.equal(
      successes.length,
      1,
      `expected exactly one success, got ${successes.length}: ${JSON.stringify(results)}`
    );
    assert.equal(failures.length, 1, `expected exactly one failure`);

    const stored = readList();
    assert.equal(stored[0].inviteTokenHash, undefined);
    assert.ok(
      stored[0].passwordHash === pwHashA || stored[0].passwordHash === pwHashB,
      `password hash should be ${pwHashA} or ${pwHashB}, got ${stored[0].passwordHash}`
    );
  });
});
