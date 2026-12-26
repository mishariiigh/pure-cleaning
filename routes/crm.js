const express = require('express');
const { getAdminConfig, isValidAdminSession } = require('../utils/adminSession');
const crm = require('../controllers/crmController');
const erasure = require('../controllers/erasureController');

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

router.get('/overview', requireAdmin, crm.getOverview);
router.get('/calendar', requireAdmin, crm.getCalendar);

router.get('/customers', requireAdmin, crm.listCustomers);
router.post('/customers', requireAdmin, crm.createCustomer);
router.get('/customers/:id', requireAdmin, crm.getCustomer);
router.patch('/customers/:id', requireAdmin, crm.updateCustomer);

router.post('/leads/from-submission/:submissionId', requireAdmin, crm.convertSubmissionToLead);
router.get('/leads', requireAdmin, crm.listLeads);
router.post('/leads', requireAdmin, crm.createLead);
router.get('/leads/:id', requireAdmin, crm.getLead);
router.patch('/leads/:id', requireAdmin, crm.updateLead);
router.post('/leads/:id/status', requireAdmin, crm.updateLeadStatus);
router.post('/leads/:id/convert-to-quote', requireAdmin, crm.convertLeadToQuote);

router.get('/quotes', requireAdmin, crm.listQuotes);
router.post('/quotes', requireAdmin, crm.createQuote);
router.get('/quotes/:id', requireAdmin, crm.getQuote);
router.patch('/quotes/:id', requireAdmin, crm.updateQuote);
router.post('/quotes/:id/status', requireAdmin, crm.updateQuoteStatus);
router.post('/quotes/:id/convert-to-job', requireAdmin, crm.convertQuoteToJob);

router.get('/jobs', requireAdmin, crm.listJobs);
router.post('/jobs', requireAdmin, crm.createJob);
router.get('/jobs/:id', requireAdmin, crm.getJob);
router.patch('/jobs/:id', requireAdmin, crm.updateJob);
router.post('/jobs/:id/status', requireAdmin, crm.updateJobStatus);
router.post('/jobs/:id/reschedule', requireAdmin, crm.rescheduleJob);

router.get('/payments', requireAdmin, crm.listPayments);
router.post('/payments', requireAdmin, crm.createPayment);
router.get('/payments/:id', requireAdmin, crm.getPayment);
router.patch('/payments/:id', requireAdmin, crm.updatePayment);

// --- Phase A: employee management (admin only) ---
const employeesController = require('../controllers/employeesController');

router.get('/employees', requireAdmin, employeesController.listEmployees);
router.post('/employees', requireAdmin, employeesController.createEmployee);
router.get('/employees/:id', requireAdmin, employeesController.getEmployee);
router.patch('/employees/:id', requireAdmin, employeesController.updateEmployee);
router.post('/employees/:id/status', requireAdmin, employeesController.updateEmployeeStatus);
router.post('/employees/:id/invite', requireAdmin, employeesController.inviteEmployee);
router.post('/employees/:id/password-reset', requireAdmin, employeesController.resetEmployeePassword);
router.post('/employees/:id/revoke-sessions', requireAdmin, employeesController.revokeEmployeeSessions);

// --- Phase B: commercial contracts (admin only) ---
router.get('/contracts', requireAdmin, crm.listContracts);
router.post('/contracts', requireAdmin, crm.createContract);
router.get('/contracts/:id', requireAdmin, crm.getContract);
router.patch('/contracts/:id', requireAdmin, crm.updateContract);
router.post('/contracts/:id/status', requireAdmin, crm.updateContractStatus);
router.post('/contracts/:id/generate-jobs', requireAdmin, crm.generateJobs);
router.get('/contracts/:id/jobs', requireAdmin, crm.getContract);

// --- Phase C2 Step 3: employee assignments (admin only) ---
router.post('/jobs/:id/assign', requireAdmin, crm.assignEmployees);
router.get('/jobs/:id/assignments', requireAdmin, crm.listJobAssignments);
router.post('/assignments/:id/cancel', requireAdmin, crm.cancelAssignment);

// --- Permanent deletion (admin only; separate from hiding or marking lost) ---
for (const type of ['customers', 'leads']) {
  router.get(`/${type}/:id/delete-preview`, requireAdmin, erasure.previewDelete(type));
  router.post(`/${type}/:id/permanent-delete`, requireAdmin, erasure.permanentlyDelete(type));
}
router.get('/deletions', requireAdmin, erasure.listDeletions);

module.exports = router;
