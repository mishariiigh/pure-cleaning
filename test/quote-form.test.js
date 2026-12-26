const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-quote-form-test-'));
const submissionsFile = path.join(tmpDir, 'submissions.json');
const crmFile = path.join(tmpDir, 'crm.json');

// Must run before the controller is required: the stores resolve their data
// files at load time, and tests must never touch data/ or remote storage.
Object.assign(process.env, {
  SUBMISSIONS_DATA_FILE: submissionsFile,
  CRM_DATA_FILE: crmFile,
  SMTP_HOST: '',
  SMTP_USER: '',
  SMTP_PASS: '',
});
for (const key of ['VERCEL', 'VERCEL_ENV', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) delete process.env[key];
const { submitQuoteRequest } = require('../controllers/contactController');
const { FACILITY_TYPES, REQUIRED_SERVICES } = require('../utils/quoteDetails');

after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

const HOME = {
  customerType: 'residential',
  name: 'Home Hana',
  email: 'hana@example.com',
  phone: '',
  service: 'Deep Cleaning',
  propertyType: 'House',
  bedrooms: '3',
  bathrooms: '2',
  postalCode: 'k1a0b1',
  squareFootage: '',
  frequency: 'Bi-weekly',
  message: 'Two cats.',
};
const BUSINESS = {
  customerType: 'commercial',
  name: 'Office Omar',
  email: 'omar@example.com',
  companyName: 'Example   Community Org',
  facilityType: 'Non-Profit Organization',
  postalCode: 'M5V 3L9',
  squareFootage: '4,500',
  frequency: 'Weekly',
  message: '',
};

const read = (file) => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []);

async function submit(body) {
  const result = { status: 200, json: null };
  const res = {
    status(code) { result.status = code; return res; },
    json(payload) { result.json = payload; return res; },
  };
  await submitQuoteRequest({ body }, res);
  return result;
}

async function accepted(body) {
  const res = await submit(body);
  assert.equal(res.status, 201, JSON.stringify(res.json));
  const submission = read(submissionsFile).find((item) => item.id === res.json.id);
  const lead = read(crmFile).leads.find((item) => item.legacySubmissionId === res.json.id);
  return { submission, lead };
}

async function rejected(body, field) {
  const count = read(submissionsFile).length;
  const res = await submit(body);
  assert.equal(res.status, 400, `${field}: ${JSON.stringify(res.json)}`);
  assert.deepEqual(Object.keys(res.json.errors), [field]);
  assert.equal(read(submissionsFile).length, count, 'rejected input must not be stored');
}

test('quote form: residential answers reach the submission and the CRM lead', async () => {
  const { submission, lead } = await accepted(HOME);
  assert.equal(submission.postalCode, 'K1A 0B1');
  assert.equal(submission.bedrooms, '3');
  assert.equal(submission.facilityType, undefined);
  assert.equal(lead.requestedService, 'Deep Cleaning');
  assert.equal(
    lead.message,
    'Residential enquiry · Property: House · Bedrooms: 3 · Bathrooms: 2 · Postal code: K1A 0B1 · Frequency: Bi-weekly\n\nDetails: Two cats.'
  );
});

test('quote form: commercial answers reach the submission and the CRM lead', async () => {
  const { submission, lead } = await accepted(BUSINESS);
  assert.equal(submission.companyName, 'Example Community Org');
  assert.equal(submission.squareFootage, '4500');
  assert.equal(submission.bedrooms, undefined);
  assert.equal(lead.requestedService, 'Commercial Cleaning');
  assert.equal(
    lead.message,
    'Commercial enquiry · Company: Example Community Org · Facility: Non-Profit Organization · Postal code: M5V 3L9 · Approx. size: 4500 sq ft · Frequency: Weekly'
  );
});

test('quote form: the form and server offer the same facility types', async () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const select = page.match(/<select id="field-facilityType"[\s\S]*?<\/select>/)[0];
  const options = [...select.matchAll(/<option value="([^"]+)"/g)].map(([, value]) => value);
  assert.ok(options.includes('Supportive Housing'));
  assert.deepEqual(options, FACILITY_TYPES);
  const { submission, lead } = await accepted({ ...BUSINESS, facilityType: 'Supportive Housing' });
  assert.equal(submission.facilityType, 'Supportive Housing');
  assert.match(lead.message, /Facility: Supportive Housing/);
});

test('quote form: each required field is enforced for its own customer type', async () => {
  for (const field of ['name', 'email', 'propertyType', 'bedrooms', 'bathrooms', 'postalCode', 'frequency']) {
    await rejected({ ...HOME, [field]: '' }, field);
  }
  for (const field of ['name', 'email', 'companyName', 'facilityType', 'postalCode', 'frequency']) {
    await rejected({ ...BUSINESS, [field]: '' }, field);
  }
});

test('quote form: invalid values and types are rejected', async () => {
  await rejected({ ...HOME, customerType: 'other' }, 'customerType');
  await rejected({ ...HOME, customerType: 5 }, 'customerType');
  await rejected({ ...HOME, propertyType: 'Castle' }, 'propertyType');
  await rejected({ ...HOME, frequency: ['Weekly'] }, 'frequency');
  await rejected({ ...BUSINESS, facilityType: '<script>' }, 'facilityType');
  await rejected({ ...BUSINESS, companyName: { a: 1 } }, 'companyName');
  for (const postalCode of ['12345', 'K1A', 'D1A 0B1', 'K1A 0B1 0', 7]) await rejected({ ...HOME, postalCode }, 'postalCode');
  for (const squareFootage of ['big', '-5', '1.5', '0', 900]) await rejected({ ...HOME, squareFootage }, 'squareFootage');
});

test('quote form: the form offers exactly the approved required services', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'public', 'index.html'), 'utf8');
  const offered = [...page.matchAll(/<input type="checkbox" name="requiredServices" value="([^"]+)"/g)].map(([, value]) => value);
  assert.deepEqual(offered, REQUIRED_SERVICES);
});

test('quote form: required services are stored as a list and in the message', async () => {
  const chosen = ['Floor cleaning', 'Washroom cleaning and sanitation', 'Floor cleaning'];
  const { submission, lead } = await accepted({ ...BUSINESS, requiredServices: chosen });
  const expected = ['Washroom cleaning and sanitation', 'Floor cleaning'];
  assert.deepEqual(submission.requiredServices, expected);
  assert.deepEqual(lead.requiredServices, expected);
  assert.match(lead.message, /Required services: Washroom cleaning and sanitation, Floor cleaning$/);
});

test('quote form: required services are optional, and ignored for homes', async () => {
  for (const body of [BUSINESS, { ...BUSINESS, requiredServices: [] }, { ...HOME, requiredServices: ['Floor cleaning'] }]) {
    const { submission, lead } = await accepted(body);
    assert.equal('requiredServices' in submission, false);
    assert.equal('requiredServices' in lead, false);
    assert.doesNotMatch(lead.message, /Required services/);
  }
});

test('quote form: unapproved required services are rejected', async () => {
  for (const requiredServices of ['Floor cleaning', ['Carpet cleaning'], ['Floor cleaning', 'Waste hauling'], [5], [['Floor cleaning']], { 0: 'Floor cleaning' }, true]) {
    await rejected({ ...BUSINESS, requiredServices }, 'requiredServices');
  }
});

test('quote form: the browser sends every ticked service', () => {
  const context = vm.createContext({ document: { getElementById: () => null, querySelector: () => null } });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8'), context);
  const data = new FormData();
  data.append('name', 'Office Omar');
  assert.equal('requiredServices' in context.buildPayload(data), false);
  for (const value of REQUIRED_SERVICES) data.append('requiredServices', value);
  const payload = context.buildPayload(data);
  assert.equal(payload.name, 'Office Omar');
  assert.deepEqual([...payload.requiredServices], REQUIRED_SERVICES);
});

test('quote form: the longest accepted request still fits the CRM message limit', async () => {
  await rejected({ ...BUSINESS, message: 'm'.repeat(1501) }, 'message');
  const { lead } = await accepted({
    ...BUSINESS,
    companyName: 'c'.repeat(160),
    squareFootage: '9999999',
    frequency: 'Not sure yet',
    message: 'm'.repeat(1500),
    facilityType: 'Non-Profit Organization',
    requiredServices: REQUIRED_SERVICES,
  });
  assert.ok(lead.message.length <= 2000, `message is ${lead.message.length} characters`);
});

test('quote form: a filled spam trap is refused and not stored', async () => {
  const count = read(submissionsFile).length;
  const res = await submit({ ...HOME, contact_ref: 'http://spam.example' });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /info@purecleaningco\.ca/);
  assert.equal(read(submissionsFile).length, count);
});

test('quote form: the browser and server agree on email, phone and postal code', async () => {
  const context = vm.createContext({
    document: { getElementById: () => null, querySelector: () => null },
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'public', 'app.js'), 'utf8'), context);
  const samples = {
    email: ['a@b.co', ' a@b.co ', 'a@b', 'a b@c.co', 'a@@b.co', '.a@b.co', 'jos\u00e9@example.com', 'plain'],
    phone: ['', '   ', '123456', '1234567', '(613) 123-4567', 'call me', '+1 613 123 4567 x2'],
    postalCode: ['K1A 0B1', 'k1a0b1', 'K1A-0B1', ' k1a 0b1 ', '12345', 'K1A', 'D1A 0B1', 'K1O 0B1', 'W1A 0B1', 'K1A 0B10'],
  };
  for (const [field, values] of Object.entries(samples)) {
    for (const value of values) {
      const res = await submit({ ...HOME, [field]: value });
      assert.equal(context.formatError(field, value), res.json.errors?.[field] || '', `${field}: "${value}"`);
    }
  }
});
