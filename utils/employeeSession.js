const crypto = require('crypto');

// Employee sessions are entirely separate from admin sessions: different cookie
// name, different secret (EMPLOYEE_SESSION_SECRET), same HMAC signature scheme.
const EMPLOYEE_SESSION_NAME = 'pure_employee_session';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

function getEmployeeSessionSecret() {
  return process.env.EMPLOYEE_SESSION_SECRET || '';
}

function createEmployeeSession(employeeId, secret) {
  const expiresAt = Date.now() + SESSION_TTL_MS;
  const nonce = crypto.randomBytes(32).toString('hex');
  const payload = `${expiresAt}.${nonce}.${employeeId}`;
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${signature}`;
}

function parseEmployeeSession(cookieHeader, secret) {
  const match = String(cookieHeader || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${EMPLOYEE_SESSION_NAME}=`));

  if (!match) return null;

  let value;
  try {
    value = decodeURIComponent(match.slice(EMPLOYEE_SESSION_NAME.length + 1));
  } catch {
    return null;
  }

  const [expiresAt, nonce, employeeId, signature] = value.split('.');
  if (!/^\d+$/.test(expiresAt || '') || !/^[a-f0-9]{64}$/.test(nonce || '') || !employeeId || !signature) {
    return null;
  }
  if (Number(expiresAt) <= Date.now()) return null;
  if (!/^[a-z0-9-]{8,64}$/i.test(employeeId)) return null;

  const payload = `${expiresAt}.${nonce}.${employeeId}`;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  if (signature.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) return null;

  return { employeeId, expiresAt: Number(expiresAt) };
}

module.exports = {
  EMPLOYEE_SESSION_NAME,
  SESSION_TTL_MS,
  getEmployeeSessionSecret,
  createEmployeeSession,
  parseEmployeeSession,
};
