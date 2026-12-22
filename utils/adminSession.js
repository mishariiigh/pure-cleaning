const crypto = require('crypto');

const ADMIN_SESSION_NAME = 'pure_admin_session';

function getAdminConfig() {
  const password = process.env.ADMIN_PASSWORD;
  const secret = process.env.ADMIN_SESSION_SECRET;
  return password && secret ? { password, secret } : null;
}

// Account-level authentication version for admin sessions. The administrator
// account is environment-based (ADMIN_PASSWORD / ADMIN_SESSION_SECRET) and has
// no persistent account record, so the version is carried in ADMIN_AUTH_VERSION.
// When unset, admin sessions are issued and validated without a version
// (backward compatible with existing stateless admin sessions). When set, every
// new admin session includes the version and every authenticated request must
// present a matching version; bumping ADMIN_AUTH_VERSION revokes all existing
// admin sessions.
function getAdminAuthVersion() {
  return process.env.ADMIN_AUTH_VERSION;
}

function safeEqual(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function createAdminSession(secret, authVersion) {
  const expiresAt = Date.now() + 8 * 60 * 60 * 1000;
  const nonce = crypto.randomBytes(32).toString('hex');
  const payload = authVersion !== undefined && authVersion !== null
    ? `${expiresAt}.${nonce}.${authVersion}`
    : `${expiresAt}.${nonce}`;
  const signature = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${signature}`;
}

function isValidAdminSession(cookieHeader, secret) {
  const match = String(cookieHeader || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${ADMIN_SESSION_NAME}=`));

  if (!match) return false;

  let value;
  try {
    value = decodeURIComponent(match.slice(ADMIN_SESSION_NAME.length + 1));
  } catch {
    return false;
  }

  const parts = value.split('.');
  if (parts.length < 3 || parts.length > 4) return false;
  const signature = parts[parts.length - 1];
  const payloadParts = parts.slice(0, -1);

  let expiresAt, nonce, authVersion;
  if (parts.length === 4) {
    [expiresAt, nonce, authVersion] = payloadParts;
  } else {
    [expiresAt, nonce] = payloadParts;
    authVersion = undefined;
  }

  if (!/^\d+$/.test(expiresAt || '') || !/^[a-f0-9]{64}$/.test(nonce || '') || !signature) return false;
  if (Number(expiresAt) <= Date.now()) return false;

  const expectedAdminVersion = getAdminAuthVersion();
  if (expectedAdminVersion !== undefined) {
    if (authVersion === undefined || String(authVersion) !== String(expectedAdminVersion)) return false;
  }

  const payload = payloadParts.join('.');
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return safeEqual(signature, expected);
}

module.exports = {
  ADMIN_SESSION_NAME,
  createAdminSession,
  getAdminConfig,
  getAdminAuthVersion,
  isValidAdminSession,
  safeEqual,
};
