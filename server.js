require('dotenv').config();
const express = require('express');
const path = require('path');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const contactRoutes = require('./routes/contact');
const crmRoutes = require('./routes/crm');
const portalRoutes = require('./routes/employees');
const {
  ADMIN_SESSION_NAME,
  createAdminSession,
  getAdminConfig,
  getAdminAuthVersion,
  isValidAdminSession,
  safeEqual,
} = require('./utils/adminSession');
const { securityHeaders } = require('./utils/securityHeaders');

const app = express();
app.disable('x-powered-by');
const PORT = process.env.PORT || 4000;

// Trust exactly one proxy hop (the platform edge) only when running on that
// platform, so req.ip/req.protocol reflect the real client. We do NOT trust
// arbitrary proxy headers elsewhere (false), and we use numeric 1 rather than
// permissive `true` so clients cannot spoof their address by injecting headers.
app.set('trust proxy', process.env.VERCEL ? 1 : false);
const allowedOrigins = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const isOnVercel = Boolean(process.env.VERCEL);
const isProduction = isOnVercel
  ? process.env.VERCEL_ENV === 'production'
  : process.env.NODE_ENV === 'production';
// On Vercel both Production and Preview use HTTPS, so cookies are always
// secure there. Outside Vercel, secure follows production detection.
const useSecureCookies = isOnVercel ? true : isProduction;

function normalizeOrigin(origin) {
  return String(origin || '').trim().replace(/\/+$/, '');
}

const adminLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
});

app.use(securityHeaders);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin) return callback(null, true); // no Origin: non-browser/same-origin
      const normalized = normalizeOrigin(origin);
      if (allowedOrigins.includes(normalized)) return callback(null, true);
      if (isProduction) return callback(null, false); // no ACAO; rejected below (fail closed)
      // Non-production: preserve existing behavior exactly.
      if (allowedOrigins.length === 0) return callback(null, true); // permissive dev default
      return callback(new Error('Not allowed by CORS'));
    },
    credentials: true,
  })
);

// Fail closed in production: reject disallowed cross-origin requests (including
// state-changing ones) instead of processing them. Explicitly trusted origins
// and legitimate same-origin requests are preserved. Non-production behavior
// is unchanged above. Requires an explicit ALLOWED_ORIGINS in production.
app.use((req, res, next) => {
  if (!isProduction) return next();
  const origin = req.get('Origin');
  if (!origin) return next(); // no Origin header: non-browser/same-origin navigation
  const normalized = normalizeOrigin(origin);
  if (allowedOrigins.includes(normalized)) return next(); // explicitly trusted
  try {
    // Same-origin preservation: compare host (scheme-agnostic) to the request host.
    if (new URL(normalized).host === req.get('host')) return next();
  } catch { /* invalid origin URL */ }
  return res.status(403).json({ ok: false, error: 'Origin not allowed.' });
});
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/health', (req, res) => res.json({ ok: true, service: 'cleaning-company' }));

app.post('/api/admin/login', adminLoginLimiter, (req, res) => {
  const adminConfig = getAdminConfig();
  if (!adminConfig) {
    return res.status(503).json({ ok: false, error: 'Admin login is not configured. Set ADMIN_PASSWORD and ADMIN_SESSION_SECRET.' });
  }

  const submitted = String(req.body?.password || '').trim();
  if (!safeEqual(submitted, adminConfig.password)) {
    return res.status(401).json({ ok: false, error: 'Incorrect password.' });
  }

  res.cookie(ADMIN_SESSION_NAME, createAdminSession(adminConfig.secret, getAdminAuthVersion()), {
    httpOnly: true,
    sameSite: 'lax',
    secure: useSecureCookies,
    maxAge: 1000 * 60 * 60 * 8,
  });

  return res.json({ ok: true, message: 'Admin access granted.' });
});

app.post('/api/admin/logout', (req, res) => {
  res.clearCookie(ADMIN_SESSION_NAME, { httpOnly: true, sameSite: 'lax', secure: useSecureCookies });
  return res.json({ ok: true, message: 'Logged out.' });
});

app.use('/api/contact', contactRoutes);
app.use('/api/crm', crmRoutes);
app.use('/api/portal', portalRoutes);

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/about', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'about.html'));
});

app.get('/contact', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'contact.html'));
});

app.get('/services', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'services.html'));
});

app.get('/commercial', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'commercial.html'));
});

app.get('/areas', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'areas.html'));
});

app.get('/privacy', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'privacy.html'));
});

app.get('/employee', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'employee.html'));
});

app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api/')) {
    return next();
  }
  return res.status(404).sendFile(path.join(__dirname, 'public', '404.html'));
});

// 404 fallback for API routes and non-GET requests
app.use((req, res) => res.status(404).json({ ok: false, error: 'Not found' }));

// Error handler (catches CORS rejection and unexpected errors)
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ ok: false, error: err.message || 'Server error' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Pure Cleaning backend listening on http://localhost:${PORT}`);
  });
}

module.exports = app;