const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CRM_DATA_FILE = process.env.CRM_DATA_FILE
  ? path.resolve(process.env.CRM_DATA_FILE)
  : path.join(__dirname, '..', 'data', 'crm.json');
const UPSTASH_TIMEOUT_MS = 5000;
const MAX_UPDATE_ATTEMPTS = 5;
const DEFAULT_GENERATION_LOCK_TTL_MS = 30000;
const GENERATION_LOCK_FIELD = 'generationLock';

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
  contracts: {
    key: 'cleaning-company:contracts',
    statuses: ['draft', 'active', 'paused', 'completed', 'cancelled'],
    defaultStatus: 'draft',
    immutable: [],
  },
  assignments: {
    key: 'cleaning-company:assignments',
    statuses: ['pending', 'accepted', 'rejected', 'completed', 'cancelled'],
    defaultStatus: 'pending',
    immutable: ['jobId', 'employeeId', 'assignedAt'],
  },
  notifications: {
    key: 'cleaning-company:notifications',
    // Delivery statuses support retries without promising exactly-once delivery:
    // pending -> sent | failed | uncertain. Notification failures never fail
    // assignment creation, and unique event keys prevent duplicate messages.
    statuses: ['pending', 'sent', 'failed', 'uncertain'],
    defaultStatus: 'pending',
    immutable: ['eventId'],
  },
  // Written only by recordEraser: what was deleted and when, never who.
  deletions: {
    key: 'cleaning-company:deletions',
    statuses: [],
    defaultStatus: '',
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

const LUA_REDEEM_INVITE = `
local items = redis.call('LRANGE', KEYS[1], 0, -1)
local expectedTokenHash = ARGV[1]
local passwordHash = ARGV[2]
local now = tonumber(ARGV[3])
local updatedAt = ARGV[4]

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
    if record.inviteTokenHash == expectedTokenHash then
      local purpose = record.invitePurpose or 'onboarding'

      if purpose == 'password_reset' then
        -- Reset requires an existing password to replace.
        if not record.passwordHash then
          return cjson.encode({ result = 'no_password', record = record })
        end
      else
        -- Onboarding must not overwrite an existing password.
        if record.passwordHash then
          return cjson.encode({ result = 'has_password', record = record })
        end
      end

      if record.status ~= 'active' then
        return cjson.encode({ result = 'not_active', record = record })
      end

      local expiry = tonumber(record.inviteExpiresAt)
      if not record.inviteExpiresAt or expiry == nil or expiry <= now then
        return cjson.encode({ result = 'expired', record = record })
      end

      record.passwordHash = passwordHash
      record.inviteTokenHash = nil
      record.inviteExpiresAt = nil
      record.invitePurpose = nil
      local authVersion = tonumber(record.authVersion)
      if authVersion == nil or authVersion < 0 then authVersion = 0 end
      record.authVersion = authVersion + 1
      record.version = normalizeVersion(record.version) + 1
      record.updatedAt = updatedAt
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

const LUA_CREATE_UNIQUE_JOB = `
local jobs = redis.call('LRANGE', KEYS[1], 0, -1)
local contracts = redis.call('LRANGE', KEYS[2], 0, -1)
local jobId = ARGV[1]
local recordJson = ARGV[2]
local expectedContractId = ARGV[3]
local expectedStatus = ARGV[4]
local expectedVersion = tonumber(ARGV[5])
local expectedOwnerToken = ARGV[6]

-- Authoritative server time for lock expiry check
local time = redis.call('TIME')
local currentTime = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

-- Find and validate the contract record
local contractRecord = nil
for index = 1, #contracts do
  local decodeOk, record = pcall(cjson.decode, contracts[index])
  if decodeOk and type(record) == 'table' then
    if record.id == expectedContractId then
      contractRecord = record
      break
    end
  end
end

if not contractRecord then
  return cjson.encode({ result = 'not_found' })
end

if contractRecord.status ~= expectedStatus then
  return cjson.encode({ result = 'cas_failed', record = contractRecord })
end

if contractRecord.version ~= expectedVersion then
  return cjson.encode({ result = 'cas_failed', record = contractRecord })
end

local lock = contractRecord.generationLock
if not lock or type(lock) ~= 'table' then
  return cjson.encode({ result = 'cas_failed', record = contractRecord })
end

if lock.ownerToken ~= expectedOwnerToken then
  return cjson.encode({ result = 'cas_failed', record = contractRecord })
end

if lock.acquiredAt + lock.ttlMs <= currentTime then
  return cjson.encode({ result = 'expired' })
end

-- Check deterministic job ID uniqueness
for index = 1, #jobs do
  local decodeOk, record = pcall(cjson.decode, jobs[index])
  if decodeOk and type(record) == 'table' then
    if record.id == jobId then
      return cjson.encode({ result = 'exists', record = record })
    end
  end
end

redis.call('LPUSH', KEYS[1], recordJson)
local created = cjson.decode(recordJson)
return cjson.encode({ result = 'created', record = created })
`;

const LUA_CLAIM_GENERATION_LOCK = `
local contracts = redis.call('LRANGE', KEYS[1], 0, -1)
local contractId = ARGV[1]
local allowedStatuses = cjson.decode(ARGV[2])
local ttlMs = tonumber(ARGV[3])
local ownerToken = ARGV[4]
local expectedVersion = tonumber(ARGV[5])
local updatedAt = ARGV[6]

-- Authoritative Redis time for lock expiry decisions.
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local contractRecord = nil
local contractIndex = nil
for index = 1, #contracts do
  local decodeOk, record = pcall(cjson.decode, contracts[index])
  if decodeOk and type(record) == 'table' and record.id == contractId then
    contractRecord = record
    contractIndex = index
    break
  end
end

if not contractRecord then
  return cjson.encode({ result = 'not_found' })
end

if tonumber(contractRecord.version) ~= expectedVersion then
  return cjson.encode({ result = 'cas_failed', record = contractRecord })
end

local statusOk = false
for index = 1, #allowedStatuses do
  if contractRecord.status == allowedStatuses[index] then
    statusOk = true
    break
  end
end
if not statusOk then
  return cjson.encode({ result = 'invalid_status', record = contractRecord })
end

local lock = contractRecord.generationLock
if lock and type(lock) == 'table' and lock.ownerToken and lock.acquiredAt and lock.ttlMs then
  if now < (tonumber(lock.acquiredAt) + tonumber(lock.ttlMs)) then
    return cjson.encode({ result = 'locked', record = contractRecord })
  end
end

local fence = tonumber(contractRecord.version) + 1
contractRecord.version = fence
contractRecord.updatedAt = updatedAt
contractRecord.generationLock = {
  ownerToken = ownerToken,
  fence = fence,
  acquiredAt = now,
  ttlMs = ttlMs,
}
redis.call('LSET', KEYS[1], contractIndex - 1, cjson.encode(contractRecord))
return cjson.encode({ result = 'ok', record = contractRecord })
`;

const LUA_RELEASE_GENERATION_LOCK = `
local contracts = redis.call('LRANGE', KEYS[1], 0, -1)
local contractId = ARGV[1]
local expectedVersion = tonumber(ARGV[2])
local ownerToken = ARGV[3]
local fence = tonumber(ARGV[4])
local updatedAt = ARGV[5]

local contractRecord = nil
local contractIndex = nil
for index = 1, #contracts do
  local decodeOk, record = pcall(cjson.decode, contracts[index])
  if decodeOk and type(record) == 'table' and record.id == contractId then
    contractRecord = record
    contractIndex = index
    break
  end
end

if not contractRecord then
  return cjson.encode({ result = 'not_found' })
end

if tonumber(contractRecord.version) ~= expectedVersion then
  return cjson.encode({ result = 'cas_failed', record = contractRecord })
end

local lock = contractRecord.generationLock
if not lock or type(lock) ~= 'table'
  or lock.ownerToken ~= ownerToken
  or tonumber(lock.fence) ~= fence then
  return cjson.encode({ result = 'ownership_mismatch', record = contractRecord })
end

contractRecord.generationLock = nil
contractRecord.version = expectedVersion + 1
contractRecord.updatedAt = updatedAt
redis.call('LSET', KEYS[1], contractIndex - 1, cjson.encode(contractRecord))
return cjson.encode({ result = 'ok', record = contractRecord })
`;

const LUA_UPDATE_CONTRACT_LEASE = `
local contracts = redis.call('LRANGE', KEYS[1], 0, -1)
local contractId = ARGV[1]
local expectedVersion = tonumber(ARGV[2])
local ownerToken = ARGV[3]
local fence = tonumber(ARGV[4])
local updatedAt = ARGV[5]
local patch = cjson.decode(ARGV[6])

local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local contractRecord = nil
local contractIndex = nil
for index = 1, #contracts do
  local decodeOk, record = pcall(cjson.decode, contracts[index])
  if decodeOk and type(record) == 'table' and record.id == contractId then
    contractRecord = record
    contractIndex = index
    break
  end
end

if not contractRecord then
  return cjson.encode({ result = 'not_found' })
end

if tonumber(contractRecord.version) ~= expectedVersion then
  return cjson.encode({ result = 'version_conflict', record = contractRecord })
end

local lock = contractRecord.generationLock
if not lock or type(lock) ~= 'table'
  or lock.ownerToken ~= ownerToken
  or tonumber(lock.fence) ~= fence then
  return cjson.encode({ result = 'ownership_mismatch', record = contractRecord })
end

local lockAcquiredAt = tonumber(lock.acquiredAt)
local lockTtlMs = tonumber(lock.ttlMs)
if lockAcquiredAt == nil or lockTtlMs == nil or lockTtlMs <= 0
  or lockAcquiredAt ~= lockAcquiredAt or lockTtlMs ~= lockTtlMs then
  return cjson.encode({ result = 'invalid_lock', record = contractRecord })
end

if now >= (lockAcquiredAt + lockTtlMs) then
  return cjson.encode({ result = 'expired', record = contractRecord })
end

local allowedFields = { lastGeneratedThrough = true, updatedAt = true }
for key in pairs(patch) do
  if not allowedFields[key] then
    return cjson.encode({ result = 'invalid_field', record = contractRecord })
  end
end

contractRecord.version = expectedVersion + 1
contractRecord.updatedAt = updatedAt
if patch.lastGeneratedThrough ~= nil then
  contractRecord.lastGeneratedThrough = patch.lastGeneratedThrough
end
redis.call('LSET', KEYS[1], contractIndex - 1, cjson.encode(contractRecord))
return cjson.encode({ result = 'ok', record = contractRecord })
`;

const LUA_CREATE_CONTRACT_JOB = `
local jobs = redis.call('LRANGE', KEYS[1], 0, -1)
local contracts = redis.call('LRANGE', KEYS[2], 0, -1)
local jobId = ARGV[1]
local recordJson = ARGV[2]
local contractId = ARGV[3]
local ownerToken = ARGV[4]
local fence = tonumber(ARGV[5])
local expectedVersion = tonumber(ARGV[6])
local allowedStatuses = cjson.decode(ARGV[7])

local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local function is_valid_ymd(year, month, day)
  if year < 1970 or year > 2999 or month < 1 or month > 12 or day < 1 then
    return false
  end
  local daysInMonth = { 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31 }
  if month == 2 and year % 4 == 0 and (year % 100 ~= 0 or year % 400 == 0) then
    daysInMonth[2] = 29
  end
  return day <= daysInMonth[month]
end

local function is_deterministic_contract_job_id(id, idContractId)
  local prefix = 'contract_' .. idContractId .. '_'
  if type(id) ~= 'string' or id:sub(1, #prefix) ~= prefix then
    return false
  end
  local suffix = id:sub(#prefix + 1)
  if #suffix ~= 8 then
    return false
  end
  local year = tonumber(suffix:sub(1, 4))
  local month = tonumber(suffix:sub(5, 6))
  local day = tonumber(suffix:sub(7, 8))
  if year == nil or month == nil or day == nil then
    return false
  end
  return is_valid_ymd(year, month, day)
end

local contractRecord = nil
for index = 1, #contracts do
  local decodeOk, record = pcall(cjson.decode, contracts[index])
  if decodeOk and type(record) == 'table' and record.id == contractId then
    contractRecord = record
    break
  end
end

if not contractRecord then
  return cjson.encode({ result = 'not_found' })
end

local lock = contractRecord.generationLock
if not lock or type(lock) ~= 'table'
  or lock.ownerToken ~= ownerToken
  or tonumber(lock.fence) ~= fence then
  return cjson.encode({ result = 'ownership_mismatch', record = contractRecord })
end

local lockAcquiredAt = tonumber(lock.acquiredAt)
local lockTtlMs = tonumber(lock.ttlMs)
if lockAcquiredAt == nil or lockTtlMs == nil or lockTtlMs <= 0
  or lockAcquiredAt ~= lockAcquiredAt or lockTtlMs ~= lockTtlMs then
  return cjson.encode({ result = 'invalid_lock', record = contractRecord })
end

if now >= (lockAcquiredAt + lockTtlMs) then
  return cjson.encode({ result = 'expired', record = contractRecord })
end

if tonumber(contractRecord.version) ~= expectedVersion then
  return cjson.encode({ result = 'version_conflict', record = contractRecord })
end

local statusOk = false
for index = 1, #allowedStatuses do
  if contractRecord.status == allowedStatuses[index] then
    statusOk = true
    break
  end
end
if not statusOk then
  return cjson.encode({ result = 'invalid_status', record = contractRecord })
end

local existing = nil
for index = 1, #jobs do
  local decodeOk, record = pcall(cjson.decode, jobs[index])
  if decodeOk and type(record) == 'table' and record.id == jobId then
    existing = record
    break
  end
end

if existing then
  if existing.originContractId ~= contractId then
    return cjson.encode({
      result = 'contract_mismatch',
      contract = contractRecord,
      record = existing,
    })
  end
  return cjson.encode({ result = 'exists', record = existing })
end

local suppliedOk, supplied = pcall(cjson.decode, recordJson)
local suppliedOrigin = suppliedOk and type(supplied) == 'table' and supplied.originContractId or nil
if suppliedOrigin ~= contractId then
  return cjson.encode({ result = 'origin_mismatch', contract = contractRecord })
end

if not is_deterministic_contract_job_id(jobId, contractId) then
  return cjson.encode({ result = 'invalid_id', contract = contractRecord })
end

redis.call('LPUSH', KEYS[1], recordJson)
local created = cjson.decode(recordJson)
return cjson.encode({ result = 'created', record = created })
`;

/*
 * Lua JSON cannot distinguish an empty object {} from an empty array [] (both
 * decode to an empty table), so the array check treats empty tables as arrays;
 * malformed statusHistory fixtures use non-empty objects/strings. A missing
 * statusHistory initializes, and the job version is validated before arithmetic.
 */
const LUA_CANCEL_CONTRACT_JOB = `
local jobs = redis.call('LRANGE', KEYS[1], 0, -1)
local contracts = redis.call('LRANGE', KEYS[2], 0, -1)
local jobId = ARGV[1]
local contractId = ARGV[2]
local ownerToken = ARGV[3]
local fence = tonumber(ARGV[4])
local cancelledAt = ARGV[5]
local updatedAt = ARGV[6]

local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)

local function is_json_array(value)
  if value == nil then return true end
  if type(value) ~= 'table' then return false end
  local count = 0
  for key in pairs(value) do
    if type(key) ~= 'number' or key < 1 or key ~= math.floor(key) then
      return false
    end
    count = count + 1
  end
  for index = 1, count do
    if value[index] == nil then return false end
  end
  return true
end

local contractRecord = nil
for index = 1, #contracts do
  local decodeOk, record = pcall(cjson.decode, contracts[index])
  if decodeOk and type(record) == 'table' and record.id == contractId then
    contractRecord = record
    break
  end
end

local jobRecord = nil
local jobIndex = nil
for index = 1, #jobs do
  local decodeOk, record = pcall(cjson.decode, jobs[index])
  if decodeOk and type(record) == 'table' and record.id == jobId then
    jobRecord = record
    jobIndex = index
    break
  end
end

if not jobRecord or not contractRecord or jobRecord.originContractId ~= contractId then
  return cjson.encode({ result = 'not_found' })
end

local lock = contractRecord.generationLock
if not lock or type(lock) ~= 'table'
  or lock.ownerToken ~= ownerToken
  or tonumber(lock.fence) ~= fence then
  return cjson.encode({ result = 'ownership_mismatch', record = contractRecord })
end

local lockAcquiredAt = tonumber(lock.acquiredAt)
local lockTtlMs = tonumber(lock.ttlMs)
if lockAcquiredAt == nil or lockTtlMs == nil or lockTtlMs <= 0
  or lockAcquiredAt ~= lockAcquiredAt or lockTtlMs ~= lockTtlMs then
  return cjson.encode({ result = 'invalid_lock', record = contractRecord })
end

if now >= (lockAcquiredAt + lockTtlMs) then
  return cjson.encode({ result = 'expired', record = contractRecord })
end

local version = tonumber(jobRecord.version)
if version == nil or version ~= version or version == math.huge or version == -math.huge or version < 1 then
  return cjson.encode({ result = 'invalid_job', record = jobRecord })
end

local statusHistory = jobRecord.statusHistory
if statusHistory ~= nil and not is_json_array(statusHistory) then
  return cjson.encode({ result = 'invalid_status_history', record = jobRecord })
end

if jobRecord.status == 'cancelled' then
  return cjson.encode({ result = 'already_cancelled', record = jobRecord })
end

local protected = false
if jobRecord.status == 'completed'
  or jobRecord.status == 'in_progress'
  or jobRecord.status == 'confirmed'
  or jobRecord.status == 'no_show' then
  protected = true
end

local assignedTo = jobRecord.assignedTo
if not protected and assignedTo ~= nil and assignedTo ~= false and assignedTo ~= 0 and assignedTo ~= '' then
  if string.match(tostring(assignedTo), '%S') ~= nil then
    protected = true
  end
end

if protected then
  return cjson.encode({ result = 'protected', record = jobRecord })
end

jobRecord.status = 'cancelled'
jobRecord.cancelledAt = cancelledAt
jobRecord.updatedAt = updatedAt
jobRecord.version = version + 1
jobRecord.statusHistory = statusHistory or {}
table.insert(jobRecord.statusHistory, { status = 'cancelled', at = cancelledAt })
redis.call('LSET', KEYS[1], jobIndex - 1, cjson.encode(jobRecord))
return cjson.encode({ result = 'ok', record = jobRecord })
`;

const LUA_CREATE_ASSIGNMENTS = `
local assignments = redis.call('LRANGE', KEYS[1], 0, -1)
local jobs = redis.call('LRANGE', KEYS[2], 0, -1)
local recordsJson = ARGV[1]
local now = ARGV[2]

local supplied = cjson.decode(recordsJson)

-- Validate all records and check for duplicate active assignments
for _, record in ipairs(supplied) do
  if not record.jobId or not record.employeeId then
    return cjson.encode({ result = 'invalid_field' })
  end

  for index = 1, #assignments do
    local decodeOk, existing = pcall(cjson.decode, assignments[index])
    if decodeOk and type(existing) == 'table' then
      if existing.jobId == record.jobId and existing.employeeId == record.employeeId
         and (existing.status == 'pending' or existing.status == 'accepted') then
        return cjson.encode({ result = 'duplicate_active', record = existing })
      end
    end
  end
end

-- Insert all assignments
for _, record in ipairs(supplied) do
  redis.call('LPUSH', KEYS[1], cjson.encode(record))
end

-- Recalculate assignedTo for each affected job
local affectedJobs = {}
for _, record in ipairs(supplied) do
  affectedJobs[record.jobId] = true
end

for jobId in pairs(affectedJobs) do
  local accepted = {}

  for index = 1, #assignments do
    local decodeOk, existing = pcall(cjson.decode, assignments[index])
    if decodeOk and type(existing) == 'table' and existing.jobId == jobId and existing.status == 'accepted' then
      table.insert(accepted, existing)
    end
  end

  for _, record in ipairs(supplied) do
    if record.jobId == jobId and record.status == 'accepted' then
      table.insert(accepted, record)
    end
  end

  table.sort(accepted, function(a, b)
    local atA = a.assignedAt or ''
    local atB = b.assignedAt or ''
    if atA < atB then return true end
    if atA > atB then return false end
    return (a.id or '') < (b.id or '')
  end)

  local assignedTo = #accepted > 0 and accepted[1].employeeId or ''

  for index = 1, #jobs do
    local decodeOk, job = pcall(cjson.decode, jobs[index])
    if decodeOk and type(job) == 'table' and job.id == jobId then
      if job.assignedTo ~= assignedTo then
        job.assignedTo = assignedTo
        job.version = (tonumber(job.version) or 1) + 1
        job.updatedAt = now
        redis.call('LSET', KEYS[2], index - 1, cjson.encode(job))
      end
      break
    end
  end
end

return cjson.encode({ result = 'ok', created = supplied })
`;

const LUA_UPDATE_ASSIGNMENT_STATUS = `
local assignments = redis.call('LRANGE', KEYS[1], 0, -1)
local jobs = redis.call('LRANGE', KEYS[2], 0, -1)
local targetId = ARGV[1]
local newStatus = ARGV[2]
local respondedAt = ARGV[3]
local responseNote = ARGV[4]
local updatedAt = ARGV[5]

local targetRecord = nil
local targetIndex = nil

for index = 1, #assignments do
  local decodeOk, record = pcall(cjson.decode, assignments[index])
  if decodeOk and type(record) == 'table' then
    if record.id == targetId then
      targetRecord = record
      targetIndex = index
      break
    end
  end
end

if not targetRecord then
  return cjson.encode({ result = 'not_found' })
end

if newStatus == 'accepted' or newStatus == 'rejected' then
  if targetRecord.status ~= 'pending' then
    return cjson.encode({ result = 'invalid_status', record = targetRecord })
  end
elseif newStatus == 'cancelled' then
  if targetRecord.status ~= 'pending' and targetRecord.status ~= 'accepted' then
    return cjson.encode({ result = 'invalid_status', record = targetRecord })
  end
else
  return cjson.encode({ result = 'invalid_field' })
end

targetRecord.status = newStatus
targetRecord.updatedAt = updatedAt
if respondedAt and respondedAt ~= '' then
  targetRecord.respondedAt = respondedAt
end
if responseNote ~= nil then
  targetRecord.responseNote = responseNote
end
targetRecord.version = (tonumber(targetRecord.version) or 1) + 1
redis.call('LSET', KEYS[1], targetIndex - 1, cjson.encode(targetRecord))

local jobId = targetRecord.jobId
local accepted = {}

for index = 1, #assignments do
  local decodeOk, existing = pcall(cjson.decode, assignments[index])
  if decodeOk and type(existing) == 'table' and existing.jobId == jobId and existing.status == 'accepted' then
    if existing.id == targetId and targetRecord.status ~= 'accepted' then
      -- target was accepted before, no longer accepted
    else
      table.insert(accepted, existing)
    end
  end
end

if targetRecord.status == 'accepted' then
  table.insert(accepted, targetRecord)
end

table.sort(accepted, function(a, b)
  local atA = a.assignedAt or ''
  local atB = b.assignedAt or ''
  if atA < atB then return true end
  if atA > atB then return false end
  return (a.id or '') < (b.id or '')
end)

local assignedTo = #accepted > 0 and accepted[1].employeeId or ''

for index = 1, #jobs do
  local decodeOk, job = pcall(cjson.decode, jobs[index])
  if decodeOk and type(job) == 'table' and job.id == jobId then
    if job.assignedTo ~= assignedTo then
      job.assignedTo = assignedTo
      job.version = (tonumber(job.version) or 1) + 1
      job.updatedAt = updatedAt
      redis.call('LSET', KEYS[2], index - 1, cjson.encode(job))
    end
    break
  end
end

return cjson.encode({ result = 'ok', record = targetRecord })
`;

const LUA_COMPLETE_ASSIGNMENT = `
local assignments = redis.call('LRANGE', KEYS[1], 0, -1)
local jobs = redis.call('LRANGE', KEYS[2], 0, -1)
local targetId = ARGV[1]
local completedAt = ARGV[2]
local actualDurationMinutes = tonumber(ARGV[3])
local completionNote = ARGV[4]
local updatedAt = ARGV[5]

local targetRecord = nil
local targetIndex = nil

for index = 1, #assignments do
  local decodeOk, record = pcall(cjson.decode, assignments[index])
  if decodeOk and type(record) == 'table' then
    if record.id == targetId then
      targetRecord = record
      targetIndex = index
      break
    end
  end
end

if not targetRecord then
  return cjson.encode({ result = 'not_found' })
end

if targetRecord.status ~= 'accepted' then
  return cjson.encode({ result = 'invalid_status', record = targetRecord })
end

targetRecord.status = 'completed'
targetRecord.completedAt = completedAt
targetRecord.actualDurationMinutes = actualDurationMinutes
targetRecord.completionNote = completionNote
targetRecord.updatedAt = updatedAt
targetRecord.version = (tonumber(targetRecord.version) or 1) + 1
redis.call('LSET', KEYS[1], targetIndex - 1, cjson.encode(targetRecord))

local jobId = targetRecord.jobId

-- Count assignments by status for job completion rules.
-- The target assignment was already marked completed above, so count it as
-- completed (not accepted) exactly once.
local pendingCount = 0
local acceptedCount = 0
local completedCount = 0
for index = 1, #assignments do
  local decodeOk, existing = pcall(cjson.decode, assignments[index])
  if decodeOk and type(existing) == 'table' and existing.jobId == jobId then
    if existing.id == targetId then
      completedCount = completedCount + 1
    elseif existing.status == 'pending' then
      pendingCount = pendingCount + 1
    elseif existing.status == 'accepted' then
      acceptedCount = acceptedCount + 1
    elseif existing.status == 'completed' then
      completedCount = completedCount + 1
    end
  end
end

-- Recalculate assignedTo (earliest accepted, or empty string if none)
local acceptedList = {}
for index = 1, #assignments do
  local decodeOk, existing = pcall(cjson.decode, assignments[index])
  if decodeOk and type(existing) == 'table' and existing.jobId == jobId then
    if existing.status == 'accepted' then
      if existing.id ~= targetId then
        table.insert(acceptedList, existing)
      end
    end
  end
end

table.sort(acceptedList, function(a, b)
  local atA = a.assignedAt or ''
  local atB = b.assignedAt or ''
  if atA < atB then return true end
  if atA > atB then return false end
  return (a.id or '') < (b.id or '')
end)

local assignedTo = #acceptedList > 0 and acceptedList[1].employeeId or ''

-- Update the job atomically
local jobResult = nil
for index = 1, #jobs do
  local decodeOk, job = pcall(cjson.decode, jobs[index])
  if decodeOk and type(job) == 'table' and job.id == jobId then
    local jobChanged = false
    if job.status ~= 'completed' and job.status ~= 'cancelled' and job.status ~= 'no_show' and job.status ~= 'in_progress' and job.status ~= 'confirmed' then
      if completedCount > 0 and pendingCount == 0 and acceptedCount == 0 then
        job.status = 'completed'
        job.completedAt = updatedAt
        job.updatedAt = updatedAt
        job.version = (tonumber(job.version) or 1) + 1
        jobChanged = true
      end
      if job.assignedTo ~= assignedTo then
        job.assignedTo = assignedTo
        job.updatedAt = updatedAt
        job.version = (tonumber(job.version) or 1) + 1
        jobChanged = true
      end
      if jobChanged then
        redis.call('LSET', KEYS[2], index - 1, cjson.encode(job))
      end
    end
    jobResult = job
    break
  end
end

return cjson.encode({ result = 'ok', record = targetRecord, job = jobResult })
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

function isGenerationLockExpired(lock) {
  if (!lock || typeof lock !== 'object') return true;
  if (!lock.acquiredAt || !lock.ttlMs) return true;
  return Date.now() >= lock.acquiredAt + lock.ttlMs;
}

function toFiniteNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function getLockWindow(lock) {
  if (!lock || typeof lock !== 'object') return null;
  const acquiredAt = toFiniteNumber(lock.acquiredAt);
  const ttlMs = toFiniteNumber(lock.ttlMs);
  if (acquiredAt === null || ttlMs === null || ttlMs <= 0) return null;
  return { acquiredAt, ttlMs };
}

function isLeapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function isValidDeterministicContractJobId(contractId, jobId) {
  if (typeof jobId !== 'string') return false;
  const prefix = `contract_${contractId}_`;
  if (!jobId.startsWith(prefix)) return false;
  const suffix = jobId.slice(prefix.length);
  if (!/^\d{8}$/.test(suffix)) return false;

  const year = Number(suffix.slice(0, 4));
  const month = Number(suffix.slice(4, 6));
  const day = Number(suffix.slice(6, 8));
  if (year < 1970 || year > 2999 || month < 1 || month > 12 || day < 1) return false;

  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

/*
 * Local lease helpers run synchronously inside one process: the read-check-write
 * sequence is atomic only for that process. The JSON file has no cross-process
 * CAS or lock, so multi-process deployments must use the Upstash Lua path (or an
 * external lock). The helpers mirror the Lua scripts' reasons and ordering.
 */
function updateContractLeaseLocal(contractId, patch, { ownerToken, fence, expectedVersion, updatedAt }) {
  if (typeof contractId !== 'string' || contractId === ''
    || !patch || typeof patch !== 'object' || Array.isArray(patch)
    || typeof ownerToken !== 'string' || ownerToken === '') {
    return { ok: false, reason: 'invalid_field' };
  }

  const lockFence = toFiniteNumber(fence);
  const expected = toFiniteNumber(expectedVersion);
  if (lockFence === null || expected === null) {
    return { ok: false, reason: 'invalid_field' };
  }

  const db = readLocalDbSync();
  const contracts = db.contracts || [];
  const index = contracts.findIndex((record) => record && record.id === contractId);
  if (index === -1) {
    return { ok: false, reason: 'not_found' };
  }

  const current = normalizeRecordRaw('contracts', contracts[index]);
  if (Number(current.version) !== expected) {
    return { ok: false, reason: 'version_conflict', contract: sanitizeContract(current) };
  }

  const lock = current[GENERATION_LOCK_FIELD];
  if (!lock || lock.ownerToken !== ownerToken || Number(lock.fence) !== lockFence) {
    return { ok: false, reason: 'ownership_mismatch', contract: sanitizeContract(current) };
  }

  const lockWindow = getLockWindow(lock);
  if (!lockWindow) {
    return { ok: false, reason: 'invalid_lock', contract: sanitizeContract(current) };
  }
  if (Date.now() >= lockWindow.acquiredAt + lockWindow.ttlMs) {
    return { ok: false, reason: 'expired', contract: sanitizeContract(current) };
  }

  const allowedFields = new Set(['lastGeneratedThrough', 'updatedAt']);
  for (const key of Object.keys(patch)) {
    if (!allowedFields.has(key)) {
      return { ok: false, reason: 'invalid_field', contract: sanitizeContract(current) };
    }
  }

  const next = { ...current };
  if (Object.prototype.hasOwnProperty.call(patch, 'lastGeneratedThrough')) {
    next.lastGeneratedThrough = patch.lastGeneratedThrough;
  }
  next.version = expected + 1;
  next.updatedAt = updatedAt || new Date().toISOString();
  contracts[index] = next;
  writeLocalDbSync(db);
  return { ok: true, contract: sanitizeContract(next) };
}

function createContractJobLeaseLocal(jobRecord, {
  contractId,
  ownerToken,
  fence,
  expectedVersion,
  allowedStatuses,
}) {
  if (typeof contractId !== 'string' || contractId === ''
    || typeof ownerToken !== 'string' || ownerToken === '') {
    return { ok: false, reason: 'invalid_field' };
  }

  const lockFence = toFiniteNumber(fence);
  const expected = toFiniteNumber(expectedVersion);
  if (lockFence === null || expected === null) {
    return { ok: false, reason: 'invalid_field' };
  }
  if (!jobRecord || typeof jobRecord !== 'object' || Array.isArray(jobRecord)
    || typeof jobRecord.id !== 'string' || jobRecord.id === '') {
    return { ok: false, reason: 'invalid_field' };
  }

  const statusList = Array.isArray(allowedStatuses) && allowedStatuses.length > 0
    ? allowedStatuses.map((status) => String(status))
    : ['active'];

  const db = readLocalDbSync();
  const contracts = db.contracts || [];
  const contract = contracts.find((record) => record && record.id === contractId);
  if (!contract) {
    return { ok: false, reason: 'not_found' };
  }

  const normalizedContract = normalizeRecordRaw('contracts', contract);
  const lock = normalizedContract[GENERATION_LOCK_FIELD];
  if (!lock || lock.ownerToken !== ownerToken || Number(lock.fence) !== lockFence) {
    return { ok: false, reason: 'ownership_mismatch', contract: sanitizeContract(normalizedContract) };
  }

  const lockWindow = getLockWindow(lock);
  if (!lockWindow) {
    return { ok: false, reason: 'invalid_lock', contract: sanitizeContract(normalizedContract) };
  }
  if (Date.now() >= lockWindow.acquiredAt + lockWindow.ttlMs) {
    return { ok: false, reason: 'expired', contract: sanitizeContract(normalizedContract) };
  }
  if (Number(normalizedContract.version) !== expected) {
    return { ok: false, reason: 'version_conflict', contract: sanitizeContract(normalizedContract) };
  }
  if (!statusList.includes(normalizedContract.status)) {
    return { ok: false, reason: 'invalid_status', contract: sanitizeContract(normalizedContract) };
  }

  const jobs = db.jobs || [];
  const existing = jobs.find((item) => item && item.id === jobRecord.id);
  if (existing) {
    if (existing.originContractId !== contractId) {
      return {
        ok: false,
        reason: 'contract_mismatch',
        contract: sanitizeContract(normalizedContract),
        record: normalizeRecord('jobs', existing),
      };
    }
    return { ok: true, created: false, record: normalizeRecord('jobs', existing) };
  }

  if (jobRecord.originContractId !== contractId) {
    return { ok: false, reason: 'origin_mismatch', contract: sanitizeContract(normalizedContract) };
  }
  if (!isValidDeterministicContractJobId(contractId, jobRecord.id)) {
    return { ok: false, reason: 'invalid_id', contract: sanitizeContract(normalizedContract) };
  }

  const normalized = normalizeRecord('jobs', jobRecord);
  jobs.push(normalized);
  writeLocalDbSync(db);
  return { ok: true, created: true, record: normalizeRecord('jobs', normalized) };
}

function cancelContractJobLeaseLocal(jobId, { contractId, ownerToken, fence, now, assignments }) {
  if (typeof jobId !== 'string' || jobId === ''
    || typeof contractId !== 'string' || contractId === ''
    || typeof ownerToken !== 'string' || ownerToken === '') {
    return { ok: false, reason: 'invalid_field' };
  }

  const lockFence = toFiniteNumber(fence);
  if (lockFence === null) {
    return { ok: false, reason: 'invalid_field' };
  }

  const db = readLocalDbSync();
  const contracts = db.contracts || [];
  const contract = contracts.find((record) => record && record.id === contractId);
  if (!contract) {
    return { ok: false, reason: 'not_found' };
  }

  const normalizedContract = normalizeRecordRaw('contracts', contract);
  const lock = normalizedContract[GENERATION_LOCK_FIELD];
  if (!lock || lock.ownerToken !== ownerToken || Number(lock.fence) !== lockFence) {
    return { ok: false, reason: 'ownership_mismatch', contract: sanitizeContract(normalizedContract) };
  }

  const lockWindow = getLockWindow(lock);
  if (!lockWindow) {
    return { ok: false, reason: 'invalid_lock', contract: sanitizeContract(normalizedContract) };
  }
  if (Date.now() >= lockWindow.acquiredAt + lockWindow.ttlMs) {
    return { ok: false, reason: 'expired', contract: sanitizeContract(normalizedContract) };
  }

  const jobs = db.jobs || [];
  const index = jobs.findIndex((item) => item && item.id === jobId);
  if (index === -1 || jobs[index].originContractId !== contractId) {
    return { ok: false, reason: 'not_found' };
  }

  const job = jobs[index];
  const version = toFiniteNumber(job.version);
  if (version === null || version < 1) {
    return { ok: false, reason: 'invalid_job', record: normalizeRecord('jobs', job) };
  }

  if (job.statusHistory !== undefined && job.statusHistory !== null
    && !Array.isArray(job.statusHistory)) {
    return { ok: false, reason: 'invalid_status_history', record: normalizeRecord('jobs', job) };
  }

  if (job.status === 'cancelled') {
    return { ok: true, cancelled: false, reason: 'already_cancelled', record: normalizeRecord('jobs', job) };
  }

  const protectedStatuses = new Set(['completed', 'in_progress', 'confirmed', 'no_show']);
  // Derive assignedTo from authoritative assignment data when supplied, so a
  // stale stored `jobs.assignedTo` cannot incorrectly protect a job. Falls back
  // to the stored value only when no assignment data is provided (direct
  // storage-API callers that do not load assignments).
  const assignedTo = Array.isArray(assignments)
    ? deriveAssignedToFromAssignments(assignments, job.id)
    : job.assignedTo || '';
  const hasAssignedTo = assignedTo !== undefined && assignedTo !== null
    && assignedTo !== false && assignedTo !== 0 && assignedTo !== '';
  if (protectedStatuses.has(job.status)
    || (hasAssignedTo && String(assignedTo).trim() !== '')) {
    return { ok: true, cancelled: false, reason: 'protected', record: normalizeRecord('jobs', job) };
  }

  const timestamp = now || new Date().toISOString();
  const next = {
    ...job,
    status: 'cancelled',
    cancelledAt: timestamp,
    updatedAt: timestamp,
    version: version + 1,
  };
  next.statusHistory = Array.isArray(job.statusHistory)
    ? [...job.statusHistory, { status: 'cancelled', at: timestamp }]
    : [{ status: 'cancelled', at: timestamp }];
  jobs[index] = next;
  writeLocalDbSync(db);
  return { ok: true, cancelled: true, record: normalizeRecord('jobs', next) };
}

function claimGenerationLockLocal(contractId, { allowedStatuses, ttlMs, ownerToken }) {
  const db = readLocalDbSync();
  const contracts = db.contracts || [];
  const index = contracts.findIndex((record) => record && record.id === contractId);
  if (index === -1) {
    return { ok: false, reason: 'not_found' };
  }

  const current = normalizeRecordRaw('contracts', contracts[index]);
  if (!allowedStatuses.includes(current.status)) {
    return { ok: false, reason: 'invalid_status', contract: sanitizeContract(current) };
  }

  const lock = current[GENERATION_LOCK_FIELD];
  if (lock && !isGenerationLockExpired(lock)) {
    return { ok: false, reason: 'locked', contract: sanitizeContract(current) };
  }

  const fence = current.version + 1;
  const now = Date.now();
  const next = {
    ...current,
    version: fence,
    updatedAt: new Date(now).toISOString(),
    [GENERATION_LOCK_FIELD]: { ownerToken, fence, acquiredAt: now, ttlMs },
  };
  contracts[index] = next;
  writeLocalDbSync(db);
  return { ok: true, contract: sanitizeContract(next), ownerToken, fence };
}

function releaseGenerationLockLocal(contractId, { ownerToken, fence }) {
  const db = readLocalDbSync();
  const contracts = db.contracts || [];
  const index = contracts.findIndex((record) => record && record.id === contractId);
  if (index === -1) {
    return { ok: false, reason: 'not_found' };
  }

  const current = normalizeRecordRaw('contracts', contracts[index]);
  const lock = current[GENERATION_LOCK_FIELD];
  if (!lock || lock.ownerToken !== ownerToken || Number(lock.fence) !== Number(fence)) {
    return { ok: false, reason: 'ownership_mismatch', contract: sanitizeContract(current) };
  }

  const next = { ...current };
  delete next[GENERATION_LOCK_FIELD];
  next.version = current.version + 1;
  next.updatedAt = new Date().toISOString();
  contracts[index] = next;
  writeLocalDbSync(db);
  return { ok: true, contract: sanitizeContract(next) };
}

async function claimGenerationLock(contractId, options = {}) {
  let allowedStatuses = options.allowedStatuses;
  if (allowedStatuses === undefined) allowedStatuses = ['active'];
  if (!Array.isArray(allowedStatuses) || allowedStatuses.length === 0) {
    throw new Error('claimGenerationLock requires a non-empty allowedStatuses list.');
  }
  allowedStatuses = allowedStatuses.map((status) => String(status));

  const ttlMs = Number(options.ttlMs ?? DEFAULT_GENERATION_LOCK_TTL_MS);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
    throw new Error('claimGenerationLock ttlMs must be a positive number.');
  }

  const ownerToken = crypto.randomUUID();

  // Local storage is single-process: the check-and-claim critical section is
  // synchronous and safe without interleaving. Multi-process deployments must
  // use the Upstash path (or an external lock) because the JSON file has no
  // cross-process CAS.
  if (!process.env.VERCEL) {
    return claimGenerationLockLocal(contractId, { allowedStatuses, ttlMs, ownerToken });
  }

  for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt += 1) {
    const records = await readAll('contracts');
    const stored = records.find((record) => record && record.id === contractId);
    if (!stored) return { ok: false, reason: 'not_found' };

    const current = normalizeRecordRaw('contracts', stored);
    const luaResult = parseLuaResult(await runUpstashCommand([
      'EVAL',
      LUA_CLAIM_GENERATION_LOCK,
      '1',
      COLLECTIONS.contracts.key,
      contractId,
      JSON.stringify(allowedStatuses),
      String(ttlMs),
      ownerToken,
      String(current.version),
      new Date().toISOString(),
    ]));

    if (luaResult.result === 'ok') {
      return {
        ok: true,
        contract: sanitizeContract(luaResult.record || current),
        ownerToken,
        fence: Number(luaResult.record?.fence ?? current.version + 1),
      };
    }
    if (luaResult.result === 'locked' || luaResult.result === 'invalid_status') {
      return { ok: false, reason: luaResult.result, contract: sanitizeContract(luaResult.record || current) };
    }
    if (luaResult.result === 'not_found') return { ok: false, reason: 'not_found' };
    if (luaResult.result === 'cas_failed') continue;
    throw storageUpstreamError();
  }

  const error = new Error('This contract was changed by another request. Please retry.');
  error.statusCode = 409;
  throw error;
}

async function releaseGenerationLock(contractId, options = {}) {
  const ownerToken = options.ownerToken;
  const fence = Number(options.fence);
  if (!ownerToken || !Number.isFinite(fence)) {
    throw new Error('releaseGenerationLock requires ownerToken and fence.');
  }

  if (!process.env.VERCEL) {
    return releaseGenerationLockLocal(contractId, { ownerToken, fence });
  }

  for (let attempt = 0; attempt < MAX_UPDATE_ATTEMPTS; attempt += 1) {
    const records = await readAll('contracts');
    const stored = records.find((record) => record && record.id === contractId);
    if (!stored) return { ok: false, reason: 'not_found' };

    const current = normalizeRecordRaw('contracts', stored);
    const luaResult = parseLuaResult(await runUpstashCommand([
      'EVAL',
      LUA_RELEASE_GENERATION_LOCK,
      '1',
      COLLECTIONS.contracts.key,
      contractId,
      String(current.version),
      ownerToken,
      String(fence),
      new Date().toISOString(),
    ]));

    if (luaResult.result === 'ok') {
      return { ok: true, contract: sanitizeContract(luaResult.record || current) };
    }
    if (luaResult.result === 'not_found') return { ok: false, reason: 'not_found' };
    if (luaResult.result === 'ownership_mismatch') {
      return { ok: false, reason: 'ownership_mismatch', contract: sanitizeContract(luaResult.record || current) };
    }
    if (luaResult.result === 'cas_failed') continue;
    throw storageUpstreamError();
  }

  const error = new Error('This contract was changed by another request. Please retry.');
  error.statusCode = 409;
  throw error;
}

// Lease update is optimistic: expectedVersion must equal the contract version.
// A stale expectedVersion returns version_conflict (no write). Bookkeeping retries
// must re-read the contract and retry with the fresh version; retrying the old
// value is not safe. All three lease APIs return {ok:false, reason:'invalid_field'}
// for malformed arguments instead of throwing.
async function updateContractLease(contractId, patch = {}, options = {}) {
  if (typeof contractId !== 'string' || contractId === ''
    || !patch || typeof patch !== 'object' || Array.isArray(patch)
    || typeof options.ownerToken !== 'string' || options.ownerToken === '') {
    return { ok: false, reason: 'invalid_field' };
  }

  const fence = toFiniteNumber(options.fence);
  const expectedVersion = toFiniteNumber(options.expectedVersion);
  if (fence === null || expectedVersion === null) {
    return { ok: false, reason: 'invalid_field' };
  }

  if (!process.env.VERCEL) {
    return updateContractLeaseLocal(contractId, patch, {
      ownerToken: options.ownerToken,
      fence,
      expectedVersion,
      updatedAt: new Date().toISOString(),
    });
  }

  const luaResult = parseLuaResult(await runUpstashCommand([
    'EVAL',
    LUA_UPDATE_CONTRACT_LEASE,
    '1',
    COLLECTIONS.contracts.key,
    contractId,
    String(expectedVersion),
    options.ownerToken,
    String(fence),
    new Date().toISOString(),
    JSON.stringify(patch),
  ]));

  switch (luaResult.result) {
    case 'ok':
      return { ok: true, contract: sanitizeContract(luaResult.record) };
    case 'not_found':
      return { ok: false, reason: 'not_found' };
    case 'ownership_mismatch':
      return { ok: false, reason: 'ownership_mismatch', contract: sanitizeContract(luaResult.record) };
    case 'invalid_lock':
      return { ok: false, reason: 'invalid_lock', contract: sanitizeContract(luaResult.record) };
    case 'expired':
      return { ok: false, reason: 'expired', contract: sanitizeContract(luaResult.record) };
    case 'version_conflict':
      return { ok: false, reason: 'version_conflict', contract: sanitizeContract(luaResult.record) };
    case 'invalid_field':
      return { ok: false, reason: 'invalid_field', contract: sanitizeContract(luaResult.record) };
    default:
      throw storageUpstreamError();
  }
}

/*
 * Contract job creation is lease-guarded and idempotent:
 * - The supplied record must have originContractId === contractId and a
 *   deterministic contract_${contractId}_YYYYMMDD ID (the controller's
 *   buildContractJob contract); new jobs are rejected otherwise.
 * - expectedVersion defaults to the lock fence and must equal the contract
 *   version. Edit-sync callers pass the post-update version and the current
 *   statuses via allowedStatuses; generation passes the fence and ['active'].
 * - A same-contract duplicate returns ok:true, created:false. An ID owned by
 *   another contract returns contract_mismatch (no insert). A bookkeeping retry
 *   with the old expectedVersion returns version_conflict, so callers re-read
 *   the contract and retry once instead of blind retrying.
 * - createMany/generateJobs keep their own protections; this API does not
 *   weaken them.
 */
async function createContractJobLease(jobRecord, options = {}) {
  const { contractId, ownerToken, fence, expectedVersion, allowedStatuses } = options;
  if (typeof contractId !== 'string' || contractId === ''
    || typeof ownerToken !== 'string' || ownerToken === '') {
    return { ok: false, reason: 'invalid_field' };
  }

  const lockFence = toFiniteNumber(fence);
  if (lockFence === null) {
    return { ok: false, reason: 'invalid_field' };
  }

  const expected = expectedVersion === undefined ? lockFence : toFiniteNumber(expectedVersion);
  if (expected === null) {
    return { ok: false, reason: 'invalid_field' };
  }

  const statuses = allowedStatuses === undefined ? ['active'] : allowedStatuses;
  if (!Array.isArray(statuses) || statuses.length === 0
    || statuses.some((status) => typeof status !== 'string')) {
    return { ok: false, reason: 'invalid_field' };
  }

  if (!jobRecord || typeof jobRecord !== 'object' || Array.isArray(jobRecord)
    || typeof jobRecord.id !== 'string' || jobRecord.id === '') {
    return { ok: false, reason: 'invalid_field' };
  }

  if (!process.env.VERCEL) {
    return createContractJobLeaseLocal(jobRecord, {
      contractId,
      ownerToken,
      fence: lockFence,
      expectedVersion: expected,
      allowedStatuses: statuses,
    });
  }

  const luaResult = parseLuaResult(await runUpstashCommand([
    'EVAL',
    LUA_CREATE_CONTRACT_JOB,
    '2',
    COLLECTIONS.jobs.key,
    COLLECTIONS.contracts.key,
    jobRecord.id,
    JSON.stringify(normalizeRecord('jobs', jobRecord)),
    contractId,
    ownerToken,
    String(lockFence),
    String(expected),
    JSON.stringify(statuses),
  ]));

  switch (luaResult.result) {
    case 'created':
      return { ok: true, created: true, record: normalizeRecord('jobs', luaResult.record) };
    case 'exists':
      return { ok: true, created: false, record: normalizeRecord('jobs', luaResult.record) };
    case 'not_found':
      return { ok: false, reason: 'not_found' };
    case 'ownership_mismatch':
      return { ok: false, reason: 'ownership_mismatch', contract: sanitizeContract(luaResult.record) };
    case 'invalid_lock':
      return { ok: false, reason: 'invalid_lock', contract: sanitizeContract(luaResult.record) };
    case 'expired':
      return { ok: false, reason: 'expired', contract: sanitizeContract(luaResult.record) };
    case 'version_conflict':
      return { ok: false, reason: 'version_conflict', contract: sanitizeContract(luaResult.record) };
    case 'invalid_status':
      return { ok: false, reason: 'invalid_status', contract: sanitizeContract(luaResult.record) };
    case 'contract_mismatch':
      return {
        ok: false,
        reason: 'contract_mismatch',
        contract: sanitizeContract(luaResult.contract),
        record: normalizeRecord('jobs', luaResult.record),
      };
    case 'origin_mismatch':
      return { ok: false, reason: 'origin_mismatch', contract: sanitizeContract(luaResult.record) };
    case 'invalid_id':
      return { ok: false, reason: 'invalid_id', contract: sanitizeContract(luaResult.record) };
    default:
      throw storageUpstreamError();
  }
}

/*
 * Cancel is lease-guarded and idempotent: an already-cancelled job returns
 * ok:true, cancelled:false with reason:'already_cancelled' and no mutation, and a
 * protected job returns reason:'protected' with no mutation. Malformed job
 * version or statusHistory returns invalid_job / invalid_status_history without
 * mutating. There is no lost-response fault injection, so idempotent repeats are
 * the supported recovery path; retries must still carry the current lock owner
 * and fence.
 */
async function cancelContractJobLease(jobId, options = {}) {
  const { contractId, ownerToken, fence, assignments } = options;
  if (typeof jobId !== 'string' || jobId === ''
    || typeof contractId !== 'string' || contractId === ''
    || typeof ownerToken !== 'string' || ownerToken === '') {
    return { ok: false, reason: 'invalid_field' };
  }

  const lockFence = toFiniteNumber(fence);
  if (lockFence === null) {
    return { ok: false, reason: 'invalid_field' };
  }

  const now = new Date().toISOString();

  if (!process.env.VERCEL) {
    return cancelContractJobLeaseLocal(jobId, {
      contractId,
      ownerToken,
      fence: lockFence,
      now,
      assignments,
    });
  }

  const luaResult = parseLuaResult(await runUpstashCommand([
    'EVAL',
    LUA_CANCEL_CONTRACT_JOB,
    '2',
    COLLECTIONS.jobs.key,
    COLLECTIONS.contracts.key,
    jobId,
    contractId,
    ownerToken,
    String(lockFence),
    now,
    now,
  ]));

  switch (luaResult.result) {
    case 'ok':
      return { ok: true, cancelled: true, record: normalizeRecord('jobs', luaResult.record) };
    case 'already_cancelled':
      return {
        ok: true,
        cancelled: false,
        reason: 'already_cancelled',
        record: normalizeRecord('jobs', luaResult.record),
      };
    case 'protected':
      return {
        ok: true,
        cancelled: false,
        reason: 'protected',
        record: normalizeRecord('jobs', luaResult.record),
      };
    case 'not_found':
      return { ok: false, reason: 'not_found' };
    case 'ownership_mismatch':
      return { ok: false, reason: 'ownership_mismatch', contract: sanitizeContract(luaResult.record) };
    case 'invalid_lock':
      return { ok: false, reason: 'invalid_lock', contract: sanitizeContract(luaResult.record) };
    case 'expired':
      return { ok: false, reason: 'expired', contract: sanitizeContract(luaResult.record) };
    case 'invalid_job':
      return { ok: false, reason: 'invalid_job', record: normalizeRecord('jobs', luaResult.record) };
    case 'invalid_status_history':
      return {
        ok: false,
        reason: 'invalid_status_history',
        record: normalizeRecord('jobs', luaResult.record),
      };
    default:
      throw storageUpstreamError();
  }
}

// Employees must never be serialized to any API response with secrets included.
const EMPLOYEE_SECRET_FIELDS = ['passwordHash', 'inviteTokenHash', 'inviteToken', 'inviteExpiresAt', 'invitedAt', 'invitePurpose', 'authVersion'];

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

// Contracts contain no secret fields; this exists for consistency and future-proofing.
const CONTRACT_SECRET_FIELDS = [];
const CONTRACT_INTERNAL_FIELDS = [GENERATION_LOCK_FIELD];

function sanitizeContract(record) {
  if (!record || typeof record !== 'object') return record;
  const clone = { ...record };
  for (const field of [...CONTRACT_SECRET_FIELDS, ...CONTRACT_INTERNAL_FIELDS]) {
    if (Object.prototype.hasOwnProperty.call(clone, field)) delete clone[field];
  }
  return clone;
}

function assertCollection(collection) {
  if (!COLLECTIONS[collection]) {
    throw new Error(`Unknown CRM collection: ${collection}`);
  }
  return COLLECTIONS[collection];
}

function normalizeRecordRaw(collection, record) {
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

  if (['leads', 'quotes', 'jobs', 'contracts'].includes(collection)) {
    normalized.statusHistory = Array.isArray(record.statusHistory)
      ? record.statusHistory.filter((entry) => entry && typeof entry === 'object' && typeof entry.status === 'string')
      : [];
  }

  return normalized;
}

// Public record views never include internal generation-lock metadata.
function normalizeRecord(collection, record) {
  const normalized = normalizeRecordRaw(collection, record);
  if (collection === 'contracts' && normalized && typeof normalized === 'object') {
    return sanitizeContract(normalized);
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
  return {
    customers: [],
    leads: [],
    quotes: [],
    jobs: [],
    payments: [],
    employees: [],
    contracts: [],
    assignments: [],
    notifications: [],
    deletions: [],
  };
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

function createManyLocal(collection, records, options = {}) {
  const db = readLocalDbSync();
  const collectionRecords = db[collection];

  // Insertion-time fencing: validate contract state before creating any jobs.
  // This runs synchronously in the single-process local event loop, so no
  // interleaving with pause/edit is possible during execution. Validating once
  // here is equivalent to per-insertion validation for local storage.
  if (options.generationContext) {
    const { contractId, ownerToken, fence } = options.generationContext;
    const contractIndex = db.contracts.findIndex((c) => c && c.id === contractId);
    if (contractIndex === -1) {
      const err = new Error('Contract not found.');
      err.statusCode = 404;
      throw err;
    }
    const contract = db.contracts[contractIndex];
    if (contract.status !== 'active') {
      const err = new Error('Only active contracts can generate jobs.');
      err.statusCode = 409;
      throw err;
    }
    if (contract.version !== fence) {
      const err = new Error('Contract was modified by another request. Please retry.');
      err.statusCode = 409;
      throw err;
    }
    const lock = contract.generationLock;
    if (!lock || lock.ownerToken !== ownerToken) {
      const err = new Error('Generation lock not held by current attempt.');
      err.statusCode = 409;
      throw err;
    }
    if (isGenerationLockExpired(lock)) {
      const err = new Error('Generation lock has expired.');
      err.statusCode = 409;
      throw err;
    }
  }

  const created = [];
  const skipped = [];

  for (const record of records) {
    const existing = collectionRecords.find((item) => item && item.id === record.id);
    if (existing) {
      skipped.push(record);
    } else {
      collectionRecords.push(record);
      created.push(record);
    }
  }

  if (created.length > 0) {
    writeLocalDbSync(db);
  }

  return { created, skipped };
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

async function createMany(collection, records, options = {}) {
  const config = assertCollection(collection);
  const normalized = records.map((record) => normalizeRecord(collection, record));

  if (!process.env.VERCEL) {
    return createManyLocal(collection, normalized, options);
  }

  // Upstash: process individually via atomic Lua scripts.
  // Each job insertion atomically validates contract status, version,
  // generation lock ownership, and lock expiry using Redis server time.
  const created = [];
  const skipped = [];
  const generationContext = options.generationContext;
  const contractKey = generationContext ? generationContext.contractKey : null;

  for (const record of normalized) {
    const uniqueValue = options.uniqueField ? record[options.uniqueField] : null;
    const luaArgs = [
      'EVAL',
      LUA_CREATE_UNIQUE_JOB,
      generationContext ? '2' : '1',
      config.key,
    ];
    if (generationContext) {
      luaArgs.push(contractKey);
    }
    luaArgs.push(
      String(uniqueValue),
      JSON.stringify(record),
      generationContext ? generationContext.contractId : '',
      generationContext ? 'active' : '',
      generationContext ? String(generationContext.fence) : '',
      generationContext ? generationContext.ownerToken : ''
    );
    const luaResult = parseLuaResult(
      await runUpstashCommand(luaArgs)
    );
    if (luaResult.result === 'created') {
      created.push(normalizeRecord(collection, luaResult.record || record));
    } else if (luaResult.result === 'exists') {
      skipped.push(luaResult.record || record);
    } else if (luaResult.result === 'expired') {
      const err = new Error('Generation lock has expired.');
      err.statusCode = 409;
      throw err;
    } else {
      throw storageUpstreamError();
    }
  }
  return { created, skipped };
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

    const current = normalizeRecordRaw(collection, stored);
    const candidate = await updater(current);
    validateCandidate(collection, current, candidate, id);

    const normalizedCandidate = normalizeRecordRaw(collection, candidate);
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

  const current = normalizeRecordRaw(collection, records[index]);
  const candidate = updater(current);
  validateCandidate(collection, current, candidate, id);

  const normalized = normalizeRecordRaw(collection, candidate);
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

// Bumps an account's authentication version so every previously issued session
// token for that account is rejected on the next authenticated request. A
// missing or non-integer version is treated as 0 so the first bump yields 1.
// New employee records are created with authVersion: 1.
function bumpAuthVersion(current) {
  const base = Number.isInteger(current) && current >= 0 ? current : 0;
  return base + 1;
}

function redeemInviteLocal(tokenHash, passwordHash, now) {
  const db = readLocalDbSync();
  const records = db.employees;
  const index = records.findIndex((record) => record && record.inviteTokenHash === tokenHash);
  if (index === -1) {
    return { ok: false, reason: 'invalid_token' };
  }

  const record = records[index];
  const purpose = record.invitePurpose || 'onboarding';

  if (purpose === 'password_reset') {
    if (!record.passwordHash) {
      return { ok: false, reason: 'no_password' };
    }
  } else {
    if (record.passwordHash) {
      return { ok: false, reason: 'has_password' };
    }
  }

  if (record.status !== 'active') {
    return { ok: false, reason: 'not_active' };
  }

  const expiry = toFiniteNumber(record.inviteExpiresAt);
  if (!record.inviteExpiresAt || expiry === null || expiry <= now) {
    return { ok: false, reason: 'expired' };
  }

  const next = { ...record };
  next.passwordHash = passwordHash;
  next.inviteTokenHash = null;
  next.inviteExpiresAt = null;
  next.invitePurpose = null;
  next.authVersion = bumpAuthVersion(record.authVersion);
  next.version = (Number.isInteger(record.version) && record.version > 0 ? record.version : 1) + 1;
  next.updatedAt = new Date().toISOString();
  records[index] = next;
  writeLocalDbSync(db);
  return { ok: true, record: normalizeRecord('employees', next) };
}

/*
 * Atomically redeems a one-time invitation token:
 * - Finds the employee by stored inviteTokenHash (no id supplied by caller).
 * - Verifies the token is active, not expired, and not already consumed.
 * - Sets the password hash and clears the invitation token hash and expiry.
 * - For Upstash, verification, expiry check, password assignment, and token
 *   consumption happen inside a single Lua script (server-side atomicity).
 * - For local storage, the read-check-write runs synchronously in the
 *   single-process event loop (no interleaving possible).
 */
async function redeemInvite(tokenHash, passwordHash) {
  assertCollection('employees');
  const now = Date.now();
  const updatedAt = new Date().toISOString();

  if (!process.env.VERCEL) {
    return redeemInviteLocal(tokenHash, passwordHash, now);
  }

  const luaResult = parseLuaResult(
    await runUpstashCommand([
      'EVAL',
      LUA_REDEEM_INVITE,
      '1',
      COLLECTIONS.employees.key,
      tokenHash,
      passwordHash,
      String(now),
      updatedAt,
    ])
  );

  switch (luaResult.result) {
    case 'ok':
      return { ok: true, record: normalizeRecord('employees', luaResult.record) };
    case 'not_found':
      return { ok: false, reason: 'invalid_token' };
    case 'expired':
      return { ok: false, reason: 'expired' };
    case 'not_active':
      return { ok: false, reason: 'not_active' };
    case 'has_password':
      return { ok: false, reason: 'has_password' };
    case 'no_password':
      return { ok: false, reason: 'no_password' };
    default:
      throw storageUpstreamError();
  }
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

/*
 * Assignment storage layer (Phase C2 Step 2).
 *
 * The `assignments` collection is authoritative for job-to-employee assignments.
 * `jobs.assignedTo` is a legacy compatibility projection that is recalculated
 * from accepted assignments on every mutating operation.
 *
 * Local storage: all operations are synchronous read-modify-write cycles that
 * update both `assignments` and `jobs` collections in a single `writeLocalDbSync`
 * call. Safe within one Node process; not safe across multiple processes.
 *
 * Upstash: mutating operations use a single Lua script across both collection
 * keys, providing server-side atomicity for validation, mutation, and
 * projection recalculation.
 */

function deriveAssignedToFromAssignments(assignments, jobId) {
  if (!Array.isArray(assignments) || jobId === undefined || jobId === null) return '';
  const accepted = assignments
    .filter((item) => item && item.jobId === jobId && item.status === 'accepted')
    .sort((a, b) => {
      const atA = a.assignedAt || '';
      const atB = b.assignedAt || '';
      if (atA !== atB) return atA < atB ? -1 : 1;
      return (a.id || '') < (b.id || '') ? -1 : 1;
    });
  return accepted.length > 0 ? accepted[0].employeeId || '' : '';
}

function recalculateAssignedToInDb(db, jobId) {
  const assignments = db.assignments || [];
  const jobs = db.jobs || [];

  const assignedTo = deriveAssignedToFromAssignments(assignments, jobId);

  const jobIndex = jobs.findIndex((item) => item && item.id === jobId);
  if (jobIndex === -1) return null;

  const job = jobs[jobIndex];
  const changed = job.assignedTo !== assignedTo;
  if (changed) {
    job.assignedTo = assignedTo;
    job.updatedAt = new Date().toISOString();
    job.version = Number.isInteger(job.version) && job.version > 0 ? job.version + 1 : 1;
  }

  return normalizeRecord('jobs', job);
}

function createAssignmentsLocal(records) {
  const db = readLocalDbSync();
  const assignmentRecords = db.assignments || [];

  const normalizedRecords = [];
  const affectedJobIds = new Set();

  for (const record of records) {
    if (!record.jobId || !record.employeeId) {
      return { ok: false, reason: 'invalid_field' };
    }

    const existingActive = assignmentRecords.find((item) =>
      item && item.jobId === record.jobId
        && item.employeeId === record.employeeId
        && (item.status === 'pending' || item.status === 'accepted')
    );
    if (existingActive) {
      return { ok: false, reason: 'duplicate_active', record: normalizeRecord('assignments', existingActive) };
    }

    normalizedRecords.push(record);
    affectedJobIds.add(record.jobId);
  }

  for (const record of normalizedRecords) {
    assignmentRecords.push(record);
  }

  for (const jobId of affectedJobIds) {
    recalculateAssignedToInDb(db, jobId);
  }

  db.assignments = assignmentRecords;
  writeLocalDbSync(db);

  return {
    ok: true,
    created: normalizedRecords.map((r) => ({ ok: true, created: true, record: normalizeRecord('assignments', r) })),
  };
}

function acceptAssignmentLocal(id, respondedAt, responseNote) {
  const db = readLocalDbSync();
  const assignments = db.assignments || [];

  const index = assignments.findIndex((item) => item && item.id === id);
  if (index === -1) {
    return { ok: false, reason: 'not_found' };
  }

  const current = assignments[index];
  if (current.status !== 'pending') {
    return { ok: false, reason: 'invalid_status', record: normalizeRecord('assignments', current) };
  }

  const next = {
    ...current,
    status: 'accepted',
    respondedAt: respondedAt || new Date().toISOString(),
    responseNote: responseNote !== undefined ? responseNote : current.responseNote,
    updatedAt: new Date().toISOString(),
    version: Number.isInteger(current.version) && current.version > 0 ? current.version + 1 : 1,
  };

  assignments[index] = next;
  recalculateAssignedToInDb(db, current.jobId);
  writeLocalDbSync(db);

  const jobRecord = db.jobs.find((item) => item && item.id === current.jobId);
  return {
    ok: true,
    record: normalizeRecord('assignments', next),
    job: jobRecord ? normalizeRecord('jobs', jobRecord) : null,
  };
}

function rejectAssignmentLocal(id, respondedAt, responseNote) {
  const db = readLocalDbSync();
  const assignments = db.assignments || [];

  const index = assignments.findIndex((item) => item && item.id === id);
  if (index === -1) {
    return { ok: false, reason: 'not_found' };
  }

  const current = assignments[index];
  if (current.status !== 'pending') {
    return { ok: false, reason: 'invalid_status', record: normalizeRecord('assignments', current) };
  }

  const next = {
    ...current,
    status: 'rejected',
    respondedAt: respondedAt || new Date().toISOString(),
    responseNote: responseNote !== undefined ? responseNote : current.responseNote,
    updatedAt: new Date().toISOString(),
    version: Number.isInteger(current.version) && current.version > 0 ? current.version + 1 : 1,
  };

  assignments[index] = next;
  writeLocalDbSync(db);

  return {
    ok: true,
    record: normalizeRecord('assignments', next),
  };
}

function cancelAssignmentLocal(id) {
  const db = readLocalDbSync();
  const assignments = db.assignments || [];

  const index = assignments.findIndex((item) => item && item.id === id);
  if (index === -1) {
    return { ok: false, reason: 'not_found' };
  }

  const current = assignments[index];
  if (current.status !== 'pending' && current.status !== 'accepted') {
    return { ok: false, reason: 'invalid_status', record: normalizeRecord('assignments', current) };
  }

  const next = {
    ...current,
    status: 'cancelled',
    updatedAt: new Date().toISOString(),
    version: Number.isInteger(current.version) && current.version > 0 ? current.version + 1 : 1,
  };

  assignments[index] = next;
  recalculateAssignedToInDb(db, current.jobId);
  writeLocalDbSync(db);

  const jobRecord = db.jobs.find((item) => item && item.id === current.jobId);
  return {
    ok: true,
    record: normalizeRecord('assignments', next),
    job: jobRecord ? normalizeRecord('jobs', jobRecord) : null,
  };
}

function completeAssignmentLocal(id, completedAt, actualDurationMinutes, completionNote) {
  const db = readLocalDbSync();
  const assignments = db.assignments || [];

  const index = assignments.findIndex((item) => item && item.id === id);
  if (index === -1) {
    return { ok: false, reason: 'not_found' };
  }

  const current = assignments[index];
  if (current.status !== 'accepted') {
    return { ok: false, reason: 'invalid_status', record: normalizeRecord('assignments', current) };
  }

  const next = {
    ...current,
    status: 'completed',
    completedAt: completedAt || new Date().toISOString(),
    actualDurationMinutes: Number(actualDurationMinutes),
    completionNote: completionNote !== undefined ? completionNote : '',
    updatedAt: new Date().toISOString(),
    version: Number.isInteger(current.version) && current.version > 0 ? current.version + 1 : 1,
  };

  assignments[index] = next;
  recalculateAssignedToInDb(db, current.jobId);

  const jobAssignments = assignments.filter((item) => item && item.jobId === current.jobId);
  const pendingCount = jobAssignments.filter((a) => a.status === 'pending').length;
  const acceptedCount = jobAssignments.filter((a) => a.status === 'accepted').length;
  const completedCount = jobAssignments.filter((a) => a.status === 'completed').length;

  const jobIndex = db.jobs.findIndex((item) => item && item.id === current.jobId);
  if (jobIndex !== -1) {
    const job = db.jobs[jobIndex];
    const protectedJobStatuses = new Set(['completed', 'cancelled', 'no_show', 'in_progress', 'confirmed']);
    if (!protectedJobStatuses.has(job.status) && completedCount > 0 && pendingCount === 0 && acceptedCount === 0) {
      job.status = 'completed';
      job.completedAt = new Date().toISOString();
      job.updatedAt = new Date().toISOString();
      job.version = Number.isInteger(job.version) && job.version > 0 ? job.version + 1 : 1;
    }
  }

  db.assignments = assignments;
  writeLocalDbSync(db);

  const jobRecord = db.jobs.find((item) => item && item.id === current.jobId);
  return {
    ok: true,
    record: normalizeRecord('assignments', next),
    job: jobRecord ? normalizeRecord('jobs', jobRecord) : null,
  };
}

async function createAssignments(records) {
  if (!Array.isArray(records) || records.length === 0) {
    return { ok: true, created: [] };
  }

  for (const record of records) {
    if (!record.jobId || !record.employeeId) {
      return { ok: false, reason: 'invalid_field' };
    }
  }

  const now = new Date().toISOString();
  const normalizedRecords = records.map((record) => ({
    id: record.id || newId(),
    createdAt: record.createdAt || now,
    updatedAt: record.updatedAt || now,
    version: 1,
    jobId: record.jobId,
    employeeId: record.employeeId,
    assignedAt: record.assignedAt || now,
    assignedBy: record.assignedBy || '',
    status: record.status || 'pending',
    responseNote: record.responseNote || '',
  }));

  if (!process.env.VERCEL) {
    return createAssignmentsLocal(normalizedRecords);
  }

  const luaResult = parseLuaResult(await runUpstashCommand([
    'EVAL',
    LUA_CREATE_ASSIGNMENTS,
    '2',
    COLLECTIONS.assignments.key,
    COLLECTIONS.jobs.key,
    JSON.stringify(normalizedRecords),
    now,
  ]));

  switch (luaResult.result) {
    case 'ok':
      return {
        ok: true,
        created: luaResult.created.map((r) => normalizeRecord('assignments', r)),
      };
    case 'duplicate_active':
      return {
        ok: false,
        reason: 'duplicate_active',
        record: normalizeRecord('assignments', luaResult.record),
      };
    case 'invalid_field':
      return { ok: false, reason: 'invalid_field' };
    default:
      throw storageUpstreamError();
  }
}

async function getAssignment(id) {
  return getById('assignments', id);
}

async function listAssignments(options = {}) {
  const records = await readAll('assignments');
  return records.filter((record) => {
    if (options.jobId && record.jobId !== options.jobId) return false;
    if (options.employeeId && record.employeeId !== options.employeeId) return false;
    if (options.status && record.status !== options.status) return false;
    return true;
  });
}

async function acceptAssignment(id, respondedAt, responseNote) {
  if (!process.env.VERCEL) {
    return acceptAssignmentLocal(id, respondedAt, responseNote);
  }

  const luaResult = parseLuaResult(await runUpstashCommand([
    'EVAL',
    LUA_UPDATE_ASSIGNMENT_STATUS,
    '2',
    COLLECTIONS.assignments.key,
    COLLECTIONS.jobs.key,
    id,
    'accepted',
    respondedAt || '',
    responseNote !== undefined ? responseNote : '',
    new Date().toISOString(),
  ]));

  switch (luaResult.result) {
    case 'ok':
      return {
        ok: true,
        record: normalizeRecord('assignments', luaResult.record),
      };
    case 'not_found':
      return { ok: false, reason: 'not_found' };
    case 'invalid_status':
      return {
        ok: false,
        reason: 'invalid_status',
        record: normalizeRecord('assignments', luaResult.record),
      };
    case 'invalid_field':
      return { ok: false, reason: 'invalid_field' };
    default:
      throw storageUpstreamError();
  }
}

async function rejectAssignment(id, respondedAt, responseNote) {
  if (!process.env.VERCEL) {
    return rejectAssignmentLocal(id, respondedAt, responseNote);
  }

  const luaResult = parseLuaResult(await runUpstashCommand([
    'EVAL',
    LUA_UPDATE_ASSIGNMENT_STATUS,
    '2',
    COLLECTIONS.assignments.key,
    COLLECTIONS.jobs.key,
    id,
    'rejected',
    respondedAt || '',
    responseNote !== undefined ? responseNote : '',
    new Date().toISOString(),
  ]));

  switch (luaResult.result) {
    case 'ok':
      return {
        ok: true,
        record: normalizeRecord('assignments', luaResult.record),
      };
    case 'not_found':
      return { ok: false, reason: 'not_found' };
    case 'invalid_status':
      return {
        ok: false,
        reason: 'invalid_status',
        record: normalizeRecord('assignments', luaResult.record),
      };
    case 'invalid_field':
      return { ok: false, reason: 'invalid_field' };
    default:
      throw storageUpstreamError();
  }
}

async function cancelAssignment(id) {
  if (!process.env.VERCEL) {
    return cancelAssignmentLocal(id);
  }

  const luaResult = parseLuaResult(await runUpstashCommand([
    'EVAL',
    LUA_UPDATE_ASSIGNMENT_STATUS,
    '2',
    COLLECTIONS.assignments.key,
    COLLECTIONS.jobs.key,
    id,
    'cancelled',
    '',
    '',
    new Date().toISOString(),
  ]));

  switch (luaResult.result) {
    case 'ok':
      return {
        ok: true,
        record: normalizeRecord('assignments', luaResult.record),
      };
    case 'not_found':
      return { ok: false, reason: 'not_found' };
    case 'invalid_status':
      return {
        ok: false,
        reason: 'invalid_status',
        record: normalizeRecord('assignments', luaResult.record),
      };
    case 'invalid_field':
      return { ok: false, reason: 'invalid_field' };
    default:
      throw storageUpstreamError();
  }
}

async function completeAssignment(id, completedAt, actualDurationMinutes, completionNote) {
  if (!process.env.VERCEL) {
    return completeAssignmentLocal(id, completedAt, actualDurationMinutes, completionNote);
  }

  const luaResult = parseLuaResult(await runUpstashCommand([
    'EVAL',
    LUA_COMPLETE_ASSIGNMENT,
    '2',
    COLLECTIONS.assignments.key,
    COLLECTIONS.jobs.key,
    id,
    completedAt || new Date().toISOString(),
    String(actualDurationMinutes),
    completionNote !== undefined ? completionNote : '',
    new Date().toISOString(),
  ]));

  switch (luaResult.result) {
    case 'ok':
      return {
        ok: true,
        record: normalizeRecord('assignments', luaResult.record),
        job: luaResult.job ? normalizeRecord('jobs', luaResult.job) : null,
      };
    case 'not_found':
      return { ok: false, reason: 'not_found' };
    case 'invalid_status':
      return {
        ok: false,
        reason: 'invalid_status',
        record: normalizeRecord('assignments', luaResult.record),
      };
    case 'invalid_field':
      return { ok: false, reason: 'invalid_field' };
    default:
      throw storageUpstreamError();
  }
}

async function recalculateAssignedTo(jobId) {
  if (!process.env.VERCEL) {
    const db = readLocalDbSync();
    return recalculateAssignedToInDb(db, jobId);
  }

  const assignments = await readAll('assignments');
  const accepted = assignments
    .filter((item) => item && item.jobId === jobId && item.status === 'accepted')
    .sort((a, b) => {
      const atA = a.assignedAt || '';
      const atB = b.assignedAt || '';
      if (atA !== atB) return atA < atB ? -1 : 1;
      return (a.id || '') < (b.id || '') ? -1 : 1;
    });
  const assignedTo = accepted.length > 0 ? accepted[0].employeeId : '';

  const jobs = await readAll('jobs');
  const jobIndex = jobs.findIndex((item) => item && item.id === jobId);
  if (jobIndex === -1) return null;

  const job = jobs[jobIndex];
  if (job.assignedTo !== assignedTo) {
    return update('jobs', jobId, () => {
      const next = { ...job };
      next.assignedTo = assignedTo;
      next.updatedAt = new Date().toISOString();
      next.version = Number.isInteger(next.version) && next.version > 0 ? next.version + 1 : 1;
      return next;
    });
  }

  return normalizeRecord('jobs', job);
}

module.exports = {
  COLLECTIONS,
  CRM_DATA_FILE,
  claimGenerationLock,
  create,
  createAssignments,
  createContractJobLease,
  createMany,
  cancelContractJobLease,
  DEFAULT_GENERATION_LOCK_TTL_MS,
  deriveAssignedToFromAssignments,
  bumpAuthVersion,
  getAssignment,
  getById,
  isGenerationLockExpired,
  listAssignments,
  newId,
  normalizeRecord,
  readAll,
  releaseGenerationLock,
  recalculateAssignedTo,
  sanitizeContract,
  sanitizeEmployee,
  update,
  updateContractLease,
  acceptAssignment,
  cancelAssignment,
  completeAssignment,
  rejectAssignment,
  redeemInvite,
  parseLuaResult,
  readLocalDbSync,
  runUpstashCommand,
  writeLocalDbSync,
};
