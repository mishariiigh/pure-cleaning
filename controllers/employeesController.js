const crmStore = require('../models/crmStore');
const { hashPassword, verifyPassword, newInviteToken, hashToken } = require('../utils/password');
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
      if (employee.status !== 'active') {
        return res.status(403).json({ ok: false, error: 'This employee account is deactivated.' });
      }
      req.employee = employee;
      return next();
    })
    .catch((err) => sendError(res, err, 'Unable to verify employee session.'));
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

    const emailLower = String(data.email).toLowerCase();
    const now = new Date().toISOString();
    const record = {
      id: crmStore.newId(),
      createdAt: now,
      ...data,
      emailLower,
      status: data.status || 'active',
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

    if (typeof req.body?.password === 'string' && req.body.password.length >= 8) {
      record.passwordHash = hashPassword(req.body.password);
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
      updatedAt: new Date().toISOString(),
    }));
    if (!updated) return res.status(404).json({ ok: false, error: 'Employee not found.' });
    return res.json({ ok: true, employee: employeeView(updated) });
  } catch (err) {
    return sendError(res, err, 'Unable to update employee status.');
  }
}

// One-time, expiring invitation. The raw token is shown to the admin exactly
// once and only its SHA-256 hash is persisted.
async function inviteEmployee(req, res) {
  try {
    const token = newInviteToken();
    const invitedAt = new Date().toISOString();
    const inviteExpiresAt = new Date(Date.now() + INVITE_TTL_MS).toISOString();
    const updated = await crmStore.update('employees', req.params.id, (current) => ({
      ...current,
      inviteTokenHash: hashToken(token),
      invitedAt,
      inviteExpiresAt,
      updatedAt: invitedAt,
    }));
    if (!updated) return res.status(404).json({ ok: false, error: 'Employee not found.' });
    return res.json({
      ok: true,
      // Raw token returned once — never stored, never included in later responses.
      inviteToken: token,
      inviteExpiresAt,
      inviteUrl: `${req.appBaseUrl || ''}/employee?invite=${encodeURIComponent(token)}`,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to create invitation.');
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

    res.cookie(EMPLOYEE_SESSION_NAME, createEmployeeSession(employee.id, secret), {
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
  res.clearCookie(EMPLOYEE_SESSION_NAME, {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
  });
  return res.json({ ok: true, message: 'Logged out.' });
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

module.exports = {
  requireEmployee,
  listEmployees,
  getEmployee,
  createEmployee,
  updateEmployee,
  updateEmployeeStatus,
  inviteEmployee,
  employeeLogin,
  employeeLogout,
  employeeMe,
};
