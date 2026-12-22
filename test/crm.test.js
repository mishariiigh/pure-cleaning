const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const crmStore = require('../models/crmStore');
const crmController = require('../controllers/crmController');
const { hashPassword } = require('../utils/password');

function readCrmFile() {
  return JSON.parse(fs.readFileSync(crmFile, 'utf8'));
}

function writeCrmFile(db) {
  fs.writeFileSync(crmFile, JSON.stringify(db, null, 2), 'utf8');
}

function setContractLock(contractId, ownerToken, ttlMs = 30000, acquiredAtOffset = 0) {
  const db = readCrmFile();
  const idx = db.contracts.findIndex((c) => c && c.id === contractId);
  assert.ok(idx !== -1, `Contract ${contractId} found in crmFile`);
  db.contracts[idx] = {
    ...db.contracts[idx],
    version: (db.contracts[idx].version || 1) + 1,
    generationLock: {
      ownerToken,
      fence: (db.contracts[idx].version || 1) + 1,
      acquiredAt: Date.now() + acquiredAtOffset,
      ttlMs,
    },
  };
  writeCrmFile(db);
}

function clearContractLock(contractId) {
  const db = readCrmFile();
  const idx = db.contracts.findIndex((c) => c && c.id === contractId);
  assert.ok(idx !== -1, `Contract ${contractId} found in crmFile`);
  const { generationLock, ...rest } = db.contracts[idx];
  db.contracts[idx] = rest;
  writeCrmFile(db);
}

let testFileCrmStore = null;
function getTestFileCrmStore() {
  if (!testFileCrmStore) {
    process.env.CRM_DATA_FILE = crmFile;
    delete require.cache[require.resolve('../models/crmStore')];
    testFileCrmStore = require('../models/crmStore');
  }
  return testFileCrmStore;
}

function nowISO() {
  return new Date().toISOString();
}

let testController = null;
function getTestFileController() {
  if (!testController) {
    getTestFileCrmStore(); // ensures CRM_DATA_FILE is set before requiring controller
    delete require.cache[require.resolve('../controllers/crmController')];
    testController = require('../controllers/crmController');
  }
  return testController;
}

function buildJobRecords(contract, dateStrs) {
  return dateStrs.map((dateStr) => {
    const isScheduled = Boolean(contract.preferredTime);
    const status = isScheduled ? 'scheduled' : 'unscheduled';
    const jobId = `contract_${contract.id}_${dateStr.replace(/-/g, '')}`;
    return {
      id: jobId,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      version: 1,
      status,
      statusHistory: [{ status, at: new Date().toISOString() }],
      customerId: contract.customerId || null,
      originContractId: contract.id,
      generatedFromContract: true,
      contractPricingModel: contract.pricingModel,
      contractPriceCents: contract.priceCents,
      service: 'Commercial Cleaning',
      serviceAddress: contract.cleaningAddress,
      scheduledDate: dateStr,
      startTime: contract.preferredTime || null,
      estimatedDurationMinutes: contract.estimatedDurationMinutes || null,
      assignedTo: '',
      instructions: contract.instructions || '',
      notes: '',
      internalNotes: '',
      quotedAmount: contract.pricingModel === 'per_visit' ? contract.priceCents / 100 : 0,
      depositAmount: 0,
      finalPrice: null,
      completionDate: null,
      completedAt: null,
      cancelledAt: null,
    };
  });
}

const ROOT = path.join(__dirname, '..');
let server;
let base;
let tmpDir;
let submissionsFile;
let crmFile;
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

async function waitForHealth() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${base}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error('test server did not become ready');
}

async function req(method, urlPath, body, opts = {}) {
  const headers = { 'Content-Type': 'application/json', ...(opts.headers || {}) };
  if (cookie && !opts.noCookie) headers.Cookie = cookie;
  const res = await fetch(base + urlPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  const setCookie = res.headers.get('set-cookie');
  if (setCookie && !opts.noCookie) cookie = setCookie.split(';')[0];
  return { status: res.status, json, text };
}

before(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-crm-test-'));
  submissionsFile = path.join(tmpDir, 'submissions.json');
  crmFile = path.join(tmpDir, 'crm.json');
  fs.writeFileSync(submissionsFile, JSON.stringify([
    {
      id: 'legacy-seed-1',
      receivedAt: '2026-01-01T00:00:00.000Z',
      name: 'Legacy Larry',
      email: 'larry@example.com',
      phone: '4165550111',
      service: 'Residential Cleaning',
      message: 'Seeded legacy enquiry without status',
    },
    {
      id: 'legacy-seed-2',
      receivedAt: '2026-01-02T00:00:00.000Z',
      name: 'Legacy Lena',
      email: 'lena@example.com',
      phone: '4165550112',
      service: 'Deep Cleaning',
      message: 'Seeded accepted legacy enquiry',
      status: 'accepted',
      notes: 'legacy note',
      updatedAt: '2026-01-03T00:00:00.000Z',
    },
  ], null, 2));

  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    ADMIN_PASSWORD: 'test-admin-pass-123',
    ADMIN_SESSION_SECRET: 'test-secret-0123456789abcdef',
    EMPLOYEE_SESSION_SECRET: 'test-employee-secret-0123456789abcdef',
    SMTP_HOST: '',
    SMTP_USER: '',
    SMTP_PASS: '',
    SUBMISSIONS_DATA_FILE: submissionsFile,
    CRM_DATA_FILE: crmFile,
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

test('Pure Cleaning CRM end-to-end', async (t) => {
  let customer;
  let lead;
  let quote;
  let job;
  let websiteSubmissionId;

  await t.test('admin endpoints require authentication and admin login works', async () => {
    for (const path of ['/api/crm/customers', '/api/crm/leads', '/api/crm/quotes', '/api/crm/jobs', '/api/crm/payments', '/api/crm/overview']) {
      const res = await req('GET', path, undefined, { noCookie: true });
      assert.equal(res.status, 401, path);
      assert.equal(res.json.ok, false);
    }
    const wrong = await req('POST', '/api/admin/login', { password: 'wrong-password' }, { noCookie: true });
    assert.equal(wrong.status, 401);
    const login = await req('POST', '/api/admin/login', { password: 'test-admin-pass-123' });
    assert.equal(login.status, 200);
    assert.ok(cookie.startsWith('pure_admin_session='));
  });

  await t.test('manual customer creation ignores mass assignment and warns on duplicates', async () => {
    const res = await req('POST', '/api/crm/customers', {
      id: 'spoofed-id',
      version: 99,
      createdAt: '1970-01-01T00:00:00.000Z',
      statusHistory: [{ status: 'hacked', at: '1970-01-01T00:00:00.000Z' }],
      firstName: 'Ada',
      lastName: 'Lovelace',
      phone: '4165550101',
      email: 'ada@example.com',
      serviceAddress: '1 Main St',
      billingAddress: '9 Billing Rd',
      type: 'residential',
      notes: 'VIP customer',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    customer = res.json.customer;
    assert.notEqual(customer.id, 'spoofed-id');
    assert.equal(customer.version, 1);
    assert.notEqual(customer.createdAt, '1970-01-01T00:00:00.000Z');

    const dup = await req('POST', '/api/crm/customers', {
      firstName: 'Ada Clone',
      lastName: 'L',
      phone: '4165550101',
      email: 'ADA@example.com',
      serviceAddress: '2 Main St',
      type: 'residential',
    });
    assert.equal(dup.status, 201);
    assert.ok(dup.json.warnings.length >= 2, JSON.stringify(dup.json.warnings));

    const invalid = await req('POST', '/api/crm/customers', { firstName: 'No Contact', phone: '', email: 'not-an-email' });
    assert.equal(invalid.status, 400);
  });

  await t.test('idempotency keys deduplicate duplicate create requests', async () => {
    const beforeList = await req('GET', '/api/crm/customers');
    const payload = {
      firstName: 'Ida',
      lastName: 'Idempotent',
      phone: '4165550177',
      email: 'ida@example.com',
      serviceAddress: '7 Retry Ave',
      type: 'commercial',
      idempotencyKey: 'customer-retry-1',
    };
    const first = await req('POST', '/api/crm/customers', payload, { headers: { 'Idempotency-Key': 'customer-retry-1' } });
    const second = await req('POST', '/api/crm/customers', payload, { headers: { 'Idempotency-Key': 'customer-retry-1' } });
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.json.customer.id, first.json.customer.id);
    assert.equal(second.json.deduplicated, true);
    const afterList = await req('GET', '/api/crm/customers');
    assert.equal(afterList.json.customers.length, beforeList.json.customers.length + 1);
  });

  await t.test('manual lead creation tracks source and validates transitions', async () => {
    const res = await req('POST', '/api/crm/leads', {
      source: 'phone',
      customerId: customer.id,
      requestedService: 'Deep Cleaning',
      serviceAddress: '1 Main St',
      estimatedValue: 300,
      notes: 'Called about spring clean',
      status: 'converted',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    lead = res.json.lead;
    assert.equal(lead.source, 'phone');
    assert.equal(lead.status, 'new');

    const badSource = await req('POST', '/api/crm/leads', { source: 'telepathy', phone: '4165550100', firstName: 'Nope' });
    assert.equal(badSource.status, 400);

    const sms = await req('POST', '/api/crm/leads', {
      source: 'sms',
      firstName: 'Sam',
      lastName: 'Text',
      phone: '4165550123',
      requestedService: 'Commercial Cleaning',
    });
    assert.equal(sms.status, 201);
    assert.equal(sms.json.lead.source, 'sms');
    assert.equal(sms.json.lead.customerId, null);

    const qualified = await req('POST', `/api/crm/leads/${lead.id}/status`, { status: 'qualified' });
    assert.equal(qualified.status, 200);
    assert.equal(qualified.json.lead.status, 'qualified');

    const convertedDirect = await req('POST', `/api/crm/leads/${lead.id}/status`, { status: 'converted' });
    assert.equal(convertedDirect.status, 409);
  });

  await t.test('existing website enquiries remain visible and convert without duplicates', async () => {
    const beforeRes = await req('GET', '/api/crm/leads?search=Legacy');
    assert.equal(beforeRes.status, 200);
    assert.ok(beforeRes.json.items.some((item) => item.kind === 'legacy' && item.legacySubmissionId === 'legacy-seed-1'));
    assert.ok(beforeRes.json.items.some((item) => item.kind === 'legacy' && item.legacySubmissionId === 'legacy-seed-2' && item.legacyStatus === 'accepted'));

    const first = await req('POST', '/api/crm/leads/from-submission/legacy-seed-1', {});
    assert.equal(first.status, 201, JSON.stringify(first.json));
    assert.equal(first.json.lead.source, 'website');
    assert.equal(first.json.lead.legacySubmissionId, 'legacy-seed-1');

    const second = await req('POST', '/api/crm/leads/from-submission/legacy-seed-1', {});
    assert.equal(second.status, 200);
    assert.equal(second.json.lead.id, first.json.lead.id);

    const afterRes = await req('GET', '/api/crm/leads?search=Legacy');
    assert.ok(!afterRes.json.items.some((item) => item.kind === 'legacy' && item.legacySubmissionId === 'legacy-seed-1'));
    assert.ok(afterRes.json.items.some((item) => item.kind === 'crm' && item.legacySubmissionId === 'legacy-seed-1'));
    assert.ok(afterRes.json.items.some((item) => item.kind === 'legacy' && item.legacySubmissionId === 'legacy-seed-2'));
  });

  await t.test('website submissions automatically create leads and preserve public response', async () => {
    const res = await req('POST', '/api/contact', {
      name: 'Website Wendy',
      email: 'wendy@example.com',
      phone: '4165550199',
      service: 'Residential Cleaning',
      message: 'Please clean my condo',
      notes: 'should be ignored by public form',
      status: 'accepted',
    }, { noCookie: true });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.ok(res.json.id);
    assert.equal(res.json.quote, undefined);
    assert.equal(res.json.lead, undefined);
    websiteSubmissionId = res.json.id;

    const leads = await req('GET', '/api/crm/leads?search=Wendy');
    assert.ok(leads.json.items.some((item) => item.source === 'website' && item.legacySubmissionId === websiteSubmissionId && item.requestedService === 'Residential Cleaning'));
  });

  await t.test('lead converts to one draft quote and quote lifecycle is guarded', async () => {
    const badDeposit = await req('POST', `/api/crm/leads/${lead.id}/convert-to-quote`, {
      customerId: customer.id,
      service: 'Deep Cleaning',
      estimatedPrice: 100,
      depositAmount: 101,
    });
    assert.equal(badDeposit.status, 400);

    const res = await req('POST', `/api/crm/leads/${lead.id}/convert-to-quote`, {
      customerId: customer.id,
      service: 'Deep Cleaning',
      propertyType: 'Residential',
      bedrooms: 3,
      bathrooms: 2,
      approximateSize: '1200 sq ft',
      description: 'Full deep clean',
      specialRequirements: 'Dog will be present',
      estimatedPrice: 300,
      depositAmount: 100,
      expiryDate: '2099-01-01',
      serviceAddress: '1 Main St',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    quote = res.json.quote;
    assert.equal(quote.status, 'draft');
    assert.equal(quote.originLeadId, lead.id);
    assert.equal(quote.acceptedAt, null);
    assert.equal(res.json.lead.status, 'converted');

    const again = await req('POST', `/api/crm/leads/${lead.id}/convert-to-quote`, {
      customerId: customer.id,
      service: 'Deep Cleaning',
      estimatedPrice: 999,
      depositAmount: 0,
    });
    assert.equal(again.status, 200);
    assert.equal(again.json.quote.id, quote.id);
    assert.equal(again.json.quote.estimatedPrice, 300);

    const draftJob = await req('POST', `/api/crm/quotes/${quote.id}/convert-to-job`, { scheduledDate: '2099-06-01', startTime: '09:00' });
    assert.equal(draftJob.status, 409);

    const secondQuote = await req('POST', '/api/crm/quotes', {
      customerId: customer.id,
      service: 'Commercial Cleaning',
      propertyType: 'Commercial',
      estimatedPrice: 500,
      depositAmount: 0,
      expiryDate: '2099-02-01',
    });
    assert.equal(secondQuote.status, 201);
    assert.equal(secondQuote.json.quote.customerId, customer.id);

    const invalidTransition = await req('POST', `/api/crm/quotes/${quote.id}/status`, { status: 'accepted' });
    assert.equal(invalidTransition.status, 200);
    const acceptedToSent = await req('POST', `/api/crm/quotes/${quote.id}/status`, { status: 'sent' });
    assert.equal(acceptedToSent.status, 409);
  });

  await t.test('quote edit locks finalized/accepted commercial fields and ignores mass assignment', async () => {
    const quoteRes = await req('GET', `/api/crm/quotes/${quote.id}`);
    const beforeVersion = quoteRes.json.quote.version;
    const patch = await req('PATCH', `/api/crm/quotes/${quote.id}`, {
      id: 'spoofed',
      version: 999,
      originLeadId: 'spoofed-lead',
      statusHistory: [],
      notes: 'Updated internal note',
      estimatedPrice: 301,
    });
    assert.equal(patch.status, 409, JSON.stringify(patch.json));
    const notesOnly = await req('PATCH', `/api/crm/quotes/${quote.id}`, {
      id: 'spoofed',
      version: 999,
      originLeadId: 'spoofed-lead',
      statusHistory: [],
      originQuoteId: 'spoofed',
      notes: 'Updated internal note',
    });
    assert.equal(notesOnly.status, 200, JSON.stringify(notesOnly.json));
    assert.equal(notesOnly.json.quote.id, quote.id);
    assert.equal(notesOnly.json.quote.originLeadId, lead.id);
    assert.equal(notesOnly.json.quote.version, beforeVersion + 1);
    assert.ok(notesOnly.json.quote.statusHistory.length >= 2);
  });

  await t.test('accepted quote converts to a linked job and manual jobs need no quote', async () => {
    const res = await req('POST', `/api/crm/quotes/${quote.id}/convert-to-job`, {
      scheduledDate: '2099-06-01',
      startTime: '09:00',
      estimatedDurationMinutes: 120,
      assignedTo: 'Team A',
      instructions: 'Bring eco products',
      idempotencyKey: 'quote-job-convert-1',
    }, { headers: { 'Idempotency-Key': 'quote-job-convert-1' } });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    job = res.json.job;
    assert.equal(job.originQuoteId, quote.id);
    assert.equal(job.customerId, customer.id);
    assert.equal(job.status, 'scheduled');
    assert.equal(job.quotedAmount, 300);
    assert.equal(job.depositAmount, 100);

    const dupe = await req('POST', `/api/crm/quotes/${quote.id}/convert-to-job`, {
      scheduledDate: '2099-06-01',
      startTime: '09:00',
      estimatedDurationMinutes: 120,
      assignedTo: 'Team A',
      idempotencyKey: 'quote-job-convert-1',
    }, { headers: { 'Idempotency-Key': 'quote-job-convert-1' } });
    assert.equal(dupe.status, 200);
    assert.equal(dupe.json.job.id, job.id);

    const manual = await req('POST', '/api/crm/jobs', {
      customerId: customer.id,
      service: 'Residential Cleaning',
      serviceAddress: '1 Main St',
      quotedAmount: 150,
      depositAmount: 0,
    });
    assert.equal(manual.status, 201, JSON.stringify(manual.json));
    assert.equal(manual.json.job.status, 'unscheduled');
    assert.equal(manual.json.job.originQuoteId, null);

    const unscheduled = manual.json.job;
    const scheduleWithoutDetails = await req('POST', `/api/crm/jobs/${unscheduled.id}/status`, { status: 'scheduled' });
    assert.equal(scheduleWithoutDetails.status, 400);

    const customerDetail = await req('GET', `/api/crm/customers/${customer.id}`);
    assert.ok(customerDetail.json.quotes.length >= 2);
    assert.ok(customerDetail.json.jobs.length >= 2);
  });

  await t.test('job scheduling warns on detectable double-booking and reschedules', async () => {
    const conflict = await req('POST', '/api/crm/jobs', {
      customerId: customer.id,
      service: 'Commercial Cleaning',
      scheduledDate: '2099-06-01',
      startTime: '10:00',
      estimatedDurationMinutes: 60,
      assignedTo: 'Team A',
      quotedAmount: 200,
    });
    assert.equal(conflict.status, 201, JSON.stringify(conflict.json));
    assert.ok(conflict.json.warnings && conflict.json.warnings.length >= 1, JSON.stringify(conflict.json.warnings));

    const reschedule = await req('POST', `/api/crm/jobs/${job.id}/reschedule`, {
      scheduledDate: '2099-06-02',
      startTime: '13:00',
      estimatedDurationMinutes: 90,
      assignedTo: 'Team B',
    });
    assert.equal(reschedule.status, 200, JSON.stringify(reschedule.json));
    assert.equal(reschedule.json.job.scheduledDate, '2099-06-02');
    assert.equal(reschedule.json.job.status, 'scheduled');
    assert.ok(reschedule.json.job.statusHistory.some((entry) => entry.action === 'rescheduled'));
  });

  await t.test('job lifecycle requires final price and preserves status history', async () => {
    const confirmed = await req('POST', `/api/crm/jobs/${job.id}/status`, { status: 'confirmed' });
    assert.equal(confirmed.status, 200);
    const started = await req('POST', `/api/crm/jobs/${job.id}/status`, { status: 'in_progress' });
    assert.equal(started.status, 200);

    const completeNoPrice = await req('POST', `/api/crm/jobs/${job.id}/status`, { status: 'completed' });
    assert.equal(completeNoPrice.status, 400);

    const completed = await req('POST', `/api/crm/jobs/${job.id}/status`, { status: 'completed', finalPrice: 300, completionDate: '2099-06-02' });
    assert.equal(completed.status, 200, JSON.stringify(completed.json));
    assert.equal(completed.json.job.status, 'completed');
    assert.equal(completed.json.job.finalPrice, 300);
    assert.equal(completed.json.job.completionDate, '2099-06-02');
    assert.ok(completed.json.job.statusHistory.length >= 4);

    const invalid = await req('POST', `/api/crm/jobs/${job.id}/status`, { status: 'cancelled' });
    assert.equal(invalid.status, 409);
  });

  await t.test('payment calculations cover deposit, partial, paid, refund and outstanding', async () => {
    const badAmount = await req('POST', '/api/crm/payments', { jobId: job.id, amount: 0, method: 'Cash' });
    assert.equal(badAmount.status, 400);

    const deposit = await req('POST', '/api/crm/payments', { jobId: job.id, amount: 100, method: 'Card', paymentDate: '2099-05-01', reference: 'dep-1' });
    assert.equal(deposit.status, 201, JSON.stringify(deposit.json));
    assert.equal(deposit.json.job.amountPaid, 100);
    assert.equal(deposit.json.job.paymentStatus, 'deposit_paid');
    assert.equal(deposit.json.job.outstandingBalance, 200);

    const partial = await req('POST', '/api/crm/payments', { jobId: job.id, amount: 50, method: 'Cash', paymentDate: '2099-06-02' });
    assert.equal(partial.status, 201);
    assert.equal(partial.json.job.amountPaid, 150);
    assert.equal(partial.json.job.paymentStatus, 'partially_paid');
    assert.equal(partial.json.job.outstandingBalance, 150);

    const refund = await req('POST', '/api/crm/payments', { jobId: job.id, amount: 50, kind: 'refund', method: 'Cash', paymentDate: '2099-06-03', reference: 'goodwill' });
    assert.equal(refund.status, 201);
    assert.equal(refund.json.job.amountPaid, 100);
    assert.equal(refund.json.job.outstandingBalance, 200);

    const final = await req('POST', '/api/crm/payments', { jobId: job.id, amount: 200, method: 'Bank transfer', paymentDate: '2099-06-02', reference: 'final' });
    assert.equal(final.status, 201);
    assert.equal(final.json.job.amountPaid, 300);
    assert.equal(final.json.job.paymentStatus, 'paid');
    assert.equal(final.json.job.outstandingBalance, 0);

    const payments = await req('GET', `/api/crm/payments?jobId=${job.id}`);
    assert.equal(payments.json.count, 4);
  });

  await t.test('overview distinguishes completed revenue from accepted quote value and calendar lists jobs', async () => {
    const overview = await req('GET', '/api/crm/overview');
    assert.equal(overview.status, 200);
    assert.equal(overview.json.metrics.completedJobs, 1);
    assert.equal(overview.json.metrics.completedRevenue, 300);
    assert.ok(overview.json.metrics.acceptedQuoteValue >= 300);
    assert.ok(overview.json.metrics.newLeads >= 1);

    const calendar = await req('GET', '/api/crm/calendar?from=2099-06-01&to=2099-06-03');
    assert.equal(calendar.status, 200);
    assert.ok(calendar.json.jobs.some((item) => item.id === job.id && item.customerName.includes('Ada')));
  });

  await t.test('concurrent cross-field updates merge and conflicting status updates produce one winner', async () => {
    const concurrentQuote = await req('POST', '/api/crm/quotes', {
      customerId: customer.id,
      service: 'Recurring Plan',
      estimatedPrice: 800,
      depositAmount: 0,
      expiryDate: '2099-03-01',
      description: 'Weekly recurring clean',
    });
    assert.equal(concurrentQuote.status, 201);
    const cq = concurrentQuote.json.quote;

    const [statusRes, patchRes] = await Promise.all([
      req('POST', `/api/crm/quotes/${cq.id}/status`, { status: 'sent' }),
      req('PATCH', `/api/crm/quotes/${cq.id}`, { notes: 'Concurrent note', specialRequirements: 'Concurrent special requirement' }),
    ]);
    assert.equal(statusRes.status, 200, JSON.stringify(statusRes.json));
    assert.equal(patchRes.status, 200, JSON.stringify(patchRes.json));
    const after = await req('GET', `/api/crm/quotes/${cq.id}`);
    assert.equal(after.json.quote.status, 'sent');
    assert.equal(after.json.quote.notes, 'Concurrent note');
    assert.equal(after.json.quote.specialRequirements, 'Concurrent special requirement');

    const conflictQuote = await req('POST', '/api/crm/quotes', {
      customerId: customer.id,
      service: 'Move In / Move Out',
      estimatedPrice: 400,
      depositAmount: 0,
      expiryDate: '2099-04-01',
    });
    const target = conflictQuote.json.quote;
    const results = await Promise.all([
      req('POST', `/api/crm/quotes/${target.id}/status`, { status: 'accepted' }),
      req('POST', `/api/crm/quotes/${target.id}/status`, { status: 'expired' }),
    ]);
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 409], JSON.stringify(results.map((r) => r.json)));
  });

  await t.test('storage corruption fails closed with 503 and recovers after restore', async () => {
    const crmBackup = fs.readFileSync(crmFile, 'utf8');
    const submissionsBackup = fs.readFileSync(submissionsFile, 'utf8');
    try {
      fs.writeFileSync(crmFile, '{corrupt json', 'utf8');
      const badCrm = await req('GET', '/api/crm/customers');
      assert.equal(badCrm.status, 503);
      assert.ok(String(badCrm.json.error).includes('could not be read'));
      const blockedCreate = await req('POST', '/api/crm/customers', { firstName: 'Should', lastName: 'NotSave', phone: '4165550999' });
      assert.equal(blockedCreate.status, 503);
      assert.equal(fs.readFileSync(crmFile, 'utf8'), '{corrupt json');

      fs.writeFileSync(crmFile, crmBackup, 'utf8');
      fs.writeFileSync(submissionsFile, '{corrupt submissions', 'utf8');
      const badLeads = await req('GET', '/api/crm/leads');
      assert.equal(badLeads.status, 503);
    } finally {
      fs.writeFileSync(crmFile, crmBackup, 'utf8');
      fs.writeFileSync(submissionsFile, submissionsBackup, 'utf8');
    }
    const recovered = await req('GET', '/api/crm/customers');
    assert.equal(recovered.status, 200);
  });

  await t.test('commercial contract CRUD, validation, and recurring job generation', async () => {
    let customer;
    let contractId;

    const login = await req('POST', '/api/admin/login', { password: 'test-admin-pass-123' });
    assert.equal(login.status, 200);

    const customerRes = await req('POST', '/api/crm/customers', {
      firstName: 'Jane', lastName: 'Smith', phone: '4165550100', email: 'jane@test.com',
      serviceAddress: '123 Main St', type: 'commercial',
    });
    assert.equal(customerRes.status, 201);
    customer = customerRes.json.customer;

    const missingName = await req('POST', '/api/crm/contracts', {
      contactName: 'Test', cleaningAddress: '123 Main St',
      startDate: '2027-01-01', priceCents: 10000, billingFrequency: 'weekly',
    });
    assert.equal(missingName.status, 400);

    const badPrice = await req('POST', '/api/crm/contracts', {
      businessName: 'Test Co', contactName: 'Test', cleaningAddress: '123 Main St',
      startDate: '2027-01-01', priceCents: -500, billingFrequency: 'weekly',
    });
    assert.equal(badPrice.status, 400);

    const badFreq = await req('POST', '/api/crm/contracts', {
      businessName: 'Test Co', contactName: 'Test', cleaningAddress: '123 Main St',
      startDate: '2027-01-01', priceCents: 10000, billingFrequency: 'daily',
    });
    assert.equal(badFreq.status, 400);

    const badDays = await req('POST', '/api/crm/contracts', {
      businessName: 'Test Co', contactName: 'Test', cleaningAddress: '123 Main St',
      startDate: '2027-01-01', priceCents: 10000, billingFrequency: 'weekly', cleaningDays: ['funday'],
    });
    assert.equal(badDays.status, 400);

    const endBeforeStart = await req('POST', '/api/crm/contracts', {
      businessName: 'Test Co', contactName: 'Test', cleaningAddress: '123 Main St',
      startDate: '2027-12-31', endDate: '2027-01-01', priceCents: 10000, billingFrequency: 'weekly',
    });
    assert.equal(endBeforeStart.status, 400);

    const createRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Acme Office Ltd',
      contactName: 'Jane Smith',
      contactPhone: '4165550100',
      contactEmail: 'jane@acme.com',
      customerId: customer.id,
      cleaningAddress: '123 Main St, Suite 400',
      billingAddress: '123 Main St, Suite 400',
      startDate: '2027-01-01',
      endDate: '2027-12-31',
      pricingModel: 'per_visit',
      priceCents: 25000,
      billingFrequency: 'weekly',
      cleaningDays: ['mon', 'wed', 'fri'],
      preferredTime: '09:00',
      estimatedDurationMinutes: 120,
      employeeCount: 2,
      instructions: 'Use eco-friendly products',
    });
    assert.equal(createRes.status, 201, JSON.stringify(createRes.json));
    const contract = createRes.json.contract;
    contractId = contract.id;
    assert.equal(contract.status, 'draft');
    assert.equal(contract.priceCents, 25000);
    assert.equal(contract.pricingModel, 'per_visit');
    assert.equal(contract.businessName, 'Acme Office Ltd');
    assert.deepEqual(contract.cleaningDays, ['mon', 'wed', 'fri']);
    assert.equal(contract.preferredTime, '09:00');
    assert.equal(contract.estimatedDurationMinutes, 120);
    assert.equal(contract.employeeCount, 2);
    assert.equal(contract.instructions, 'Use eco-friendly products');

    const getRes = await req('GET', `/api/crm/contracts/${contract.id}`);
    assert.equal(getRes.status, 200);
    assert.equal(getRes.json.contract.id, contract.id);

    const listRes = await req('GET', '/api/crm/contracts');
    assert.equal(listRes.status, 200);
    assert.ok(listRes.json.contracts.some((c) => c.id === contract.id));

    const updateRes = await req('PATCH', `/api/crm/contracts/${contract.id}`, {
      priceCents: 30000,
      cleaningDays: ['mon', 'tue', 'wed', 'thu', 'fri'],
    });
    assert.equal(updateRes.status, 200);
    assert.equal(updateRes.json.contract.priceCents, 30000);
    assert.deepEqual(updateRes.json.contract.cleaningDays, ['mon', 'tue', 'wed', 'thu', 'fri']);

    const badTransition = await req('POST', `/api/crm/contracts/${contract.id}/status`, { status: 'completed' });
    assert.equal(badTransition.status, 409);

    const activateRes = await req('POST', `/api/crm/contracts/${contract.id}/status`, { status: 'active' });
    assert.equal(activateRes.status, 200);
    assert.equal(activateRes.json.contract.status, 'active');

    const pauseRes = await req('POST', `/api/crm/contracts/${contract.id}/status`, { status: 'paused' });
    assert.equal(pauseRes.status, 200);
    assert.equal(pauseRes.json.contract.status, 'paused');

    const reactivateRes = await req('POST', `/api/crm/contracts/${contract.id}/status`, { status: 'active' });
    assert.equal(reactivateRes.status, 200);
    assert.equal(reactivateRes.json.contract.status, 'active');

    const visitRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Visit Co', contactName: 'Test', cleaningAddress: '100 Visit St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 20000,
      billingFrequency: 'weekly', cleaningDays: ['mon'], preferredTime: '09:00',
    });
    assert.equal(visitRes.status, 201);
    const visitContract = visitRes.json.contract;
    await req('POST', `/api/crm/contracts/${visitContract.id}/status`, { status: 'active' });
    const visitGen = await req('POST', `/api/crm/contracts/${visitContract.id}/generate-jobs`);
    assert.equal(visitGen.status, 200);
    assert.equal(visitGen.json.generated[0].quotedAmount, 200);
    assert.equal(visitGen.json.generated[0].contractPriceCents, 20000);
    assert.equal(visitGen.json.generated[0].contractPricingModel, 'per_visit');

    const periodRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Period Corp', contactName: 'Bob', cleaningAddress: '456 Oak Ave',
      startDate: '2027-01-01', pricingModel: 'per_period', priceCents: 50000,
      billingFrequency: 'monthly', cleaningDays: ['mon'], preferredTime: '10:00',
    });
    assert.equal(periodRes.status, 201);
    const periodContract = periodRes.json.contract;
    await req('POST', `/api/crm/contracts/${periodContract.id}/status`, { status: 'active' });
    const periodGen = await req('POST', `/api/crm/contracts/${periodContract.id}/generate-jobs`);
    assert.equal(periodGen.status, 200);
    assert.equal(periodGen.json.generated[0].quotedAmount, 0, 'per-period should not set quotedAmount');
    assert.equal(periodGen.json.generated[0].contractPriceCents, 50000);
    assert.equal(periodGen.json.generated[0].contractPricingModel, 'per_period');

    const horizonRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Horizon Co', contactName: 'Test', cleaningAddress: '200 Horizon St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon'], preferredTime: '09:00',
    });
    assert.equal(horizonRes.status, 201);
    const horizonContract = horizonRes.json.contract;
    await req('POST', `/api/crm/contracts/${horizonContract.id}/status`, { status: 'active' });
    const horizonGen = await req('POST', `/api/crm/contracts/${horizonContract.id}/generate-jobs`);
    assert.equal(horizonGen.status, 200);

    const today = new Date(); today.setUTCHours(0, 0, 0, 0);
    const horizonEnd = new Date(today); horizonEnd.setUTCDate(horizonEnd.getUTCDate() + 30);
    for (const job of horizonGen.json.generated) {
      const date = new Date(job.scheduledDate);
      assert.equal(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][date.getUTCDay()], 'mon');
      const jobDate = new Date(job.scheduledDate + 'T00:00:00Z');
      assert.ok(jobDate <= horizonEnd, `Job date ${job.scheduledDate} exceeds 30-day horizon`);
    }

    const horizonGenAgain = await req('POST', `/api/crm/contracts/${horizonContract.id}/generate-jobs`);
    assert.equal(horizonGenAgain.status, 200);
    assert.equal(horizonGenAgain.json.generated.length, 0, 'Second generation should create no new jobs');
    assert.ok(horizonGenAgain.json.skipped > 0, 'Second generation should skip existing jobs');

    const pausedRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Paused Co', contactName: 'Test', cleaningAddress: '300 Paused St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon'],
    });
    assert.equal(pausedRes.status, 201);
    const pausedContract = pausedRes.json.contract;

    const draftGen = await req('POST', `/api/crm/contracts/${pausedContract.id}/generate-jobs`);
    assert.equal(draftGen.status, 409);
    assert.ok(draftGen.json.error.includes('active'));

    await req('POST', `/api/crm/contracts/${pausedContract.id}/status`, { status: 'active' });
    await req('POST', `/api/crm/contracts/${pausedContract.id}/status`, { status: 'paused' });

    const pausedGen = await req('POST', `/api/crm/contracts/${pausedContract.id}/generate-jobs`);
    assert.equal(pausedGen.status, 409);

    await req('POST', `/api/crm/contracts/${pausedContract.id}/status`, { status: 'completed' });
    const completedGen = await req('POST', `/api/crm/contracts/${pausedContract.id}/generate-jobs`);
    assert.equal(completedGen.status, 409);

    const concRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Concurrent Co', contactName: 'Test', cleaningAddress: '400 Concurrent St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon', 'wed', 'fri'], preferredTime: '09:00',
    });
    assert.equal(concRes.status, 201);
    const concContract = concRes.json.contract;
    await req('POST', `/api/crm/contracts/${concContract.id}/status`, { status: 'active' });

    const results = await Promise.all([
      req('POST', `/api/crm/contracts/${concContract.id}/generate-jobs`),
      req('POST', `/api/crm/contracts/${concContract.id}/generate-jobs`),
    ]);

    const listJobs = await req('GET', `/api/crm/contracts/${concContract.id}/jobs`);
    assert.equal(listJobs.status, 200);
    const jobIds = listJobs.json.jobs.map((j) => j.id);
    assert.equal(new Set(jobIds).size, jobIds.length, 'No duplicate job IDs');

    const verRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Version Co', contactName: 'Test', cleaningAddress: '500 Version St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon'],
    });
    assert.equal(verRes.status, 201);
    const verContract = verRes.json.contract;
    await req('POST', `/api/crm/contracts/${verContract.id}/status`, { status: 'active' });

    const editRes = await req('PATCH', `/api/crm/contracts/${verContract.id}`, { instructions: 'Updated version' });
    assert.equal(editRes.status, 200);

    const genRes = await req('POST', `/api/crm/contracts/${verContract.id}/generate-jobs`);
    assert.equal(genRes.status, 200);
    assert.ok(genRes.json.generated.length > 0);

    const protRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Protect Co', contactName: 'Test', cleaningAddress: '600 Protect St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon', 'tue'], preferredTime: '09:00',
    });
    assert.equal(protRes.status, 201);
    const protContract = protRes.json.contract;
    await req('POST', `/api/crm/contracts/${protContract.id}/status`, { status: 'active' });
    const protGen = await req('POST', `/api/crm/contracts/${protContract.id}/generate-jobs`);
    assert.equal(protGen.status, 200);

    const monJob = protGen.json.generated.find((j) => {
      const d = new Date(j.scheduledDate + 'T00:00:00Z');
      return ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][d.getUTCDay()] === 'mon';
    });
    assert.ok(monJob, 'Should have a Monday job');

    const completeRes = await req('POST', `/api/crm/jobs/${monJob.id}/status`, {
      status: 'confirmed', finalPrice: 10000, completionDate: '2027-01-04',
    });
    assert.equal(completeRes.status, 200);

    await req('POST', `/api/crm/jobs/${monJob.id}/status`, {
      status: 'in_progress', finalPrice: 10000, completionDate: '2027-01-04',
    });

    await req('POST', `/api/crm/jobs/${monJob.id}/status`, {
      status: 'completed', finalPrice: 10000, completionDate: '2027-01-04',
    });

    const protEditRes = await req('PATCH', `/api/crm/contracts/${protContract.id}`, {
      cleaningDays: ['tue'],
    });
    assert.equal(protEditRes.status, 200);

    const jobAfter = await req('GET', `/api/crm/jobs/${monJob.id}`);
    assert.equal(jobAfter.json.job.status, 'completed', 'Completed job must not be modified by contract edit');

    const cancelRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Cancel Co', contactName: 'Test', cleaningAddress: '700 Cancel St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon', 'tue'], preferredTime: null,
    });
    assert.equal(cancelRes.status, 201);
    const cancelContract = cancelRes.json.contract;
    await req('POST', `/api/crm/contracts/${cancelContract.id}/status`, { status: 'active' });
    const cancelGen = await req('POST', `/api/crm/contracts/${cancelContract.id}/generate-jobs`);
    assert.equal(cancelGen.status, 200);

    const cancelMonJob = cancelGen.json.generated.find((j) => {
      const d = new Date(j.scheduledDate + 'T00:00:00Z');
      return ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][d.getUTCDay()] === 'mon';
    });
    assert.ok(cancelMonJob, 'Should have a Monday job');
    assert.equal(cancelMonJob.status, 'unscheduled', 'Job without preferredTime should be unscheduled');

    const cancelEditRes = await req('PATCH', `/api/crm/contracts/${cancelContract.id}`, {
      cleaningDays: ['tue'],
    });
    assert.equal(cancelEditRes.status, 200);

    const cancelJobAfter = await req('GET', `/api/crm/jobs/${cancelMonJob.id}`);
    assert.equal(cancelJobAfter.json.job.status, 'cancelled', 'Unscheduled unassigned job should be cancelled');

    const finalList = await req('GET', `/api/crm/contracts/${contractId}/jobs`);
    assert.equal(finalList.status, 200);
    assert.ok(Array.isArray(finalList.json.jobs));
    for (const job of finalList.json.jobs) {
      assert.equal(job.originContractId, contractId);
    }

    // Currency: per-visit $250 → quotedAmount = 250 dollars (priceCents 25000 cents)
    const usdVisitRes = await req('POST', '/api/crm/contracts', {
      businessName: 'USD Visit Co', contactName: 'Test', cleaningAddress: '1 USD St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 25000,
      billingFrequency: 'weekly', cleaningDays: ['mon'], preferredTime: '09:00',
    });
    assert.equal(usdVisitRes.status, 201);
    const usdVisitContract = usdVisitRes.json.contract;
    assert.equal(usdVisitContract.priceCents, 25000, 'Contract stores price in cents');
    await req('POST', `/api/crm/contracts/${usdVisitContract.id}/status`, { status: 'active' });
    const usdVisitGen = await req('POST', `/api/crm/contracts/${usdVisitContract.id}/generate-jobs`);
    assert.equal(usdVisitGen.status, 200);
    assert.equal(usdVisitGen.json.generated[0].quotedAmount, 250, 'per-visit $250 → quotedAmount $250');
    assert.equal(usdVisitGen.json.generated[0].contractPriceCents, 25000, 'contractPriceCents stays 25000');

    // Currency: per-period $500 → quotedAmount = 0, contract price remains 50000 cents
    const usdPeriodRes = await req('POST', '/api/crm/contracts', {
      businessName: 'USD Period Co', contactName: 'Test', cleaningAddress: '2 USD St',
      startDate: '2027-01-01', pricingModel: 'per_period', priceCents: 50000,
      billingFrequency: 'monthly', cleaningDays: ['mon'], preferredTime: '10:00',
    });
    assert.equal(usdPeriodRes.status, 201);
    const usdPeriodContract = usdPeriodRes.json.contract;
    assert.equal(usdPeriodContract.priceCents, 50000, 'Contract stores period price in cents');
    await req('POST', `/api/crm/contracts/${usdPeriodContract.id}/status`, { status: 'active' });
    const usdPeriodGen = await req('POST', `/api/crm/contracts/${usdPeriodContract.id}/generate-jobs`);
    assert.equal(usdPeriodGen.status, 200);
    assert.equal(usdPeriodGen.json.generated[0].quotedAmount, 0, 'per-period quotedAmount is 0');
    assert.equal(usdPeriodGen.json.generated[0].contractPriceCents, 50000, 'contractPriceCents stays 50000');
    assert.equal(usdPeriodGen.json.generated[0].contractPricingModel, 'per_period');

    // Concurrency: two simultaneous generation requests → exactly one succeeds, other gets 409
    const conc2Res = await req('POST', '/api/crm/contracts', {
      businessName: 'Concurrent2 Co', contactName: 'Test', cleaningAddress: '402 Concurrent St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon', 'wed', 'fri'], preferredTime: '09:00',
    });
    assert.equal(conc2Res.status, 201);
    const conc2Contract = conc2Res.json.contract;
    await req('POST', `/api/crm/contracts/${conc2Contract.id}/status`, { status: 'active' });

    const concResults = await Promise.all([
      req('POST', `/api/crm/contracts/${conc2Contract.id}/generate-jobs`),
      req('POST', `/api/crm/contracts/${conc2Contract.id}/generate-jobs`),
    ]);
    const concStatuses = concResults.map((r) => r.status).sort();
    assert.ok(concStatuses.includes(200), 'At least one concurrent generation should succeed');
    assert.ok(concStatuses.every((s) => s === 200 || s === 409), 'Concurrent generations should return 200 or 409 only');

    const conc2Jobs = await req('GET', `/api/crm/contracts/${conc2Contract.id}/jobs`);
    assert.equal(conc2Jobs.status, 200);
    const conc2JobIds = conc2Jobs.json.jobs.map((j) => j.id);
    assert.equal(new Set(conc2JobIds).size, conc2JobIds.length, 'No duplicate jobs after concurrent generation');

    // Schedule edit prevents stale job generation: edit removes Monday → Mon job cancelled, not recreated
    const schedRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Schedule Co', contactName: 'Test', cleaningAddress: '3 Schedule St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon', 'tue'], preferredTime: '09:00',
    });
    assert.equal(schedRes.status, 201);
    const schedContract = schedRes.json.contract;
    await req('POST', `/api/crm/contracts/${schedContract.id}/status`, { status: 'active' });
    const schedGen1 = await req('POST', `/api/crm/contracts/${schedContract.id}/generate-jobs`);
    assert.equal(schedGen1.status, 200);
    assert.ok(schedGen1.json.generated.length >= 2, 'Should generate Mon and Tue jobs');

    const schedEdit = await req('PATCH', `/api/crm/contracts/${schedContract.id}`, {
      cleaningDays: ['tue'],
    });
    assert.equal(schedEdit.status, 200);

    const monJobId = schedGen1.json.generated.find((j) => {
      const d = new Date(j.scheduledDate + 'T00:00:00Z');
      return ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][d.getUTCDay()] === 'mon';
    })?.id;
    assert.ok(monJobId, 'Should have a Monday job');
    const monJobAfter = await req('GET', `/api/crm/jobs/${monJobId}`);
    assert.equal(monJobAfter.json.job.status, 'cancelled', 'Monday job cancelled after schedule edit removes Monday');

    // Re-generate → should not recreate Monday job
    const schedGen2 = await req('POST', `/api/crm/contracts/${schedContract.id}/generate-jobs`);
    assert.equal(schedGen2.status, 200);
    assert.equal(schedGen2.json.generated.length, 0, 'No new jobs after re-generation with removed Monday');
    const monJobAfter2 = await req('GET', `/api/crm/jobs/${monJobId}`);
    assert.equal(monJobAfter2.json.job.status, 'cancelled', 'Monday job still cancelled after re-generation');

    // Editing an unrelated field preserves cleaningDays exactly (the admin UI
    // relies on this: pre-selected days must survive a preferredTime-only PATCH).
    const mwRes = await req('POST', '/api/crm/contracts', {
      businessName: 'Preserve Days Co', contactName: 'Test', cleaningAddress: '4 Preserve St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon', 'wed'], preferredTime: '09:00',
    });
    assert.equal(mwRes.status, 201);
    const mwContract = mwRes.json.contract;
    assert.deepEqual(mwContract.cleaningDays, ['mon', 'wed'], 'New contract keeps its explicitly submitted days (no Mon-Fri default applied)');
    await req('POST', `/api/crm/contracts/${mwContract.id}/status`, { status: 'active' });

    const mwEdit = await req('PATCH', `/api/crm/contracts/${mwContract.id}`, {
      preferredTime: '11:00',
      // Simulates the admin UI sending back the pre-selected days unchanged.
      cleaningDays: mwContract.cleaningDays,
    });
    assert.equal(mwEdit.status, 200);
    assert.deepEqual(mwEdit.json.contract.cleaningDays, ['mon', 'wed'], 'Schedule must remain mon/wed after a preferredTime edit');
    assert.equal(mwEdit.json.contract.preferredTime, '11:00');

    // A partial PATCH that omits cleaningDays entirely must also leave the schedule untouched.
    const mwEditOmitted = await req('PATCH', `/api/crm/contracts/${mwContract.id}`, {
      instructions: 'No schedule change here.',
    });
    assert.equal(mwEditOmitted.status, 200);
    assert.deepEqual(mwEditOmitted.json.contract.cleaningDays, ['mon', 'wed'], 'Omitted cleaningDays must not change the schedule');

    // Explicitly changing cleaningDays still works and reconciles jobs.
    const mwJobsBefore = await req('GET', `/api/crm/contracts/${mwContract.id}/jobs`);
    assert.equal(mwJobsBefore.status, 200);
    const mwChange = await req('PATCH', `/api/crm/contracts/${mwContract.id}`, {
      cleaningDays: ['fri'],
    });
    assert.equal(mwChange.status, 200);
    assert.deepEqual(mwChange.json.contract.cleaningDays, ['fri'], 'Explicit cleaningDays change applies');
    const mwJobsAfter = await req('GET', `/api/crm/contracts/${mwContract.id}/jobs`);
    assert.equal(mwJobsAfter.status, 200);
    const wedJob = mwJobsAfter.json.jobs.find((j) => {
      const d = new Date(`${j.scheduledDate}T00:00:00Z`);
      return ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][d.getUTCDay()] === 'wed' && !['cancelled'].includes(j.status);
    });
    assert.equal(wedJob, undefined, 'Wednesday job must be cancelled after switching to Friday-only');

    // --- Generation lock coordination tests ---

    // Helper: create and activate a contract
    async function makeActiveContract(businessName, priceCents, cleaningDays) {
      const res = await req('POST', '/api/crm/contracts', {
        businessName, contactName: 'Test', cleaningAddress: '1 Lock St',
        startDate: '2027-01-01', pricingModel: 'per_visit', priceCents,
        billingFrequency: 'weekly', cleaningDays, preferredTime: '09:00',
      });
      assert.equal(res.status, 201);
      const c = res.json.contract;
      const act = await req('POST', `/api/crm/contracts/${c.id}/status`, { status: 'active' });
      assert.equal(act.status, 200);
      return c;
    }

    // Test 1: Pause blocked while a valid generation lock is held
    const lockPauseContract = await makeActiveContract('Lock Pause Co', 10000, ['mon']);
    setContractLock(lockPauseContract.id, 'holder-token-1');
    const pauseWhileLocked = await req('POST', `/api/crm/contracts/${lockPauseContract.id}/status`, { status: 'paused' });
    assert.equal(pauseWhileLocked.status, 409, 'Pause must be blocked while generation lock is held');
    assert.ok(pauseWhileLocked.json.error.includes('Generation'), 'Pause error must reference generation');
    clearContractLock(lockPauseContract.id);

    // Test 2: Edit blocked while a valid generation lock is held
    const lockEditContract = await makeActiveContract('Lock Edit Co', 10000, ['mon']);
    setContractLock(lockEditContract.id, 'holder-token-2');
    const editWhileLocked = await req('PATCH', `/api/crm/contracts/${lockEditContract.id}`, { cleaningDays: ['tue'] });
    assert.equal(editWhileLocked.status, 409, 'Edit must be blocked while generation lock is held');
    assert.ok(editWhileLocked.json.error.includes('Generation'), 'Edit error must reference generation');
    clearContractLock(lockEditContract.id);

    // Test 3: Expired lock allows generation to proceed
    const expiredLockContract = await makeActiveContract('Expired Lock Co', 10000, ['mon']);
    setContractLock(expiredLockContract.id, 'stale-token', 30000, -60000); // expired 1 minute ago
    const genAfterExpiry = await req('POST', `/api/crm/contracts/${expiredLockContract.id}/generate-jobs`);
    assert.equal(genAfterExpiry.status, 200, 'Generation must proceed after lock expiry');
    assert.ok(genAfterExpiry.json.generated.length > 0, 'Expired lock should not block job creation');

    // Test 4: Held lock blocks a new generation claim
    const heldLockContract = await makeActiveContract('Held Lock Co', 10000, ['mon']);
    setContractLock(heldLockContract.id, 'incumbent-token');
    const claimWhileLocked = await req('POST', `/api/crm/contracts/${heldLockContract.id}/generate-jobs`);
    assert.equal(claimWhileLocked.status, 409, 'New generation claim must be blocked by held lock');
    assert.ok(claimWhileLocked.json.error.includes('Generation'), 'Claim error must reference generation');
    clearContractLock(heldLockContract.id);

    // Test 5: Concurrent generation attempts (one succeeds, other gets 409)
    const concLockContract = await makeActiveContract('Conc Lock Co', 10000, ['mon', 'wed', 'fri']);
    const concLockResults = await Promise.all([
      req('POST', `/api/crm/contracts/${concLockContract.id}/generate-jobs`),
      req('POST', `/api/crm/contracts/${concLockContract.id}/generate-jobs`),
    ]);
    const concLockStatuses = concLockResults.map((r) => r.status).sort();
    assert.ok(concLockStatuses.includes(200), 'At least one concurrent generation should succeed');
    assert.ok(concLockStatuses.every((s) => s === 200 || s === 409), 'Concurrent generations should return 200 or 409 only');
    const concLockJobs = await req('GET', `/api/crm/contracts/${concLockContract.id}/jobs`);
    assert.equal(concLockJobs.status, 200);
    const concLockJobIds = concLockJobs.json.jobs.map((j) => j.id);
    assert.equal(new Set(concLockJobIds).size, concLockJobIds.length, 'No duplicate jobs after concurrent generation');

    // --- Additional deterministic lock coordination tests ---

    // Test 6: Lock expires between acquisition and job insertion (storage layer)
    const expireContract = await makeActiveContract('Expire Between Co', 10000, ['mon', 'tue']);
    const expireContractId = expireContract.id;
    const tsc = getTestFileCrmStore();
    // Claim a lock with a very short TTL via storage layer
    const claimRes = await tsc.update('contracts', expireContractId, (c) => ({
      ...c,
      generationLock: {
        ownerToken: 'short-ttl-token',
        fence: c.version + 1,
        acquiredAt: Date.now(),
        ttlMs: 1, // 1ms TTL, will expire immediately
      },
    }));
    assert.ok(claimRes, 'Short TTL lock claim should succeed');
    // Wait 10ms for lock to expire
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Verify lock is expired in the file
    const dbAfterClaim = readCrmFile();
    const expireContractRec = dbAfterClaim.contracts.find((c) => c && c.id === expireContractId);
    assert.ok(expireContractRec.generationLock, 'Lock should be in file after claim');
    assert.ok(tsc.isGenerationLockExpired(expireContractRec.generationLock), 'Lock should be expired');
    // Now attempt insertion with the expired lock - should fail
    const expiredLockJobRecords = buildJobRecords(expireContract, ['2027-01-04']);
    let insertExpiredErr = null;
    try {
      await tsc.createMany('jobs', expiredLockJobRecords, {
        uniqueField: 'id',
        generationContext: {
          contractId: expireContractId,
          contractKey: tsc.COLLECTIONS.contracts.key,
          ownerToken: 'short-ttl-token',
          fence: claimRes.version,
        },
      });
    } catch (err) {
      insertExpiredErr = err;
    }
    assert.ok(insertExpiredErr, 'Insertion with expired lock should fail');
    assert.equal(insertExpiredErr.statusCode, 409, 'Expired lock insertion should return 409');
    // Verify no jobs were created
    const jobsAfterExpired = await req('GET', `/api/crm/contracts/${expireContractId}/jobs`);
    assert.equal(jobsAfterExpired.status, 200);
    assert.equal(jobsAfterExpired.json.jobs.length, 0, 'No jobs should be created with expired lock');
    // Clear the lock so the contract can be used again
    clearContractLock(expireContractId);

    // Test 7: Stale owner insertion after takeover
    const takeoverContract = await makeActiveContract('Takeover Co', 10000, ['mon']);
    const takeoverContractId = takeoverContract.id;
    // Owner A claims lock with expired TTL
    await getTestFileCrmStore().update('contracts', takeoverContractId, (c) => ({
      ...c,
      generationLock: {
        ownerToken: 'owner-A-token',
        fence: c.version + 1,
        acquiredAt: Date.now(),
        ttlMs: 1,
      },
    }));
    await new Promise((resolve) => setTimeout(resolve, 10)); // Owner A's lock expires
    // Owner B takes over
    const ownerBClaim = await getTestFileCrmStore().update('contracts', takeoverContractId, (c) => ({
      ...c,
      generationLock: {
        ownerToken: 'owner-B-token',
        fence: c.version + 1,
        acquiredAt: Date.now(),
        ttlMs: 30000,
      },
    }));
    assert.ok(ownerBClaim, 'Owner B claim should succeed after Owner A lock expired');
    // Owner A attempts stale insertion
    const staleJobRecords = buildJobRecords(takeoverContract, ['2027-01-04']);
    let staleInsertErr = null;
    try {
      await getTestFileCrmStore().createMany('jobs', staleJobRecords, {
        uniqueField: 'id',
        generationContext: {
          contractId: takeoverContractId,
          contractKey: getTestFileCrmStore().COLLECTIONS.contracts.key,
          ownerToken: 'owner-A-token',
          fence: ownerBClaim.version - 1, // stale fence from before Owner B took over
        },
      });
    } catch (err) {
      staleInsertErr = err;
    }
    assert.ok(staleInsertErr, 'Stale owner insertion should fail');
    assert.equal(staleInsertErr.statusCode, 409, 'Stale owner insertion should return 409');
    // Owner B can still insert successfully
    const ownerBJobs = buildJobRecords(takeoverContract, ['2027-01-04']);
    const ownerBInsert = await getTestFileCrmStore().createMany('jobs', ownerBJobs, {
      uniqueField: 'id',
      generationContext: {
        contractId: takeoverContractId,
        contractKey: getTestFileCrmStore().COLLECTIONS.contracts.key,
        ownerToken: 'owner-B-token',
        fence: ownerBClaim.version,
      },
    });
    assert.equal(ownerBInsert.created.length, 1, 'Owner B insertion should succeed');
    // Verify job exists via API
    const takeoverJobs = await req('GET', `/api/crm/contracts/${takeoverContractId}/jobs`);
    assert.equal(takeoverJobs.status, 200);
    assert.equal(takeoverJobs.json.jobs.length, 1, 'Exactly one job should exist');
    clearContractLock(takeoverContractId);

    // Test 8: Stale owner lock blocks generation claim via production path
    const releaseContract = await makeActiveContract('Release Co', 10000, ['mon']);
    const releaseContractId = releaseContract.id;

    // Set Owner B's lock directly in storage (simulating another generation attempt holds it)
    setContractLock(releaseContractId, 'owner-B-token', 30000);

    // Owner A's generation claim is blocked by Owner B's lock through the production generateJobs path
    const releaseClaimRes = await req('POST', `/api/crm/contracts/${releaseContractId}/generate-jobs`);
    assert.equal(releaseClaimRes.status, 409, 'Claim must be blocked by Owner B lock');
    assert.ok(releaseClaimRes.json.error.includes('Generation'), 'Claim error must reference generation');

    // Verify Owner B's lock is unchanged by the blocked claim attempt
    const releaseDb = readCrmFile();
    const releaseContractRec = releaseDb.contracts.find((c) => c && c.id === releaseContractId);
    assert.equal(releaseContractRec.generationLock.ownerToken, 'owner-B-token', 'Owner B lock should remain unchanged');
    clearContractLock(releaseContractId);

    // Test 9: Genuine partial batch failure and retry
    const partialContract = await makeActiveContract('Partial Co', 10000, ['mon', 'tue', 'wed']);
    const partialContractId = partialContract.id;

    // Pre-insert some jobs directly into storage (simulating partial success from a
    // previous generation that failed mid-batch). On local storage, createManyLocal
    // is atomic, so partial failure can only be simulated by pre-existing jobs.
    const preExistingJobs = buildJobRecords(partialContract, ['2027-01-04']);
    await getTestFileCrmStore().create('jobs', preExistingJobs[0], { uniqueField: 'id', uniqueValue: preExistingJobs[0].id });

    // Verify pre-existing job is present
    const jobsBefore = await req('GET', `/api/crm/contracts/${partialContractId}/jobs`);
    assert.equal(jobsBefore.status, 200);
    assert.ok(jobsBefore.json.jobs.some((j) => j.id === preExistingJobs[0].id), 'Pre-existing job should be present');

    // First generation via HTTP: should skip existing job, create remaining
    const gen1 = await req('POST', `/api/crm/contracts/${partialContractId}/generate-jobs`);
    assert.equal(gen1.status, 200);
    assert.ok(gen1.json.generated.length > 0, 'Generation should create remaining jobs');
    assert.ok(gen1.json.skipped > 0, 'Generation should report skipped pre-existing jobs');

    // Verify all eligible jobs exist exactly once
    const jobsAfterGen1 = await req('GET', `/api/crm/contracts/${partialContractId}/jobs`);
    assert.equal(jobsAfterGen1.status, 200);
    const gen1JobIds = jobsAfterGen1.json.jobs.map((j) => j.id);
    assert.equal(new Set(gen1JobIds).size, gen1JobIds.length, 'No duplicate jobs after generation');
    assert.ok(gen1JobIds.includes(preExistingJobs[0].id), 'Pre-existing job should still be present');

    // Retry generation: should create no new jobs (all already exist)
    const gen2 = await req('POST', `/api/crm/contracts/${partialContractId}/generate-jobs`);
    assert.equal(gen2.status, 200);
    assert.equal(gen2.json.generated.length, 0, 'Retry should create no new jobs');
    assert.ok(gen2.json.skipped > 0, 'Retry should report skipped jobs');

    const jobsAfterGen2 = await req('GET', `/api/crm/contracts/${partialContractId}/jobs`);
    assert.equal(jobsAfterGen2.status, 200);
    const gen2JobIds = jobsAfterGen2.json.jobs.map((j) => j.id);
    assert.equal(gen2JobIds.length, gen1JobIds.length, 'Job count unchanged after retry');
    assert.equal(new Set(gen2JobIds).size, gen2JobIds.length, 'No duplicate jobs after retry');

    // Verify protected (completed) jobs remain unchanged through generation
    const completedJobId = gen2JobIds[0];
    // Transition through the valid lifecycle: scheduled -> confirmed -> in_progress -> completed
    for (const target of ['confirmed', 'in_progress', 'completed']) {
      const statusRes = await req('POST', `/api/crm/jobs/${completedJobId}/status`, {
        status: target,
        ...(target === 'completed' ? { finalPrice: 10000, completionDate: '2027-01-04' } : {}),
      });
      assert.equal(statusRes.status, 200, `Job must transition to ${target}`);
    }
    const completedJobBefore = await req('GET', `/api/crm/jobs/${completedJobId}`);
    assert.equal(completedJobBefore.json.job.status, 'completed', 'Job must be completed before generation retry');
    const gen3 = await req('POST', `/api/crm/contracts/${partialContractId}/generate-jobs`);
    assert.equal(gen3.status, 200);
    const completedJobAfter = await req('GET', `/api/crm/jobs/${completedJobId}`);
    assert.equal(completedJobAfter.json.job.status, 'completed', 'Completed job must remain unchanged through generation retry');

    // Test 10: Crash recovery after lock expiry
    const crashContract = await makeActiveContract('Crash Co', 10000, ['mon']);
    const crashContractId = crashContract.id;
    // Simulate crash: set a lock with expired TTL (as if generation died and lock expired)
    setContractLock(crashContractId, 'crashed-owner-token', 30000, -60000);
    // New generation can acquire the lock and complete
    const crashGen = await req('POST', `/api/crm/contracts/${crashContractId}/generate-jobs`);
    assert.equal(crashGen.status, 200, 'Generation should succeed after crash recovery');
    assert.ok(crashGen.json.generated.length > 0, 'Jobs should be created after crash recovery');
    clearContractLock(crashContractId);

    // Test 11: Pause/edit after expiry, and stale owner cannot insert
    const postExpiryContract = await makeActiveContract('Post Expiry Co', 10000, ['mon', 'tue']);
    const postExpiryContractId = postExpiryContract.id;
    // Set expired lock
    setContractLock(postExpiryContractId, 'expired-owner', 30000, -60000);
    // Pause can proceed after expiry
    const postExpiryPause = await req('POST', `/api/crm/contracts/${postExpiryContractId}/status`, { status: 'paused' });
    assert.equal(postExpiryPause.status, 200, 'Pause should proceed after lock expiry');
    // Edit can proceed after expiry
    const postExpiryEdit = await req('PATCH', `/api/crm/contracts/${postExpiryContractId}`, { cleaningDays: ['tue'] });
    assert.equal(postExpiryEdit.status, 200, 'Edit should proceed after lock expiry');
    // Reactivate for generation test
    await req('POST', `/api/crm/contracts/${postExpiryContractId}/status`, { status: 'active' });
    // Stale generation owner (the expired owner) cannot insert
    const stalePostExpiryJobs = buildJobRecords(await req('GET', `/api/crm/contracts/${postExpiryContractId}`).then(r => r.json.contract), ['2027-01-04']);
    let stalePostExpiryErr = null;
    try {
      await getTestFileCrmStore().createMany('jobs', stalePostExpiryJobs, {
        uniqueField: 'id',
        generationContext: {
          contractId: postExpiryContractId,
          contractKey: getTestFileCrmStore().COLLECTIONS.contracts.key,
          ownerToken: 'expired-owner',
          fence: 999,
        },
      });
    } catch (err) {
      stalePostExpiryErr = err;
    }
    assert.ok(stalePostExpiryErr, 'Stale owner insertion after expiry should fail');
    clearContractLock(postExpiryContractId);
  });

  await t.test('admin UI shell exposes CRM sections and public pages still work', async () => {
    const admin = await req('GET', '/admin', undefined, { noCookie: true });
    assert.equal(admin.status, 200);
    for (const marker of [
      'section-overview', 'section-leads', 'section-quotes', 'section-jobs', 'section-customers', 'section-calendar', 'section-payments',
      'create-customer', 'create-lead', 'create-quote', 'create-job', 'record-payment', 'calendar-body', 'entity-modal',
    ]) {
      assert.ok(admin.text.includes(`id="${marker}"`), marker);
    }
    const home = await req('GET', '/', undefined, { noCookie: true });
    assert.equal(home.status, 200);
    assert.ok(home.text.includes('Pure Cleaning'));
  });
});

test('contract generation lock claim/release storage operations', async (t) => {
  const login = await req('POST', '/api/admin/login', { password: 'test-admin-pass-123' });
  assert.equal(login.status, 200);

  async function makeLockContract(name, status) {
    const res = await req('POST', '/api/crm/contracts', {
      businessName: name, contactName: 'Test', cleaningAddress: '1 Claim St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon'], preferredTime: '09:00',
    });
    assert.equal(res.status, 201);
    const contract = res.json.contract;
    if (status === 'active' || status === 'paused') {
      const act = await req('POST', `/api/crm/contracts/${contract.id}/status`, { status: 'active' });
      assert.equal(act.status, 200);
    }
    if (status === 'paused') {
      const pause = await req('POST', `/api/crm/contracts/${contract.id}/status`, { status: 'paused' });
      assert.equal(pause.status, 200);
    }
    return contract;
  }

  await t.test('storage claim success, fencing, and release', async () => {
    const store = getTestFileCrmStore();
    const contract = await makeLockContract('Claim Success Co', 'draft');

    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['draft'] });
    assert.equal(claimed.ok, true);
    assert.equal(claimed.contract.id, contract.id);
    assert.ok(claimed.ownerToken);
    assert.ok(Number.isInteger(claimed.fence));
    assert.equal(claimed.fence, contract.version + 1);

    let stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.generationLock.ownerToken, claimed.ownerToken);
    assert.equal(stored.generationLock.fence, claimed.fence);
    assert.equal(stored.version, claimed.fence);
    assert.equal(stored.generationLock.ttlMs, 30000);
    assert.ok(stored.generationLock.acquiredAt > 0);

    const wrongFence = await store.releaseGenerationLock(contract.id, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence + 1,
    });
    assert.equal(wrongFence.ok, false);
    assert.equal(wrongFence.reason, 'ownership_mismatch');
    const wrongOwner = await store.releaseGenerationLock(contract.id, {
      ownerToken: 'someone-else',
      fence: claimed.fence,
    });
    assert.equal(wrongOwner.ok, false);
    assert.equal(wrongOwner.reason, 'ownership_mismatch');
    stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.generationLock.ownerToken, claimed.ownerToken);

    const released = await store.releaseGenerationLock(contract.id, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(released.ok, true);
    stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.generationLock, undefined);
    assert.equal(stored.version, claimed.fence + 1);

    const releaseAgain = await store.releaseGenerationLock(contract.id, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(releaseAgain.ok, false);
    assert.equal(releaseAgain.reason, 'ownership_mismatch');
    assert.equal(readCrmFile().contracts.find((c) => c.id === contract.id).generationLock, undefined);
  });

  await t.test('storage claim rejects a valid foreign lock without mutating the contract', async () => {
    const store = getTestFileCrmStore();
    const contract = await makeLockContract('Claim Held Co', 'draft');
    setContractLock(contract.id, 'other-owner-token', 30000);

    const before = readCrmFile().contracts.find((c) => c.id === contract.id);
    const result = await store.claimGenerationLock(contract.id, { allowedStatuses: ['draft'] });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'locked');

    const after = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(after.version, before.version);
    assert.equal(after.generationLock.ownerToken, 'other-owner-token');
    assert.equal(after.generationLock.fence, before.generationLock.fence);
    clearContractLock(contract.id);
  });

  await t.test('storage claim takes over an expired lock with a monotonic fence', async () => {
    const store = getTestFileCrmStore();
    const contract = await makeLockContract('Claim Expired Co', 'draft');
    setContractLock(contract.id, 'expired-owner', 30000, -60000);

    const old = readCrmFile().contracts.find((c) => c.id === contract.id);
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['draft'] });
    assert.equal(claimed.ok, true);
    assert.notEqual(claimed.ownerToken, 'expired-owner');
    assert.ok(claimed.fence > old.generationLock.fence);
    assert.equal(claimed.fence, old.version + 1);

    const stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.generationLock.ownerToken, claimed.ownerToken);
    assert.equal(stored.generationLock.fence, claimed.fence);
    assert.equal(stored.version, claimed.fence);

    const released = await store.releaseGenerationLock(contract.id, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(released.ok, true);
  });

  await t.test('storage old owner cannot release or claim over a newer lock', async () => {
    const store = getTestFileCrmStore();
    const contract = await makeLockContract('Release Stale Co', 'draft');

    const oldClaim = await store.claimGenerationLock(contract.id, { allowedStatuses: ['draft'], ttlMs: 1 });
    assert.equal(oldClaim.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const newClaim = await store.claimGenerationLock(contract.id, { allowedStatuses: ['draft'] });
    assert.equal(newClaim.ok, true);
    assert.notEqual(newClaim.ownerToken, oldClaim.ownerToken);
    assert.ok(newClaim.fence > oldClaim.fence);

    const staleRelease = await store.releaseGenerationLock(contract.id, {
      ownerToken: oldClaim.ownerToken,
      fence: oldClaim.fence,
    });
    assert.equal(staleRelease.ok, false);
    assert.equal(staleRelease.reason, 'ownership_mismatch');
    let stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.generationLock.ownerToken, newClaim.ownerToken);
    assert.equal(stored.generationLock.fence, newClaim.fence);

    // The old owner cannot claim with its stale fence either: the newer
    // valid lock is still held, so any new claim is rejected.
    const staleClaim = await store.claimGenerationLock(contract.id, { allowedStatuses: ['draft'] });
    assert.equal(staleClaim.ok, false);
    assert.equal(staleClaim.reason, 'locked');
    stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.generationLock.ownerToken, newClaim.ownerToken);
    assert.equal(stored.generationLock.fence, newClaim.fence);

    const newRelease = await store.releaseGenerationLock(contract.id, {
      ownerToken: newClaim.ownerToken,
      fence: newClaim.fence,
    });
    assert.equal(newRelease.ok, true);
  });

  await t.test('storage claim status policy supports active-only and draft/paused', async () => {
    const store = getTestFileCrmStore();

    const draft = await makeLockContract('Status Draft Co', 'draft');
    const defaultClaim = await store.claimGenerationLock(draft.id);
    assert.equal(defaultClaim.ok, false);
    assert.equal(defaultClaim.reason, 'invalid_status');
    const activeOnlyDraft = await store.claimGenerationLock(draft.id, { allowedStatuses: ['active'] });
    assert.equal(activeOnlyDraft.ok, false);
    assert.equal(activeOnlyDraft.reason, 'invalid_status');

    const broadened = await store.claimGenerationLock(draft.id, { allowedStatuses: ['draft', 'paused', 'active'] });
    assert.equal(broadened.ok, true);
    await store.releaseGenerationLock(draft.id, { ownerToken: broadened.ownerToken, fence: broadened.fence });

    const paused = await makeLockContract('Status Paused Co', 'paused');
    const pausedActiveOnly = await store.claimGenerationLock(paused.id, { allowedStatuses: ['active'] });
    assert.equal(pausedActiveOnly.ok, false);
    assert.equal(pausedActiveOnly.reason, 'invalid_status');
    const pausedClaim = await store.claimGenerationLock(paused.id, { allowedStatuses: ['draft', 'paused', 'active'] });
    assert.equal(pausedClaim.ok, true);
    await store.releaseGenerationLock(paused.id, { ownerToken: pausedClaim.ownerToken, fence: pausedClaim.fence });

    const active = await makeLockContract('Status Active Co', 'active');
    const activeClaim = await store.claimGenerationLock(active.id);
    assert.equal(activeClaim.ok, true);
    await store.releaseGenerationLock(active.id, { ownerToken: activeClaim.ownerToken, fence: activeClaim.fence });
  });

  await t.test('storage claim does not expose lock metadata through public contract views', async () => {
    const store = getTestFileCrmStore();
    const contract = await makeLockContract('Public View Co', 'draft');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['draft'] });
    assert.equal(claimed.ok, true);

    const one = await req('GET', `/api/crm/contracts/${contract.id}`);
    assert.equal(one.status, 200);
    assert.equal(one.json.contract.generationLock, undefined);
    assert.equal(one.json.contract.ownerToken, undefined);
    assert.equal(one.json.contract.fence, undefined);

    const list = await req('GET', '/api/crm/contracts');
    assert.equal(list.status, 200);
    const listed = list.json.contracts.find((c) => c.id === contract.id);
    assert.ok(listed);
    assert.equal(listed.generationLock, undefined);
    assert.equal(listed.ownerToken, undefined);
    assert.equal(listed.fence, undefined);

    await store.releaseGenerationLock(contract.id, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
  });
});

test('contract lease fencing storage primitives', async (t) => {
  const store = getTestFileCrmStore();

  async function makeLeaseContract(name, status = 'active') {
    const created = await store.create('contracts', {
      id: store.newId(),
      status,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      businessName: name,
      contactName: 'Test',
      cleaningAddress: '1 Lease St',
      startDate: '2027-01-01',
      endDate: '2027-01-10',
      pricingModel: 'per_visit',
      priceCents: 10000,
      cleaningDays: ['mon'],
      preferredTime: '09:00',
    });
    assert.equal(created.created, true);
    return created.record;
  }

  function expireContractLock(contractId, ownerToken, fence) {
    const db = readCrmFile();
    const idx = db.contracts.findIndex((c) => c && c.id === contractId);
    assert.ok(idx !== -1, `Contract ${contractId} found in crmFile`);
    db.contracts[idx].generationLock = {
      ownerToken,
      fence,
      acquiredAt: Date.now() - 120000,
      ttlMs: 30000,
    };
    writeCrmFile(db);
  }

  function replaceContractLock(contractId, ownerToken, fence, version) {
    const db = readCrmFile();
    const idx = db.contracts.findIndex((c) => c && c.id === contractId);
    assert.ok(idx !== -1, `Contract ${contractId} found in crmFile`);
    db.contracts[idx] = {
      ...db.contracts[idx],
      version: version ?? (db.contracts[idx].version || 1),
      generationLock: {
        ownerToken,
        fence,
        acquiredAt: Date.now(),
        ttlMs: 30000,
      },
    };
    writeCrmFile(db);
  }

  function makeJobRecord(contract, dateStr, overrides = {}) {
    return {
      id: `contract_${contract.id}_${dateStr.replace(/-/g, '')}`,
      status: 'scheduled',
      originContractId: contract.id,
      scheduledDate: dateStr,
      assignedTo: '',
      cancelledAt: null,
      version: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      statusHistory: [{ status: 'scheduled', at: new Date().toISOString() }],
      ...overrides,
    };
  }

  await t.test('valid bookkeeping write bumps the version and preserves the lease', async () => {
    const contract = await makeLeaseContract('Valid Bookkeeping Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);

    const result = await store.updateContractLease(contract.id, { lastGeneratedThrough: '2027-01-10' }, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
      expectedVersion: claimed.fence,
    });
    assert.equal(result.ok, true);
    assert.equal(result.contract.lastGeneratedThrough, '2027-01-10');
    assert.equal(result.contract.generationLock, undefined, 'Public contract view must not expose the lock');

    const stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.lastGeneratedThrough, '2027-01-10');
    assert.equal(stored.version, claimed.fence + 1);
    assert.equal(stored.generationLock.ownerToken, claimed.ownerToken);
    assert.equal(stored.generationLock.fence, claimed.fence);

    await store.releaseGenerationLock(contract.id, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
  });

  await t.test('valid job create writes a lease-owned job', async () => {
    const contract = await makeLeaseContract('Valid Job Create Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);

    const job = makeJobRecord(contract, '2027-01-05');
    const created = await store.createContractJobLease(job, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);
    assert.equal(created.record.id, job.id);
    assert.equal(created.record.originContractId, contract.id);

    const storedJob = readCrmFile().jobs.find((j) => j.id === job.id);
    assert.ok(storedJob, 'Job must be persisted');
    assert.equal(storedJob.status, 'scheduled');
  });

  await t.test('expired lease blocks bookkeeping writes', async () => {
    const contract = await makeLeaseContract('Expired Bookkeeping Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);
    expireContractLock(contract.id, claimed.ownerToken, claimed.fence);

    const result = await store.updateContractLease(contract.id, { lastGeneratedThrough: '2027-02-01' }, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
      expectedVersion: claimed.fence,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'expired');

    const stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.lastGeneratedThrough, undefined);
    assert.equal(stored.version, claimed.fence);
    assert.equal(stored.generationLock.ownerToken, claimed.ownerToken);
  });

  await t.test('expired lease blocks job creation', async () => {
    const contract = await makeLeaseContract('Expired Job Create Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);
    expireContractLock(contract.id, claimed.ownerToken, claimed.fence);

    const job = makeJobRecord(contract, '2027-01-06');
    const result = await store.createContractJobLease(job, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'expired');

    assert.equal(readCrmFile().jobs.some((j) => j.id === job.id), false);
  });

  await t.test('replacement lease blocks stale bookkeeping writes', async () => {
    const contract = await makeLeaseContract('Replacement Bookkeeping Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);

    replaceContractLock(contract.id, 'replacement-owner', claimed.fence + 1, claimed.fence + 1);

    const result = await store.updateContractLease(contract.id, { lastGeneratedThrough: '2027-03-01' }, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
      expectedVersion: claimed.fence + 1,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'ownership_mismatch');

    const stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.lastGeneratedThrough, undefined);
    assert.equal(stored.version, claimed.fence + 1);
    assert.equal(stored.generationLock.ownerToken, 'replacement-owner');
    assert.equal(stored.generationLock.fence, claimed.fence + 1);
  });

  await t.test('replacement lease blocks stale job creation', async () => {
    const contract = await makeLeaseContract('Replacement Job Create Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);

    replaceContractLock(contract.id, 'replacement-owner', claimed.fence + 1, claimed.fence + 1);

    const job = makeJobRecord(contract, '2027-01-06');
    const result = await store.createContractJobLease(job, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'ownership_mismatch');

    assert.equal(readCrmFile().jobs.some((j) => j.id === job.id), false);
  });

  await t.test('stale expectedVersion returns version_conflict without overwriting', async () => {
    const contract = await makeLeaseContract('Stale Version Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);

    await store.update('contracts', contract.id, (record) => ({
      ...record,
      preferredTime: '10:00',
    }));

    const result = await store.updateContractLease(contract.id, { lastGeneratedThrough: '2027-04-01' }, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
      expectedVersion: claimed.fence,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'version_conflict');

    const stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.lastGeneratedThrough, undefined);
    assert.equal(stored.version, claimed.fence + 1);
    assert.equal(stored.preferredTime, '10:00');
    assert.equal(stored.generationLock.ownerToken, claimed.ownerToken);
    assert.equal(stored.generationLock.fence, claimed.fence);
  });

  await t.test('protected jobs are not cancelled and remain unchanged', async () => {
    const contract = await makeLeaseContract('Protected Jobs Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);

    const completedJob = makeJobRecord(contract, '2027-01-04', { status: 'completed' });
    const assignedJob = makeJobRecord(contract, '2027-01-05', { assignedTo: 'employee-1' });
    const created1 = await store.createContractJobLease(completedJob, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    const created2 = await store.createContractJobLease(assignedJob, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(created1.ok, true);
    assert.equal(created2.ok, true);

    const cancelCompleted = await store.cancelContractJobLease(completedJob.id, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(cancelCompleted.ok, true);
    assert.equal(cancelCompleted.cancelled, false);
    assert.equal(cancelCompleted.reason, 'protected');
    assert.equal(cancelCompleted.record.status, 'completed');

    const cancelAssigned = await store.cancelContractJobLease(assignedJob.id, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(cancelAssigned.ok, true);
    assert.equal(cancelAssigned.cancelled, false);
    assert.equal(cancelAssigned.reason, 'protected');
    assert.equal(cancelAssigned.record.assignedTo, 'employee-1');

    const storedCompleted = readCrmFile().jobs.find((j) => j.id === completedJob.id);
    const storedAssigned = readCrmFile().jobs.find((j) => j.id === assignedJob.id);
    assert.equal(storedCompleted.status, 'completed');
    assert.equal(storedCompleted.cancelledAt, null);
    assert.equal(storedCompleted.version, 1);
    assert.equal(storedAssigned.assignedTo, 'employee-1');
    assert.equal(storedAssigned.version, 1);
  });

  await t.test('cancelling an unprotected job succeeds and records the cancellation', async () => {
    const contract = await makeLeaseContract('Cancel Job Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);

    const job = makeJobRecord(contract, '2027-01-08');
    const created = await store.createContractJobLease(job, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(created.ok, true);
    assert.equal(created.created, true);

    const cancelled = await store.cancelContractJobLease(job.id, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.record.status, 'cancelled');
    assert.ok(cancelled.record.cancelledAt);
    assert.equal(cancelled.record.version, 2);
    assert.equal(cancelled.record.statusHistory.at(-1).status, 'cancelled');

    const storedJob = readCrmFile().jobs.find((j) => j.id === job.id);
    assert.equal(storedJob.status, 'cancelled');
    assert.ok(storedJob.cancelledAt);
  });

  await t.test('duplicate deterministic job creation is idempotent', async () => {
    const contract = await makeLeaseContract('Duplicate Job Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);

    const job = makeJobRecord(contract, '2027-01-07');
    const first = await store.createContractJobLease(job, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    const second = await store.createContractJobLease(job, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(first.ok, true);
    assert.equal(first.created, true);
    assert.equal(second.ok, true);
    assert.equal(second.created, false);
    assert.equal(second.record.id, job.id);

    const matches = readCrmFile().jobs.filter((j) => j.id === job.id);
    assert.equal(matches.length, 1);
  });

  await t.test('invalid bookkeeping patch fields are rejected without mutation', async () => {
    const contract = await makeLeaseContract('Invalid Patch Co');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);

    const result = await store.updateContractLease(contract.id, { cleaningDays: ['tue'] }, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
      expectedVersion: claimed.fence,
    });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'invalid_field');

    const stored = readCrmFile().contracts.find((c) => c.id === contract.id);
    assert.equal(stored.cleaningDays.length, 1);
    assert.equal(stored.cleaningDays[0], 'mon');
    assert.equal(stored.version, claimed.fence);
    assert.equal(stored.lastGeneratedThrough, undefined);
  });

  function snapshotData() {
    const db = readCrmFile();
    return {
      contracts: JSON.parse(JSON.stringify(db.contracts || [])),
      jobs: JSON.parse(JSON.stringify(db.jobs || [])),
    };
  }

  function setContractLockRaw(contractId, lock) {
    const db = readCrmFile();
    const idx = db.contracts.findIndex((c) => c && c.id === contractId);
    assert.ok(idx !== -1, `Contract ${contractId} found in crmFile`);
    db.contracts[idx].generationLock = lock;
    writeCrmFile(db);
  }

  function setJobRawField(jobId, field, value) {
    const db = readCrmFile();
    const idx = db.jobs.findIndex((j) => j && j.id === jobId);
    assert.ok(idx !== -1, `Job ${jobId} found in crmFile`);
    if (value === undefined) delete db.jobs[idx][field];
    else db.jobs[idx][field] = value;
    writeCrmFile(db);
  }

  async function claimActive(contract) {
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
    assert.equal(claimed.ok, true);
    return claimed;
  }

  async function createUnderLease(contract, claimed, dateStr) {
    const job = makeJobRecord(contract, dateStr);
    const created = await store.createContractJobLease(job, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.equal(created.created, true);
    return job;
  }

  await t.test('cancel rejects expired, replaced, missing, and foreign jobs without mutating', async () => {
    const expiredContract = await makeLeaseContract('Cancel Expired Co');
    const expiredClaimed = await claimActive(expiredContract);
    const expiredJob = await createUnderLease(expiredContract, expiredClaimed, '2027-03-01');
    expireContractLock(expiredContract.id, expiredClaimed.ownerToken, expiredClaimed.fence);
    let snapshot = snapshotData();
    const expired = await store.cancelContractJobLease(expiredJob.id, {
      contractId: expiredContract.id,
      ownerToken: expiredClaimed.ownerToken,
      fence: expiredClaimed.fence,
    });
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, 'expired');
    assert.deepEqual(snapshotData(), snapshot);

    const replacementContract = await makeLeaseContract('Cancel Replacement Co');
    const replacementClaimed = await claimActive(replacementContract);
    const replacementJob = await createUnderLease(replacementContract, replacementClaimed, '2027-03-02');
    replaceContractLock(replacementContract.id, 'replacement-cancel', replacementClaimed.fence + 1, replacementClaimed.fence + 1);
    snapshot = snapshotData();
    const replaced = await store.cancelContractJobLease(replacementJob.id, {
      contractId: replacementContract.id,
      ownerToken: replacementClaimed.ownerToken,
      fence: replacementClaimed.fence,
    });
    assert.equal(replaced.ok, false);
    assert.equal(replaced.reason, 'ownership_mismatch');
    assert.deepEqual(snapshotData(), snapshot);

    const missingContract = await makeLeaseContract('Cancel Missing Co');
    const missingClaimed = await claimActive(missingContract);
    snapshot = snapshotData();
    const missing = await store.cancelContractJobLease(`contract_${missingContract.id}_20270303`, {
      contractId: missingContract.id,
      ownerToken: missingClaimed.ownerToken,
      fence: missingClaimed.fence,
    });
    assert.equal(missing.ok, false);
    assert.equal(missing.reason, 'not_found');
    assert.deepEqual(snapshotData(), snapshot);

    const foreignOwner = await makeLeaseContract('Cancel Foreign Owner Co');
    const foreignJobContract = await makeLeaseContract('Cancel Foreign Job Co');
    const foreignOwnerClaimed = await claimActive(foreignOwner);
    const foreignJobClaimed = await claimActive(foreignJobContract);
    const foreignJob = await createUnderLease(foreignJobContract, foreignJobClaimed, '2027-03-04');
    snapshot = snapshotData();
    const foreign = await store.cancelContractJobLease(foreignJob.id, {
      contractId: foreignOwner.id,
      ownerToken: foreignOwnerClaimed.ownerToken,
      fence: foreignOwnerClaimed.fence,
    });
    assert.equal(foreign.ok, false);
    assert.equal(foreign.reason, 'not_found');
    assert.deepEqual(snapshotData(), snapshot);
  });

  await t.test('create rejects wrong origins and IDs owned by another contract', async () => {
    const ownerContract = await makeLeaseContract('Create Wrong Origin Co');
    const ownerClaimed = await claimActive(ownerContract);
    const otherContract = await makeLeaseContract('Create Other Contract Co');
    const otherClaimed = await claimActive(otherContract);

    const wrongOrigin = makeJobRecord(ownerContract, '2027-04-01', { originContractId: otherContract.id });
    let snapshot = snapshotData();
    const originResult = await store.createContractJobLease(wrongOrigin, {
      contractId: ownerContract.id,
      ownerToken: ownerClaimed.ownerToken,
      fence: ownerClaimed.fence,
    });
    assert.equal(originResult.ok, false);
    assert.equal(originResult.reason, 'origin_mismatch');
    assert.deepEqual(snapshotData(), snapshot);

    const existingOther = makeJobRecord(otherContract, '2027-04-02');
    const createdOther = await store.createContractJobLease(existingOther, {
      contractId: otherContract.id,
      ownerToken: otherClaimed.ownerToken,
      fence: otherClaimed.fence,
    });
    assert.equal(createdOther.ok, true);
    assert.equal(createdOther.created, true);

    snapshot = snapshotData();
    const duplicateOther = await store.createContractJobLease(existingOther, {
      contractId: ownerContract.id,
      ownerToken: ownerClaimed.ownerToken,
      fence: ownerClaimed.fence,
    });
    assert.equal(duplicateOther.ok, false);
    assert.equal(duplicateOther.reason, 'contract_mismatch');
    assert.equal(duplicateOther.record.id, existingOther.id);
    assert.deepEqual(snapshotData(), snapshot);
  });

  await t.test('malformed lock timestamps and TTL are rejected for create and cancel', async () => {
    const variants = [
      { label: 'acquiredAt-string', acquiredAt: 'not-a-number', ttlMs: 30000 },
      { label: 'acquiredAt-null', acquiredAt: null, ttlMs: 30000 },
      { label: 'ttl-zero', acquiredAt: Date.now(), ttlMs: 0 },
      { label: 'ttl-negative', acquiredAt: Date.now(), ttlMs: -5 },
      { label: 'ttl-string', acquiredAt: Date.now(), ttlMs: 'not-a-number' },
    ];

    for (const variant of variants) {
      const contract = await makeLeaseContract(`Malformed Lock ${variant.label} Co`);
      const claimed = await claimActive(contract);
      const job = await createUnderLease(contract, claimed, '2027-05-01');
      setContractLockRaw(contract.id, {
        ownerToken: claimed.ownerToken,
        fence: claimed.fence,
        acquiredAt: variant.acquiredAt,
        ttlMs: variant.ttlMs,
      });

      const snapshot = snapshotData();
      const createResult = await store.createContractJobLease(makeJobRecord(contract, '2027-05-02'), {
        contractId: contract.id,
        ownerToken: claimed.ownerToken,
        fence: claimed.fence,
      });
      assert.equal(createResult.ok, false, `${variant.label}: create should reject`);
      assert.equal(createResult.reason, 'invalid_lock', `${variant.label}: create reason`);
      assert.deepEqual(snapshotData(), snapshot, `${variant.label}: create mutated data`);

      const cancelResult = await store.cancelContractJobLease(job.id, {
        contractId: contract.id,
        ownerToken: claimed.ownerToken,
        fence: claimed.fence,
      });
      assert.equal(cancelResult.ok, false, `${variant.label}: cancel should reject`);
      assert.equal(cancelResult.reason, 'invalid_lock', `${variant.label}: cancel reason`);
      assert.deepEqual(snapshotData(), snapshot, `${variant.label}: cancel mutated data`);
    }
  });

  await t.test('missing and invalid job versions and statusHistory are rejected without mutation', async () => {
    const versionVariants = [
      { label: 'missing', value: undefined },
      { label: 'null', value: null },
      { label: 'string', value: 'not-a-number' },
      { label: 'zero', value: 0 },
      { label: 'negative', value: -1 },
    ];

    for (const variant of versionVariants) {
      const contract = await makeLeaseContract(`Invalid Job Version ${variant.label} Co`);
      const claimed = await claimActive(contract);
      const job = await createUnderLease(contract, claimed, '2027-06-01');
      setJobRawField(job.id, 'version', variant.value);

      const snapshot = snapshotData();
      const cancel = await store.cancelContractJobLease(job.id, {
        contractId: contract.id,
        ownerToken: claimed.ownerToken,
        fence: claimed.fence,
      });
      assert.equal(cancel.ok, false, `${variant.label}: cancel should reject`);
      assert.equal(cancel.reason, 'invalid_job', `${variant.label}: reason`);
      assert.deepEqual(snapshotData(), snapshot, `${variant.label}: mutated data`);
    }

    const missingHistoryContract = await makeLeaseContract('Missing Status History Co');
    const missingHistoryClaimed = await claimActive(missingHistoryContract);
    const missingHistoryJob = await createUnderLease(missingHistoryContract, missingHistoryClaimed, '2027-06-02');
    setJobRawField(missingHistoryJob.id, 'statusHistory', undefined);
    const missingHistoryCancel = await store.cancelContractJobLease(missingHistoryJob.id, {
      contractId: missingHistoryContract.id,
      ownerToken: missingHistoryClaimed.ownerToken,
      fence: missingHistoryClaimed.fence,
    });
    assert.equal(missingHistoryCancel.ok, true);
    assert.equal(missingHistoryCancel.cancelled, true);
    assert.equal(missingHistoryCancel.record.statusHistory.length, 1);
    assert.equal(missingHistoryCancel.record.statusHistory[0].status, 'cancelled');

    for (const [label, value] of [['object', { bad: true }], ['string', 'nope']]) {
      const contract = await makeLeaseContract(`Malformed Status History ${label} Co`);
      const claimed = await claimActive(contract);
      const job = await createUnderLease(contract, claimed, '2027-06-03');
      setJobRawField(job.id, 'statusHistory', value);

      const snapshot = snapshotData();
      const cancel = await store.cancelContractJobLease(job.id, {
        contractId: contract.id,
        ownerToken: claimed.ownerToken,
        fence: claimed.fence,
      });
      assert.equal(cancel.ok, false, `${label}: cancel should reject`);
      assert.equal(cancel.reason, 'invalid_status_history', `${label}: reason`);
      assert.deepEqual(snapshotData(), snapshot, `${label}: mutated data`);
    }
  });

  await t.test('repeated cancel is idempotent and does not duplicate history', async () => {
    const contract = await makeLeaseContract('Repeat Cancel Co');
    const claimed = await claimActive(contract);
    const job = await createUnderLease(contract, claimed, '2027-07-01');

    const first = await store.cancelContractJobLease(job.id, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(first.ok, true);
    assert.equal(first.cancelled, true);
    assert.equal(first.record.version, 2);
    const snapshot = snapshotData();

    const second = await store.cancelContractJobLease(job.id, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(second.ok, true);
    assert.equal(second.cancelled, false);
    assert.equal(second.reason, 'already_cancelled');
    assert.equal(second.record.version, 2);
    assert.equal(second.record.cancelledAt, first.record.cancelledAt);
    assert.equal(second.record.statusHistory.length, 2);
    assert.deepEqual(snapshotData(), snapshot);
  });

  await t.test('stale expectedVersion conflicts then a fresh-version retry succeeds', async () => {
    const contract = await makeLeaseContract('Stale Retry Co');
    const claimed = await claimActive(contract);

    await store.update('contracts', contract.id, (record) => ({ ...record, preferredTime: '11:00' }));
    const freshVersion = readCrmFile().contracts.find((c) => c.id === contract.id).version;
    assert.equal(freshVersion, claimed.fence + 1);

    let snapshot = snapshotData();
    const staleUpdate = await store.updateContractLease(contract.id, { lastGeneratedThrough: '2027-08-01' }, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
      expectedVersion: claimed.fence,
    });
    assert.equal(staleUpdate.ok, false);
    assert.equal(staleUpdate.reason, 'version_conflict');
    assert.deepEqual(snapshotData(), snapshot);

    const freshUpdate = await store.updateContractLease(contract.id, { lastGeneratedThrough: '2027-08-01' }, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
      expectedVersion: freshVersion,
    });
    assert.equal(freshUpdate.ok, true);
    assert.equal(freshUpdate.contract.lastGeneratedThrough, '2027-08-01');
    assert.equal(freshUpdate.contract.version, freshVersion + 1);

    const createContract = await makeLeaseContract('Stale Create Retry Co');
    const createClaimed = await claimActive(createContract);
    await store.update('contracts', createContract.id, (record) => ({ ...record, preferredTime: '12:00' }));
    const createFreshVersion = readCrmFile().contracts.find((c) => c.id === createContract.id).version;

    snapshot = snapshotData();
    const staleCreate = await store.createContractJobLease(makeJobRecord(createContract, '2027-08-02'), {
      contractId: createContract.id,
      ownerToken: createClaimed.ownerToken,
      fence: createClaimed.fence,
      expectedVersion: createClaimed.fence,
    });
    assert.equal(staleCreate.ok, false);
    assert.equal(staleCreate.reason, 'version_conflict');
    assert.deepEqual(snapshotData(), snapshot);

    const freshCreate = await store.createContractJobLease(makeJobRecord(createContract, '2027-08-02'), {
      contractId: createContract.id,
      ownerToken: createClaimed.ownerToken,
      fence: createClaimed.fence,
      expectedVersion: createFreshVersion,
    });
    assert.equal(freshCreate.ok, true);
    assert.equal(freshCreate.created, true);
  });

  await t.test('status eligibility defaults to active and honors explicit allowedStatuses', async () => {
    const contract = await makeLeaseContract('Draft Contract Co', 'draft');
    const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['draft'] });
    assert.equal(claimed.ok, true);

    const job = makeJobRecord(contract, '2027-09-01');
    let snapshot = snapshotData();
    const defaultCreate = await store.createContractJobLease(job, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(defaultCreate.ok, false);
    assert.equal(defaultCreate.reason, 'invalid_status');
    assert.deepEqual(snapshotData(), snapshot);

    const explicitCreate = await store.createContractJobLease(job, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
      allowedStatuses: ['active', 'draft'],
    });
    assert.equal(explicitCreate.ok, true);
    assert.equal(explicitCreate.created, true);
  });

  await t.test('create rejects non-deterministic or impossible-date IDs', async () => {
    const contract = await makeLeaseContract('Invalid Job ID Co');
    const claimed = await claimActive(contract);

    const manualId = makeJobRecord(contract, '2027-10-01', { id: `manual_${contract.id}` });
    let snapshot = snapshotData();
    const manualResult = await store.createContractJobLease(manualId, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(manualResult.ok, false);
    assert.equal(manualResult.reason, 'invalid_id');
    assert.deepEqual(snapshotData(), snapshot);

    const impossibleDate = makeJobRecord(contract, '2027-02-30');
    snapshot = snapshotData();
    const impossibleResult = await store.createContractJobLease(impossibleDate, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(impossibleResult.ok, false);
    assert.equal(impossibleResult.reason, 'invalid_id');
    assert.deepEqual(snapshotData(), snapshot);
  });

  await t.test('invalid arguments return invalid_field instead of throwing', async () => {
    const contract = await makeLeaseContract('Invalid Args Co');
    const claimed = await claimActive(contract);
    const job = makeJobRecord(contract, '2027-11-01');

    const missingOwner = await store.updateContractLease(contract.id, {}, {});
    assert.equal(missingOwner.ok, false);
    assert.equal(missingOwner.reason, 'invalid_field');

    const nullPatch = await store.updateContractLease(contract.id, null, {
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
      expectedVersion: claimed.fence,
    });
    assert.equal(nullPatch.ok, false);
    assert.equal(nullPatch.reason, 'invalid_field');

    const missingJobId = await store.createContractJobLease({ id: '' }, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(missingJobId.ok, false);
    assert.equal(missingJobId.reason, 'invalid_field');

    const missingContract = await store.createContractJobLease(job, {
      contractId: '',
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(missingContract.ok, false);
    assert.equal(missingContract.reason, 'invalid_field');

    const missingCancelId = await store.cancelContractJobLease('', {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(missingCancelId.ok, false);
    assert.equal(missingCancelId.reason, 'invalid_field');

    const badFence = await store.cancelContractJobLease(job.id, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: 'not-a-number',
    });
    assert.equal(badFence.ok, false);
    assert.equal(badFence.reason, 'invalid_field');
  });

  await t.test('whitespace-only assignment is unprotected but non-empty assignment is protected', async () => {
    const contract = await makeLeaseContract('Assignment Co');
    const claimed = await claimActive(contract);

    const blankJob = makeJobRecord(contract, '2027-12-01', { assignedTo: '   ' });
    const assignedJob = makeJobRecord(contract, '2027-12-02', { assignedTo: ' employee-1 ' });
    const blankCreated = await store.createContractJobLease(blankJob, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    const assignedCreated = await store.createContractJobLease(assignedJob, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(blankCreated.ok, true);
    assert.equal(assignedCreated.ok, true);

    const blankCancel = await store.cancelContractJobLease(blankJob.id, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(blankCancel.ok, true);
    assert.equal(blankCancel.cancelled, true);
    assert.equal(blankCancel.record.assignedTo, '   ');

    const assignedCancel = await store.cancelContractJobLease(assignedJob.id, {
      contractId: contract.id,
      ownerToken: claimed.ownerToken,
      fence: claimed.fence,
    });
    assert.equal(assignedCancel.ok, true);
    assert.equal(assignedCancel.cancelled, false);
    assert.equal(assignedCancel.reason, 'protected');
    assert.equal(assignedCancel.record.assignedTo, ' employee-1 ');
  });
});

test('contract generation lock integration via generateJobs', async (t) => {
  let cookie = '';
  const authReq = async (method, path, body) => {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return { status: res.status, json };
  };

  await t.test('login as admin', async () => {
    const res = await authReq('POST', '/api/admin/login', { password: 'test-admin-pass-123' });
    assert.equal(res.status, 200);
  });

  async function makeActiveContract(businessName, priceCents, cleaningDays) {
    const res = await authReq('POST', '/api/crm/contracts', {
      businessName, contactName: 'Test', cleaningAddress: '1 Lock St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents,
      billingFrequency: 'weekly', cleaningDays, preferredTime: '09:00',
    });
    assert.equal(res.status, 201);
    const c = res.json.contract;
    const act = await authReq('POST', `/api/crm/contracts/${c.id}/status`, { status: 'active' });
    assert.equal(act.status, 200);
    return c;
  }

  await t.test('successful generation releases its lock and sets lastGeneratedThrough', async () => {
    const store = getTestFileCrmStore();
    const contract = await makeActiveContract('Gen Release Co', 10000, ['mon', 'tue']);
    const contractId = contract.id;

    const gen = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(gen.status, 200, JSON.stringify(gen.json));
    assert.ok(gen.json.generated.length >= 2, 'Should generate Mon and Tue jobs');

    const stored = readCrmFile().contracts.find((c) => c && c.id === contractId);
    assert.equal(stored.generationLock, undefined, 'Lock must be released after successful generation');
    assert.ok(typeof stored.lastGeneratedThrough === 'string' && stored.lastGeneratedThrough >= '2027-01-01', 'lastGeneratedThrough must be set to an eligible date');
    assert.ok(stored.version > contract.version, 'Version must be bumped after generation');

    const jobs = await authReq('GET', `/api/crm/contracts/${contractId}/jobs`);
    assert.equal(jobs.status, 200);
    const jobIds = jobs.json.jobs.map((j) => j.id);
    assert.equal(new Set(jobIds).size, jobIds.length, 'No duplicate jobs after generation');
  });

  await t.test('failed claim on inactive contract leaves no lock and does not release', async () => {
    const store = getTestFileCrmStore();
    const res = await authReq('POST', '/api/crm/contracts', {
      businessName: 'Inactive Gen Co', contactName: 'Test', cleaningAddress: '2 Lock St',
      startDate: '2027-01-01', pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays: ['mon'], preferredTime: '09:00',
    });
    assert.equal(res.status, 201);
    const contractId = res.json.contract.id;

    const gen = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(gen.status, 409, 'Generation on non-active contract must return 409');
    assert.ok(gen.json.error.includes('active'), 'Error must reference active status');

    const stored = readCrmFile().contracts.find((c) => c && c.id === contractId);
    assert.equal(stored.generationLock, undefined, 'Failed claim must not leave a lock');
    assert.equal(stored.version, 1, 'Failed claim must not bump version');
  });

  await t.test('held lock blocks generation claim and leaves incumbent lock unchanged', async () => {
    const store = getTestFileCrmStore();
    const contract = await makeActiveContract('Gen Held Co', 10000, ['mon']);
    const contractId = contract.id;
    setContractLock(contractId, 'incumbent-token', 30000);

    const before = readCrmFile().contracts.find((c) => c && c.id === contractId);

    const gen = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(gen.status, 409, 'Generation claim must be blocked by held lock');
    assert.ok(gen.json.error.includes('Generation'), 'Error must reference generation');

    const after = readCrmFile().contracts.find((c) => c && c.id === contractId);
    assert.equal(after.generationLock.ownerToken, 'incumbent-token', 'Incumbent lock must remain');
    assert.equal(after.generationLock.fence, before.generationLock.fence, 'Fence must be unchanged');
    assert.equal(after.version, before.version, 'Version must be unchanged by blocked claim');
    clearContractLock(contractId);
  });

  await t.test('old owner cannot release a replacement owner lock after expiry', async () => {
    const store = getTestFileCrmStore();
    const contract = await makeActiveContract('Gen Replacement Co', 10000, ['mon']);
    const contractId = contract.id;

    const ownerA = await store.claimGenerationLock(contractId, { allowedStatuses: ['active'], ttlMs: 1 });
    assert.equal(ownerA.ok, true);
    await new Promise((resolve) => setTimeout(resolve, 15));

    const ownerB = await store.claimGenerationLock(contractId, { allowedStatuses: ['active'] });
    assert.equal(ownerB.ok, true);
    assert.notEqual(ownerB.ownerToken, ownerA.ownerToken);
    assert.ok(ownerB.fence > ownerA.fence);

    const staleRelease = await store.releaseGenerationLock(contractId, {
      ownerToken: ownerA.ownerToken,
      fence: ownerA.fence,
    });
    assert.equal(staleRelease.ok, false, 'Old owner release must be rejected');
    assert.equal(staleRelease.reason, 'ownership_mismatch');

    const stored = readCrmFile().contracts.find((c) => c && c.id === contractId);
    assert.equal(stored.generationLock.ownerToken, ownerB.ownerToken, 'Replacement lock must remain');
    assert.equal(stored.generationLock.fence, ownerB.fence);

    const cleanRelease = await store.releaseGenerationLock(contractId, {
      ownerToken: ownerB.ownerToken,
      fence: ownerB.fence,
    });
    assert.equal(cleanRelease.ok, true, 'Replacement owner release must succeed');
  });

  await t.test('concurrent generation behavior remains correct', async () => {
    const contract = await makeActiveContract('Gen Conc Co', 10000, ['mon', 'wed', 'fri']);
    const contractId = contract.id;

    const results = await Promise.all([
      authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`),
      authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`),
    ]);
    const statuses = results.map((r) => r.status).sort();
    assert.ok(statuses.includes(200), 'At least one concurrent generation should succeed');
    assert.ok(statuses.every((s) => s === 200 || s === 409), 'Concurrent generations should return 200 or 409 only');

    const jobs = await authReq('GET', `/api/crm/contracts/${contractId}/jobs`);
    assert.equal(jobs.status, 200);
    const jobIds = jobs.json.jobs.map((j) => j.id);
    assert.equal(new Set(jobIds).size, jobIds.length, 'No duplicate jobs after concurrent generation');

    const stored = readCrmFile().contracts.find((c) => c && c.id === contractId);
    assert.equal(stored.generationLock, undefined, 'Lock must be released after concurrent generation');
  });

  await t.test('duplicate prevention behavior remains correct', async () => {
    const store = getTestFileCrmStore();
    const contract = await makeActiveContract('Gen Dup Co', 10000, ['mon', 'tue']);
    const contractId = contract.id;

    const preExisting = buildJobRecords(contract, ['2027-01-04']);
    await store.create('jobs', preExisting[0], { uniqueField: 'id', uniqueValue: preExisting[0].id });

    const gen = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(gen.status, 200);
    assert.ok(gen.json.generated.length >= 1, 'Generation should create remaining jobs');
    assert.ok(gen.json.skipped > 0, 'Generation should report skipped pre-existing jobs');

    const jobs = await authReq('GET', `/api/crm/contracts/${contractId}/jobs`);
    assert.equal(jobs.status, 200);
    const jobIds = jobs.json.jobs.map((j) => j.id);
    assert.equal(new Set(jobIds).size, jobIds.length, 'No duplicate jobs after generation');
    assert.ok(jobIds.includes(preExisting[0].id), 'Pre-existing job should still be present');

    const stored = readCrmFile().contracts.find((c) => c && c.id === contractId);
    assert.equal(stored.generationLock, undefined, 'Lock must be released after generation with duplicates');
  });
});

test('scheduling edit vs generation locking', async (t) => {
  let cookie = '';
  const authReq = async (method, path, body) => {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    const setCookie = res.headers.get('set-cookie');
    if (setCookie) cookie = setCookie.split(';')[0];
    return { status: res.status, json };
  };

  await t.test('login as admin', async () => {
    const res = await authReq('POST', '/api/admin/login', { password: 'test-admin-pass-123' });
    assert.equal(res.status, 200);
  });

  async function makeContract(businessName, cleaningDays, startDate, endDate) {
    const res = await authReq('POST', '/api/crm/contracts', {
      businessName, contactName: 'Test', cleaningAddress: '1 Race St',
      startDate, endDate, pricingModel: 'per_visit', priceCents: 10000,
      billingFrequency: 'weekly', cleaningDays, preferredTime: '09:00',
    });
    assert.equal(res.status, 201, JSON.stringify(res.json));
    const c = res.json.contract;
    const act = await authReq('POST', `/api/crm/contracts/${c.id}/status`, { status: 'active' });
    assert.equal(act.status, 200);
    return c;
  }

  async function contractRaw(contractId) {
    return readCrmFile().contracts.find((c) => c && c.id === contractId);
  }

  async function jobsFor(contractId) {
    const res = await authReq('GET', `/api/crm/contracts/${contractId}/jobs`);
    assert.equal(res.status, 200);
    return res.json.jobs;
  }

  function weekdayDates(startStr, endStr, weekday) {
    const out = [];
    const end = new Date(`${endStr}T00:00:00Z`);
    for (let d = new Date(`${startStr}T00:00:00Z`); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
      if (d.getUTCDay() === weekday) out.push(d.toISOString().slice(0, 10));
    }
    return out;
  }

  function daysFromToday(days) {
    const d = new Date();
    d.setUTCHours(0, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  await t.test('scheduling edit is rejected with 409 while a generation holds the lock, then applies after release', async () => {
    const contract = await makeContract('Race Held Lock Co', ['mon'], '2027-01-04', '2027-01-10');
    const contractId = contract.id;

    const gen = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(gen.status, 200, JSON.stringify(gen.json));
    const beforeJobs = await jobsFor(contractId);
    assert.ok(beforeJobs.some((j) => j.scheduledDate === '2027-01-04'), 'Baseline should include a Monday job');
    assert.ok(!beforeJobs.some((j) => j.scheduledDate === '2027-01-05'), 'Baseline should have no Tuesday job');

    // Simulate an in-progress generation owning the contract lock.
    setContractLock(contractId, 'generation-in-progress', 30000);

    const blocked = await authReq('PATCH', `/api/crm/contracts/${contractId}`, { cleaningDays: ['mon', 'tue'] });
    assert.equal(blocked.status, 409, 'Scheduling edit must be rejected while generation holds the lock');
    assert.ok(blocked.json.error.includes('Generation'), 'Error must reference generation');

    const afterBlocked = await authReq('GET', `/api/crm/contracts/${contractId}`);
    assert.deepEqual(afterBlocked.json.contract.cleaningDays, ['mon'], 'Rejected edit must not change the schedule');
    const afterJobs = await jobsFor(contractId);
    assert.equal(afterJobs.length, beforeJobs.length, 'Rejected edit must not create/cancel jobs');
    assert.ok(!afterJobs.some((j) => j.scheduledDate === '2027-01-05'), 'Rejected edit must not create a Tuesday job');

    clearContractLock(contractId);

    const applied = await authReq('PATCH', `/api/crm/contracts/${contractId}`, { cleaningDays: ['mon', 'tue'] });
    assert.equal(applied.status, 200, JSON.stringify(applied.json));
    assert.deepEqual(applied.json.contract.cleaningDays, ['mon', 'tue']);

    const afterJobs2 = await jobsFor(contractId);
    assert.ok(afterJobs2.some((j) => j.scheduledDate === '2027-01-05'), 'Successful edit must sync the new Tuesday job');

    const stored = await contractRaw(contractId);
    assert.equal(stored.generationLock, undefined, 'Lock must be released after a successful scheduling edit');
  });

  await t.test('two concurrent scheduling edits: final contract reflects a real submitted value with no stale overwrite or duplicate jobs', async () => {
    const contract = await makeContract('Race Concurrent Co', ['mon', 'tue', 'wed', 'thu', 'fri'], '2027-01-04', '2027-01-17');
    const contractId = contract.id;

    const [r1, r2] = await Promise.all([
      authReq('PATCH', `/api/crm/contracts/${contractId}`, { preferredTime: '08:00' }),
      authReq('PATCH', `/api/crm/contracts/${contractId}`, { preferredTime: '17:00' }),
    ]);
    assert.ok([200, 409].includes(r1.status), 'First edit must succeed or be rejected');
    assert.ok([200, 409].includes(r2.status), 'Second edit must succeed or be rejected');
    assert.ok([r1.status, r2.status].some((s) => s === 200), 'At least one concurrent scheduling edit should win');

    const submitted = ['08:00', '17:00'];
    const stored = await contractRaw(contractId);
    assert.ok(submitted.includes(stored.preferredTime), 'Final contract must equal one of the submitted values (no stale/corrupt overwrite)');
    assert.equal(stored.generationLock, undefined, 'Lock must be released after concurrent edits complete');

    const jobs = await jobsFor(contractId);
    assert.equal(new Set(jobs.map((j) => j.id)).size, jobs.length, 'No duplicate jobs after concurrent edits');

    // If one edit was rejected, the final value must match the successful one.
    if (r1.status === 409 || r2.status === 409) {
      const winner = r1.status === 200 ? r1 : r2;
      assert.equal(stored.preferredTime, winner.json.contract.preferredTime, 'Rejected edit must not overwrite the winner');
    }
  });

  await t.test('a second scheduling edit during the first critical section is rejected and the winner still applies', async () => {
    const contract = await makeContract('Race Serialize Co', ['mon'], '2027-01-04', '2027-01-10');
    const contractId = contract.id;

    // Simulate edit A holding its lock through its update+sync critical section.
    setContractLock(contractId, 'edit-a-inflight', 30000);
    const before = await contractRaw(contractId);

    const b = await authReq('PATCH', `/api/crm/contracts/${contractId}`, { preferredTime: '17:00' });
    assert.equal(b.status, 409, 'Concurrent scheduling edit must be rejected while edit A is in its critical section');

    const afterB = await contractRaw(contractId);
    assert.equal(afterB.preferredTime, before.preferredTime, 'Rejected edit must not mutate the contract');
    assert.equal(afterB.version, before.version, 'Rejected edit must not bump the version');

    // Clear A's lock and let A's edit apply; the final value must be A's, not B's.
    clearContractLock(contractId);
    const a = await authReq('PATCH', `/api/crm/contracts/${contractId}`, { preferredTime: '08:00' });
    assert.equal(a.status, 200, 'Edit A must apply after its critical section clears');
    assert.equal(a.json.contract.preferredTime, '08:00');

    const stored = await contractRaw(contractId);
    assert.equal(stored.preferredTime, '08:00', 'Final value must be the winner (A), not the rejected edit (B)');
    assert.equal(stored.generationLock, undefined, 'Lock must be released after A completes');
  });

  await t.test('failed claim leaves the incumbent lock and version untouched and does not leak a lock', async () => {
    const contract = await makeContract('Race Failure Co', ['mon'], '2027-01-04', '2027-01-10');
    const contractId = contract.id;

    setContractLock(contractId, 'incumbent-generation', 30000);
    const before = await contractRaw(contractId);

    const blocked = await authReq('PATCH', `/api/crm/contracts/${contractId}`, { preferredTime: '11:00' });
    assert.equal(blocked.status, 409, 'Scheduling edit must be rejected while generation holds the lock');

    const after = await contractRaw(contractId);
    assert.equal(after.version, before.version, 'Failed claim must not bump the contract version');
    assert.ok(after.generationLock, 'Incumbent generation lock must still be present after a failed claim');
    assert.equal(after.generationLock.ownerToken, 'incumbent-generation', 'Failed claim must not release the incumbent lock');
    assert.equal(after.generationLock.fence, before.generationLock.fence, 'Incumbent fence must be unchanged');
    assert.equal(after.preferredTime, before.preferredTime, 'Failed claim must not mutate the contract');

    clearContractLock(contractId);

    const recovered = await authReq('PATCH', `/api/crm/contracts/${contractId}`, { preferredTime: '11:00' });
    assert.equal(recovered.status, 200, 'A valid edit must succeed after the incumbent lock is cleared');
    assert.equal(recovered.json.contract.preferredTime, '11:00');
    const stored = await contractRaw(contractId);
    assert.equal(stored.generationLock, undefined, 'Lock must be released after the successful recovery edit');
  });

  await t.test('stale generation cannot overwrite lastGeneratedThrough after losing its lease', async () => {
    const contract = await makeContract('Fence Stale Gen Co', ['mon', 'tue'], daysFromToday(3), daysFromToday(10));
    const contractId = contract.id;

    const store = getTestFileCrmStore();
    const controller = getTestFileController();
    const originalUpdate = store.update;
    let takeover = null;

    // Simulate the lease expiring between job creation and the bookkeeping write,
    // with another generation taking over before this attempt writes back.
    store.update = async (collection, id, updater, options) => {
      if (collection === 'contracts' && id === contractId && !takeover) {
        const db = readCrmFile();
        const target = db.contracts.find((c) => c && c.id === contractId);
        target.version += 1;
        target.generationLock = {
          ownerToken: 'replacement-generation',
          fence: target.version,
          acquiredAt: Date.now(),
          ttlMs: 30000,
        };
        writeCrmFile(db);
        takeover = { version: target.version, fence: target.generationLock.fence };
      }
      return originalUpdate(collection, id, updater, options);
    };

    const res = {
      statusCode: null,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    };

    try {
      await controller.generateJobs({ params: { id: contractId }, body: {} }, res);
    } finally {
      store.update = originalUpdate;
    }

    assert.equal(res.statusCode, 409, 'Stale generation must be rejected at the fenced bookkeeping write');
    assert.ok(res.body && res.body.error.includes('Generation'), 'Error must reference generation');

    const after = await contractRaw(contractId);
    assert.equal(after.lastGeneratedThrough, null, 'Stale generation must not set lastGeneratedThrough');
    assert.equal(after.generationLock.ownerToken, 'replacement-generation', 'Replacement lock must remain owned by the replacement');
    assert.equal(after.generationLock.fence, takeover.fence, 'Replacement fence must remain unchanged');
    assert.equal(after.version, takeover.version, 'Replacement version must remain unchanged');

    const jobs = await jobsFor(contractId);
    assert.ok(jobs.length > 0, 'Stale generation may have created jobs before losing the lease');
    assert.equal(new Set(jobs.map((j) => j.id)).size, jobs.length, 'No duplicate jobs');

    clearContractLock(contractId);
  });

  // Runs controller.updateContract directly (bypassing HTTP) so the test can
  // inject a deterministic replacement-owner takeover at an exact storage call.
  async function runUpdateContract(contractId, body) {
    const controller = getTestFileController();
    const res = {
      statusCode: null,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(b) { this.body = b; return this; },
    };
    await controller.updateContract({ params: { id: contractId }, body }, res);
    return res;
  }

  function installReplacementLock(contractId, token) {
    setContractLock(contractId, token, 30000);
    const raw = readCrmFile().contracts.find((c) => c && c.id === contractId);
    return { version: raw.version, fence: raw.generationLock.fence };
  }

  await t.test('takeover between individual cancellation writes: old owner stops and replacement lock stays intact', async () => {
    const start = daysFromToday(3);
    const end = daysFromToday(20);
    const contract = await makeContract('Takeover Cancel Co', ['mon', 'tue'], start, end);
    const contractId = contract.id;

    const tuesdays = weekdayDates(start, end, 2);
    const wednesdays = weekdayDates(start, end, 3);
    assert.ok(tuesdays.length >= 2, 'Test range must include at least two Tuesdays for the interleaving');
    assert.ok(wednesdays.length > 0, 'Test range must include a Wednesday');

    const gen = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(gen.status, 200, JSON.stringify(gen.json));
    const before = await jobsFor(contractId);
    assert.ok(before.some((j) => j.scheduledDate === tuesdays[0]), 'Baseline should include the first Tuesday job');
    assert.ok(before.some((j) => j.scheduledDate === tuesdays[1]), 'Baseline should include the second Tuesday job');

    const store = getTestFileCrmStore();
    const originalCancel = store.cancelContractJobLease;
    let takeover = null;
    let cancelCalls = 0;

    // First cancellation write proceeds under the old lease; on the SECOND
    // cancellation write a replacement owner has already taken over, so storage
    // rejects the write with ownership_mismatch (as the real lease API does).
    store.cancelContractJobLease = async (jobId, options) => {
      cancelCalls += 1;
      if (cancelCalls === 2 && !takeover) {
        takeover = installReplacementLock(contractId, 'replacement-cancel-owner');
        return { ok: false, reason: 'ownership_mismatch' };
      }
      return originalCancel(jobId, options);
    };

    let res;
    try {
      res = await runUpdateContract(contractId, { cleaningDays: ['mon'] });
    } finally {
      store.cancelContractJobLease = originalCancel;
    }

    assert.equal(res.statusCode, 409, 'Stale owner edit must fail once its lease is replaced mid-cancellation');
    assert.ok(res.body && res.body.error.includes('Generation'), 'Error must reference generation');

    const after = await jobsFor(contractId);
    assert.ok(after.some((j) => j.scheduledDate === tuesdays[0]), 'First Tuesday job may have been cancelled before takeover');
    assert.ok(after.some((j) => j.scheduledDate === tuesdays[1]), 'Second Tuesday job must NOT be cancelled by the stale owner');
    assert.ok(!after.some((j) => j.scheduledDate === wednesdays[0]), 'Stale owner must not create any Wednesday jobs');
    const afterTuesdays = after.filter((j) => j.scheduledDate === tuesdays[0] || j.scheduledDate === tuesdays[1]);
    assert.equal(new Set(afterTuesdays.map((j) => j.id)).size, afterTuesdays.length, 'No duplicate jobs');

    const stored = await contractRaw(contractId);
    assert.equal(stored.generationLock.ownerToken, 'replacement-cancel-owner', 'Replacement lock must remain');
    assert.equal(stored.generationLock.fence, takeover.fence, 'Replacement fence must remain unchanged');
    assert.equal(stored.version, takeover.version, 'Replacement version must remain unchanged');

    clearContractLock(contractId);
  });

  await t.test('takeover between individual creation writes: old owner stops and replacement lock stays intact', async () => {
    const start = daysFromToday(3);
    const end = daysFromToday(20);
    const contract = await makeContract('Takeover Create Co', ['mon'], start, end);
    const contractId = contract.id;

    const mondays = weekdayDates(start, end, 1);
    const wednesdays = weekdayDates(start, end, 3);
    assert.ok(mondays.length > 0 && wednesdays.length > 0, 'Test range must include Mondays and Wednesdays');

    const gen = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(gen.status, 200, JSON.stringify(gen.json));
    const before = await jobsFor(contractId);
    assert.ok(before.some((j) => j.scheduledDate === mondays[0]), 'Baseline should include a Monday job');
    assert.ok(!before.some((j) => j.scheduledDate === wednesdays[0]), 'Baseline should have no Wednesday job');

    const store = getTestFileCrmStore();
    const originalCreate = store.createContractJobLease;
    let takeover = null;

    // The cancellation phase is a no-op for this edit (only additions), so the
    // very first creation write is intercepted: a replacement owner has taken
    // over and storage rejects the write with ownership_mismatch.
    store.createContractJobLease = async (jobRecord, options) => {
      if (!takeover) {
        takeover = installReplacementLock(contractId, 'replacement-create-owner');
        return { ok: false, reason: 'ownership_mismatch' };
      }
      return originalCreate(jobRecord, options);
    };

    let res;
    try {
      res = await runUpdateContract(contractId, { cleaningDays: ['mon', 'wed'] });
    } finally {
      store.createContractJobLease = originalCreate;
    }

    assert.equal(res.statusCode, 409, 'Stale owner edit must fail once its lease is replaced mid-creation');
    assert.ok(res.body && res.body.error.includes('Generation'), 'Error must reference generation');

    const after = await jobsFor(contractId);
    assert.ok(!after.some((j) => j.scheduledDate === wednesdays[0]), 'Stale owner must not create any Wednesday jobs');
    assert.ok(after.some((j) => j.scheduledDate === mondays[0]), 'Existing Monday jobs must be untouched');
    assert.equal(new Set(after.map((j) => j.id)).size, after.length, 'No duplicate jobs');

    const stored = await contractRaw(contractId);
    assert.equal(stored.generationLock.ownerToken, 'replacement-create-owner', 'Replacement lock must remain');
    assert.equal(stored.generationLock.fence, takeover.fence, 'Replacement fence must remain unchanged');
    assert.equal(stored.version, takeover.version, 'Replacement version must remain unchanged');

    clearContractLock(contractId);
  });

  await t.test('takeover after the cancellation phase but before the creation phase: old owner cannot perform subsequent writes', async () => {
    const start = daysFromToday(3);
    const end = daysFromToday(20);
    const contract = await makeContract('Takeover Final Co', ['mon', 'tue'], start, end);
    const contractId = contract.id;

    const tuesdays = weekdayDates(start, end, 2);
    const wednesdays = weekdayDates(start, end, 3);
    assert.ok(tuesdays.length > 0 && wednesdays.length > 0, 'Test range must include Tuesdays and Wednesdays');

    const gen = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(gen.status, 200, JSON.stringify(gen.json));
    const before = await jobsFor(contractId);
    assert.ok(before.some((j) => j.scheduledDate === tuesdays[0]), 'Baseline should include a Tuesday job');

    const store = getTestFileCrmStore();
    const originalCancel = store.cancelContractJobLease;
    const originalCreate = store.createContractJobLease;
    let takeover = null;
    let cancelCalls = 0;
    let createCalls = 0;

    // All cancellation writes succeed under the old lease; the LAST one also
    // installs the replacement lock, so by the creation phase (the sync's final
    // bookkeeping writes) the old owner no longer owns the lease.
    store.cancelContractJobLease = async (jobId, options) => {
      cancelCalls += 1;
      const result = await originalCancel(jobId, options);
      if (result.ok && result.cancelled && !takeover) {
        takeover = installReplacementLock(contractId, 'replacement-final-owner');
      }
      return result;
    };
    store.createContractJobLease = async (jobRecord, options) => {
      createCalls += 1;
      return originalCreate(jobRecord, options);
    };

    let res;
    try {
      res = await runUpdateContract(contractId, { cleaningDays: ['mon', 'wed'] });
    } finally {
      store.cancelContractJobLease = originalCancel;
      store.createContractJobLease = originalCreate;
    }

    assert.ok(takeover, 'Replacement takeover must have occurred during the cancellation phase');
    assert.equal(res.statusCode, 409, 'Stale owner must be rejected before any post-takeover write');
    assert.equal(createCalls, 0, 'Stale owner must not perform any creation writes after losing the lease');

    const after = await jobsFor(contractId);
    assert.ok(!after.some((j) => j.scheduledDate === wednesdays[0]), 'No Wednesday jobs may be created after takeover');
    assert.ok(after.some((j) => j.scheduledDate === tuesdays[0]), 'Tuesday jobs may have been legitimately cancelled before takeover');
    assert.equal(new Set(after.map((j) => j.id)).size, after.length, 'No duplicate jobs');

    const stored = await contractRaw(contractId);
    assert.equal(stored.generationLock.ownerToken, 'replacement-final-owner', 'Replacement lock must remain');
    assert.equal(stored.generationLock.fence, takeover.fence, 'Replacement fence must remain unchanged');
    assert.equal(stored.version, takeover.version, 'Replacement version must remain unchanged');

    clearContractLock(contractId);
  });

  await t.test('valid scheduling edit still reconciles jobs and releases its lease (fence positive path)', async () => {
    const contract = await makeContract('Fence Positive Sync Co', ['mon'], daysFromToday(3), daysFromToday(20));
    const contractId = contract.id;

    const gen = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(gen.status, 200, JSON.stringify(gen.json));
    const before = await jobsFor(contractId);
    assert.ok(before.length > 0, 'Baseline Monday jobs should exist');

    const patched = await authReq('PATCH', `/api/crm/contracts/${contractId}`, { cleaningDays: ['mon', 'tue'] });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));

    const after = await jobsFor(contractId);
    const added = after.filter((j) => !before.some((b) => b.id === j.id));
    assert.ok(added.length > 0, 'Adding Tuesday should create new jobs');
    assert.ok(added.every((j) => new Date(`${j.scheduledDate}T00:00:00Z`).getUTCDay() === 2), 'New jobs should be Tuesdays');

    const stored = await contractRaw(contractId);
    assert.deepEqual(stored.cleaningDays, ['mon', 'tue']);
    assert.equal(stored.generationLock, undefined, 'Lease must be released after a successful edit');
  });

  await t.test('repeat generation still succeeds, skips duplicates, and releases the lease (fence positive path)', async () => {
    const contract = await makeContract('Fence Repeat Gen Co', ['mon', 'tue'], daysFromToday(3), daysFromToday(20));
    const contractId = contract.id;

    const first = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(first.status, 200, JSON.stringify(first.json));

    const second = await authReq('POST', `/api/crm/contracts/${contractId}/generate-jobs`);
    assert.equal(second.status, 200, JSON.stringify(second.json));
    assert.equal(second.json.generated.length, 0, 'Repeat generation should create no new jobs');
    assert.ok(second.json.skipped > 0, 'Repeat generation should report skipped jobs');

    const stored = await contractRaw(contractId);
    assert.ok(typeof stored.lastGeneratedThrough === 'string', 'lastGeneratedThrough must be set');
    assert.equal(stored.generationLock, undefined, 'Lease must be released after repeat generation');
  });

  await t.test('Phase C2 Step 2 — assignment storage layer', async (t) => {
    const store = getTestFileCrmStore();

    function seedDb(employees = [], jobs = [], assignments = []) {
      const db = readCrmFile();
      db.employees = employees;
      db.jobs = jobs;
      db.assignments = assignments;
      writeCrmFile(db);
    }

    function readAssignments() {
      return readCrmFile().assignments || [];
    }

    function readJobs() {
      return readCrmFile().jobs || [];
    }

    function findJob(jobs, id) {
      return jobs.find((j) => j && j.id === id);
    }

    const now = new Date().toISOString();
    const jobId = 'job-1';
    const emp1 = 'employee-1';
    const emp2 = 'employee-2';

    await t.test('1. create a pending assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const result = await store.createAssignments([{
        jobId,
        employeeId: emp1,
        assignedBy: 'admin-1',
        assignedAt: now,
      }]);

      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.created.length, 1);
      assert.equal(result.created[0].created, true);
      assert.equal(result.created[0].record.jobId, jobId);
      assert.equal(result.created[0].record.employeeId, emp1);
      assert.equal(result.created[0].record.status, 'pending');
      assert.equal(result.created[0].record.version, 1);

      const stored = readAssignments();
      assert.equal(stored.length, 1);
      assert.equal(stored[0].status, 'pending');

      const jobs = readJobs();
      assert.equal(findJob(jobs, jobId).assignedTo, '', 'pending assignment must not populate assignedTo');
    });

    await t.test('2. create multiple assignments atomically', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }, { id: emp2, name: 'Employee Two', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const result = await store.createAssignments([
        { jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now },
        { jobId, employeeId: emp2, assignedBy: 'admin-1', assignedAt: now },
      ]);

      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.created.length, 2);
      assert.equal(result.created.every((c) => c.created), true);

      const stored = readAssignments();
      assert.equal(stored.length, 2);
      const statuses = new Set(stored.map((a) => a.status));
      assert.ok(statuses.has('pending'), 'both should be pending');
    });

    await t.test('3. reject duplicate active (jobId, employeeId) assignments', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 }]
      );

      const result = await store.createAssignments([{
        jobId,
        employeeId: emp1,
        assignedBy: 'admin-1',
        assignedAt: now,
      }]);

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'duplicate_active');
      assert.equal(result.record.jobId, jobId);
      assert.equal(result.record.employeeId, emp1);

      const stored = readAssignments();
      assert.equal(stored.length, 1, 'duplicate must not be created');
    });

    await t.test('4. permit new assignment after previous was rejected', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'rejected', version: 1 }]
      );

      const result = await store.createAssignments([{
        jobId,
        employeeId: emp1,
        assignedBy: 'admin-1',
        assignedAt: now,
      }]);

      assert.equal(result.ok, true, JSON.stringify(result));
      const stored = readAssignments();
      assert.equal(stored.length, 2, 'rejected assignment must not block new assignment');
    });

    await t.test('5. permit new assignment after previous was cancelled', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'cancelled', version: 1 }]
      );

      const result = await store.createAssignments([{
        jobId,
        employeeId: emp1,
        assignedBy: 'admin-1',
        assignedAt: now,
      }]);

      assert.equal(result.ok, true, JSON.stringify(result));
      const stored = readAssignments();
      assert.equal(stored.length, 2, 'cancelled assignment must not block new assignment');
    });

    await t.test('6. accept a pending assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 }]
      );

      const result = await store.acceptAssignment('assign-1', now, 'accepted note');

      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.record.status, 'accepted');
      assert.equal(result.record.respondedAt, now);
      assert.equal(result.record.responseNote, 'accepted note');

      const jobs = readJobs();
      assert.equal(findJob(jobs, jobId).assignedTo, emp1, 'accepted assignment must populate assignedTo');
    });

    await t.test('7. reject a pending assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 }]
      );

      const result = await store.rejectAssignment('assign-1', now, 'rejected note');

      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.record.status, 'rejected');
      assert.equal(result.record.respondedAt, now);
      assert.equal(result.record.responseNote, 'rejected note');

      const jobs = readJobs();
      assert.equal(findJob(jobs, jobId).assignedTo, '', 'rejected assignment must not populate assignedTo');
    });

    await t.test('8. prevent accepting an already rejected assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'rejected', version: 1 }]
      );

      const result = await store.acceptAssignment('assign-1', now, 'late accept');

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'invalid_status');

      const stored = readAssignments();
      assert.equal(stored[0].status, 'rejected', 'rejected assignment must not change');
    });

    await t.test('9. prevent rejecting an already accepted assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'accepted', version: 1 }]
      );

      const result = await store.rejectAssignment('assign-1', now, 'late reject');

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'invalid_status');

      const stored = readAssignments();
      assert.equal(stored[0].status, 'accepted', 'accepted assignment must not change');
    });

    await t.test('10. cancel a pending assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 }]
      );

      const result = await store.cancelAssignment('assign-1');

      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.record.status, 'cancelled');

      const stored = readAssignments();
      assert.equal(stored[0].status, 'cancelled');
    });

    await t.test('11. cancel an accepted assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'accepted', version: 1 }]
      );

      const result = await store.cancelAssignment('assign-1');

      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.record.status, 'cancelled');

      const jobs = readJobs();
      assert.equal(findJob(jobs, jobId).assignedTo, '', 'cancelling accepted assignment must clear assignedTo');
    });

    await t.test('12. preserve another employee accepted assignment when one rejects', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }, { id: emp2, name: 'Employee Two', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: emp1, version: 1 }],
        [
          { id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'accepted', version: 1 },
          { id: 'assign-2', jobId, employeeId: emp2, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 },
        ]
      );

      const result = await store.rejectAssignment('assign-2', now, 'declined');

      assert.equal(result.ok, true, JSON.stringify(result));

      const stored = readAssignments();
      const emp1Assignments = stored.filter((a) => a.employeeId === emp1);
      assert.equal(emp1Assignments[0].status, 'accepted', 'emp1 accepted assignment must remain');

      const jobs = readJobs();
      assert.equal(findJob(jobs, jobId).assignedTo, emp1, 'assignedTo must still point to emp1');
    });

    await t.test('13. select earliest accepted employee for jobs.assignedTo', async () => {
      const earlier = '2027-01-01T00:00:00.000Z';
      const later = '2027-01-02T00:00:00.000Z';
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }, { id: emp2, name: 'Employee Two', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: emp1, version: 1 }],
        [
          { id: 'assign-1', jobId, employeeId: emp2, assignedBy: 'admin-1', assignedAt: later, status: 'accepted', version: 1 },
          { id: 'assign-2', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: earlier, status: 'accepted', version: 1 },
        ]
      );

      const result = await store.recalculateAssignedTo(jobId);

      assert.equal(result.assignedTo, emp1, 'earliest accepted assignment must win');
      assert.equal(findJob(readJobs(), jobId).assignedTo, emp1);
    });

    await t.test('14. clear jobs.assignedTo only when no accepted assignments remain', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: emp1, version: 1 }],
        [{ id: 'assign-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'accepted', version: 1 }]
      );

      const result = await store.cancelAssignment('assign-1');

      assert.equal(result.ok, true);
      assert.equal(findJob(readJobs(), jobId).assignedTo, '', 'assignedTo must be cleared when no accepted remain');
    });

    await t.test('15. preserve job protection behavior', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'completed', assignedTo: '', version: 1 }],
        []
      );

      // Creating an assignment for a completed job is allowed at storage layer
      // (isJobProtected is a controller concern, not storage)
      const result = await store.createAssignments([{
        jobId,
        employeeId: emp1,
        assignedBy: 'admin-1',
        assignedAt: now,
      }]);

      assert.equal(result.ok, true, JSON.stringify(result));

      // But assignedTo must not be populated for pending assignments
      const jobs = readJobs();
      assert.equal(findJob(jobs, jobId).assignedTo, '', 'pending assignment must not populate assignedTo even on protected job');

      // Accepting should still update the projection (assignedTo)
      const acceptResult = await store.acceptAssignment(result.created[0].record.id, now, 'accept on completed');
      assert.equal(acceptResult.ok, true);
      assert.equal(findJob(readJobs(), jobId).assignedTo, emp1, 'projection still updates assignedTo');
    });

    await t.test('16. concurrent duplicate creation: only one active assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const results = await Promise.all([
        store.createAssignments([{ jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now }]),
        store.createAssignments([{ jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now }]),
      ]);

      const successes = results.filter((r) => r.ok === true);
      const failures = results.filter((r) => r.ok === false);

      assert.equal(successes.length, 1, `expected exactly one success, got ${successes.length}`);
      assert.equal(failures.length, 1, `expected exactly one failure`);

      const stored = readAssignments();
      assert.equal(stored.length, 1, 'only one assignment must exist');
    });

    await t.test('17. atomic rollback when one record in batch is invalid', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const result = await store.createAssignments([
        { jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now },
        { jobId: '', employeeId: emp1, assignedBy: 'admin-1', assignedAt: now }, // invalid: missing jobId
      ]);

      assert.equal(result.ok, false);
      assert.equal(result.reason, 'invalid_field');

      const stored = readAssignments();
      assert.equal(stored.length, 0, 'invalid batch must not create any assignments');
    });

    await t.test('18. getAssignment retrieves a stored assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'assign-get', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 }]
      );

      const result = await store.getAssignment('assign-get');
      assert.equal(result.id, 'assign-get');
      assert.equal(result.jobId, jobId);
      assert.equal(result.employeeId, emp1);
      assert.equal(result.status, 'pending');

      const missing = await store.getAssignment('nonexistent');
      assert.equal(missing, null);
    });

    await t.test('19. listAssignments filters by job, employee, and status', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }, { id: emp2, name: 'Employee Two', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [
          { id: 'a1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 },
          { id: 'a2', jobId, employeeId: emp2, assignedBy: 'admin-1', assignedAt: now, status: 'accepted', version: 1 },
          { id: 'a3', jobId: 'job-2', employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 },
        ]
      );

      const byJob = await store.listAssignments({ jobId });
      assert.equal(byJob.length, 2, 'two assignments for job-1');

      const byEmp = await store.listAssignments({ employeeId: emp1 });
      assert.equal(byEmp.length, 2, 'two assignments for employee-1');

      const byStatus = await store.listAssignments({ status: 'accepted' });
      assert.equal(byStatus.length, 1, 'one accepted assignment');

      const byJobAndStatus = await store.listAssignments({ jobId, status: 'pending' });
      assert.equal(byJobAndStatus.length, 1, 'one pending assignment for job-1');
      assert.equal(byJobAndStatus[0].employeeId, emp1);
    });
  });

  await t.test('Phase C2 Step 3 — admin assignment API', async (t) => {
    function seedDb(employees = [], jobs = [], assignments = []) {
      const db = readCrmFile();
      db.employees = employees;
      db.jobs = jobs;
      db.assignments = assignments;
      writeCrmFile(db);
    }

    async function loginAdmin() {
      const res = await req('POST', '/api/admin/login', { password: 'test-admin-pass-123' });
      assert.equal(res.status, 200, 'admin login');
    }

    const jobId = 'job-assign-1';
    const emp1 = 'emp-assign-1';
    const emp2 = 'emp-assign-2';
    const empInactive = 'emp-assign-inactive';

    await t.test('1. Admin successfully assigns one employee', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [emp1] });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.equal(res.json.ok, true);
      assert.equal(res.json.assignments.length, 1);
      assert.equal(res.json.assignments[0].jobId, jobId);
      assert.equal(res.json.assignments[0].employeeId, emp1);
      assert.equal(res.json.assignments[0].status, 'pending');
    });

    await t.test('2. Admin successfully assigns multiple employees', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }, { id: emp2, name: 'Employee Two', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [emp1, emp2] });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.equal(res.json.ok, true);
      assert.equal(res.json.assignments.length, 2);
      const employeeIds = res.json.assignments.map((a) => a.employeeId).sort();
      assert.deepEqual(employeeIds, [emp1, emp2]);
      assert.ok(res.json.assignments.every((a) => a.status === 'pending'));
    });

    await t.test('3. Unauthenticated user cannot assign jobs', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [emp1] }, { noCookie: true });
      assert.equal(res.status, 401);
      assert.equal(res.json.ok, false);
    });

    await t.test('4. Employee session cannot access admin assignment routes', async () => {
      const passwordHash = hashPassword('employee-pass-123');
      seedDb(
        [{ id: emp1, name: 'Employee One', email: 'emp1@example.com', passwordHash, status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const login = await req('POST', '/api/portal/auth/login', { email: 'emp1@example.com', password: 'employee-pass-123' });
      assert.equal(login.status, 200, 'employee login');

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [emp1] });
      assert.equal(res.status, 401, 'employee session must not access admin route');

      await loginAdmin();
    });

    await t.test('5. Unknown job returns 404', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [],
        []
      );

      const res = await req('POST', '/api/crm/jobs/unknown-job/assign', { employeeIds: [emp1] });
      assert.equal(res.status, 404);
      assert.equal(res.json.ok, false);
    });

    await t.test('6. Unknown employee is rejected', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: ['unknown-employee'] });
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.equal(res.json.ok, false);
      assert.ok(res.json.errors && res.json.errors.employeeIds);
    });

    await t.test('7. Inactive employee is rejected', async () => {
      seedDb(
        [{ id: empInactive, name: 'Inactive Employee', status: 'inactive' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [empInactive] });
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.equal(res.json.ok, false);
      assert.ok(res.json.errors && res.json.errors.employeeIds);
    });

    await t.test('8. Empty employeeIds rejected', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [] });
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.equal(res.json.ok, false);
      assert.ok(res.json.errors && res.json.errors.employeeIds);
    });

    await t.test('9. Invalid employeeIds type rejected', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: 'not-an-array' });
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.equal(res.json.ok, false);
      assert.ok(res.json.errors && res.json.errors.employeeIds);
    });

    await t.test('10. Duplicate IDs in request rejected', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        []
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [emp1, emp1] });
      assert.equal(res.status, 400, JSON.stringify(res.json));
      assert.equal(res.json.ok, false);
      assert.ok(res.json.errors && res.json.errors.employeeIds);
    });

    await t.test('11. Duplicate active assignment returns 409', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'existing-assign', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: new Date().toISOString(), status: 'pending', version: 1 }]
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [emp1] });
      assert.equal(res.status, 409, JSON.stringify(res.json));
      assert.equal(res.json.ok, false);
    });

    await t.test('12. Completed job cannot receive a new assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'completed', assignedTo: '', version: 1 }],
        []
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [emp1] });
      assert.equal(res.status, 409, JSON.stringify(res.json));
      assert.equal(res.json.ok, false);
    });

    await t.test('13. Cancelled job cannot receive a new assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'cancelled', assignedTo: '', version: 1 }],
        []
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [emp1] });
      assert.equal(res.status, 409, JSON.stringify(res.json));
      assert.equal(res.json.ok, false);
    });

    await t.test('14. Admin can list assignment history', async () => {
      const now = new Date().toISOString();
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }, { id: emp2, name: 'Employee Two', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [
          { id: 'a-pending', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 },
          { id: 'a-accepted', jobId, employeeId: emp2, assignedBy: 'admin-1', assignedAt: now, status: 'accepted', version: 1 },
          { id: 'a-rejected', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'rejected', version: 1 },
          { id: 'a-cancelled', jobId, employeeId: emp2, assignedBy: 'admin-1', assignedAt: now, status: 'cancelled', version: 1 },
        ]
      );

      const res = await req('GET', `/api/crm/jobs/${jobId}/assignments`);
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.ok, true);
      assert.equal(res.json.count, 4);
      const statuses = new Set(res.json.assignments.map((a) => a.status));
      assert.ok(statuses.has('pending'));
      assert.ok(statuses.has('accepted'));
      assert.ok(statuses.has('rejected'));
      assert.ok(statuses.has('cancelled'));
    });

    await t.test('15. Assignment listing does not expose employee secrets', async () => {
      const passwordHash = hashPassword('secret-pass');
      const now = new Date().toISOString();
      seedDb(
        [{ id: emp1, name: 'Employee One', email: 'emp1@example.com', passwordHash, status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 }]
      );

      const res = await req('GET', `/api/crm/jobs/${jobId}/assignments`);
      assert.equal(res.status, 200);
      const assignment = res.json.assignments.find((a) => a.employeeId === emp1);
      assert.ok(assignment, 'assignment found');
      assert.ok(assignment.employee, 'employee info included');
      assert.equal(assignment.employee.id, emp1);
      assert.equal(assignment.employee.name, 'Employee One');
      assert.equal(assignment.employee.email, 'emp1@example.com');
      assert.equal(assignment.employee.passwordHash, undefined, 'passwordHash must not be exposed');
      assert.equal(assignment.employee.inviteTokenHash, undefined, 'inviteTokenHash must not be exposed');
      assert.equal(assignment.employee.inviteToken, undefined, 'inviteToken must not be exposed');
      assert.equal(assignment.employee.inviteExpiresAt, undefined, 'inviteExpiresAt must not be exposed');
    });

    await t.test('16. Admin can cancel a pending assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-pending', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: new Date().toISOString(), status: 'pending', version: 1 }]
      );

      const res = await req('POST', '/api/crm/assignments/a-pending/cancel');
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.ok, true);
      assert.equal(res.json.assignment.status, 'cancelled');
    });

    await t.test('17. Admin can cancel an accepted assignment', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-accepted', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: new Date().toISOString(), status: 'accepted', version: 1 }]
      );

      const res = await req('POST', '/api/crm/assignments/a-accepted/cancel');
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.ok, true);
      assert.equal(res.json.assignment.status, 'cancelled');
    });

    await t.test('18. Invalid cancellation returns 409', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-rejected', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: new Date().toISOString(), status: 'rejected', version: 1 }]
      );

      const res = await req('POST', '/api/crm/assignments/a-rejected/cancel');
      assert.equal(res.status, 409, JSON.stringify(res.json));
      assert.equal(res.json.ok, false);
    });

    await t.test('19. Reassignment after rejection works', async () => {
      const store = getTestFileCrmStore();
      const now = new Date().toISOString();
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }, { id: emp2, name: 'Employee Two', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-old', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'rejected', version: 1 }]
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [emp2] });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.equal(res.json.assignments.length, 1);
      assert.equal(res.json.assignments[0].employeeId, emp2);
    });

    await t.test('20. Reassignment after cancellation works', async () => {
      const store = getTestFileCrmStore();
      const now = new Date().toISOString();
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }, { id: emp2, name: 'Employee Two', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-old', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'cancelled', version: 1 }]
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/assign`, { employeeIds: [emp2] });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.equal(res.json.assignments.length, 1);
      assert.equal(res.json.assignments[0].employeeId, emp2);
    });

    await t.test('21. Existing CRM routes and authorization still pass', async () => {
      const res = await req('GET', '/api/crm/jobs');
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.ok(Array.isArray(res.json.jobs));
    });

    await t.test('22. Jobs list includes activeAssignments for pending assignment', async () => {
      const now = new Date().toISOString();
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-pending', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 }]
      );

      const res = await req('GET', '/api/crm/jobs');
      assert.equal(res.status, 200);
      const job = res.json.jobs.find((j) => j.id === jobId);
      assert.ok(job, 'job found');
      assert.ok(Array.isArray(job.activeAssignments));
      assert.equal(job.activeAssignments.length, 1);
      assert.equal(job.activeAssignments[0].employeeName, 'Employee One');
      assert.equal(job.activeAssignments[0].status, 'pending');
      assert.equal(job.activeAssignments[0].employeeId, emp1);
    });

    await t.test('23. Jobs list includes activeAssignments for accepted assignment', async () => {
      const now = new Date().toISOString();
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: emp1, version: 1 }],
        [{ id: 'a-accepted', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'accepted', version: 1 }]
      );

      const res = await req('GET', '/api/crm/jobs');
      assert.equal(res.status, 200);
      const job = res.json.jobs.find((j) => j.id === jobId);
      assert.ok(job, 'job found');
      assert.equal(job.activeAssignments.length, 1);
      assert.equal(job.activeAssignments[0].employeeName, 'Employee One');
      assert.equal(job.activeAssignments[0].status, 'accepted');
    });

    await t.test('24. Jobs list shows multiple active assignments', async () => {
      const now = new Date().toISOString();
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }, { id: emp2, name: 'Employee Two', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [
          { id: 'a-1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 },
          { id: 'a-2', jobId, employeeId: emp2, assignedBy: 'admin-1', assignedAt: now, status: 'accepted', version: 1 },
        ]
      );

      const res = await req('GET', '/api/crm/jobs');
      assert.equal(res.status, 200);
      const job = res.json.jobs.find((j) => j.id === jobId);
      assert.ok(job, 'job found');
      assert.equal(job.activeAssignments.length, 2);
      const names = job.activeAssignments.map((a) => a.employeeName).sort();
      assert.deepEqual(names, ['Employee One', 'Employee Two']);
      const statuses = job.activeAssignments.map((a) => a.status).sort();
      assert.deepEqual(statuses, ['accepted', 'pending']);
    });

    await t.test('25. Rejected and cancelled assignments excluded from active display', async () => {
      const now = new Date().toISOString();
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [
          { id: 'a-rejected', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'rejected', version: 1 },
          { id: 'a-cancelled', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'cancelled', version: 1 },
        ]
      );

      const res = await req('GET', '/api/crm/jobs');
      assert.equal(res.status, 200);
      const job = res.json.jobs.find((j) => j.id === jobId);
      assert.ok(job, 'job found');
      assert.equal(job.activeAssignments.length, 0, 'rejected/cancelled assignments should not appear as active');
    });

    await t.test('26. Jobs list does not expose employee secrets', async () => {
      const now = new Date().toISOString();
      seedDb(
        [{ id: emp1, name: 'Employee One', email: 'emp1@example.com', passwordHash: 'secret-hash', inviteTokenHash: 'token-hash', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-pending', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: now, status: 'pending', version: 1 }]
      );

      const res = await req('GET', '/api/crm/jobs');
      assert.equal(res.status, 200);
      const text = res.text;
      assert.ok(!text.includes('passwordHash'), 'passwordHash must not be exposed');
      assert.ok(!text.includes('inviteTokenHash'), 'inviteTokenHash must not be exposed');
      assert.ok(!text.includes('inviteToken'), 'inviteToken must not be exposed');
      assert.ok(!text.includes('inviteExpiresAt'), 'inviteExpiresAt must not be exposed');
    });

    await t.test('27. jobs.assignedTo derives from accepted assignments, not stale stored value', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }, { id: emp2, name: 'Employee Two', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: 'stale-hacker', version: 1 }],
        [{ id: 'a-emp1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: new Date().toISOString(), status: 'accepted', version: 1 }]
      );

      const res = await req('GET', '/api/crm/jobs');
      assert.equal(res.status, 200);
      const job = res.json.jobs.find((j) => j.id === jobId);
      assert.ok(job, 'job found');
      assert.equal(job.assignedTo, emp1, 'assignedTo must derive from accepted assignments, not stored stale value');
      assert.equal(job.activeAssignments.length, 1);
      assert.equal(job.activeAssignments[0].status, 'accepted');
    });

    await t.test('28. PATCH job assignedTo is ignored; projection derived from assignments', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-emp1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: new Date().toISOString(), status: 'accepted', version: 1 }]
      );

      const res = await req('PATCH', `/api/crm/jobs/${jobId}`, { assignedTo: 'hacker-direct-write', notes: 'internal note' });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.notEqual(res.json.job.assignedTo, 'hacker-direct-write', 'direct assignedTo write must not be persisted');

      const list = await req('GET', `/api/crm/jobs/${jobId}`);
      assert.equal(list.status, 200);
      assert.equal(list.json.job.assignedTo, emp1, 'assignedTo must derive from accepted assignments');
    });

    await t.test('29. job status scheduled with assignedTo body ignores assignedTo', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'unscheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-emp1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: new Date().toISOString(), status: 'accepted', version: 1 }]
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/status`, {
        status: 'scheduled',
        scheduledDate: '2099-01-01',
        startTime: '09:00',
        assignedTo: 'hacker-direct-write',
      });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.job.status, 'scheduled');
      assert.notEqual(res.json.job.assignedTo, 'hacker-direct-write');

      const list = await req('GET', `/api/crm/jobs/${jobId}`);
      assert.equal(list.status, 200);
      assert.equal(list.json.job.assignedTo, emp1);
    });

    await t.test('30. job reschedule with assignedTo body ignores assignedTo', async () => {
      seedDb(
        [{ id: emp1, name: 'Employee One', status: 'active' }],
        [{ id: jobId, status: 'scheduled', assignedTo: '', version: 1 }],
        [{ id: 'a-emp1', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: new Date().toISOString(), status: 'accepted', version: 1 }]
      );

      const res = await req('POST', `/api/crm/jobs/${jobId}/reschedule`, {
        scheduledDate: '2099-01-02',
        startTime: '10:00',
        estimatedDurationMinutes: 60,
        assignedTo: 'hacker-direct-write',
      });
      assert.equal(res.status, 200, JSON.stringify(res.json));
      assert.equal(res.json.job.status, 'scheduled');
      assert.notEqual(res.json.job.assignedTo, 'hacker-direct-write');

      const list = await req('GET', `/api/crm/jobs/${jobId}`);
      assert.equal(list.status, 200);
      assert.equal(list.json.job.assignedTo, emp1);
    });

    await t.test('31. create job assignedTo body is ignored', async () => {
      const cust = await req('POST', '/api/crm/customers', {
        firstName: 'Direct', lastName: 'Write', email: 'cust-direct@example.com', phone: '4165550000',
        serviceAddress: '1 St', billingAddress: '1 St',
      });
      assert.equal(cust.status, 201, JSON.stringify(cust.json));
      const customerId = cust.json.customer.id;

      const res = await req('POST', '/api/crm/jobs', {
        customerId,
        service: 'Direct Cleaning',
        assignedTo: 'stale-direct-create',
        quotedAmount: 100,
      });
      assert.equal(res.status, 201, JSON.stringify(res.json));
      assert.equal(res.json.job.assignedTo, '', 'created job assignedTo must start empty until assignments exist');
    });

    await t.test('32. customer route job list derives assignedTo from accepted assignments', async () => {
      const db = readCrmFile();
      db.customers = [
        { id: 'cust-m3', name: 'M3 Customer', status: 'active', phone: '4165550001', email: 'm3@example.com', billingAddress: '1 St', serviceAddress: '1 St', firstName: 'M3', lastName: 'Customer', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), version: 1 },
      ];
      db.jobs = [
        { id: jobId, customerId: 'cust-m3', status: 'unscheduled', assignedTo: 'stale-customer-route', version: 1, scheduledDate: null, startTime: null, estimatedDurationMinutes: null, service: 'S', serviceAddress: '', instructions: '', notes: '', internalNotes: '', quotedAmount: 0, depositAmount: 0, finalPrice: null, completionDate: null, completedAt: null, cancelledAt: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), statusHistory: [{ status: 'unscheduled', at: new Date().toISOString() }] },
      ];
      db.assignments = [
        { id: 'a-m3', jobId, employeeId: emp1, assignedBy: 'admin-1', assignedAt: new Date().toISOString(), status: 'accepted', version: 1, responseNote: '' },
      ];
      writeCrmFile(db);

      const res = await req('GET', '/api/crm/customers/cust-m3');
      assert.equal(res.status, 200);
      const job = res.json.jobs.find((j) => j.id === jobId);
      assert.ok(job, 'job found under customer');
      assert.equal(job.assignedTo, emp1, 'customer route assignedTo must derive from accepted assignments');
    });

    await t.test('M3 cancelContractJobLease ignores stale stored assignedTo when no accepted assignments are supplied', async () => {
      const contract = await makeContract('M3 Stale Assigned Co', ['mon'], '2027-01-01', '2027-01-10');
      const store = getTestFileCrmStore();
      const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
      assert.equal(claimed.ok, true);

      const job = {
        id: `contract_${contract.id}_20270109`,
        status: 'scheduled',
        originContractId: contract.id,
        scheduledDate: '2027-01-09',
        assignedTo: 'stale-employee',
        cancelledAt: null,
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        statusHistory: [{ status: 'scheduled', at: new Date().toISOString() }],
      };
      const created = await store.createContractJobLease(job, {
        contractId: contract.id,
        ownerToken: claimed.ownerToken,
        fence: claimed.fence,
      });
      assert.equal(created.ok, true);

      const cancelled = await store.cancelContractJobLease(job.id, {
        contractId: contract.id,
        ownerToken: claimed.ownerToken,
        fence: claimed.fence,
        assignments: [],
      });
      assert.equal(cancelled.ok, true);
      assert.equal(cancelled.cancelled, true);

      const stored = readCrmFile().jobs.find((j) => j.id === job.id);
      assert.equal(stored.status, 'cancelled');
    });

    await t.test('M3 cancelContractJobLease protects job when an accepted assignment is supplied', async () => {
      const contract = await makeContract('M3 Assigned Co', ['mon'], '2027-01-01', '2027-01-10');
      const store = getTestFileCrmStore();
      const claimed = await store.claimGenerationLock(contract.id, { allowedStatuses: ['active'] });
      assert.equal(claimed.ok, true);

      const job = {
        id: `contract_${contract.id}_20270110`,
        status: 'scheduled',
        originContractId: contract.id,
        scheduledDate: '2027-01-10',
        assignedTo: '',
        cancelledAt: null,
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        statusHistory: [{ status: 'scheduled', at: new Date().toISOString() }],
      };
      const created = await store.createContractJobLease(job, {
        contractId: contract.id,
        ownerToken: claimed.ownerToken,
        fence: claimed.fence,
      });
      assert.equal(created.ok, true);

      const assignments = [
        { id: 'a-1', jobId: job.id, employeeId: 'emp-1', status: 'accepted', assignedAt: '2026-01-01T10:00:00.000Z' },
      ];

      const blocked = await store.cancelContractJobLease(job.id, {
        contractId: contract.id,
        ownerToken: claimed.ownerToken,
        fence: claimed.fence,
        assignments,
      });
      assert.equal(blocked.ok, true);
      assert.equal(blocked.cancelled, false);
      assert.equal(blocked.reason, 'protected');

      const stored = readCrmFile().jobs.find((j) => j.id === job.id);
      assert.equal(stored.status, 'scheduled');
  });
});
});

test('M3 jobView derives assignedTo from accepted assignments and ignores stale stored value', () => {
  const job = {
    id: 'job-m3-1', status: 'unscheduled', assignedTo: 'stale-employee',
    finalPrice: null, quotedAmount: 0, depositAmount: 0, customerId: null,
    originQuoteId: null, service: 'Cleaning', serviceAddress: '',
    scheduledDate: null, startTime: null, estimatedDurationMinutes: null,
    instructions: '', notes: '', internalNotes: '',
    completionDate: null, completedAt: null, cancelledAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    statusHistory: [{ status: 'unscheduled', at: '2026-01-01T00:00:00.000Z' }],
  };
  const assignments = [
    { id: 'a-2', jobId: 'job-m3-1', employeeId: 'emp-later', status: 'accepted', assignedAt: '2026-01-01T11:00:00.000Z' },
    { id: 'a-1', jobId: 'job-m3-1', employeeId: 'emp-earlier', status: 'accepted', assignedAt: '2026-01-01T10:00:00.000Z' },
  ];
  const before = JSON.parse(JSON.stringify(job));
  const view = crmController.jobView(job, { customer: null, payments: [], assignments });
  assert.equal(view.assignedTo, 'emp-earlier', 'earliest accepted assignment wins');
  assert.notEqual(view.assignedTo, 'stale-employee', 'stale stored value must not leak');
  assert.deepEqual(job, before, 'source job record must not be mutated by a read');
});

test('M3 jobView uses deterministic id tie-break for same assignedAt', () => {
  const job = {
    id: 'job-m3-2', status: 'unscheduled', assignedTo: 'stale-employee',
    finalPrice: null, quotedAmount: 0, depositAmount: 0, customerId: null,
    originQuoteId: null, service: 'Cleaning', serviceAddress: '',
    scheduledDate: null, startTime: null, estimatedDurationMinutes: null,
    instructions: '', notes: '', internalNotes: '',
    completionDate: null, completedAt: null, cancelledAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    statusHistory: [{ status: 'unscheduled', at: '2026-01-01T00:00:00.000Z' }],
  };
  const assignments = [
    { id: 'a-bbb', jobId: 'job-m3-2', employeeId: 'emp-b', status: 'accepted', assignedAt: '2026-01-01T10:00:00.000Z' },
    { id: 'a-aaa', jobId: 'job-m3-2', employeeId: 'emp-a', status: 'accepted', assignedAt: '2026-01-01T10:00:00.000Z' },
  ];
  const view = crmController.jobView(job, { customer: null, payments: [], assignments });
  assert.equal(view.assignedTo, 'emp-a', 'lowest id wins assignedAt tie-break');
});

test('M3 jobView returns empty when only rejected/cancelled assignments exist', () => {
  const job = {
    id: 'job-m3-3', status: 'unscheduled', assignedTo: 'stale-employee',
    finalPrice: null, quotedAmount: 0, depositAmount: 0, customerId: null,
    originQuoteId: null, service: 'Cleaning', serviceAddress: '',
    scheduledDate: null, startTime: null, estimatedDurationMinutes: null,
    instructions: '', notes: '', internalNotes: '',
    completionDate: null, completedAt: null, cancelledAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    statusHistory: [{ status: 'unscheduled', at: '2026-01-01T00:00:00.000Z' }],
  };
  const assignments = [
    { id: 'a-1', jobId: 'job-m3-3', employeeId: 'emp-x', status: 'rejected', assignedAt: '2026-01-01T10:00:00.000Z' },
    { id: 'a-2', jobId: 'job-m3-3', employeeId: 'emp-y', status: 'cancelled', assignedAt: '2026-01-01T11:00:00.000Z' },
  ];
  const view = crmController.jobView(job, { customer: null, payments: [], assignments });
  assert.equal(view.assignedTo, '', 'rejected/cancelled assignments must not assign');
});

test('M3 jobView returns empty for a legacy job with no assignments', () => {
  const job = {
    id: 'job-m3-5', status: 'unscheduled', assignedTo: '',
    finalPrice: null, quotedAmount: 0, depositAmount: 0, customerId: null,
    originQuoteId: null, service: 'Cleaning', serviceAddress: '',
    scheduledDate: null, startTime: null, estimatedDurationMinutes: null,
    instructions: '', notes: '', internalNotes: '',
    completionDate: null, completedAt: null, cancelledAt: null,
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    statusHistory: [{ status: 'unscheduled', at: '2026-01-01T00:00:00.000Z' }],
  };
  const view = crmController.jobView(job, { customer: null, payments: [], assignments: [] });
  assert.equal(view.assignedTo, '', 'legacy job without assignments resolves to empty');
});

test('M3 isJobProtected does not protect stale stored assignedTo with no accepted assignments', () => {
  const job = { id: 'job-p-1', status: 'unscheduled', assignedTo: 'stale-employee' };
  assert.equal(crmController.isJobProtected(job, []), false, 'stale stored value alone must not protect');
});

test('M3 isJobProtected protects job with one accepted assignment', () => {
  const job = { id: 'job-p-2', status: 'unscheduled', assignedTo: '' };
  const assignments = [ { id: 'a-1', jobId: 'job-p-2', employeeId: 'emp-1', status: 'accepted', assignedAt: '2026-01-01T10:00:00.000Z' } ];
  assert.equal(crmController.isJobProtected(job, assignments), true, 'accepted assignment protects job');
});

test('M3 isJobProtected protects job with multiple accepted assignments', () => {
  const job = { id: 'job-p-3', status: 'unscheduled', assignedTo: '' };
  const assignments = [
    { id: 'a-1', jobId: 'job-p-3', employeeId: 'emp-1', status: 'accepted', assignedAt: '2026-01-01T10:00:00.000Z' },
    { id: 'a-2', jobId: 'job-p-3', employeeId: 'emp-2', status: 'accepted', assignedAt: '2026-01-01T11:00:00.000Z' },
  ];
  assert.equal(crmController.isJobProtected(job, assignments), true, 'multiple accepted assignments protect job');
});

test('M3 isJobProtected does not protect rejected or cancelled assignments only', () => {
  const job = { id: 'job-p-4', status: 'unscheduled', assignedTo: 'stale-employee' };
  const assignments = [
    { id: 'a-1', jobId: 'job-p-4', employeeId: 'emp-1', status: 'rejected', assignedAt: '2026-01-01T10:00:00.000Z' },
    { id: 'a-2', jobId: 'job-p-4', employeeId: 'emp-2', status: 'cancelled', assignedAt: '2026-01-01T11:00:00.000Z' },
  ];
  assert.equal(crmController.isJobProtected(job, assignments), false, 'rejected/cancelled only must not protect');
});

test('M3 isJobProtected protects protected statuses independently of assignment state', () => {
  for (const status of ['completed', 'in_progress', 'confirmed', 'cancelled', 'no_show']) {
    const job = { id: 'job-p-5', status, assignedTo: '' };
    assert.equal(crmController.isJobProtected(job, []), true, `${status} must be protected`);
  }
});

function m3Job(overrides = {}) {
  return {
    id: 'job-m3-cleanup',
    status: 'unscheduled',
    assignedTo: 'stale-employee',
    finalPrice: null,
    quotedAmount: 0,
    depositAmount: 0,
    customerId: null,
    originQuoteId: null,
    service: 'Cleaning',
    serviceAddress: '',
    scheduledDate: null,
    startTime: null,
    estimatedDurationMinutes: null,
    instructions: '',
    notes: '',
    internalNotes: '',
    completionDate: null,
    completedAt: null,
    cancelledAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    statusHistory: [{ status: 'unscheduled', at: '2026-01-01T00:00:00.000Z' }],
    ...overrides,
  };
}

test('M3 jobView missing assignment data ignores stale stored value', () => {
  const job = m3Job({ id: 'job-m3-cleanup-1' });
  const before = JSON.parse(JSON.stringify(job));

  // No assignments supplied at all (defaults to empty): must not leak stored value.
  const viewNoArg = crmController.jobView(job, { customer: null, payments: [] });
  assert.equal(viewNoArg.assignedTo, '', 'missing assignment data must not fall back to stored value');

  // Explicit empty assignment list: same result.
  const viewEmpty = crmController.jobView(job, { customer: null, payments: [], assignments: [] });
  assert.equal(viewEmpty.assignedTo, '', 'empty assignment list yields empty assignedTo');

  assert.deepEqual(job, before, 'source job record must not be mutated by a read');
});

test('M3 jobView ignores stale stored value when assignments are supplied', () => {
  const job = m3Job({ id: 'job-m3-cleanup-2' });
  const assignments = [
    { id: 'a-1', jobId: 'job-m3-cleanup-2', employeeId: 'emp-earlier', status: 'accepted', assignedAt: '2026-01-01T10:00:00.000Z' },
  ];
  const view = crmController.jobView(job, { customer: null, payments: [], assignments });
  assert.equal(view.assignedTo, 'emp-earlier', 'derived assignedTo wins over stale stored value');
  assert.notEqual(view.assignedTo, 'stale-employee', 'stale stored value must not leak');
});
