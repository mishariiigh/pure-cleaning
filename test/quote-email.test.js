const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pure-quote-email-test-'));
const crmFile = path.join(tmpDir, 'crm.json');
const received = [];
const sockets = new Set();
let rejectMail = false;
let smtp;
let web;
let base;

// A minimal SMTP server, so the real mailer is exercised over a real socket.
function handleSmtp(socket) {
  sockets.add(socket);
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => {});
  const mail = { to: [], from: '', data: '' };
  let buffer = '';
  let inData = false;
  const say = (line) => socket.write(`${line}\r\n`);
  say('220 local');
  socket.on('data', (chunk) => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\r\n')) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (inData) {
        if (line === '.') {
          inData = false;
          received.push({ ...mail });
          say('250 stored');
        } else mail.data += `${line}\n`;
      } else if (/^EHLO/i.test(line)) socket.write('250-local\r\n250 AUTH PLAIN\r\n');
      else if (/^AUTH/i.test(line)) say('235 ok');
      else if (/^MAIL FROM/i.test(line)) { mail.from = line; say(rejectMail ? '550 refused' : '250 ok'); }
      else if (/^RCPT TO/i.test(line)) { mail.to.push(line.match(/<(.*?)>/)[1]); say('250 ok'); }
      else if (/^DATA/i.test(line)) { inData = true; say('354 go'); }
      else if (/^QUIT/i.test(line)) { say('221 bye'); socket.end(); }
      else say('250 ok');
    }
  });
}

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

before(async () => {
  smtp = net.createServer(handleSmtp);
  Object.assign(process.env, {
    SUBMISSIONS_DATA_FILE: path.join(tmpDir, 'submissions.json'),
    CRM_DATA_FILE: crmFile,
    SMTP_HOST: '127.0.0.1',
    SMTP_PORT: String(await listen(smtp)),
    SMTP_SECURE: 'false',
    SMTP_USER: 'mailbox@purecleaningco.ca',
    SMTP_PASS: 'local-test-only',
    FROM_EMAIL: 'info@purecleaningco.ca',
    NOTIFY_EMAIL: 'info@purecleaningco.ca',
    APP_URL: 'https://purecleaningco.ca',
  });
  for (const key of ['VERCEL', 'VERCEL_ENV', 'UPSTASH_REDIS_REST_URL', 'UPSTASH_REDIS_REST_TOKEN']) delete process.env[key];
  web = require('node:http').createServer(require('../server'));
  base = `http://127.0.0.1:${await listen(web)}`;
});

after(() => {
  web.close();
  web.closeAllConnections();
  smtp.close();
  for (const socket of sockets) socket.destroy();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function submit(body) {
  const res = await fetch(`${base}/api/contact`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

const leadFor = (id) => JSON.parse(fs.readFileSync(crmFile, 'utf8')).leads.find((lead) => lead.legacySubmissionId === id);

// Undoes the encoding nodemailer picks for bodies containing non-ASCII text.
function bodyOf(mail) {
  const split = mail.data.indexOf('\n\n');
  const headers = mail.data.slice(0, split);
  const body = mail.data.slice(split + 2);
  if (/Content-Transfer-Encoding: base64/i.test(headers)) return Buffer.from(body, 'base64').toString('utf8');
  if (/Content-Transfer-Encoding: quoted-printable/i.test(headers)) {
    const bytes = body.replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    return Buffer.from(bytes, 'latin1').toString('utf8');
  }
  return body;
}

const HOME = {
  customerType: 'residential', name: 'Home Hana', email: 'hana@customer.test', phone: '613 111 2222', service: 'Deep Cleaning',
  propertyType: 'House', bedrooms: '3', bathrooms: '2', postalCode: 'K1A 0B1', frequency: 'Weekly', message: 'Two cats.',
};
const BUSINESS = {
  customerType: 'commercial', name: 'Office Omar', email: 'omar@customer.test', companyName: 'Sample Org',
  facilityType: 'Office', postalCode: 'M5V 3L9', squareFootage: '4500', frequency: 'Monthly',
  requiredServices: ['Floor cleaning', 'Indoor bin emptying'],
};

for (const [label, form, expected] of [
  ['residential', HOME, ['Home Hana', 'hana@customer.test', '613 111 2222', 'Deep Cleaning', 'Bedrooms: 3', 'K1A 0B1', 'Two cats.']],
  ['commercial', BUSINESS, ['Office Omar', 'Commercial Cleaning', 'Company: Sample Org', 'Facility: Office', '4500 sq ft', 'Monthly', 'Required services: Floor cleaning, Indoor bin emptying']],
]) {
  test(`quote email: a ${label} request reaches the CRM and the company inbox`, async () => {
    received.length = 0;
    const { status, json } = await submit(form);
    assert.equal(status, 201, JSON.stringify(json));
    assert.equal(json.emailSent, true);
    assert.equal(leadFor(json.id).email, form.email);

    assert.equal(received.length, 1);
    const [mail] = received;
    assert.deepEqual(mail.to, ['info@purecleaningco.ca']);
    assert.match(mail.from, /<info@purecleaningco\.ca>/);
    assert.match(mail.data, new RegExp(`^Reply-To: ${form.email}$`, 'm'));
    const body = bodyOf(mail);
    for (const text of [...expected, 'https://purecleaningco.ca/admin']) assert.ok(body.includes(text), `missing "${text}" in ${body}`);
  });
}

test('quote email: a mail failure keeps the lead and does not log customer details', async (t) => {
  rejectMail = true;
  const logged = [];
  for (const method of ['log', 'warn', 'error']) t.mock.method(console, method, (...args) => logged.push(args.join(' ')));
  const { status, json } = await submit(HOME);
  rejectMail = false;
  assert.equal(status, 201);
  assert.equal(json.emailSent, false);
  assert.ok(leadFor(json.id));
  assert.match(logged.join('\n'), /SMTP send failed/);
  assert.doesNotMatch(logged.join('\n'), /Hana|hana@|613 111/);
});
