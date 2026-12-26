const fs = require('fs');
const path = require('path');

const DATA_FILE = process.env.SUBMISSIONS_DATA_FILE
  ? path.resolve(process.env.SUBMISSIONS_DATA_FILE)
  : path.join(__dirname, '..', 'data', 'submissions.json');
const UPSTASH_KEY = 'cleaning-company:submissions';
const UPSTASH_TIMEOUT_MS = 5000;
const MAX_UPDATE_ATTEMPTS = 5;

const QUOTE_STATUSES = ['new', 'accepted', 'in_progress', 'completed', 'declined', 'deleted'];

const LUA_UPDATE_BY_ID = `
local items = redis.call('LRANGE', KEYS[1], 0, -1)
local targetId = ARGV[1]
local expectedStatus = ARGV[2]
local patch = cjson.decode(ARGV[3])

local function normalizeStatus(status)
  if status == 'new' or status == 'accepted' or status == 'in_progress' or status == 'completed' or status == 'declined' or status == 'deleted' then
    return status
  end
  return 'new'
end

for index = 1, #items do
  local decodeOk, record = pcall(cjson.decode, items[index])
  if decodeOk and type(record) == 'table' then
    if record.id == targetId then
      if normalizeStatus(record.status) ~= expectedStatus then
        return cjson.encode({ result = 'cas_failed', record = record })
      end
      for key, value in pairs(patch) do
        if key == 'previousStatus' and value == '' then
          record[key] = nil
        else
          record[key] = value
        end
      end
      redis.call('LSET', KEYS[1], index - 1, cjson.encode(record))
      return cjson.encode({ result = 'ok', record = record })
    end
  end
end

return cjson.encode({ result = 'not_found' })
`;

function isValidStatus(status) {
  return QUOTE_STATUSES.includes(status);
}

function normalizeSubmission(record) {
  if (!record || typeof record !== 'object') {
    return record;
  }
  return {
    ...record,
    status: isValidStatus(record.status) ? record.status : 'new',
    notes: typeof record.notes === 'string' ? record.notes : '',
    previousStatus:
      isValidStatus(record.previousStatus) && record.previousStatus !== 'deleted'
        ? record.previousStatus
        : null,
    updatedAt: record.updatedAt || record.receivedAt || null,
  };
}

function storageError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function storageConfigError() {
  return storageError(
    'STORAGE_CONFIG',
    'Configure UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN for persistent Vercel storage.'
  );
}

function storageUpstreamError() {
  return storageError('STORAGE_UPSTREAM', 'Persistent lead storage request failed.');
}

function storageParseError() {
  return storageError('STORAGE_PARSE', 'Stored quote data could not be read.');
}

function getUpstashConfig() {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  return url && token ? { url: url.replace(/\/$/, ''), token } : null;
}

async function runUpstashCommand(command) {
  const config = getUpstashConfig();
  if (!config) {
    throw storageConfigError();
  }

  const options = {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(command),
  };

  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    options.signal = AbortSignal.timeout(UPSTASH_TIMEOUT_MS);
  }

  let result;
  try {
    const response = await fetch(config.url, options);
    result = await response.json();
    if (!response.ok || !result || typeof result !== 'object' || result.error) {
      throw storageUpstreamError();
    }
  } catch (err) {
    if (err && err.code === 'STORAGE_UPSTREAM') {
      throw err;
    }
    throw storageUpstreamError();
  }

  return result.result;
}

function parseUpstashItems(items) {
  if (!Array.isArray(items)) {
    return [];
  }

  const records = [];
  let skipped = 0;

  for (const item of items) {
    let parsed = item;
    if (typeof item === 'string') {
      try {
        parsed = JSON.parse(item);
      } catch {
        skipped += 1;
        continue;
      }
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      skipped += 1;
      continue;
    }
    records.push(parsed);
  }

  if (skipped > 0) {
    console.warn(`[submissionStore] skipped ${skipped} malformed quote record(s) in Upstash list`);
  }

  return records;
}

async function readAllVercel() {
  const items = await runUpstashCommand(['LRANGE', UPSTASH_KEY, '0', '-1']);
  return parseUpstashItems(items);
}

function ensureFile() {
  if (!fs.existsSync(DATA_FILE)) {
    fs.writeFileSync(DATA_FILE, '[]', 'utf8');
  }
}

function readAllLocalSync() {
  ensureFile();
  const raw = fs.readFileSync(DATA_FILE, 'utf8');
  if (!raw.trim()) {
    return [];
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw storageParseError();
  }

  if (!Array.isArray(parsed)) {
    throw storageParseError();
  }

  return parsed;
}

function writeAllLocalSync(records) {
  const tmpPath = `${DATA_FILE}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(records, null, 2), 'utf8');
    fs.renameSync(tmpPath, DATA_FILE);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
    }
    throw err;
  }
}

async function readAll() {
  if (process.env.VERCEL) {
    return readAllVercel();
  }

  return readAllLocalSync();
}

async function save(submission) {
  const receivedAt = new Date().toISOString();
  const record = {
    id: Date.now().toString(36) + Math.random().toString(36).slice(2, 8),
    receivedAt,
    ...submission,
    status: 'new',
    notes: '',
    updatedAt: receivedAt,
  };

  if (process.env.VERCEL) {
    await runUpstashCommand(['LPUSH', UPSTASH_KEY, JSON.stringify(record)]);
    return normalizeSubmission(record);
  }

  const all = readAllLocalSync();
  all.push(record);
  writeAllLocalSync(all);
  return normalizeSubmission(record);
}

function buildPatch(current, candidate) {
  const patch = {};
  const keys = new Set([...Object.keys(current), ...Object.keys(candidate)]);
  keys.delete('id');
  keys.delete('receivedAt');

  for (const key of keys) {
    const currentValue = Object.prototype.hasOwnProperty.call(current, key) ? current[key] : undefined;
    const candidateValue = Object.prototype.hasOwnProperty.call(candidate, key) ? candidate[key] : undefined;
    if (JSON.stringify(currentValue) === JSON.stringify(candidateValue)) {
      continue;
    }
    patch[key] = candidateValue === null || candidateValue === undefined ? '' : candidateValue;
  }

  return patch;
}

function parseLuaResult(result) {
  if (typeof result === 'string') {
    try {
      return JSON.parse(result);
    } catch {
      throw storageUpstreamError();
    }
  }
  if (result && typeof result === 'object' && !Array.isArray(result)) {
    return result;
  }
  throw storageUpstreamError();
}

async function updateVercel(id, updater) {
  for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt += 1) {
    const records = await readAllVercel();
    const stored = records.find((record) => record && record.id === id);
    if (!stored) {
      return null;
    }

    const current = normalizeSubmission(stored);
    const candidate = await updater(current);

    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('Quote updater returned an invalid record.');
    }
    if (candidate.id !== id || candidate.receivedAt !== current.receivedAt) {
      throw new Error('Quote updater returned an invalid record.');
    }

    const normalizedCandidate = normalizeSubmission(candidate);
    const patch = buildPatch(current, normalizedCandidate);

    if (Object.keys(patch).length === 0) {
      return normalizedCandidate;
    }

    const luaResult = parseLuaResult(
      await runUpstashCommand([
        'EVAL',
        LUA_UPDATE_BY_ID,
        '1',
        UPSTASH_KEY,
        id,
        current.status,
        JSON.stringify(patch),
      ])
    );

    if (luaResult.result === 'ok') {
      return normalizeSubmission(luaResult.record || normalizedCandidate);
    }
    if (luaResult.result === 'not_found') {
      return null;
    }
    if (luaResult.result === 'cas_failed') {
      continue;
    }

    throw storageUpstreamError();
  }

  const error = new Error('This quote was changed by another request. Please retry.');
  error.statusCode = 409;
  throw error;
}

function updateLocal(id, updater) {
  const all = readAllLocalSync();
  const index = all.findIndex((record) => record && record.id === id);
  if (index === -1) {
    return null;
  }

  const updated = updater(normalizeSubmission(all[index]));
  if (!updated || typeof updated !== 'object' || Array.isArray(updated)) {
    throw new Error('Quote updater returned an invalid record.');
  }
  if (updated.id !== id || updated.receivedAt !== all[index].receivedAt) {
    throw new Error('Quote updater returned an invalid record.');
  }

  all[index] = updated;
  writeAllLocalSync(all);
  return normalizeSubmission(updated);
}

async function update(id, updater) {
  if (typeof updater !== 'function') {
    throw new Error('update requires an updater function.');
  }

  if (process.env.VERCEL) {
    return updateVercel(id, updater);
  }

  return updateLocal(id, updater);
}

module.exports = {
  readAll,
  save,
  update,
  normalizeSubmission,
  QUOTE_STATUSES,
  isValidStatus,
  UPSTASH_KEY,
  readAllLocalSync,
  writeAllLocalSync,
};
