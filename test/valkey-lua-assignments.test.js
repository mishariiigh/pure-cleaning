const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFileSync, execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const crmStoreSource = fs.readFileSync(path.join(__dirname, '..', 'models', 'crmStore.js'), 'utf8');

// Extract the exact embedded Lua scripts from source (no JS re-implementation).
function extractLua(name) {
  const marker = `const ${name} = \``;
  const startIdx = crmStoreSource.indexOf(marker);
  assert.notStrictEqual(startIdx, -1, `${name} not found in crmStore.js`);
  const scriptStart = startIdx + marker.length;
  const endIdx = crmStoreSource.indexOf('`;\n', scriptStart);
  assert.notStrictEqual(endIdx, -1, `${name} closing backtick not found`);
  const script = crmStoreSource.slice(scriptStart, endIdx);
  assert.ok(script.length > 100, `${name} extracted script is suspiciously short`);
  return script;
}

const LUA_CREATE_ASSIGNMENTS = extractLua('LUA_CREATE_ASSIGNMENTS');
const LUA_UPDATE_ASSIGNMENT_STATUS = extractLua('LUA_UPDATE_ASSIGNMENT_STATUS');
const LUA_COMPLETE_ASSIGNMENT = extractLua('LUA_COMPLETE_ASSIGNMENT');

const ASSIGN_KEY = 't:assignments';
const JOB_KEY = 't:jobs';

let tmpDir;
let redisProc;
let redisPort;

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

function redis(args) {
  return execFileSync('redis-cli', ['-p', String(redisPort), '--raw', ...args], { encoding: 'utf8' });
}

function rpush(key, obj) {
  redis(['RPUSH', key, JSON.stringify(obj)]);
}

// Strip null/undefined so Lua sees nil (falsy) rather than cjson.null (truthy).
function clean(record) {
  const out = {};
  for (const [k, v] of Object.entries(record)) if (v !== null && v !== undefined) out[k] = v;
  return out;
}

function makeJob(overrides = {}) {
  return clean({
    id: 'job-1',
    status: 'scheduled',
    assignedTo: '',
    version: 1,
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...overrides,
  });
}

function makeAssignment(overrides = {}) {
  return clean({
    id: 'a-1',
    jobId: 'job-1',
    employeeId: 'emp-1',
    status: 'pending',
    assignedAt: '2027-01-01T00:00:00.000Z',
    version: 1,
    ...overrides,
  });
}

function flushAll() {
  redis(['DEL', ASSIGN_KEY, JOB_KEY]);
}

function readList(key) {
  const n = parseInt(redis(['LLEN', key]), 10);
  const out = [];
  for (let i = 0; i < n; i += 1) {
    const raw = redis(['LINDEX', key, String(i)]);
    if (raw) out.push(JSON.parse(raw));
  }
  return out;
}

function evalLua(script, args) {
  const stdout = redis(['EVAL', script, '2', ASSIGN_KEY, JOB_KEY, ...args]);
  return JSON.parse(stdout.trim());
}

async function evalLuaAsync(script, args) {
  const { stdout } = await execFileAsync('redis-cli', ['-p', String(redisPort), '--raw', 'EVAL', script, '2', ASSIGN_KEY, JOB_KEY, ...args]);
  return JSON.parse(stdout.trim());
}

const TNOW = '2027-06-01T00:00:00.000Z';
const T2 = '2027-06-02T00:00:00.000Z';

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-lua-assign-'));
  redisPort = await freePort();
  redisProc = spawn('redis-server', [
    '--port', String(redisPort),
    '--bind', '127.0.0.1',
    '--save', '',
    '--appendonly', 'no',
    '--dir', tmpDir,
    '--daemonize', 'no',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let ready = false;
  for (let i = 0; i < 100; i += 1) {
    try {
      execFileSync('redis-cli', ['-p', String(redisPort), 'PING'], { encoding: 'utf8', timeout: 1000 });
      ready = true;
      break;
    } catch { /* not ready yet */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'test Redis/Valkey server did not become ready');
});

after(async () => {
  if (redisProc) {
    redisProc.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 200));
    if (!redisProc.killed) redisProc.kill('SIGKILL');
  }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Real Lua integration: LUA_CREATE_ASSIGNMENTS / LUA_UPDATE_ASSIGNMENT_STATUS / LUA_COMPLETE_ASSIGNMENT', async (t) => {
  await t.test('CREATE: inserts pending assignments and returns ok', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob());
    const res = evalLua(LUA_CREATE_ASSIGNMENTS, [
      JSON.stringify([
        makeAssignment({ id: 'a-1', employeeId: 'emp-1' }),
        makeAssignment({ id: 'a-2', employeeId: 'emp-2' }),
      ]),
      TNOW,
    ]);
    assert.equal(res.result, 'ok');
    assert.equal(res.created.length, 2);
    const assignments = readList(ASSIGN_KEY);
    assert.equal(assignments.length, 2);
    assert.ok(assignments.every((a) => a.status === 'pending'));
  });

  await t.test('CREATE: duplicate active assignment prevented (no insert)', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob());
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-existing', employeeId: 'emp-1', status: 'pending' }));
    const res = evalLua(LUA_CREATE_ASSIGNMENTS, [
      JSON.stringify([makeAssignment({ id: 'a-dup', employeeId: 'emp-1' })]),
      TNOW,
    ]);
    assert.equal(res.result, 'duplicate_active');
    assert.equal(res.record.id, 'a-existing');
    assert.equal(readList(ASSIGN_KEY).length, 1, 'no duplicate inserted');
  });

  await t.test('CREATE: assignedTo projection respects earliest accepted and deterministic tie-break', async () => {
    flushAll();
    // Two accepted assignments with the SAME assignedAt -> tie-break by id (emp-2 < emp-3).
    rpush(JOB_KEY, makeJob({ assignedTo: '' }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-2', employeeId: 'emp-2', status: 'accepted', assignedAt: T2 }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-3', employeeId: 'emp-3', status: 'accepted', assignedAt: T2 }));
    // Create a new pending assignment for the same job; assignedTo must remain the earliest accepted (min id on tie).
    const res = evalLua(LUA_CREATE_ASSIGNMENTS, [
      JSON.stringify([makeAssignment({ id: 'a-4', employeeId: 'emp-4', status: 'pending' })]),
      TNOW,
    ]);
    assert.equal(res.result, 'ok');
    const job = readList(JOB_KEY)[0];
    assert.equal(job.assignedTo, 'emp-2', 'tie-break must pick deterministically smallest id');
  });

  await t.test('UPDATE: accept pending -> accepted, sets respondedAt, assigns job.assignedTo', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob({ assignedTo: '' }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'pending' }));
    const res = evalLua(LUA_UPDATE_ASSIGNMENT_STATUS, ['a-1', 'accepted', TNOW, '', TNOW]);
    assert.equal(res.result, 'ok');
    assert.equal(res.record.status, 'accepted');
    assert.equal(res.record.respondedAt, TNOW);
    const job = readList(JOB_KEY)[0];
    assert.equal(job.assignedTo, 'emp-1');
  });

  await t.test('UPDATE: reject pending -> rejected, assignedTo unchanged', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob({ assignedTo: '' }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'pending' }));
    const res = evalLua(LUA_UPDATE_ASSIGNMENT_STATUS, ['a-1', 'rejected', TNOW, 'No', TNOW]);
    assert.equal(res.result, 'ok');
    assert.equal(res.record.status, 'rejected');
    assert.equal(readList(JOB_KEY)[0].assignedTo, '');
  });

  await t.test('UPDATE: cancel earliest accepted -> assignedTo moves to next accepted', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob({ assignedTo: 'emp-1' }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'accepted', assignedAt: TNOW }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-2', employeeId: 'emp-2', status: 'accepted', assignedAt: T2 }));
    const res = evalLua(LUA_UPDATE_ASSIGNMENT_STATUS, ['a-1', 'cancelled', '', '', TNOW]);
    assert.equal(res.result, 'ok');
    assert.equal(res.record.status, 'cancelled');
    assert.equal(readList(JOB_KEY)[0].assignedTo, 'emp-2', 'assignedTo must move to next accepted');
  });

  await t.test('UPDATE: invalid transitions rejected (completed/pending cancel)', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob());
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-done', employeeId: 'emp-1', status: 'completed' }));
    const acceptDone = evalLua(LUA_UPDATE_ASSIGNMENT_STATUS, ['a-done', 'accepted', TNOW, '', TNOW]);
    assert.equal(acceptDone.result, 'invalid_status');
    const cancelDone = evalLua(LUA_UPDATE_ASSIGNMENT_STATUS, ['a-done', 'cancelled', '', '', TNOW]);
    assert.equal(cancelDone.result, 'invalid_status');
    const missing = evalLua(LUA_UPDATE_ASSIGNMENT_STATUS, ['nope', 'accepted', TNOW, '', TNOW]);
    assert.equal(missing.result, 'not_found');
  });

  await t.test('COMPLETE: single accepted assignment completes job and clears assignedTo', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob({ assignedTo: 'emp-1' }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'accepted' }));
    const res = evalLua(LUA_COMPLETE_ASSIGNMENT, ['a-1', TNOW, '60', 'Did the work.', TNOW]);
    assert.equal(res.result, 'ok');
    assert.equal(res.record.status, 'completed');
    assert.equal(res.record.actualDurationMinutes, 60);
    assert.equal(res.record.completionNote, 'Did the work.');
    assert.equal(res.record.completedAt, TNOW);
    const job = readList(JOB_KEY)[0];
    assert.equal(job.status, 'completed');
    assert.equal(job.assignedTo, '');
  });

  await t.test('COMPLETE: multiple employees — job completes only after the last accepted; assignedTo follows', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob({ assignedTo: 'emp-1' }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'accepted', assignedAt: TNOW }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-2', employeeId: 'emp-2', status: 'accepted', assignedAt: T2 }));
    // Complete earliest accepted first -> job still open, assignedTo moves to emp-2.
    const r1 = evalLua(LUA_COMPLETE_ASSIGNMENT, ['a-1', TNOW, '60', '', TNOW]);
    assert.equal(r1.result, 'ok');
    let job = readList(JOB_KEY)[0];
    assert.equal(job.status, 'scheduled', 'job must not complete while another accepted remains');
    assert.equal(job.assignedTo, 'emp-2');
    // Complete the last accepted -> job completes.
    const r2 = evalLua(LUA_COMPLETE_ASSIGNMENT, ['a-2', T2, '45', '', T2]);
    assert.equal(r2.result, 'ok');
    job = readList(JOB_KEY)[0];
    assert.equal(job.status, 'completed');
    assert.equal(job.assignedTo, '');
  });

  await t.test('COMPLETE: pending assignment blocks job completion', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob({ assignedTo: 'emp-1' }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'accepted', assignedAt: TNOW }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-2', employeeId: 'emp-2', status: 'pending', assignedAt: T2 }));
    const res = evalLua(LUA_COMPLETE_ASSIGNMENT, ['a-1', TNOW, '60', '', TNOW]);
    assert.equal(res.result, 'ok');
    const job = readList(JOB_KEY)[0];
    assert.equal(job.status, 'scheduled', 'pending assignment must block job completion');
    assert.equal(job.assignedTo, '');
  });

  await t.test('COMPLETE: rejected/cancelled assignments do not block completion', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob({ assignedTo: 'emp-1' }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'accepted', assignedAt: TNOW }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-2', employeeId: 'emp-2', status: 'rejected', assignedAt: T2 }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-3', employeeId: 'emp-3', status: 'cancelled', assignedAt: T2 }));
    const res = evalLua(LUA_COMPLETE_ASSIGNMENT, ['a-1', TNOW, '60', '', TNOW]);
    assert.equal(res.result, 'ok');
    const job = readList(JOB_KEY)[0];
    assert.equal(job.status, 'completed', 'rejected/cancelled peers must not block completion');
    assert.equal(job.assignedTo, '');
  });

  await t.test('COMPLETE: protected job statuses are not overwritten', async () => {
    for (const protectedStatus of ['confirmed', 'in_progress', 'completed', 'cancelled', 'no_show']) {
      flushAll();
      rpush(JOB_KEY, makeJob({ status: protectedStatus, assignedTo: 'emp-1' }));
      rpush(ASSIGN_KEY, makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'accepted', assignedAt: TNOW }));
      const res = evalLua(LUA_COMPLETE_ASSIGNMENT, ['a-1', TNOW, '60', '', TNOW]);
      assert.equal(res.result, 'ok', `completion should succeed on job ${protectedStatus}`);
      const job = readList(JOB_KEY)[0];
      assert.equal(job.status, protectedStatus, `job status must remain ${protectedStatus}`);
    }
  });

  await t.test('COMPLETE: duplicate completion and invalid input rejected', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob({ assignedTo: 'emp-1' }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'accepted', assignedAt: TNOW }));
    const first = evalLua(LUA_COMPLETE_ASSIGNMENT, ['a-1', TNOW, '60', '', TNOW]);
    assert.equal(first.result, 'ok');
    const dup = evalLua(LUA_COMPLETE_ASSIGNMENT, ['a-1', T2, '60', '', T2]);
    assert.equal(dup.result, 'invalid_status', 're-completing must be rejected');
    const pending = evalLua(LUA_COMPLETE_ASSIGNMENT, ['a-missing-status', TNOW, '60', '', TNOW]); // not present
    assert.equal(pending.result, 'not_found');
    // A pending (not accepted) assignment cannot be completed.
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-pending', employeeId: 'emp-2', status: 'pending', assignedAt: T2 }));
    const pendingStatus = evalLua(LUA_COMPLETE_ASSIGNMENT, ['a-pending', TNOW, '60', '', TNOW]);
    assert.equal(pendingStatus.result, 'invalid_status');
  });

  await t.test('CONCURRENCY: simultaneous completion of one assignment yields exactly one success', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob({ assignedTo: 'emp-1' }));
    rpush(ASSIGN_KEY, makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'accepted', assignedAt: TNOW }));
    const [r1, r2] = await Promise.all([
      evalLuaAsync(LUA_COMPLETE_ASSIGNMENT, ['a-1', TNOW, '60', '', TNOW]),
      evalLuaAsync(LUA_COMPLETE_ASSIGNMENT, ['a-1', T2, '60', '', T2]),
    ]);
    const results = [r1.result, r2.result].sort();
    assert.deepEqual(results, ['invalid_status', 'ok'], 'exactly one completion must win');
  });

  await t.test('CONCURRENCY: simultaneous create of the same assignment yields one created + one duplicate', async () => {
    flushAll();
    rpush(JOB_KEY, makeJob());
    const batch = JSON.stringify([makeAssignment({ id: 'a-1', employeeId: 'emp-1', status: 'pending' })]);
    const [r1, r2] = await Promise.all([
      evalLuaAsync(LUA_CREATE_ASSIGNMENTS, [batch, TNOW]),
      evalLuaAsync(LUA_CREATE_ASSIGNMENTS, [batch, T2]),
    ]);
    const results = [r1.result, r2.result].sort();
    assert.deepEqual(results, ['duplicate_active', 'ok'], 'exactly one insert must win');
    assert.equal(readList(ASSIGN_KEY).length, 1, 'only one assignment persisted');
  });
});
