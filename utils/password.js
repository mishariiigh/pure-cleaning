const crypto = require('crypto');

// scrypt-based password hashing using Node's built-in crypto — no new dependencies.
// Format: scrypt$N$r$p$<saltHex>$<hashHex>
const PARAMS = { N: 16384, r: 8, p: 1 };
const KEY_LENGTH = 64;
const MAX_PASSWORD_LENGTH = 200;

function hashPassword(password) {
  const passwordString = String(password || '');
  if (!passwordString || passwordString.length > MAX_PASSWORD_LENGTH) {
    throw new Error('Password must be between 1 and 200 characters.');
  }
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(passwordString, salt, KEY_LENGTH, PARAMS);
  return [
    'scrypt',
    PARAMS.N,
    PARAMS.r,
    PARAMS.p,
    salt.toString('hex'),
    hash.toString('hex'),
  ].join('$');
}

function verifyPassword(password, storedHash) {
  try {
    const parts = String(storedHash || '').split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = parseInt(parts[1], 10);
    const r = parseInt(parts[2], 10);
    const p = parseInt(parts[3], 10);
    const salt = Buffer.from(parts[4], 'hex');
    const expected = Buffer.from(parts[5], 'hex');
    const actual = crypto.scryptSync(String(password || ''), salt, expected.length, { N, r, p });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function newInviteToken() {
  // Returned to the admin once; only its hash is stored on the employee record.
  return crypto.randomBytes(32).toString('base64url');
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

module.exports = { hashPassword, verifyPassword, newInviteToken, hashToken };
