const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CRM_DATA_FILE = process.env.CRM_DATA_FILE
  ? path.resolve(process.env.CRM_DATA_FILE)
  : path.join(__dirname, '..', 'data', 'crm.json');
const UPSTASH_TIMEOUT_MS = 5000;
const MAX_UPDATE_ATTEMPTS = 5;

const COLLECTIONS = {
  customers: {
    key: 'cleaning-company:customers',
    statuses: [],
    defaultStatus: '',
    immutable: [],
  },
  leads: {
    key: 'cleaning-company:leads',
    statuses: ['new', 'contacted', 'qualified', 'converted', 'lost'],
    defaultStatus: 'new',
    immutable: ['legacySubmissionId', 'source'],
  },
  quotes: {
    key: 'cleaning-company:quotes',
    statuses: ['draft', 'sent', 'accepted', 'declined', 'expired', 'cancelled'],
    defaultStatus: 'draft',
    immutable: ['originLeadId', 'legacySubmissionId'],
  },
  jobs: {
    key: 'cleaning-company:jobs',
    statuses: ['unscheduled', 'scheduled', 'confirmed', 'in_progress', 'completed', 'cancelled', 'no_show'],
    defaultStatus: 'unscheduled',
    immutable: ['originQuoteId', 'originLeadId', 'legacySubmissionId'],
  },
  payments: {
    key: 'cleaning-company:payments',
    statuses: [],
    defaultStatus: '',
    immutable: ['jobId', 'quoteId', 'customerId', 'kind'],
  },
  // --- Phase A additions (additive; existing collections untouched) ---
  employees: {
    key: 'cleaning-company:employees',
    statuses: ['active', 'inactive'],
    defaultStatus: 'active',
    immutable: [],
  },

};

const LUA_UPDATE_BY_ID = `
local items = redis.call('LRANGE', KEYS[1], 0, -1)
local targetId = ARGV[1]
local expectedStatus = ARGV[2]
local expectedVersion = tonumber(ARGV[3])
local patch = cjson.decode(ARGV[4])
local allowedStatuses = cjson.decode(ARGV[5])
local defaultStatus = ARGV[6]

local function normalizeStatus(status)
  if defaultStatus == '' then
    return ''
  end
  for i = 1, #allowedStatuses do
    if status == allowedStatuses[i] then
      return status
    end
  end
  return defaultStatus
end

local function normalizeVersion(value)
  local version = tonumber(value)
  if version == nil or version < 1 then
    return 1
  end
  return math.floor(version)
end

for index = 1, #items do
  local decodeOk, record = pcall(cjson.decode, items[index])
  if decodeOk and type(record) == 'table' then
    if record.id == targetId then
      if normalizeStatus(record.status) ~= expectedStatus then
        return cjson.encode({ result = 'cas_failed', record = record })
      end
      if normalizeVersion(record.version) ~= expectedVersion then
        return cjson.encode({ result = 'cas_failed', record = record })
      end
      for key, value in pairs(patch) do
        record[key] = value
      end
      redis.call('LSET', KEYS[1], index - 1, cjson.encode(record))
      return cjson.encode({ result = 'ok', record = record })
    end
  end
end

return cjson.encode({ result = 'not_found' })
`;

const LUA_CREATE_UNIQUE = `
local items = redis.call('LRANGE', KEYS[1], 0, -1)
local uniqueField = ARGV[1]
local uniqueValue = ARGV[2]
local recordJson = ARGV[3]

for index = 1, #items do
  local decodeOk, record = pcall(cjson.decode, items[index])
  if decodeOk and type(record) == 'table' then
    if record[uniqueField] == uniqueValue then
      return cjson.encode({ result = 'exists', record = record })
    end
  end
end

redis.call('LPUSH', KEYS[1], recordJson)
local created = cjson.decode(recordJson)
return cjson.encode({ result = 'created', record = created })
`;

const LUA_UPDATE_UNIQUE_EMAIL = `
local items = redis.call('LRANGE', KEYS[1], 0, -1)
local targetId = ARGV[1]
local expectedStatus = ARGV[2]
local expectedVersion = tonumber(ARGV[3])
local patch = cjson.decode(ARGV[4])
local allowedStatuses = cjson.decode(ARGV[5])
local defaultStatus = ARGV[6]
local uniqueField = ARGV[7]
local uniqueValue = ARGV[8]

local function normalizeStatus(status)
  if defaultStatus == '' then
    return ''
  end
  for i = 1, #allowedStatuses do
    if status == allowedStatuses[i] then
      return status
    end
  end
  return defaultStatus
end

local function normalizeVersion(value)
  local version = tonumber(value)
  if version == nil or version < 1 then
    return 1
  end
  return math.floor(version)
end

local targetRecord = nil
local targetIndex = nil

for index = 1, #items do
  local decodeOk, record = pcall(cjson.decode, items[index])
  if decodeOk and type(record) == 'table' then
    if record.id == targetId then
      targetRecord = record
      targetIndex = index
    end
  end
end

if not targetRecord then
  return cjson.encode({ result = 'not_found' })
end

if normalizeStatus(targetRecord.status) ~= expectedStatus then
  return cjson.encode({ result = 'cas_failed', record = targetRecord })
end
if normalizeVersion(targetRecord.version) ~= expectedVersion then
  return cjson.encode({ result = 'cas_failed', record = targetRecord })
end

if uniqueField and uniqueValue and uniqueValue ~= ''
  and uniqueValue ~= (targetRecord[uniqueField] or '') then
  for index = 1, #items do
    local decodeOk, record = pcall(cjson.decode, items[index])
    if decodeOk and type(record) == 'table' then
      if record.id ~= targetId and record[uniqueField] == uniqueValue then
        return cjson.encode({ result = 'duplicate_email' })
      end
    end
  end
end

for key, value in pairs(patch) do
  targetRecord[key] = value
end

redis.call('LSET', KEYS[1], targetIndex - 1, cjson.encode(targetRecord))
return cjson.encode({ result = 'ok', record = targetRecord })
`;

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
  return storageError('STORAGE_PARSE', 'Stored CRM data could not be read.');
}

function newId() {
  return crypto.randomUUID();
}

// Employees must never be serialized to any API response with secrets included.
const EMPLOYEE_SECRET_FIELDS = ['passwordHash', 'inviteTokenHash', 'inviteToken', 'inviteExpiresAt', 'invitedAt'];

function sanitizeEmployee(record) {
  if (!record || typeof record !== 'object') return record;
  const clone = { ...record };
  for (const field of EMPLOYEE_SECRET_FIELDS) {
    const hasField = Object.prototype.hasOwnProperty.call(clone, field);
    if (field === 'invitedAt') {
      // Timestamp alone is not secret but signals nothing without a token; keep it.
      continue;
    }
    if (hasField) delete clone[field];
  }
  // Never include a rating history copy that could carry secrets in the future.
  return clone;
}

function assertCollection(collection) {
  if (!COLLECTIONS[collection]) {
    throw new Error(`Unknown CRM collection: ${collection}`);
  }
  return COLLECTIONS[collection];
}

function normalizeRecord(collection, record) {
  const config = assertCollection(collection);
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return record;
  }

  const createdAt = record.createdAt || record.receivedAt || null;
  const version = Number.isInteger(record.version) && record.version > 0 ? record.version : 1;

  const normalized = {
    ...record,
    createdAt,
    updatedAt: record.updatedAt || createdAt || null,
    version,
  };

  if (config.statuses.length) {
    normalized.status = config.statuses.includes(record.status) ? record.status : config.defaultStatus;
  }

  if (['leads', 'quotes', 'jobs'].includes(collection)) {
    normalized.statusHistory = Array.isArray(record.statusHistory)
      ? record.statusHistory.filter((entry) => entry && typeof entry === 'object' && typeof entry.status === 'string')
      : [];
  }

  return normalized;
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
    console.warn(`[crmStore] skipped ${skipped} malformed CRM record(s) in Upstash list`);
  }

  return records;
}

function emptyLocalDb() {
  return { customers: [], leads: [], quotes: [], jobs: [], payments: [], employees: [] };
}

function ensureLocalFile() {
  fs.mkdirSync(path.dirname(CRM_DATA_FILE), { recursive: true });
  if (!fs.existsSync(CRM_DATA_FILE)) {
    fs.writeFileSync(CRM_DATA_FILE, JSON.stringify(emptyLocalDb(), null, 2), 'utf8');
  }
}

function readLocalDbSync() {
  ensureLocalFile();
  const raw = fs.readFileSync(CRM_DATA_FILE, 'utf8');
  if (!raw.trim()) {
    return emptyLocalDb();
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw storageParseError();
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw storageParseError();
  }

  const db = emptyLocalDb();
  for (const key of Object.keys(db)) {
    if (parsed[key] === undefined) {
      db[key] = [];
    } else if (Array.isArray(parsed[key])) {
      db[key] = parsed[key];
    } else {
      throw storageParseError();
    }
  }
  return db;
}

function writeLocalDbSync(db) {
  const tmpPath = `${CRM_DATA_FILE}.tmp-${process.pid}`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(db, null, 2), 'utf8');
    fs.renameSync(tmpPath, CRM_DATA_FILE);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
    }
    throw err;
  }
}

async function readAll(collection) {
  const config = assertCollection(collection);
  if (process.env.VERCEL) {
    const items = await runUpstashCommand(['LRANGE', config.key, '0', '-1']);
    return parseUpstashItems(items);
  }
  return readLocalDbSync()[collection];
}

async function getById(collection, id) {
  const records = await readAll(collection);
  const found = records.find((record) => record && record.id === id);
  return found ? normalizeRecord(collection, found) : null;
}

function createLocal(collection, record, unique) {
  const db = readLocalDbSync();
  const records = db[collection];

  if (unique && unique.value !== '' && unique.value != null) {
    const existing = records.find((item) => item && item[unique.field] === unique.value);
    if (existing) {
      return { record: normalizeRecord(collection, existing), created: false };
    }
  }

  records.push(record);
  writeLocalDbSync(db);
  return { record: normalizeRecord(collection, record), created: true };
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

async function create(collection, record, options = {}) {
  const config = assertCollection(collection);
  const normalized = normalizeRecord(collection, record);
  const unique = options.uniqueField && options.uniqueValue !== '' && options.uniqueValue != null
    ? { field: options.uniqueField, value: String(options.uniqueValue) }
    : null;

  if (!process.env.VERCEL) {
    return createLocal(collection, normalized, unique);
  }

  if (unique) {
    const luaResult = parseLuaResult(
      await runUpstashCommand([
        'EVAL',
        LUA_CREATE_UNIQUE,
        '1',
        config.key,
        unique.field,
        unique.value,
        JSON.stringify(normalized),
      ])
    );
    if (luaResult.result === 'created' || luaResult.result === 'exists') {
      return {
        record: normalizeRecord(collection, luaResult.record || normalized),
        created: luaResult.result === 'created',
      };
    }
    throw storageUpstreamError();
  }

  await runUpstashCommand(['LPUSH', config.key, JSON.stringify(normalized)]);
  return { record: normalized, created: true };
}

function buildPatch(current, candidate) {
  const patch = {};
  const keys = new Set([...Object.keys(current), ...Object.keys(candidate)]);
  keys.delete('id');
  keys.delete('createdAt');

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

function validateCandidate(collection, current, candidate, id) {
  const config = assertCollection(collection);
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    throw new Error('CRM updater returned an invalid record.');
  }
  if (candidate.id !== id) {
    throw new Error('CRM updater returned an invalid record.');
  }
  if (current.createdAt && candidate.createdAt !== current.createdAt) {
    throw new Error('CRM updater returned an invalid record.');
  }
  for (const field of config.immutable) {
    if (Object.prototype.hasOwnProperty.call(current, field) && candidate[field] !== current[field]) {
      throw new Error('CRM updater returned an invalid record.');
    }
  }
}

async function updateVercel(collection, id, updater, options = {}) {
  const config = assertCollection(collection);

  for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt += 1) {
    const records = await readAll(collection);
    const stored = records.find((record) => record && record.id === id);
    if (!stored) {
      return null;
    }

    const current = normalizeRecord(collection, stored);
    const candidate = await updater(current);
    validateCandidate(collection, current, candidate, id);

    const normalizedCandidate = normalizeRecord(collection, candidate);
    normalizedCandidate.version = current.version + 1;
    if (!normalizedCandidate.updatedAt || typeof normalizedCandidate.updatedAt !== 'string') {
      normalizedCandidate.updatedAt = new Date().toISOString();
    }

    const patch = buildPatch(current, normalizedCandidate);
    const luaArgs = [
      'EVAL',
      options.unique ? LUA_UPDATE_UNIQUE_EMAIL : LUA_UPDATE_BY_ID,
      '1',
      config.key,
      id,
      config.statuses.length ? current.status : '',
      String(current.version),
      JSON.stringify(patch),
      JSON.stringify(config.statuses),
      config.defaultStatus || '',
    ];
    if (options.unique) {
      luaArgs.push(options.unique.field, options.unique.value);
    }
    const luaResult = parseLuaResult(
      await runUpstashCommand(luaArgs)
    );

    if (luaResult.result === 'ok') {
      return normalizeRecord(collection, luaResult.record || normalizedCandidate);
    }
    if (luaResult.result === 'duplicate_email') {
      const error = new Error('An employee with this email already exists.');
      error.statusCode = 409;
      throw error;
    }
    if (luaResult.result === 'not_found') {
      return null;
    }
    if (luaResult.result === 'cas_failed') {
      continue;
    }
    throw storageUpstreamError();
  }

  const error = new Error('This record was changed by another request. Please retry.');
  error.statusCode = 409;
  throw error;
}

function updateLocal(collection, id, updater, options = {}) {
  assertCollection(collection);
  const db = readLocalDbSync();
  const records = db[collection];
  const index = records.findIndex((record) => record && record.id === id);
  if (index === -1) {
    return null;
  }

  const current = normalizeRecord(collection, records[index]);
  const candidate = updater(current);
  validateCandidate(collection, current, candidate, id);

  const normalized = normalizeRecord(collection, candidate);
  normalized.version = current.version + 1;
  if (!normalized.updatedAt || typeof normalized.updatedAt !== 'string') {
    normalized.updatedAt = new Date().toISOString();
  }

  if (options.unique && normalized[options.unique.field] !== undefined) {
    const uniqueField = options.unique.field;
    const uniqueValue = String(normalized[uniqueField]);
    const currentValue = String(current[uniqueField] || '');
    if (uniqueValue !== currentValue && uniqueValue !== '') {
      const duplicate = records.find((record) => record
        && record.id !== id
        && String(record[uniqueField] || record.email || '').toLowerCase() === uniqueValue.toLowerCase());
      if (duplicate) {
        const error = new Error('An employee with this email already exists.');
        error.statusCode = 409;
        throw error;
      }
    }
  }

  records[index] = normalized;
  writeLocalDbSync(db);
  return normalizeRecord(collection, normalized);
}

async function update(collection, id, updater, options = {}) {
  assertCollection(collection);
  if (typeof updater !== 'function') {
    throw new Error('update requires an updater function.');
  }
  if (process.env.VERCEL) {
    return updateVercel(collection, id, updater, options);
  }
  return updateLocal(collection, id, updater, options);
}

module.exports = {
  COLLECTIONS,
  CRM_DATA_FILE,
  create,
  getById,
  newId,
  normalizeRecord,
  readAll,
  sanitizeEmployee,
  update,
};
