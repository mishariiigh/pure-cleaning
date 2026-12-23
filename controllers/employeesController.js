const crmStore = require('../models/crmStore');
const { hashPassword, verifyPassword, newInviteToken, hashToken } = require('../utils/password');
const { resolveAppBaseUrl } = require('../utils/appUrl');
const {
  EMPLOYEE_SESSION_NAME,
  SESSION_TTL_MS,
  getEmployeeSessionSecret,
  createEmployeeSession,
  parseEmployeeSession,
} = require('../utils/employeeSession');
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DAY_VALUES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // one-time invite links expire in 7 days

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 200;

// Shared 8–200 password rule. With allowEmpty=true an absent/empty string
// password means "invite only" (no password set); any other non-string value
// is rejected. With allowEmpty=false a password is required. Returns an
// errors-style object or null.
function passwordLengthError(password, { allowEmpty }) {
  if (typeof password !== 'string') {
    if (allowEmpty && (password === undefined || password === '')) return null;
    return { password: 'Password is required.' };
  }
  if (password.length === 0) {
    return allowEmpty ? null : { password: 'Password must be at least 8 characters.' };
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    return { password: 'Password must be at least 8 characters.' };
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    return { password: 'Password must be between 8 and 200 characters.' };
  }
  return null;
}

function codedError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function sendError(res, err, fallbackMessage) {
  if (err && err.statusCode) {
    return res.status(err.statusCode).json({ ok: false, error: err.message });
  }
  console.error('[employees]', err);
  return res.status(500).json({ ok: false, error: fallbackMessage || 'Something went wrong. Please try again shortly.' });
}

function cookieValue(req, name) {
  const match = String(req.headers.cookie || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

// ---------------------------------------------------------------------------
// requireEmployee middleware — server-side authz; frontend checks are cosmetic.
// Employees authenticate with their own cookie and can never access admin
// routes, and admin cookies can never access employee routes.
// ---------------------------------------------------------------------------
function requireEmployee(req, res, next) {
  const secret = getEmployeeSessionSecret();
  if (!secret) {
    return res.status(503).json({ ok: false, error: 'Employee portal is not configured. Set EMPLOYEE_SESSION_SECRET.' });
  }

  const session = parseEmployeeSession(req.headers.cookie, secret);
  if (!session) {
    return res.status(401).json({ ok: false, error: 'Unauthorized.' });
  }

  crmStore.getById('employees', session.employeeId)
    .then((employee) => {
      if (!employee) {
        return res.status(401).json({ ok: false, error: 'Unauthorized.' });
      }
      // Deactivated accounts are blocked before version comparison so existing
      // behaviour (403 for deactivation) is preserved.
      if (employee.status !== 'active') {
        return res.status(403).json({ ok: false, error: 'This employee account is deactivated.' });
      }
      // The session's authVersion must match the employee's current persisted
      // authVersion. Missing or mismatched versions are rejected: revoking the
      // account (password change, deactivation, explicit revocation) invalidates
      // every previously issued session for that account.
      const employeeAuthVersion = Number.isInteger(employee.authVersion) && employee.authVersion >= 0
        ? employee.authVersion
        : 1;
      if (session.authVersion === undefined || Number(session.authVersion) !== employeeAuthVersion) {
        return res.status(401).json({ ok: false, error: 'Session revoked. Please sign in again.' });
      }
      req.employee = employee;
      return next();
    })
    .catch((err) => {
      // Storage outage: fail closed, never authenticate on token alone.
      return res.status(503).json({ ok: false, error: 'Unable to verify employee session.' });
    });
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------
function validateEmployee(body, { partial = false } = {}) {
  const errors = {};
  const data = {};

  const str = (key, max, required) => {
    const raw = body?.[key];
    if (raw === undefined || raw === null) {
      if (required) {
        errors[key] = `${key} is required.`;
      } else if (!partial) {
        data[key] = '';
      }
      return;
    }
    if (typeof raw !== 'string') {
      errors[key] = `${key} must be text.`;
      return;
    }
    const value = raw.trim();
    if (partial && !value) {
      return;
    }
    if (required && !value) {
      errors[key] = `${key} is required.`;
      return;
    }
    if (value.length > max) {
      errors[key] = `${key} is too long.`;
      return;
    }
    data[key] = value;
  };

  str('firstName', 80, !partial);
  str('lastName', 80, false);
  str('email', 254, !partial);
  str('phone', 40, false);

  if (data.email && !EMAIL_RE.test(data.email)) {
    errors.email = 'A valid email is required.';
  }

  if (body?.availableDays !== undefined) {
    const raw = body.availableDays;
    if (!Array.isArray(raw) || raw.some((day) => !DAY_VALUES.includes(day))) {
      errors.availableDays = 'availableDays must be a list of weekdays (mon..sun).';
    } else {
      data.availableDays = [...new Set(raw)];
    }
  } else if (!partial) {
    data.availableDays = [];
  }

  if (body?.status !== undefined) {
    if (!['active', 'inactive'].includes(body.status)) {
      errors.status = 'Invalid status.';
    } else {
      data.status = body.status;
    }
  }

  return { errors, data };
}

function employeeView(record) {
  // Central sanitizer: passwordHash / invite secrets can never leak through API responses.
  return crmStore.sanitizeEmployee(crmStore.normalizeRecord('employees', record));
}

// ---------------------------------------------------------------------------
// Admin endpoints (requireAdmin — mounted under /api/crm/employees)
// ---------------------------------------------------------------------------
async function listEmployees(req, res) {
  try {
    const employees = await crmStore.readAll('employees');
    const search = String(req.query.search || '').toLowerCase();
    const status = String(req.query.status || '');
    const filtered = employees
      .map(employeeView)
      .filter((employee) => !status || employee.status === status)
      .filter((employee) => !search || [employee.firstName, employee.lastName, employee.email, employee.phone]
        .some((field) => String(field || '').toLowerCase().includes(search)));
    return res.json({ ok: true, employees: filtered, count: filtered.length });
  } catch (err) {
    return sendError(res, err, 'Unable to load employees.');
  }
}

async function getEmployee(req, res) {
  try {
    const employee = await crmStore.getById('employees', req.params.id);
    if (!employee) return res.status(404).json({ ok: false, error: 'Employee not found.' });
    return res.json({ ok: true, employee: employeeView(employee) });
  } catch (err) {
    return sendError(res, err, 'Unable to load employee.');
  }
}

async function createEmployee(req, res) {
  try {
    const { errors, data } = validateEmployee(req.body || {});
    if (Object.keys(errors).length) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors });
    }

    const suppliedPassword = req.body?.password;
    const passwordError = passwordLengthError(suppliedPassword, { allowEmpty: true });
    if (passwordError) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: passwordError });
    }

    const emailLower = String(data.email).toLowerCase();
    const now = new Date().toISOString();
    const record = {
      id: crmStore.newId(),
      createdAt: now,
      ...data,
      emailLower,
      status: data.status || 'active',
      authVersion: 1,
      passwordHash: null,
      inviteTokenHash: null,
      invitedAt: null,
      availableDays: data.availableDays || [],
      rating: null,
      ratingEvents: [],
      completedJobsCount: 0,
      rejectedAssignmentsCount: 0,
      acceptedAssignmentsCount: 0,
      updatedAt: now,
    };

    if (typeof suppliedPassword === 'string' && suppliedPassword.length > 0) {
      // Password length is already guaranteed to be 8–200 by passwordLengthError.
      record.passwordHash = hashPassword(suppliedPassword);
    }

    const created = await crmStore.create('employees', record, {
      uniqueField: 'emailLower',
      uniqueValue: emailLower,
    });
    if (!created.created) {
      return res.status(409).json({ ok: false, error: 'An employee with this email already exists.' });
    }

    return res.status(201).json({ ok: true, employee: employeeView(created.record) });
  } catch (err) {
    return sendError(res, err, 'Unable to create employee.');
  }
}

async function updateEmployee(req, res) {
  try {
    const { errors, data } = validateEmployee(req.body || {}, { partial: true });
    if (Object.keys(errors).length) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors });
    }

    const updateOptions = {};
    if (data.email) {
      updateOptions.unique = { field: 'emailLower', value: data.email.toLowerCase() };
    }

    const updated = await crmStore.update('employees', req.params.id, (current) => {
      const next = { ...current, ...data };
      if (data.email && String(data.email).toLowerCase() !== String(current.email || '').toLowerCase()) {
        next.emailLower = data.email.toLowerCase();
      }
      next.updatedAt = new Date().toISOString();
      return next;
    }, updateOptions);

    if (!updated) return res.status(404).json({ ok: false, error: 'Employee not found.' });

    return res.json({ ok: true, employee: employeeView(updated) });
  } catch (err) {
    return sendError(res, err, 'Unable to update employee.');
  }
}

async function updateEmployeeStatus(req, res) {
  const status = String(req.body?.status || '');
  if (!['active', 'inactive'].includes(status)) {
    return res.status(400).json({ ok: false, error: 'Invalid status.' });
  }
  try {
    const updated = await crmStore.update('employees', req.params.id, (current) => ({
      ...current,
      status,
      authVersion: crmStore.bumpAuthVersion(current.authVersion),
      updatedAt: new Date().toISOString(),
    }));
    if (!updated) return res.status(404).json({ ok: false, error: 'Employee not found.' });
    return res.json({ ok: true, employee: employeeView(updated) });
  } catch (err) {
    return sendError(res, err, 'Unable to update employee status.');
  }
}

// One-time, expiring invitation. The raw token is shown to the admin exactly
// once and only its SHA-256 hash is persisted. Generating an invitation never
// touches the stored password hash, so an existing password is never silently
// overwritten by ordinary invitation generation.
async function inviteEmployee(req, res) {
  try {
    // Resolve and validate the canonical application URL BEFORE creating or
    // persisting the invitation, so a fail-closed URL configuration can never
    // leave behind a newly created, unusable invitation. No raw token is
    // returned when URL resolution fails.
    const appBaseUrl = resolveAppBaseUrl();
    if (!appBaseUrl) {
      return res.status(503).json({
        ok: false,
        error: 'Invitation links are not configured. Set APP_URL to the deployed site URL.',
      });
    }
    const token = newInviteToken();
    const now = Date.now();
    const invitedAt = new Date().toISOString();
    const inviteExpiresAt = now + INVITE_TTL_MS;
    const updated = await crmStore.update('employees', req.params.id, (current) => {
      if (current.passwordHash) {
        throw codedError(409, 'This employee already has a password. Use the explicit password-reset operation instead.');
      }
      return {
        ...current,
        inviteTokenHash: hashToken(token),
        invitePurpose: 'onboarding',
        invitedAt,
        inviteExpiresAt,
        updatedAt: invitedAt,
      };
    });
    if (!updated) return res.status(404).json({ ok: false, error: 'Employee not found.' });
    return res.json({
      ok: true,
      // Raw token returned once — never stored, never included in later responses.
      inviteToken: token,
      inviteExpiresAt,
      inviteUrl: `${appBaseUrl}/employee?invite=${encodeURIComponent(token)}`,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to create invitation.');
  }
}

// Explicit password-reset invitation. An admin action for employees who already
// have a password and need to reset it. Invalidates any previous invitation.
async function resetEmployeePassword(req, res) {
  try {
    // Same fail-closed-before-persist rule as inviteEmployee.
    const appBaseUrl = resolveAppBaseUrl();
    if (!appBaseUrl) {
      return res.status(503).json({
        ok: false,
        error: 'Invitation links are not configured. Set APP_URL to the deployed site URL.',
      });
    }
    const token = newInviteToken();
    const now = Date.now();
    const invitedAt = new Date().toISOString();
    const inviteExpiresAt = now + INVITE_TTL_MS;
    const updated = await crmStore.update('employees', req.params.id, (current) => {
      if (!current.passwordHash) {
        throw codedError(409, 'This employee has no password to reset. Use an ordinary invitation instead.');
      }
      return {
        ...current,
        inviteTokenHash: hashToken(token),
        invitePurpose: 'password_reset',
        invitedAt,
        inviteExpiresAt,
        authVersion: crmStore.bumpAuthVersion(current.authVersion),
        updatedAt: invitedAt,
      };
    });
    if (!updated) return res.status(404).json({ ok: false, error: 'Employee not found.' });
    return res.json({
      ok: true,
      inviteToken: token,
      inviteExpiresAt,
      inviteUrl: `${appBaseUrl}/employee?invite=${encodeURIComponent(token)}`,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to create password-reset invitation.');
  }
}

// Redeem a one-time invitation token and set the employee's password.
// Atomic: token verification, expiry check, password assignment, and token
// consumption happen in a single storage operation.
async function redeemInvite(req, res) {
  const secret = getEmployeeSessionSecret();
  if (!secret) {
    return res.status(503).json({ ok: false, error: 'Employee portal is not configured. Set EMPLOYEE_SESSION_SECRET.' });
  }

  const inviteToken = String(req.body?.inviteToken || '');
  const password = req.body?.password;

  if (!inviteToken || !/^[A-Za-z0-9_-]+$/.test(inviteToken)) {
    return res.status(400).json({ ok: false, error: 'Invalid invitation token.' });
  }

  const passwordError = passwordLengthError(password, { allowEmpty: false });
  if (passwordError) {
    return res.status(400).json({ ok: false, error: passwordError.password });
  }

  try {
    const tokenHash = hashToken(inviteToken);
    const passwordHash = hashPassword(password);
    const result = await crmStore.redeemInvite(tokenHash, passwordHash);

    if (!result.ok) {
      if (result.reason === 'expired') {
        return res.status(400).json({ ok: false, error: 'Invitation has expired.' });
      }
      if (result.reason === 'not_active') {
        return res.status(403).json({ ok: false, error: 'This employee account is deactivated.' });
      }
      if (result.reason === 'has_password') {
        return res.status(409).json({ ok: false, error: 'This employee already has a password. Use the explicit password-reset operation instead.' });
      }
      if (result.reason === 'no_password') {
        return res.status(409).json({ ok: false, error: 'This employee has no password to reset. Use an ordinary invitation instead.' });
      }
      return res.status(400).json({ ok: false, error: 'Invalid invitation token.' });
    }

    return res.json({
      ok: true,
      message: 'Password created successfully. You can now sign in.',
      employee: employeeView(result.record),
    });
  } catch (err) {
    return sendError(res, err, 'Unable to redeem invitation.');
  }
}

// ---------------------------------------------------------------------------
// Employee portal endpoints (requireEmployee except login)
// ---------------------------------------------------------------------------
async function employeeLogin(req, res) {
  const secret = getEmployeeSessionSecret();
  if (!secret) {
    return res.status(503).json({ ok: false, error: 'Employee portal is not configured. Set EMPLOYEE_SESSION_SECRET.' });
  }

  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');

  try {
    const all = await crmStore.readAll('employees');
    const employee = all.find((record) => record && String(record.email || '').toLowerCase() === email);
    // Same generic error for unknown email and wrong password (no user enumeration).
    const ok = employee
      && employee.status === 'active'
      && employee.passwordHash
      && verifyPassword(password, employee.passwordHash);
    if (!ok) {
      return res.status(401).json({ ok: false, error: 'Incorrect email or password.' });
    }

    const sessionAuthVersion = Number.isInteger(employee.authVersion) && employee.authVersion >= 0
      ? employee.authVersion
      : 1;
    res.cookie(EMPLOYEE_SESSION_NAME, createEmployeeSession(employee.id, secret, sessionAuthVersion), {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: SESSION_TTL_MS,
    });
    return res.json({ ok: true, employee: employeeView(employee) });
  } catch (err) {
    return sendError(res, err, 'Unable to sign in.');
  }
}

async function employeeLogout(req, res) {
  const secret = getEmployeeSessionSecret();
  const session = secret ? parseEmployeeSession(req.headers.cookie, secret) : null;
  let revoked = false;
  if (session && session.employeeId) {
    // Account-wide revocation: logging out on one device invalidates every
    // session for this account (the app tracks no per-device sessions).
    try {
      const employee = await crmStore.getById('employees', session.employeeId);
      if (employee) {
        await crmStore.update('employees', session.employeeId, (current) => ({
          ...current,
          authVersion: crmStore.bumpAuthVersion(current.authVersion),
          updatedAt: new Date().toISOString(),
        }));
        revoked = true;
      }
    } catch { /* revocation failed; cookie is still cleared below */ }
  }
  res.clearCookie(EMPLOYEE_SESSION_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
  });
  if (!revoked) {
    return res.status(503).json({ ok: false, error: 'Unable to revoke sessions.' });
  }
  return res.json({ ok: true, message: 'Logged out.' });
}

// Explicit administrator-triggered revocation: bumps the employee's
// authVersion so every previously issued session for that account is rejected.
// Mounted under /api/crm/employees/:id/revoke-sessions with requireAdmin.
async function revokeEmployeeSessions(req, res) {
  try {
    const updated = await crmStore.update('employees', req.params.id, (current) => ({
      ...current,
      authVersion: crmStore.bumpAuthVersion(current.authVersion),
      updatedAt: new Date().toISOString(),
    }));
    if (!updated) return res.status(404).json({ ok: false, error: 'Employee not found.' });
    return res.json({ ok: true, message: 'All sessions revoked.' });
  } catch (err) {
    return sendError(res, err, 'Unable to revoke sessions.');
  }
}

async function employeeMe(req, res) {
  return res.json({
    ok: true,
    employee: {
      id: req.employee.id,
      firstName: req.employee.firstName,
      lastName: req.employee.lastName,
      email: req.employee.email,
      phone: req.employee.phone || '',
      availableDays: req.employee.availableDays || [],
      status: req.employee.status,
    },
  });
}

// ---------------------------------------------------------------------------
// Employee portal assignment endpoints — employee sees only their own records.
// ---------------------------------------------------------------------------

async function listMyAssignments(req, res) {
  try {
    const employeeId = req.employee.id;
    const assignments = await crmStore.listAssignments({ employeeId });
    const jobs = await crmStore.readAll('jobs');
    const jobById = new Map();
    for (const job of jobs) {
      jobById.set(job.id, job);
    }

    const result = assignments.map((a) => {
      const job = jobById.get(a.jobId);
      const view = {
        id: a.id,
        jobId: a.jobId,
        employeeId: a.employeeId,
        status: a.status,
        assignedAt: a.assignedAt || '',
        respondedAt: a.respondedAt || '',
        responseNote: a.responseNote || '',
        completedAt: a.completedAt || '',
        actualDurationMinutes: a.actualDurationMinutes,
        completionNote: a.completionNote || '',
        job: null,
      };
      if (job) {
        view.job = {
          id: job.id,
          service: job.service || '',
          serviceAddress: job.serviceAddress || '',
          scheduledDate: job.scheduledDate || '',
          startTime: job.startTime || '',
          estimatedDurationMinutes: job.estimatedDurationMinutes == null ? null : job.estimatedDurationMinutes,
          instructions: job.instructions || '',
        };
      }
      return view;
    });

    return res.json({ ok: true, assignments: result, count: result.length });
  } catch (err) {
    return sendError(res, err, 'Unable to load assignments.');
  }
}

async function acceptMyAssignment(req, res) {
  const assignmentId = req.params.id;
  const employeeId = req.employee.id;

  const assignment = await crmStore.getAssignment(assignmentId);
  if (!assignment) {
    return res.status(404).json({ ok: false, error: 'Assignment not found.' });
  }
  if (String(assignment.employeeId) !== String(employeeId)) {
    return res.status(404).json({ ok: false, error: 'Assignment not found.' });
  }
  if (assignment.status !== 'pending') {
    return res.status(409).json({ ok: false, error: 'Only pending assignments can be accepted.' });
  }

  const result = await crmStore.acceptAssignment(assignmentId, new Date().toISOString(), '');
  if (!result.ok) {
    if (result.reason === 'not_found') {
      return res.status(404).json({ ok: false, error: 'Assignment not found.' });
    }
    if (result.reason === 'invalid_status') {
      return res.status(409).json({ ok: false, error: 'Only pending assignments can be accepted.' });
    }
    return res.status(500).json({ ok: false, error: 'Unable to accept assignment.' });
  }

  return res.json({ ok: true, assignment: result.record });
}

async function rejectMyAssignment(req, res) {
  const assignmentId = req.params.id;
  const employeeId = req.employee.id;

  const assignment = await crmStore.getAssignment(assignmentId);
  if (!assignment) {
    return res.status(404).json({ ok: false, error: 'Assignment not found.' });
  }
  if (String(assignment.employeeId) !== String(employeeId)) {
    return res.status(404).json({ ok: false, error: 'Assignment not found.' });
  }
  if (assignment.status !== 'pending') {
    return res.status(409).json({ ok: false, error: 'Only pending assignments can be rejected.' });
  }

  const body = req.body || {};
  let responseNote = '';
  if (body.responseNote !== undefined) {
    if (typeof body.responseNote !== 'string') {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { responseNote: 'responseNote must be text.' } });
    }
    responseNote = body.responseNote.trim();
    if (responseNote.length > 500) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { responseNote: 'Response note is too long (max 500 characters).' } });
    }
  }

  const result = await crmStore.rejectAssignment(assignmentId, new Date().toISOString(), responseNote);
  if (!result.ok) {
    if (result.reason === 'not_found') {
      return res.status(404).json({ ok: false, error: 'Assignment not found.' });
    }
    if (result.reason === 'invalid_status') {
      return res.status(409).json({ ok: false, error: 'Only pending assignments can be rejected.' });
    }
    return res.status(500).json({ ok: false, error: 'Unable to reject assignment.' });
  }

  return res.json({ ok: true, assignment: result.record });
}

// ---------------------------------------------------------------------------
// Employee completion endpoint — employees complete only their own accepted
// assignments; overall job completion is evaluated atomically by storage.
// ---------------------------------------------------------------------------

async function completeMyAssignment(req, res) {
  const assignmentId = req.params.id;
  const employeeId = req.employee.id;

  const assignment = await crmStore.getAssignment(assignmentId);
  if (!assignment) {
    return res.status(404).json({ ok: false, error: 'Assignment not found.' });
  }
  if (String(assignment.employeeId) !== String(employeeId)) {
    return res.status(404).json({ ok: false, error: 'Assignment not found.' });
  }
  if (assignment.status !== 'accepted') {
    return res.status(409).json({ ok: false, error: 'Only accepted assignments can be completed.' });
  }

  const body = req.body || {};
  const actualDurationMinutes = Number(body.actualDurationMinutes);
  if (!Number.isInteger(actualDurationMinutes) || actualDurationMinutes < 1 || actualDurationMinutes > 1440) {
    return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { actualDurationMinutes: 'actualDurationMinutes must be a whole number between 1 and 1440.' } });
  }

  let completionNote = '';
  if (body.completionNote !== undefined) {
    if (typeof body.completionNote !== 'string') {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { completionNote: 'completionNote must be text.' } });
    }
    completionNote = body.completionNote.trim();
    if (completionNote.length > 2000) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { completionNote: 'Completion note is too long (max 2000 characters).' } });
    }
  }

  const result = await crmStore.completeAssignment(assignmentId, new Date().toISOString(), actualDurationMinutes, completionNote);
  if (!result.ok) {
    if (result.reason === 'not_found') {
      return res.status(404).json({ ok: false, error: 'Assignment not found.' });
    }
    if (result.reason === 'invalid_status') {
      return res.status(409).json({ ok: false, error: 'Only accepted assignments can be completed.' });
    }
    return res.status(500).json({ ok: false, error: 'Unable to complete assignment.' });
  }

  return res.json({ ok: true, assignment: result.record });
}

module.exports = {
  requireEmployee,
  listEmployees,
  getEmployee,
  createEmployee,
  updateEmployee,
  updateEmployeeStatus,
  inviteEmployee,
  resetEmployeePassword,
  redeemInvite,
  employeeLogin,
  employeeLogout,
  employeeMe,
  listMyAssignments,
  acceptMyAssignment,
  rejectMyAssignment,
  completeMyAssignment,
  revokeEmployeeSessions,
};
