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
  // Allow unrestricted auth attempts in test environments so tests can
  // exercise redemption and login flows without hitting the production cap.
  skip: () => process.env.NODE_ENV === 'test',
});

// --- Admin-managed employee records (guarding happens in routes/crm.js mount) ---
// These handlers are exported for admin routes; the requireAdmin middleware is
// applied where they are mounted so admin auth stays with the CRM router.

// --- Employee portal auth (public, rate limited) ---
router.post('/auth/login', employeeLoginLimiter, employees.employeeLogin);
router.post('/auth/logout', employees.employeeLogout);
router.post('/auth/redeem-invite', employeeLoginLimiter, employees.redeemInvite);
router.get('/me', employees.requireEmployee, employees.employeeMe);

// --- Employee portal assignments (requireEmployee) ---
router.get('/assignments', employees.requireEmployee, employees.listMyAssignments);
router.post('/assignments/:id/accept', employees.requireEmployee, employees.acceptMyAssignment);
router.post('/assignments/:id/reject', employees.requireEmployee, employees.rejectMyAssignment);
router.post('/assignments/:id/complete', employees.requireEmployee, employees.completeMyAssignment);

module.exports = router;
module.exports.requireAdmin = requireAdmin;
