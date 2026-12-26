// Applied to every Express response. vercel.json repeats these values because
// Vercel serves files in public/ directly, without going through Express;
// test/site.test.js fails if the two lists ever differ.
const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'",
    // The admin and employee pages use inline scripts and handlers.
    "script-src 'self' 'unsafe-inline'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data: blob:",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

function securityHeaders(req, res, next) {
  res.set(SECURITY_HEADERS);
  next();
}

module.exports = { SECURITY_HEADERS, securityHeaders };
