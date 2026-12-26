// Permanent deletion of website quote requests, leads and customers.
//
// Everything linked to the record goes in one atomic step, or nothing does.
// This is separate from hiding a request (soft delete) or marking a lead lost,
// which stay reversible.
const crmStore = require('./crmStore');
const submissionStore = require('./submissionStore');

const CRM_COLLECTIONS = ['customers', 'leads', 'quotes', 'jobs', 'payments', 'contracts', 'assignments'];
const COLLECTIONS = ['submissions', ...CRM_COLLECTIONS];

// Every field that can point at another customer-related record.
const REFERENCE_FIELDS = [
  'customerId',
  'originLeadId',
  'crmLeadId',
  'legacySubmissionId',
  'originQuoteId',
  'quoteId',
  'jobId',
  'originContractId',
];

// The CRA requires corporations to keep records for six years after the end of
// the tax year they relate to. A tax year can end in the calendar year after
// the record, hence seven.
const RETENTION_YEARS = 7;

const ACTIVE = {
  jobs: ['unscheduled', 'scheduled', 'confirmed', 'in_progress'],
  contracts: ['active', 'paused'],
};
const BUSINESS_RECORDS = {
  payments: () => true,
  jobs: (record) => ['completed', 'no_show'].includes(record.status),
  quotes: (record) => record.status === 'accepted',
  contracts: (record) => ['completed', 'cancelled'].includes(record.status),
};
const DATE_FIELDS = [
  'createdAt', 'updatedAt', 'paymentDate', 'acceptedAt', 'approvalDate', 'scheduledDate', 'completionDate', 'completedAt', 'endDate',
];

// KEYS: one list per entry in COLLECTIONS, then the deletion log.
// ARGV: { stamps = [{id = stamp}, ...] per list, refs = [field, ...] }, log entry.
// Refuses if a planned record changed or disappeared, or if any surviving
// record points at one being deleted, so it cannot leave orphans behind.
const LUA_ERASE = `
local plan = cjson.decode(ARGV[1])
local deleting = {}
local expected = 0
for index = 1, #plan.stamps do
  for id, _ in pairs(plan.stamps[index]) do
    deleting[id] = true
    expected = expected + 1
  end
end

local doomed = {}
for index = 1, #plan.stamps do
  local items = redis.call('LRANGE', KEYS[index], 0, -1)
  for position = 1, #items do
    local ok, record = pcall(cjson.decode, items[position])
    if ok and type(record) == 'table' then
      local stamp = plan.stamps[index][record.id]
      if stamp then
        local current = type(record.updatedAt) == 'string' and record.updatedAt or ''
        if current ~= stamp then
          return cjson.encode({ result = 'changed' })
        end
        doomed[#doomed + 1] = { KEYS[index], items[position] }
      else
        for field = 1, #plan.refs do
          local target = record[plan.refs[field]]
          if type(target) == 'string' and deleting[target] then
            return cjson.encode({ result = 'changed' })
          end
        end
      end
    end
  end
end

if #doomed ~= expected then
  return cjson.encode({ result = 'changed' })
end
for index = 1, #doomed do
  redis.call('LREM', doomed[index][1], 1, doomed[index][2])
end
redis.call('LPUSH', KEYS[#KEYS], ARGV[2])
return cjson.encode({ result = 'ok' })
`;

function codedError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function stampOf(record) {
  return typeof record.updatedAt === 'string' ? record.updatedAt : '';
}

async function readEverything() {
  const lists = await Promise.all([
    submissionStore.readAll(),
    ...CRM_COLLECTIONS.map((collection) => crmStore.readAll(collection)),
  ]);
  return Object.fromEntries(COLLECTIONS.map((name, index) => [name, lists[index].filter((record) => record && record.id)]));
}

function isPastRetention(record, now) {
  const years = DATE_FIELDS.map((field) => new Date(record[field] || NaN).getUTCFullYear()).filter(Number.isFinite);
  return years.length > 0 && now.getUTCFullYear() > Math.max(...years) + RETENTION_YEARS;
}

// Works out what goes with the record and what, if anything, prevents it.
// Returns null when the record does not exist.
function planErasure(data, type, id, now = new Date()) {
  const root = data[type].find((record) => record.id === id);
  if (!root) return null;

  const plan = Object.fromEntries(COLLECTIONS.map((name) => [name, new Map()]));
  const ids = new Set();
  const add = (name, record) => {
    plan[name].set(record.id, record);
    ids.add(record.id);
  };
  const pointsAtPlan = (record) => REFERENCE_FIELDS.some((field) => ids.has(record[field]));
  const blockers = [];
  add(type, root);

  if (type === 'customers') {
    let size;
    do {
      size = ids.size;
      for (const name of COLLECTIONS) {
        for (const record of data[name]) if (!ids.has(record.id) && pointsAtPlan(record)) add(name, record);
      }
      // The enquiry a quote or job started from holds the same person's
      // details, unless that lead now belongs to a different customer.
      const linked = [...plan.leads.values(), ...plan.quotes.values(), ...plan.jobs.values()];
      for (const record of linked) {
        const lead = data.leads.find((item) => item.id === record.originLeadId);
        if (lead && (!lead.customerId || lead.customerId === id)) add('leads', lead);
        const request = data.submissions.find((item) => item.id === record.legacySubmissionId);
        const owner = request && data.leads.find((item) => item.legacySubmissionId === request.id);
        if (request && (!owner || ids.has(owner.id))) add('submissions', request);
      }
    } while (ids.size > size);
  } else {
    // A lead and the website request behind it are one enquiry. Removing only
    // one would leave the details behind, or bring the lead back.
    const requestId = type === 'submissions' ? id : root.legacySubmissionId;
    for (const lead of data.leads) if (requestId && lead.legacySubmissionId === requestId) add('leads', lead);
    for (const request of data.submissions) if (request.id === requestId || ids.has(request.crmLeadId)) add('submissions', request);
    const dependents = ['quotes', 'jobs'].some((name) => data[name].some(pointsAtPlan));
    if (dependents) {
      blockers.push({ code: 'has_quote', message: 'This enquiry became a quote. Delete the customer record instead.' });
    }
  }

  const count = (names, test) =>
    names.reduce((total, name) => total + [...plan[name].values()].filter((record) => test(name, record)).length, 0);

  const foreign = count(CRM_COLLECTIONS, (name, record) => type === 'customers' && record.customerId && record.customerId !== id);
  if (foreign) {
    blockers.push({ code: 'other_customer', message: 'Some linked records belong to another customer. Correct those links first.' });
  }
  const active = count(Object.keys(ACTIVE), (name, record) => ACTIVE[name].includes(record.status));
  if (active) {
    blockers.push({ code: 'active_work', message: `${active} open job(s) or contract(s). Complete or cancel them first.` });
  }
  const retained = count(
    Object.keys(BUSINESS_RECORDS),
    (name, record) => BUSINESS_RECORDS[name](record) && !isPastRetention(record, now)
  );
  if (retained) {
    blockers.push({
      code: 'legal_retention',
      message: `${retained} payment, completed job, accepted quote or contract record(s) must be kept for tax purposes.`,
    });
  }

  const counts = Object.fromEntries(COLLECTIONS.map((name) => [name, plan[name].size]).filter(([, total]) => total));
  return { plan, counts, blockers };
}

async function previewErasure(type, id) {
  const result = planErasure(await readEverything(), type, id);
  return result && { counts: result.counts, blockers: result.blockers };
}

const changedError = () => codedError(409, 'A linked record changed while deleting. Nothing was deleted. Please try again.');

async function eraseUpstash(plan, logEntry) {
  const stamps = COLLECTIONS.map((name) => Object.fromEntries([...plan[name]].map(([id, record]) => [id, stampOf(record)])));
  const keys = [
    submissionStore.UPSTASH_KEY,
    ...CRM_COLLECTIONS.map((name) => crmStore.COLLECTIONS[name].key),
    crmStore.COLLECTIONS.deletions.key,
  ];
  const reply = crmStore.parseLuaResult(
    await crmStore.runUpstashCommand([
      'EVAL', LUA_ERASE, String(keys.length), ...keys, JSON.stringify({ stamps, refs: REFERENCE_FIELDS }), JSON.stringify(logEntry),
    ])
  );
  if (reply.result !== 'ok') throw changedError();
}

// Local development only: nothing else runs between these synchronous calls.
function eraseLocal(type, id, logEntry) {
  const db = crmStore.readLocalDbSync();
  const submissions = submissionStore.readAllLocalSync();
  const fresh = planErasure({ ...db, submissions }, type, id);
  if (!fresh || fresh.blockers.length) throw changedError();
  for (const name of CRM_COLLECTIONS) db[name] = db[name].filter((record) => !record || !fresh.plan[name].has(record.id));
  db.deletions.push(logEntry);
  submissionStore.writeAllLocalSync(submissions.filter((record) => !record || !fresh.plan.submissions.has(record.id)));
  crmStore.writeLocalDbSync(db);
}

async function eraseRecord(type, id) {
  const result = planErasure(await readEverything(), type, id);
  if (!result) return null;
  if (result.blockers.length) {
    const error = codedError(409, result.blockers.map((blocker) => blocker.message).join(' '));
    error.blockers = result.blockers;
    throw error;
  }
  // Counts and a random record id only: never names, contact details or text.
  const logEntry = { id: crmStore.newId(), at: new Date().toISOString(), type, recordId: id, counts: result.counts };
  if (process.env.VERCEL) await eraseUpstash(result.plan, logEntry);
  else eraseLocal(type, id, logEntry);
  return result.counts;
}

module.exports = { RETENTION_YEARS, eraseRecord, planErasure, previewErasure };
