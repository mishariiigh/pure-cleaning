const express = require('express');
const rateLimit = require('express-rate-limit');
const { getAdminConfig, isValidAdminSession } = require('../utils/adminSession');
const employees = require('../controllers/employeesController');

const router = express.Router();

function requireAdmin(req, res, next) {
  const adminConfig = getAdminConfig();
  if (!adminConfig) {
    return res.status(503).json({ ok: false, error: 'Admin login is not configured.' });
  }
  if (isValidAdminSession(req.headers.cookie, adminConfig.secret)) {
    return next();
  }
  return res.status(401).json({ ok: false, error: 'Unauthorized.' });
}

const employeeLoginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
});

// --- Admin-managed employee records (guarding happens in routes/crm.js mount) ---
// These handlers are exported for admin routes; the requireAdmin middleware is
// applied where they are mounted so admin auth stays with the CRM router.

// --- Employee portal auth (public, rate limited) ---
router.post('/auth/login', employeeLoginLimiter, employees.employeeLogin);
router.post('/auth/logout', employees.employeeLogout);
router.get('/me', employees.requireEmployee, employees.employeeMe);

module.exports = router;
module.exports.requireAdmin = requireAdmin;
