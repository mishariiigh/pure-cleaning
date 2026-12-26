const crmStore = require('../models/crmStore');
const submissionStore = require('../models/submissionStore');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CUSTOMER_TYPES = ['residential', 'commercial'];
const LEAD_SOURCES = ['website', 'phone', 'sms', 'email', 'referral', 'returning_customer', 'walk_in', 'other'];
const LEAD_STATUSES = crmStore.COLLECTIONS.leads.statuses;
const QUOTE_STATUSES = crmStore.COLLECTIONS.quotes.statuses;
const JOB_STATUSES = crmStore.COLLECTIONS.jobs.statuses;
const PROPERTY_TYPES = ['Residential', 'Commercial', 'Other'];
const PAYMENT_METHODS = ['Cash', 'Card', 'Bank transfer', 'Cheque', 'Other'];
const PAYMENT_KINDS = ['payment', 'refund'];

const GENERATION_LOCK_TTL_MS = 30000;

const LEAD_TRANSITIONS = {
  new: ['contacted', 'qualified', 'lost'],
  contacted: ['qualified', 'lost', 'new'],
  qualified: ['lost', 'contacted'],
  converted: [],
  lost: ['new', 'contacted', 'qualified'],
};

const QUOTE_TRANSITIONS = {
  draft: ['sent', 'accepted', 'declined', 'expired', 'cancelled'],
  sent: ['accepted', 'declined', 'expired', 'cancelled'],
  accepted: ['cancelled'],
  declined: [],
  expired: [],
  cancelled: [],
};

const JOB_TRANSITIONS = {
  unscheduled: ['scheduled', 'cancelled'],
  scheduled: ['confirmed', 'in_progress', 'unscheduled', 'cancelled', 'no_show'],
  confirmed: ['in_progress', 'scheduled', 'cancelled', 'no_show'],
  in_progress: ['completed', 'cancelled'],
  completed: [],
  cancelled: ['unscheduled'],
  no_show: ['unscheduled', 'cancelled', 'scheduled'],
};

function codedError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

const STORAGE_ERROR_CODES = new Set(['STORAGE_CONFIG', 'STORAGE_PARSE', 'STORAGE_UPSTREAM']);

function isStorageError(err) {
  return Boolean(err && STORAGE_ERROR_CODES.has(err.code));
}

function sendError(res, err, fallbackMessage) {
  if (isStorageError(err)) {
    return res.status(503).json({ ok: false, error: err.message });
  }
  if (err && err.statusCode) {
    const body = { ok: false, error: err.message };
    if (err.errors) body.errors = err.errors;
    return res.status(err.statusCode).json(body);
  }
  console.error('[crm] request failed:', err);
  return res.status(500).json({ ok: false, error: fallbackMessage || 'Something went wrong. Please try again shortly.' });
}

function validationError(errors) {
  const error = codedError(400, 'Validation failed.');
  error.errors = errors;
  return error;
}

function nowISO() {
  return new Date().toISOString();
}

function todayString() {
  return new Date().toISOString().slice(0, 10);
}

function splitName(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { firstName: '', lastName: '' };
  return { firstName: parts[0], lastName: parts.slice(1).join(' ') };
}

function phoneDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

function has(body, key) {
  return Object.prototype.hasOwnProperty.call(body || {}, key);
}

function valString(errors, out, body, key, { max = 500, required = false } = {}) {
  if (!has(body, key) || body[key] === undefined) {
    if (required) errors[key] = `${key} is required.`;
    return;
  }
  const value = body[key];
  if (value === null) {
    if (required) errors[key] = `${key} is required.`;
    else out[key] = '';
    return;
  }
  if (typeof value !== 'string') {
    errors[key] = `${key} must be text.`;
    return;
  }
  const trimmed = value.trim();
  if (required && !trimmed) {
    errors[key] = `${key} is required.`;
    return;
  }
  if (trimmed.length > max) {
    errors[key] = `${key} is too long.`;
    return;
  }
  out[key] = trimmed;
}

function valEnum(errors, out, body, key, allowed, { required = false, defaultValue, transform } = {}) {
  if (!has(body, key) || body[key] === undefined) {
    if (required) errors[key] = `${key} is required.`;
    else if (defaultValue !== undefined) out[key] = defaultValue;
    return;
  }
  const raw = body[key];
  if (raw === null || raw === '') {
    if (required) errors[key] = `${key} is required.`;
    else out[key] = defaultValue !== undefined ? defaultValue : null;
    return;
  }
  if (typeof raw !== 'string') {
    errors[key] = `Invalid ${key}.`;
    return;
  }
  let value = raw.trim();
  if (transform) value = transform(value);
  if (!allowed.includes(value)) {
    errors[key] = `Invalid ${key}.`;
    return;
  }
  out[key] = value;
}

function parseMoneyValue(value) {
  if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
    return null;
  }
  let parsed;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string' && /^\d+(\.\d{1,2})?$/.test(value.trim())) {
    parsed = Number(value.trim());
  } else {
    return undefined;
  }
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return Math.round(parsed * 100) / 100;
}

function valMoney(errors, out, body, key, { required = false, defaultValue } = {}) {
  if (!has(body, key) || body[key] === undefined) {
    if (required) errors[key] = `${key} is required.`;
    else if (defaultValue !== undefined) out[key] = defaultValue;
    return;
  }
  const parsed = parseMoneyValue(body[key]);
  if (parsed === undefined) {
    errors[key] = `${key} must be a valid amount.`;
    return;
  }
  if (required && parsed === null) {
    errors[key] = `${key} is required.`;
    return;
  }
  out[key] = parsed === null ? (defaultValue !== undefined ? defaultValue : null) : parsed;
}

function valInt(errors, out, body, key, { min = 0, max = 100000, required = false, defaultValue } = {}) {
  if (!has(body, key) || body[key] === undefined) {
    if (required) errors[key] = `${key} is required.`;
    else if (defaultValue !== undefined) out[key] = defaultValue;
    return;
  }
  const raw = body[key];
  if (raw === null || raw === '') {
    if (required) errors[key] = `${key} is required.`;
    else out[key] = defaultValue !== undefined ? defaultValue : null;
    return;
  }
  let parsed;
  if (typeof raw === 'number') parsed = raw;
  else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) parsed = Number(raw.trim());
  else parsed = NaN;
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    errors[key] = `${key} must be a whole number between ${min} and ${max}.`;
    return;
  }
  out[key] = parsed;
}

function isValidDateOnly(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function valDate(errors, out, body, key, { required = false } = {}) {
  if (!has(body, key) || body[key] === undefined) {
    if (required) errors[key] = `${key} is required.`;
    return;
  }
  const raw = body[key];
  if (raw === null || raw === '') {
    if (required) errors[key] = `${key} is required.`;
    else out[key] = null;
    return;
  }
  if (typeof raw !== 'string' || raw.trim().length > 40) {
    errors[key] = `${key} must be a valid date.`;
    return;
  }
  const value = raw.trim();
  if (!isValidDateOnly(value) && Number.isNaN(Date.parse(value))) {
    errors[key] = `${key} must be a valid date.`;
    return;
  }
  out[key] = value;
}

function valTime(errors, out, body, key, { required = false } = {}) {
  if (!has(body, key) || body[key] === undefined) {
    if (required) errors[key] = `${key} is required.`;
    return;
  }
  const raw = body[key];
  if (raw === null || raw === '') {
    if (required) errors[key] = `${key} is required.`;
    else out[key] = null;
    return;
  }
  if (typeof raw !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(raw.trim())) {
    errors[key] = `${key} must be a valid time (HH:MM).`;
    return;
  }
  out[key] = raw.trim();
}

function validateEmailPhone(errors, data, { requireContact = false } = {}) {
  if (data.email && !EMAIL_RE.test(data.email)) {
    errors.email = 'A valid email is required.';
  }
  if (data.phone && phoneDigits(data.phone).length < 7) {
    errors.phone = 'Phone number looks incomplete.';
  }
  if (requireContact && !data.phone && !data.email) {
    if (!errors.phone) errors.phone = 'Phone or email is required.';
  }
}

function ensureDefaults(data, defaults) {
  for (const [key, value] of Object.entries(defaults)) {
    if (data[key] === undefined) data[key] = value;
  }
}

function validateCustomer(body, { partial = false } = {}) {
  const errors = {};
  const data = {};
  valString(errors, data, body, 'firstName', { max: 80, required: !partial });
  valString(errors, data, body, 'lastName', { max: 80 });
  valString(errors, data, body, 'phone', { max: 40 });
  valString(errors, data, body, 'email', { max: 254 });
  valString(errors, data, body, 'serviceAddress', { max: 500 });
  valString(errors, data, body, 'billingAddress', { max: 500 });
  valString(errors, data, body, 'notes', { max: 5000 });
  valEnum(errors, data, body, 'type', CUSTOMER_TYPES, {
    required: false,
    defaultValue: partial ? undefined : 'residential',
    transform: (value) => value.toLowerCase(),
  });
  validateEmailPhone(errors, { phone: data.phone || '', email: data.email || '' });
  if (!partial && !data.phone && !data.email && !errors.phone) {
    errors.phone = 'Phone or email is required.';
  }
  if (!partial) {
    ensureDefaults(data, {
      firstName: '',
      lastName: '',
      phone: '',
      email: '',
      serviceAddress: '',
      billingAddress: '',
      notes: '',
    });
  }
  return { errors, data };
}

function normalizeLeadAliases(body) {
  const source = { ...(body || {}) };
  if (!has(source, 'requestedService') && has(source, 'service')) source.requestedService = source.service;
  return source;
}

function validateLead(bodyInput, { partial = false, includeSource = true } = {}) {
  const body = normalizeLeadAliases(bodyInput || {});
  const errors = {};
  const data = {};
  if (includeSource) {
    valEnum(errors, data, body, 'source', LEAD_SOURCES, { required: !partial });
  }
  valString(errors, data, body, 'customerId', { max: 120 });
  if (data.customerId === '') data.customerId = null;
  valString(errors, data, body, 'firstName', { max: 80 });
  valString(errors, data, body, 'lastName', { max: 80 });
  valString(errors, data, body, 'name', { max: 160 });
  valString(errors, data, body, 'phone', { max: 40 });
  valString(errors, data, body, 'email', { max: 254 });
  valString(errors, data, body, 'requestedService', { max: 200 });
  valString(errors, data, body, 'serviceAddress', { max: 500 });
  valMoney(errors, data, body, 'estimatedValue', { defaultValue: partial ? undefined : null });
  valString(errors, data, body, 'notes', { max: 5000 });
  valString(errors, data, body, 'message', { max: 2000 });
  validateEmailPhone(errors, { phone: data.phone || '', email: data.email || '' });

  if (data.name && !partial) {
    const split = splitName(data.name);
    if (!data.firstName) data.firstName = split.firstName;
    if (!data.lastName) data.lastName = split.lastName;
  }
  delete data.name;

  if (!partial) {
    ensureDefaults(data, {
      customerId: null,
      firstName: '',
      lastName: '',
      phone: '',
      email: '',
      requestedService: 'Not specified',
      serviceAddress: '',
      estimatedValue: null,
      notes: '',
      message: '',
    });
    if (data.requestedService === '') data.requestedService = 'Not specified';
    if (!data.customerId && !data.phone && !data.email && !data.firstName && !data.lastName) {
      errors.contactName = 'A contact name or contact detail is required.';
    }
  }
  return { errors, data };
}

function validateQuote(bodyInput, { partial = false, includeCustomer = true, includeOrigin = true } = {}) {
  const body = { ...(bodyInput || {}) };
  if (!has(body, 'description') && has(body, 'workDescription')) body.description = body.workDescription;
  if (!has(body, 'notes') && has(body, 'internalNotes')) body.notes = body.internalNotes;

  const errors = {};
  const data = {};
  if (includeCustomer) valString(errors, data, body, 'customerId', { max: 120, required: !partial });
  if (data.customerId === '') data.customerId = null;
  if (includeOrigin) {
    valString(errors, data, body, 'originLeadId', { max: 120 });
    if (data.originLeadId === '') data.originLeadId = null;
  }
  valString(errors, data, body, 'service', { max: 200, required: !partial });
  valEnum(errors, data, body, 'propertyType', PROPERTY_TYPES, {
    defaultValue: partial ? undefined : 'Residential',
    transform: (value) => value.charAt(0).toUpperCase() + value.slice(1).toLowerCase(),
  });
  valInt(errors, data, body, 'bedrooms', { min: 0, max: 30, defaultValue: partial ? undefined : null });
  valInt(errors, data, body, 'bathrooms', { min: 0, max: 30, defaultValue: partial ? undefined : null });
  valString(errors, data, body, 'approximateSize', { max: 100 });
  valString(errors, data, body, 'serviceAddress', { max: 500 });
  valString(errors, data, body, 'description', { max: 2000 });
  valString(errors, data, body, 'specialRequirements', { max: 2000 });
  valString(errors, data, body, 'notes', { max: 5000 });
  valMoney(errors, data, body, 'estimatedPrice', { defaultValue: partial ? undefined : 0 });
  valMoney(errors, data, body, 'depositAmount', { defaultValue: partial ? undefined : 0 });
  valDate(errors, data, body, 'expiryDate');
  valString(errors, data, body, 'approvalName', { max: 160 });
  valString(errors, data, body, 'approvalMethod', { max: 80 });
  valDate(errors, data, body, 'approvalDate');
  valString(errors, data, body, 'approvalReference', { max: 160 });

  if (!partial) {
    ensureDefaults(data, {
      customerId: includeCustomer ? data.customerId || null : null,
      originLeadId: includeOrigin ? data.originLeadId || null : null,
      approximateSize: '',
      serviceAddress: '',
      description: '',
      specialRequirements: '',
      notes: '',
      expiryDate: null,
      approvalName: '',
      approvalMethod: '',
      approvalDate: null,
      approvalReference: '',
    });
  }
  if (data.estimatedPrice != null && data.depositAmount != null && data.depositAmount > data.estimatedPrice) {
    errors.depositAmount = 'Deposit cannot exceed the estimated price.';
  }
  if (has(data, 'description')) data.workDescription = data.description;
  if (has(data, 'notes')) data.internalNotes = data.notes;
  return { errors, data };
}

function validateJob(bodyInput, { partial = false, includeCustomer = true, includeOrigin = true } = {}) {
  const body = { ...(bodyInput || {}) };
  if (!has(body, 'instructions') && has(body, 'description')) body.instructions = body.description;
  if (!has(body, 'notes') && has(body, 'internalNotes')) body.notes = body.internalNotes;

  const errors = {};
  const data = {};
  if (includeCustomer) valString(errors, data, body, 'customerId', { max: 120, required: !partial });
  if (data.customerId === '') data.customerId = null;
  if (includeOrigin) {
    valString(errors, data, body, 'originQuoteId', { max: 120 });
    if (data.originQuoteId === '') data.originQuoteId = null;
  }
  valString(errors, data, body, 'service', { max: 200, required: !partial });
  valString(errors, data, body, 'serviceAddress', { max: 500 });
  valDate(errors, data, body, 'scheduledDate');
  valTime(errors, data, body, 'startTime');
  valInt(errors, data, body, 'estimatedDurationMinutes', {
    min: 1,
    max: 1440,
    defaultValue: partial ? undefined : null,
  });
  valString(errors, data, body, 'instructions', { max: 2000 });
  valString(errors, data, body, 'notes', { max: 5000 });
  valMoney(errors, data, body, 'quotedAmount', { defaultValue: partial ? undefined : 0 });
  valMoney(errors, data, body, 'depositAmount', { defaultValue: partial ? undefined : 0 });
  valMoney(errors, data, body, 'finalPrice', { defaultValue: partial ? undefined : null });
  valDate(errors, data, body, 'completionDate');

  if (!partial) {
    ensureDefaults(data, {
      customerId: includeCustomer ? data.customerId || null : null,
      originQuoteId: includeOrigin ? data.originQuoteId || null : null,
      serviceAddress: '',
      scheduledDate: null,
      startTime: null,
      estimatedDurationMinutes: null,
      assignedTo: '',
      instructions: '',
      notes: '',
      completionDate: null,
    });
  }
  if (has(data, 'notes')) data.internalNotes = data.notes;
  return { errors, data };
}

function validatePayment(body, { partial = false } = {}) {
  const errors = {};
  const data = {};
  valString(errors, data, body, 'jobId', { max: 120 });
  valString(errors, data, body, 'quoteId', { max: 120 });
  valString(errors, data, body, 'customerId', { max: 120 });
  for (const key of ['jobId', 'quoteId', 'customerId']) {
    if (data[key] === '') data[key] = null;
  }
  valMoney(errors, data, body, 'amount', { required: !partial });
  if (data.amount != null && data.amount <= 0) errors.amount = 'Amount must be greater than zero.';
  valEnum(errors, data, body, 'kind', PAYMENT_KINDS, { defaultValue: partial ? undefined : 'payment' });
  valEnum(errors, data, body, 'method', PAYMENT_METHODS, { defaultValue: partial ? undefined : 'Other' });
  valDate(errors, data, body, 'paymentDate', { required: false });
  valString(errors, data, body, 'reference', { max: 160 });

  if (!partial) {
    ensureDefaults(data, {
      jobId: data.jobId || null,
      quoteId: data.quoteId || null,
      customerId: data.customerId || null,
      paymentDate: todayString(),
      reference: '',
    });
  }
  return { errors, data };
}

function getIdempotencyKey(req, body) {
  const header = req.get ? req.get('idempotency-key') : req.headers && req.headers['idempotency-key'];
  const value = typeof header === 'string' && header.trim()
    ? header.trim()
    : body && typeof body.idempotencyKey === 'string' && body.idempotencyKey.trim()
      ? body.idempotencyKey.trim()
      : null;
  return value && value.length <= 128 ? value : null;
}

function toCents(value) {
  if (value == null || value === '') return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed * 100) : 0;
}

function fromCents(cents) {
  return Math.round(cents) / 100;
}

function summarizePayments(payments) {
  let grossCents = 0;
  let refundCents = 0;
  for (const payment of payments) {
    const cents = toCents(payment.amount);
    if (payment.kind === 'refund') refundCents += cents;
    else grossCents += cents;
  }
  const amountPaidCents = Math.max(grossCents - refundCents, 0);
  return { grossCents, refundCents, amountPaidCents, amountPaid: fromCents(amountPaidCents) };
}

function derivePaymentStatus({ dueCents, amountPaidCents, grossCents, refundCents, depositCents }) {
  if (refundCents > 0 && amountPaidCents === 0 && grossCents > 0) return 'refunded';
  if (amountPaidCents <= 0) return 'unpaid';
  if (dueCents > 0 && amountPaidCents >= dueCents) return 'paid';
  if (dueCents === 0) return 'paid';
  if (depositCents > 0 && amountPaidCents <= depositCents) return 'deposit_paid';
  return 'partially_paid';
}

function quoteFinancials(quote, payments) {
  const relevant = payments.filter((payment) => payment.quoteId === quote.id);
  const totals = summarizePayments(relevant);
  const dueCents = toCents(quote.estimatedPrice);
  return {
    amountPaid: totals.amountPaid,
    outstandingBalance: fromCents(Math.max(dueCents - totals.amountPaidCents, 0)),
    paymentStatus: derivePaymentStatus({
      dueCents,
      amountPaidCents: totals.amountPaidCents,
      grossCents: totals.grossCents,
      refundCents: totals.refundCents,
      depositCents: toCents(quote.depositAmount),
    }),
  };
}

function jobFinancials(job, payments) {
  const relevant = payments.filter(
    (payment) => payment.jobId === job.id || (job.originQuoteId && payment.quoteId === job.originQuoteId)
  );
  const totals = summarizePayments(relevant);
  const dueCents = toCents(job.finalPrice != null ? job.finalPrice : job.quotedAmount);
  return {
    amountPaid: totals.amountPaid,
    outstandingBalance: fromCents(Math.max(dueCents - totals.amountPaidCents, 0)),
    paymentStatus: derivePaymentStatus({
      dueCents,
      amountPaidCents: totals.amountPaidCents,
      grossCents: totals.grossCents,
      refundCents: totals.refundCents,
      depositCents: toCents(job.depositAmount),
    }),
  };
}

function customerView(record) {
  const customer = crmStore.normalizeRecord('customers', record);
  return {
    ...customer,
    firstName: customer.firstName || '',
    lastName: customer.lastName || '',
    name: `${customer.firstName || ''} ${customer.lastName || ''}`.trim(),
    phone: customer.phone || '',
    email: customer.email || '',
    serviceAddress: customer.serviceAddress || '',
    billingAddress: customer.billingAddress || '',
    type: CUSTOMER_TYPES.includes(customer.type) ? customer.type : 'residential',
    notes: customer.notes || '',
  };
}

// Services ticked on the commercial quote form; empty for every other lead.
function requiredServicesOf(record) {
  return Array.isArray(record.requiredServices) ? record.requiredServices : [];
}

function leadView(record) {
  const lead = crmStore.normalizeRecord('leads', record);
  const firstName = lead.firstName || '';
  const lastName = lead.lastName || '';
  return {
    ...lead,
    kind: 'crm',
    customerId: lead.customerId || null,
    source: LEAD_SOURCES.includes(lead.source) ? lead.source : 'other',
    firstName,
    lastName,
    contactName: lead.contactName || `${firstName} ${lastName}`.trim(),
    phone: lead.phone || '',
    email: lead.email || '',
    requestedService: lead.requestedService || 'Not specified',
    service: lead.requestedService || 'Not specified',
    serviceAddress: lead.serviceAddress || '',
    estimatedValue: lead.estimatedValue == null ? null : Number(lead.estimatedValue),
    notes: lead.notes || '',
    message: lead.message || '',
    requiredServices: requiredServicesOf(lead),
    legacySubmissionId: lead.legacySubmissionId || null,
  };
}

function quoteView(record, payments = []) {
  const quote = crmStore.normalizeRecord('quotes', record);
  const financials = quoteFinancials(quote, payments);
  return {
    ...quote,
    customerId: quote.customerId || null,
    originLeadId: quote.originLeadId || null,
    service: quote.service || 'Not specified',
    propertyType: PROPERTY_TYPES.includes(quote.propertyType) ? quote.propertyType : 'Residential',
    bedrooms: quote.bedrooms == null ? null : Number(quote.bedrooms),
    bathrooms: quote.bathrooms == null ? null : Number(quote.bathrooms),
    approximateSize: quote.approximateSize || '',
    serviceAddress: quote.serviceAddress || '',
    description: quote.description || '',
    workDescription: quote.workDescription || quote.description || '',
    specialRequirements: quote.specialRequirements || '',
    notes: quote.notes || '',
    internalNotes: quote.internalNotes || quote.notes || '',
    estimatedPrice: Number(quote.estimatedPrice || 0),
    depositAmount: Number(quote.depositAmount || 0),
    expiryDate: quote.expiryDate || null,
    sentAt: quote.sentAt || null,
    acceptedAt: quote.acceptedAt || null,
    declinedAt: quote.declinedAt || null,
    expiredAt: quote.expiredAt || null,
    cancelledAt: quote.cancelledAt || null,
    approvalName: quote.approvalName || '',
    approvalMethod: quote.approvalMethod || '',
    approvalDate: quote.approvalDate || null,
    approvalReference: quote.approvalReference || '',
    ...financials,
  };
}

function jobView(record, { customer = null, payments = [], assignments = [] } = {}) {
  const job = crmStore.normalizeRecord('jobs', record);
  const financials = jobFinancials(job, payments);
  // `jobs.assignedTo` is a legacy compatibility projection. The authoritative
  // value is the employee of the earliest accepted assignment for this job
  // (earliest assignedAt, deterministic id tie-break). Every caller must supply
  // the authoritative assignment data; a missing/empty assignment list yields
  // an empty assignedTo and never falls back to a stale stored value.
  const derivedAssignedTo = crmStore.deriveAssignedToFromAssignments(assignments, job.id);
  return {
    ...job,
    customerId: job.customerId || null,
    customerName: customer ? customerView(customer).name : job.customerName || '',
    originQuoteId: job.originQuoteId || null,
    originLeadId: job.originLeadId || null,
    service: job.service || 'Not specified',
    serviceAddress: job.serviceAddress || (customer && customer.serviceAddress) || '',
    scheduledDate: job.scheduledDate || null,
    startTime: job.startTime || null,
    estimatedDurationMinutes: job.estimatedDurationMinutes == null ? null : Number(job.estimatedDurationMinutes),
    assignedTo: derivedAssignedTo || '',
    instructions: job.instructions || '',
    notes: job.notes || '',
    internalNotes: job.internalNotes || job.notes || '',
    quotedAmount: Number(job.quotedAmount || 0),
    depositAmount: Number(job.depositAmount || 0),
    finalPrice: job.finalPrice == null ? null : Number(job.finalPrice),
    completionDate: job.completionDate || null,
    completedAt: job.completedAt || null,
    cancelledAt: job.cancelledAt || null,
    ...financials,
  };
}

function deriveJobAssignedTo(job, assignments) {
  return { ...job, assignedTo: crmStore.deriveAssignedToFromAssignments(assignments, job.id) };
}

function paymentView(record, { customer = null, job = null, quote = null } = {}) {
  const payment = crmStore.normalizeRecord('payments', record);
  return {
    ...payment,
    jobId: payment.jobId || null,
    quoteId: payment.quoteId || null,
    customerId: payment.customerId || null,
    customerName: customer ? customerView(customer).name : '',
    jobLabel: job ? `${job.service || 'Job'} ${job.scheduledDate ? `· ${job.scheduledDate}` : ''}`.trim() : '',
    quoteLabel: quote ? `${quote.service || 'Quote'} · ${quote.status || ''}`.trim() : '',
    kind: payment.kind === 'refund' ? 'refund' : 'payment',
    amount: Number(payment.amount || 0),
    method: PAYMENT_METHODS.includes(payment.method) ? payment.method : 'Other',
    paymentDate: payment.paymentDate || null,
    reference: payment.reference || '',
  };
}

function duplicateCustomerWarnings(customers, candidate, excludeId = null) {
  const warnings = [];
  const candidateEmail = String(candidate.email || '').trim().toLowerCase();
  const candidatePhone = phoneDigits(candidate.phone);
  for (const record of customers) {
    const customer = customerView(record);
    if (excludeId && customer.id === excludeId) continue;
    if (candidateEmail && customer.email.toLowerCase() === candidateEmail) {
      warnings.push(`Possible duplicate customer: email matches ${customer.name || customer.email}.`);
    }
    if (candidatePhone.length >= 7 && phoneDigits(customer.phone) === candidatePhone) {
      warnings.push(`Possible duplicate customer: phone matches ${customer.name || customer.phone}.`);
    }
    if (warnings.length >= 4) break;
  }
  return [...new Set(warnings)];
}

function searchMatches(values, query) {
  if (!query) return true;
  const needle = String(query).trim().toLowerCase();
  if (!needle) return true;
  return values.some((value) => String(value == null ? '' : value).toLowerCase().includes(needle));
}

function sortByUpdatedDesc(a, b) {
  return String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || ''));
}

function timeToMinutes(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(value || '');
  return match ? Number(match[1]) * 60 + Number(match[2]) : null;
}

function findScheduleConflicts(jobs, candidate, excludeId = null) {
  if (!candidate.scheduledDate || !candidate.startTime) return [];
  const candidateStart = timeToMinutes(candidate.startTime);
  const candidateDuration = Number(candidate.estimatedDurationMinutes || 60);
  const candidateEnd = candidateStart + candidateDuration;
  const candidateAssignee = String(candidate.assignedTo || '').trim().toLowerCase();
  const warnings = [];

  for (const record of jobs) {
    const job = crmStore.normalizeRecord('jobs', record);
    if (!job.id || job.id === excludeId || job.id === candidate.id) continue;
    if (job.scheduledDate !== candidate.scheduledDate) continue;
    if (!['scheduled', 'confirmed', 'in_progress'].includes(job.status)) continue;
    if (!job.startTime) continue;
    const start = timeToMinutes(job.startTime);
    const end = start + Number(job.estimatedDurationMinutes || 60);
    if (candidateStart >= end || start >= candidateEnd) continue;
    const sameAssignee = candidateAssignee && String(job.assignedTo || '').trim().toLowerCase() === candidateAssignee;
    const sameCustomer = candidate.customerId && job.customerId === candidate.customerId;
    if (sameAssignee || sameCustomer) {
      warnings.push({
        type: 'double_booking',
        jobId: job.id,
        message: `Possible double-booking with job ${job.id} on ${job.scheduledDate} at ${job.startTime}.`,
      });
    }
  }
  return warnings;
}

async function conflictsForCandidate(candidate, excludeId = null) {
  const jobs = await crmStore.readAll('jobs');
  return findScheduleConflicts(jobs, candidate, excludeId);
}

async function assertCustomerExists(errors, customerId, field = 'customerId') {
  if (!customerId) return null;
  const customer = await crmStore.getById('customers', customerId);
  if (!customer) errors[field] = 'Customer not found.';
  return customer;
}

function historyEntry(status, extra = {}) {
  return { status, at: nowISO(), ...extra };
}

function mapLegacyLeadStatus(legacyStatus) {
  switch (legacyStatus) {
    case 'accepted':
    case 'in_progress':
      return 'qualified';
    case 'completed':
      return 'converted';
    case 'declined':
    case 'deleted':
      return 'lost';
    default:
      return 'new';
  }
}

async function createLeadFromSubmission(submission) {
  const normalized = submissionStore.normalizeSubmission(submission);
  const split = splitName(normalized.name);
  const status = mapLegacyLeadStatus(normalized.status);
  const now = nowISO();
  const record = {
    id: crmStore.newId(),
    createdAt: normalized.receivedAt || now,
    updatedAt: normalized.updatedAt || normalized.receivedAt || now,
    version: 1,
    status,
    statusHistory: [historyEntry(status)],
    source: 'website',
    customerId: null,
    firstName: split.firstName,
    lastName: split.lastName,
    contactName: normalized.name || '',
    phone: normalized.phone || '',
    email: normalized.email || '',
    requestedService: normalized.service || 'Not specified',
    serviceAddress: '',
    estimatedValue: null,
    notes: '',
    message: normalized.message || '',
    // Left out when empty: Redis scripts rewrite records and turn [] into {}.
    ...(requiredServicesOf(normalized).length ? { requiredServices: requiredServicesOf(normalized) } : {}),
    legacySubmissionId: normalized.id,
    legacyStatus: normalized.status,
    idempotencyKey: `legacy:${normalized.id}`,
  };
  return crmStore.create('leads', record, {
    uniqueField: 'legacySubmissionId',
    uniqueValue: normalized.id,
  });
}

async function createWebsiteLead(submission) {
  return createLeadFromSubmission(submission);
}

function legacyVirtualLead(submission) {
  const normalized = submissionStore.normalizeSubmission(submission);
  const split = splitName(normalized.name);
  return {
    id: `legacy:${normalized.id}`,
    kind: 'legacy',
    legacySubmissionId: normalized.id,
    crmLeadId: normalized.crmLeadId || null,
    source: 'website',
    status: mapLegacyLeadStatus(normalized.status),
    legacyStatus: normalized.status,
    customerId: null,
    firstName: split.firstName,
    lastName: split.lastName,
    contactName: normalized.name || '',
    phone: normalized.phone || '',
    email: normalized.email || '',
    requestedService: normalized.service || 'Not specified',
    service: normalized.service || 'Not specified',
    serviceAddress: '',
    estimatedValue: null,
    notes: normalized.notes || '',
    message: normalized.message || '',
    requiredServices: requiredServicesOf(normalized),
    createdAt: normalized.receivedAt || null,
    updatedAt: normalized.updatedAt || normalized.receivedAt || null,
    receivedAt: normalized.receivedAt || null,
    version: 1,
    statusHistory: [],
  };
}

function transitionLeadUpdater(target) {
  return (current) => {
    if (current.status === target) return current;
    if (target === 'converted') {
      throw codedError(409, 'Convert this lead to a quote to mark it converted.');
    }
    const allowed = LEAD_TRANSITIONS[current.status] || [];
    if (!allowed.includes(target)) {
      throw codedError(409, `Cannot move a lead from ${current.status} to ${target}.`);
    }
    return {
      ...current,
      status: target,
      statusHistory: [...(current.statusHistory || []), historyEntry(target)],
      updatedAt: nowISO(),
    };
  };
}

async function markLeadConverted(leadId) {
  const lead = await crmStore.getById('leads', leadId);
  if (!lead || lead.status === 'converted') return lead;
  return crmStore.update('leads', leadId, (current) => {
    if (current.status === 'converted') return current;
    return {
      ...current,
      status: 'converted',
      statusHistory: [...(current.statusHistory || []), historyEntry('converted')],
      updatedAt: nowISO(),
    };
  });
}

async function listCustomers(req, res) {
  try {
    const records = (await crmStore.readAll('customers')).map(customerView);
    const search = req.query.search || '';
    const type = req.query.type || '';
    const filtered = records
      .filter((customer) => !type || customer.type === type)
      .filter((customer) => searchMatches(
        [customer.firstName, customer.lastName, customer.name, customer.phone, customer.email, customer.serviceAddress, customer.billingAddress, customer.notes],
        search
      ))
      .sort(sortByUpdatedDesc);
    return res.json({ ok: true, customers: filtered, count: filtered.length });
  } catch (err) {
    return sendError(res, err, 'Unable to load customers.');
  }
}

async function createCustomer(req, res) {
  try {
    const body = req.body || {};
    const { errors, data } = validateCustomer(body);
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const existing = await crmStore.readAll('customers');
    const warnings = duplicateCustomerWarnings(existing, data);
    const idempotencyKey = getIdempotencyKey(req, body);
    const now = nowISO();
    const record = {
      id: crmStore.newId(),
      createdAt: now,
      updatedAt: now,
      version: 1,
      ...data,
      idempotencyKey,
    };
    const result = await crmStore.create('customers', record, {
      uniqueField: idempotencyKey ? 'idempotencyKey' : null,
      uniqueValue: idempotencyKey,
    });
    return res.status(result.created ? 201 : 200).json({
      ok: true,
      customer: customerView(result.record),
      warnings,
      deduplicated: !result.created,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to create customer.');
  }
}

async function getCustomer(req, res) {
  try {
    const customer = await crmStore.getById('customers', req.params.id);
    if (!customer) return res.status(404).json({ ok: false, error: 'Customer not found.' });
    const [leads, quotes, jobs, payments, assignments] = await Promise.all([
      crmStore.readAll('leads'),
      crmStore.readAll('quotes'),
      crmStore.readAll('jobs'),
      crmStore.readAll('payments'),
      crmStore.readAll('assignments'),
    ]);
    return res.json({
      ok: true,
      customer: customerView(customer),
      leads: leads.filter((item) => item.customerId === customer.id).map(leadView),
      quotes: quotes.filter((item) => item.customerId === customer.id).map((item) => quoteView(item, payments)),
      jobs: jobs.filter((item) => item.customerId === customer.id).map((item) => jobView(item, { customer, payments, assignments })),
      payments: payments.filter((item) => item.customerId === customer.id).map((item) => paymentView(item, { customer })),
    });
  } catch (err) {
    return sendError(res, err, 'Unable to load customer.');
  }
}

async function updateCustomer(req, res) {
  try {
    const current = await crmStore.getById('customers', req.params.id);
    if (!current) return res.status(404).json({ ok: false, error: 'Customer not found.' });
    const { errors, data } = validateCustomer(req.body || {}, { partial: true });
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const existing = await crmStore.readAll('customers');
    const candidate = { ...customerView(current), ...data };
    const warnings = duplicateCustomerWarnings(existing, candidate, current.id);

    const updated = await crmStore.update('customers', req.params.id, (record) => {
      const next = { ...record, ...data, updatedAt: nowISO() };
      if (!next.phone && !next.email) throw codedError(400, 'Phone or email is required.');
      return next;
    });
    if (!updated) return res.status(404).json({ ok: false, error: 'Customer not found.' });
    return res.json({ ok: true, customer: customerView(updated), warnings });
  } catch (err) {
    return sendError(res, err, 'Unable to update customer.');
  }
}

async function listLeads(req, res) {
  try {
    const realLeads = (await crmStore.readAll('leads')).map(leadView);
    const submissions = await submissionStore.readAll();
    const convertedLegacyIds = new Set(realLeads.map((lead) => lead.legacySubmissionId).filter(Boolean));
    const includeDeleted = req.query.includeDeleted === '1' || req.query.includeDeleted === 'true';
    const statusFilter = req.query.status || '';

    let legacyLeads = submissions
      .map((submission) => submissionStore.normalizeSubmission(submission))
      .filter((submission) => submission && typeof submission === 'object' && submission.id && !convertedLegacyIds.has(submission.id))
      .filter((submission) => includeDeleted || statusFilter === 'deleted' || submission.status !== 'deleted')
      .map(legacyVirtualLead);

    const search = req.query.search || '';
    const source = req.query.source || '';
    const customerId = req.query.customerId || '';

    const filteredReal = realLeads
      .filter((lead) => !statusFilter || lead.status === statusFilter)
      .filter((lead) => !source || lead.source === source)
      .filter((lead) => !customerId || lead.customerId === customerId)
      .filter((lead) => searchMatches(
        [lead.contactName, lead.firstName, lead.lastName, lead.phone, lead.email, lead.requestedService, lead.serviceAddress, lead.notes, lead.message],
        search
      ));

    legacyLeads = legacyLeads
      .filter((lead) => !statusFilter || lead.status === statusFilter || lead.legacyStatus === statusFilter)
      .filter((lead) => !source || lead.source === source)
      .filter((lead) => !customerId || lead.customerId === customerId)
      .filter((lead) => searchMatches(
        [lead.contactName, lead.firstName, lead.lastName, lead.phone, lead.email, lead.requestedService, lead.notes, lead.message],
        search
      ));

    const items = [...filteredReal, ...legacyLeads].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return res.json({
      ok: true,
      leads: filteredReal.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
      legacyLeads,
      items,
      count: items.length,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to load leads.');
  }
}

async function createLead(req, res) {
  try {
    const body = req.body || {};
    const { errors, data } = validateLead(body);
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    let customer = null;
    if (data.customerId) {
      customer = await assertCustomerExists(errors, data.customerId);
      if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });
      const customerData = customerView(customer);
      if (!data.firstName) data.firstName = customerData.firstName;
      if (!data.lastName) data.lastName = customerData.lastName;
      if (!data.phone) data.phone = customerData.phone;
      if (!data.email) data.email = customerData.email;
    }

    const idempotencyKey = getIdempotencyKey(req, body);
    const now = nowISO();
    const record = {
      id: crmStore.newId(),
      createdAt: now,
      updatedAt: now,
      version: 1,
      status: 'new',
      statusHistory: [historyEntry('new')],
      ...data,
      contactName: `${data.firstName || ''} ${data.lastName || ''}`.trim(),
      legacySubmissionId: null,
      idempotencyKey,
    };
    const result = await crmStore.create('leads', record, {
      uniqueField: idempotencyKey ? 'idempotencyKey' : null,
      uniqueValue: idempotencyKey,
    });
    return res.status(result.created ? 201 : 200).json({
      ok: true,
      lead: leadView(result.record),
      deduplicated: !result.created,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to create lead.');
  }
}

async function getLead(req, res) {
  try {
    if (String(req.params.id).startsWith('legacy:')) {
      const submissionId = String(req.params.id).slice('legacy:'.length);
      const submissions = await submissionStore.readAll();
      const submission = submissions.find((item) => item && item.id === submissionId);
      if (!submission) return res.status(404).json({ ok: false, error: 'Lead not found.' });
      return res.json({ ok: true, lead: legacyVirtualLead(submission), customer: null, quotes: [] });
    }

    const lead = await crmStore.getById('leads', req.params.id);
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead not found.' });
    const customer = lead.customerId ? await crmStore.getById('customers', lead.customerId) : null;
    const quotes = await crmStore.readAll('quotes');
    const payments = await crmStore.readAll('payments');
    return res.json({
      ok: true,
      lead: leadView(lead),
      customer: customer ? customerView(customer) : null,
      quotes: quotes.filter((item) => item.originLeadId === lead.id).map((item) => quoteView(item, payments)),
    });
  } catch (err) {
    return sendError(res, err, 'Unable to load lead.');
  }
}

async function updateLead(req, res) {
  try {
    const current = await crmStore.getById('leads', req.params.id);
    if (!current) return res.status(404).json({ ok: false, error: 'Lead not found.' });
    const body = req.body || {};
    const { errors, data } = validateLead(body, { partial: true, includeSource: false });
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });
    if (data.customerId) await assertCustomerExists(errors, data.customerId);
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const targetStatus = typeof body.status === 'string' && body.status.trim() ? body.status.trim() : null;
    if (targetStatus && !LEAD_STATUSES.includes(targetStatus)) {
      return res.status(400).json({ ok: false, error: 'Invalid lead status.' });
    }

    const updated = await crmStore.update('leads', req.params.id, (record) => {
      const next = { ...record, ...data, updatedAt: nowISO() };
      if (data.name) {
        const split = splitName(data.name);
        if (!has(data, 'firstName')) next.firstName = split.firstName;
        if (!has(data, 'lastName')) next.lastName = split.lastName;
      }
      next.contactName = `${next.firstName || ''} ${next.lastName || ''}`.trim();
      if (targetStatus && targetStatus !== record.status) {
        if (targetStatus === 'converted') throw codedError(409, 'Convert this lead to a quote to mark it converted.');
        const allowed = LEAD_TRANSITIONS[record.status] || [];
        if (!allowed.includes(targetStatus)) {
          throw codedError(409, `Cannot move a lead from ${record.status} to ${targetStatus}.`);
        }
        next.status = targetStatus;
        next.statusHistory = [...(record.statusHistory || []), historyEntry(targetStatus)];
      }
      return next;
    });
    if (!updated) return res.status(404).json({ ok: false, error: 'Lead not found.' });
    return res.json({ ok: true, lead: leadView(updated) });
  } catch (err) {
    return sendError(res, err, 'Unable to update lead.');
  }
}

async function updateLeadStatus(req, res) {
  try {
    const target = String((req.body || {}).status || '').trim();
    if (!LEAD_STATUSES.includes(target)) {
      return res.status(400).json({ ok: false, error: 'Invalid lead status.' });
    }
    const updated = await crmStore.update('leads', req.params.id, transitionLeadUpdater(target));
    if (!updated) return res.status(404).json({ ok: false, error: 'Lead not found.' });
    return res.json({ ok: true, lead: leadView(updated) });
  } catch (err) {
    return sendError(res, err, 'Unable to update lead status.');
  }
}

async function convertSubmissionToLead(req, res) {
  try {
    const submissions = await submissionStore.readAll();
    const submission = submissions.find((item) => item && item.id === req.params.submissionId);
    if (!submission) return res.status(404).json({ ok: false, error: 'Website enquiry not found.' });
    const normalized = submissionStore.normalizeSubmission(submission);
    if (normalized.status === 'deleted') {
      return res.status(409).json({ ok: false, error: 'Deleted website enquiries cannot be converted.' });
    }
    const result = await createLeadFromSubmission(normalized);
    try {
      await submissionStore.update(normalized.id, (current) => ({ ...current, crmLeadId: result.record.id }));
    } catch (err) {
      console.error('[crm] failed to mark website enquiry as converted:', err);
    }
    return res.status(result.created ? 201 : 200).json({
      ok: true,
      lead: leadView(result.record),
      deduplicated: !result.created,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to convert website enquiry.');
  }
}

async function convertLeadToQuote(req, res) {
  try {
    let lead = await crmStore.getById('leads', req.params.id);
    const body = req.body || {};

    if (!lead && String(req.params.id).startsWith('legacy:')) {
      const submissionId = String(req.params.id).slice('legacy:'.length);
      const submissions = await submissionStore.readAll();
      const submission = submissions.find((item) => item && item.id === submissionId);
      if (!submission) return res.status(404).json({ ok: false, error: 'Lead not found.' });
      const createdLead = await createLeadFromSubmission(submission);
      lead = createdLead.record;
    }
    if (!lead) return res.status(404).json({ ok: false, error: 'Lead not found.' });

    const { errors, data } = validateQuote(body, { partial: true, includeCustomer: true, includeOrigin: false });
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const customerId = has(data, 'customerId') && data.customerId ? data.customerId : lead.customerId || null;
    if (!customerId) {
      return res.status(400).json({
        ok: false,
        error: 'Validation failed.',
        errors: { customerId: 'Associate a customer before creating a quote.' },
      });
    }
    const customerErrors = {};
    const customer = await assertCustomerExists(customerErrors, customerId);
    if (Object.keys(customerErrors).length) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: customerErrors });
    }

    const now = nowISO();
    const record = {
      id: crmStore.newId(),
      createdAt: now,
      updatedAt: now,
      version: 1,
      status: 'draft',
      statusHistory: [historyEntry('draft')],
      customerId,
      originLeadId: lead.id,
      legacySubmissionId: lead.legacySubmissionId || null,
      service: data.service || lead.requestedService || 'Not specified',
      propertyType: data.propertyType || (customerView(customer).type === 'commercial' ? 'Commercial' : 'Residential'),
      bedrooms: data.bedrooms == null ? null : data.bedrooms,
      bathrooms: data.bathrooms == null ? null : data.bathrooms,
      approximateSize: data.approximateSize || '',
      serviceAddress: data.serviceAddress || lead.serviceAddress || customerView(customer).serviceAddress || '',
      description: data.description || lead.message || '',
      workDescription: data.workDescription || data.description || lead.message || '',
      specialRequirements: data.specialRequirements || '',
      notes: data.notes || lead.notes || '',
      internalNotes: data.internalNotes || data.notes || lead.notes || '',
      estimatedPrice: data.estimatedPrice == null ? (lead.estimatedValue == null ? 0 : Number(lead.estimatedValue)) : data.estimatedPrice,
      depositAmount: data.depositAmount == null ? 0 : data.depositAmount,
      expiryDate: data.expiryDate || null,
      sentAt: null,
      acceptedAt: null,
      declinedAt: null,
      expiredAt: null,
      cancelledAt: null,
      approvalName: data.approvalName || '',
      approvalMethod: data.approvalMethod || '',
      approvalDate: data.approvalDate || null,
      approvalReference: data.approvalReference || '',
      idempotencyKey: getIdempotencyKey(req, body),
    };
    if (record.depositAmount > record.estimatedPrice) {
      return res.status(400).json({
        ok: false,
        error: 'Validation failed.',
        errors: { depositAmount: 'Deposit cannot exceed the estimated price.' },
      });
    }

    const result = await crmStore.create('quotes', record, {
      uniqueField: 'originLeadId',
      uniqueValue: lead.id,
    });
    const updatedLead = await markLeadConverted(lead.id);
    return res.status(result.created ? 201 : 200).json({
      ok: true,
      lead: leadView(updatedLead || lead),
      quote: quoteView(result.record, []),
      deduplicated: !result.created,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to convert lead to quote.');
  }
}

async function listQuotes(req, res) {
  try {
    const [quotes, payments, customers] = await Promise.all([
      crmStore.readAll('quotes'),
      crmStore.readAll('payments'),
      crmStore.readAll('customers'),
    ]);
    const customerById = new Map(customers.map((customer) => [customer.id, customerView(customer)]));
    const search = req.query.search || '';
    const status = req.query.status || '';
    const customerId = req.query.customerId || '';
    const filtered = quotes
      .map((item) => ({ ...quoteView(item, payments), customerName: (customerById.get(item.customerId) || {}).name || '' }))
      .filter((quote) => !status || quote.status === status)
      .filter((quote) => !customerId || quote.customerId === customerId)
      .filter((quote) => searchMatches(
        [quote.service, quote.customerName, quote.serviceAddress, quote.description, quote.specialRequirements, quote.notes],
        search
      ))
      .sort(sortByUpdatedDesc);
    return res.json({ ok: true, quotes: filtered, count: filtered.length });
  } catch (err) {
    return sendError(res, err, 'Unable to load quotes.');
  }
}

async function createQuote(req, res) {
  try {
    const body = req.body || {};
    const { errors, data } = validateQuote(body);
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });
    await assertCustomerExists(errors, data.customerId);
    let originLead = null;
    if (data.originLeadId) {
      originLead = await crmStore.getById('leads', data.originLeadId);
      if (!originLead) errors.originLeadId = 'Lead not found.';
    }
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const idempotencyKey = getIdempotencyKey(req, body);
    const now = nowISO();
    const record = {
      id: crmStore.newId(),
      createdAt: now,
      updatedAt: now,
      version: 1,
      status: 'draft',
      statusHistory: [historyEntry('draft')],
      ...data,
      sentAt: null,
      acceptedAt: null,
      declinedAt: null,
      expiredAt: null,
      cancelledAt: null,
      idempotencyKey,
    };
    const result = await crmStore.create('quotes', record, {
      uniqueField: idempotencyKey ? 'idempotencyKey' : null,
      uniqueValue: idempotencyKey,
    });
    if (originLead && originLead.id !== result.record.originLeadId) {
      await markLeadConverted(originLead.id);
    } else if (originLead) {
      await markLeadConverted(originLead.id);
    }
    return res.status(result.created ? 201 : 200).json({
      ok: true,
      quote: quoteView(result.record, []),
      deduplicated: !result.created,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to create quote.');
  }
}

async function getQuote(req, res) {
  try {
    const quote = await crmStore.getById('quotes', req.params.id);
    if (!quote) return res.status(404).json({ ok: false, error: 'Quote not found.' });
    const [payments, jobs, assignments] = await Promise.all([crmStore.readAll('payments'), crmStore.readAll('jobs'), crmStore.readAll('assignments')]);
    const customer = quote.customerId ? await crmStore.getById('customers', quote.customerId) : null;
    return res.json({
      ok: true,
      quote: quoteView(quote, payments),
      customer: customer ? customerView(customer) : null,
      jobs: jobs.filter((job) => job.originQuoteId === quote.id).map((job) => jobView(job, { customer, payments, assignments })),
      payments: payments.filter((payment) => payment.quoteId === quote.id).map((payment) => paymentView(payment, { customer, quote })),
    });
  } catch (err) {
    return sendError(res, err, 'Unable to load quote.');
  }
}

async function updateQuote(req, res) {
  try {
    const current = await crmStore.getById('quotes', req.params.id);
    if (!current) return res.status(404).json({ ok: false, error: 'Quote not found.' });
    const body = req.body || {};
    const { errors, data } = validateQuote(body, { partial: true, includeCustomer: true, includeOrigin: false });
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });
    if (has(data, 'customerId') && data.customerId) await assertCustomerExists(errors, data.customerId);
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const commercialFields = ['service', 'propertyType', 'bedrooms', 'bathrooms', 'approximateSize', 'serviceAddress', 'estimatedPrice', 'depositAmount', 'expiryDate'];
    const updated = await crmStore.update('quotes', req.params.id, (record) => {
      if (['declined', 'expired', 'cancelled'].includes(record.status)) {
        throw codedError(409, 'This quote is finalized and cannot be edited.');
      }
      if (record.status === 'accepted' && commercialFields.some((field) => has(data, field))) {
        throw codedError(409, 'Accepted quote commercial fields are locked. Notes and description can still be updated.');
      }
      const next = { ...record, ...data, updatedAt: nowISO() };
      if (has(data, 'description')) next.workDescription = data.description;
      if (has(data, 'notes')) next.internalNotes = data.notes;
      if (Number(next.depositAmount || 0) > Number(next.estimatedPrice || 0)) {
        throw codedError(400, 'Deposit cannot exceed the estimated price.');
      }
      return next;
    });
    if (!updated) return res.status(404).json({ ok: false, error: 'Quote not found.' });
    const payments = await crmStore.readAll('payments');
    return res.json({ ok: true, quote: quoteView(updated, payments) });
  } catch (err) {
    return sendError(res, err, 'Unable to update quote.');
  }
}

function quoteStatusUpdater(target, approvalData) {
  return (current) => {
    if (current.status === target) return current;
    const allowed = QUOTE_TRANSITIONS[current.status] || [];
    if (!allowed.includes(target)) {
      throw codedError(409, `Cannot move a quote from ${current.status} to ${target}.`);
    }
    const now = nowISO();
    const next = {
      ...current,
      status: target,
      statusHistory: [...(current.statusHistory || []), historyEntry(target)],
      updatedAt: now,
    };
    if (target === 'sent') next.sentAt = now;
    if (target === 'accepted') {
      next.acceptedAt = now;
      if (approvalData.approvalName) next.approvalName = approvalData.approvalName;
      if (approvalData.approvalMethod) next.approvalMethod = approvalData.approvalMethod;
      if (approvalData.approvalDate) next.approvalDate = approvalData.approvalDate;
      if (approvalData.approvalReference) next.approvalReference = approvalData.approvalReference;
    }
    if (target === 'declined') next.declinedAt = now;
    if (target === 'expired') next.expiredAt = now;
    if (target === 'cancelled') next.cancelledAt = now;
    return next;
  };
}

async function updateQuoteStatus(req, res) {
  try {
    const body = req.body || {};
    const target = String(body.status || '').trim();
    if (!QUOTE_STATUSES.includes(target)) {
      return res.status(400).json({ ok: false, error: 'Invalid quote status.' });
    }
    const { errors, data } = validateQuote(body, { partial: true, includeCustomer: false, includeOrigin: false });
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const updated = await crmStore.update('quotes', req.params.id, quoteStatusUpdater(target, data));
    if (!updated) return res.status(404).json({ ok: false, error: 'Quote not found.' });
    const payments = await crmStore.readAll('payments');
    return res.json({ ok: true, quote: quoteView(updated, payments) });
  } catch (err) {
    return sendError(res, err, 'Unable to update quote status.');
  }
}

function buildJobRecord({ customer, quote = null, data, idempotencyKey }) {
  const now = nowISO();
  const customerData = customer ? customerView(customer) : null;
  const serviceAddress = data.serviceAddress || (quote && quote.serviceAddress) || (customerData && customerData.serviceAddress) || '';
  const scheduled = Boolean(data.scheduledDate && data.startTime);
  const status = scheduled ? 'scheduled' : 'unscheduled';
  return {
    id: crmStore.newId(),
    createdAt: now,
    updatedAt: now,
    version: 1,
    status,
    statusHistory: [historyEntry(status)],
    customerId: data.customerId || (quote && quote.customerId) || (customer && customer.id),
    originQuoteId: data.originQuoteId || (quote && quote.id) || null,
    originLeadId: (quote && quote.originLeadId) || data.originLeadId || null,
    legacySubmissionId: (quote && quote.legacySubmissionId) || null,
    service: data.service || (quote && quote.service) || 'Not specified',
    serviceAddress,
    scheduledDate: data.scheduledDate || null,
    startTime: data.startTime || null,
    estimatedDurationMinutes: data.estimatedDurationMinutes == null ? (scheduled ? 60 : null) : data.estimatedDurationMinutes,
    assignedTo: '',
    instructions: data.instructions || (quote && (quote.description || quote.workDescription)) || '',
    notes: data.notes || '',
    internalNotes: data.notes || '',
    quotedAmount: data.quotedAmount == null ? (quote ? Number(quote.estimatedPrice || 0) : 0) : data.quotedAmount,
    depositAmount: data.depositAmount == null ? (quote ? Number(quote.depositAmount || 0) : 0) : data.depositAmount,
    finalPrice: data.finalPrice == null ? null : data.finalPrice,
    completionDate: data.completionDate || null,
    completedAt: null,
    cancelledAt: null,
    idempotencyKey: idempotencyKey || null,
  };
}

async function convertQuoteToJob(req, res) {
  try {
    const quote = await crmStore.getById('quotes', req.params.id);
    if (!quote) return res.status(404).json({ ok: false, error: 'Quote not found.' });
    const normalizedQuote = crmStore.normalizeRecord('quotes', quote);
    if (normalizedQuote.status !== 'accepted') {
      return res.status(409).json({ ok: false, error: 'Only accepted quotes can be converted to jobs.' });
    }

    const body = req.body || {};
    const { errors, data } = validateJob(body, { partial: true, includeCustomer: false, includeOrigin: false });
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const customer = normalizedQuote.customerId ? await crmStore.getById('customers', normalizedQuote.customerId) : null;
    const idempotencyKey = getIdempotencyKey(req, body);
    const record = buildJobRecord({ customer, quote: normalizedQuote, data, idempotencyKey });
    const result = await crmStore.create('jobs', record, {
      uniqueField: idempotencyKey ? 'idempotencyKey' : null,
      uniqueValue: idempotencyKey,
    });
    const assignments = await crmStore.listAssignments({ jobId: result.record.id });
    const jobForResponse = deriveJobAssignedTo(result.record, assignments);
    const warnings = result.created ? await conflictsForCandidate(jobForResponse, jobForResponse.id) : [];
    const payments = await crmStore.readAll('payments');
    return res.status(result.created ? 201 : 200).json({
      ok: true,
      job: jobView(result.record, { customer, payments, assignments }),
      quote: quoteView(normalizedQuote, payments),
      warnings,
      deduplicated: !result.created,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to convert quote to job.');
  }
}

async function listJobs(req, res) {
  try {
    const [jobs, payments, customers, assignments, employees] = await Promise.all([
      crmStore.readAll('jobs'),
      crmStore.readAll('payments'),
      crmStore.readAll('customers'),
      crmStore.readAll('assignments'),
      crmStore.readAll('employees'),
    ]);
    const customerById = new Map(customers.map((customer) => [customer.id, customer]));
    const employeeById = new Map();
    for (const emp of employees) {
      const view = crmStore.sanitizeEmployee(crmStore.normalizeRecord('employees', emp));
      const firstName = view.firstName || '';
      const lastName = view.lastName || '';
      const fallbackName = view.name || '';
      const displayName = (firstName || lastName) ? `${firstName} ${lastName}`.trim() : fallbackName;
      employeeById.set(view.id, {
        id: view.id,
        name: displayName,
      });
    }
    const assignmentsByJob = new Map();
    for (const a of assignments) {
      if (a.status === 'pending' || a.status === 'accepted' || a.status === 'completed') {
        const list = assignmentsByJob.get(a.jobId) || [];
        const emp = employeeById.get(a.employeeId);
        list.push({
          id: a.id,
          employeeId: a.employeeId,
          employeeName: emp ? emp.name : 'Unknown employee',
          status: a.status,
          assignedAt: a.assignedAt || '',
          completedAt: a.completedAt || '',
          actualDurationMinutes: a.actualDurationMinutes,
          completionNote: a.completionNote || '',
        });
        assignmentsByJob.set(a.jobId, list);
      }
    }
    const search = req.query.search || '';
    const status = req.query.status || '';
    const customerId = req.query.customerId || '';
    const from = req.query.from || '';
    const to = req.query.to || '';
    const filtered = jobs
      .map((item) => {
        const job = jobView(item, { customer: customerById.get(item.customerId) || null, payments, assignments });
        job.activeAssignments = assignmentsByJob.get(item.id) || [];
        const completedAssignments = (job.activeAssignments || []).filter((a) => a.status === 'completed');
        const totalActualDurationMinutes = completedAssignments.reduce((sum, a) => sum + (Number(a.actualDurationMinutes) || 0), 0);
        job.totalActualDurationMinutes = totalActualDurationMinutes;
        return job;
      })
      .filter((job) => !status || job.status === status)
      .filter((job) => !customerId || job.customerId === customerId)
      .filter((job) => !from || (job.scheduledDate && job.scheduledDate >= from))
      .filter((job) => !to || (job.scheduledDate && job.scheduledDate <= to))
      .filter((job) => searchMatches(
        [job.service, job.customerName, job.serviceAddress, job.assignedTo, job.instructions, job.notes],
        search
      ))
      .sort((a, b) => String(a.scheduledDate || '9999-12-31').localeCompare(String(b.scheduledDate || '9999-12-31'))
        || String(a.startTime || '').localeCompare(String(b.startTime || '')));
    return res.json({ ok: true, jobs: filtered, count: filtered.length });
  } catch (err) {
    return sendError(res, err, 'Unable to load jobs.');
  }
}

async function createJob(req, res) {
  try {
    const body = req.body || {};
    const { errors, data } = validateJob(body);
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const customer = await assertCustomerExists(errors, data.customerId);
    let quote = null;
    if (data.originQuoteId) {
      quote = await crmStore.getById('quotes', data.originQuoteId);
      if (!quote) errors.originQuoteId = 'Quote not found.';
      else if (crmStore.normalizeRecord('quotes', quote).status !== 'accepted') {
        return res.status(409).json({ ok: false, error: 'Jobs can only be created from accepted quotes.' });
      } else if (quote.customerId !== data.customerId) {
        errors.customerId = 'Customer does not match the originating quote.';
      }
    }
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const idempotencyKey = getIdempotencyKey(req, body);
    const record = buildJobRecord({ customer, quote, data, idempotencyKey });
    const result = await crmStore.create('jobs', record, {
      uniqueField: idempotencyKey ? 'idempotencyKey' : null,
      uniqueValue: idempotencyKey,
    });
    const assignments = await crmStore.listAssignments({ jobId: result.record.id });
    const jobForResponse = deriveJobAssignedTo(result.record, assignments);
    const warnings = result.created ? await conflictsForCandidate(jobForResponse, jobForResponse.id) : [];
    const payments = await crmStore.readAll('payments');
    return res.status(result.created ? 201 : 200).json({
      ok: true,
      job: jobView(result.record, { customer, payments, assignments }),
      warnings,
      deduplicated: !result.created,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to create job.');
  }
}

async function getJob(req, res) {
  try {
    const job = await crmStore.getById('jobs', req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: 'Job not found.' });
    const customer = job.customerId ? await crmStore.getById('customers', job.customerId) : null;
    const quote = job.originQuoteId ? await crmStore.getById('quotes', job.originQuoteId) : null;
    const payments = await crmStore.readAll('payments');
    const assignments = await crmStore.listAssignments({ jobId: job.id });
    return res.json({
      ok: true,
      job: jobView(job, { customer, payments, assignments }),
      customer: customer ? customerView(customer) : null,
      quote: quote ? quoteView(quote, payments) : null,
      payments: payments
        .filter((payment) => payment.jobId === job.id || (job.originQuoteId && payment.quoteId === job.originQuoteId))
        .map((payment) => paymentView(payment, { customer, job, quote })),
    });
  } catch (err) {
    return sendError(res, err, 'Unable to load job.');
  }
}

async function updateJob(req, res) {
  try {
    const current = await crmStore.getById('jobs', req.params.id);
    if (!current) return res.status(404).json({ ok: false, error: 'Job not found.' });
    const body = req.body || {};
    const { errors, data } = validateJob(body, { partial: true, includeCustomer: true, includeOrigin: false });
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });
    if (has(data, 'customerId') && data.customerId) await assertCustomerExists(errors, data.customerId);
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const updated = await crmStore.update('jobs', req.params.id, (record) => {
      const allowedFinalKeys = ['notes', 'internalNotes', 'finalPrice'];
      if (['completed', 'cancelled'].includes(record.status)
        && Object.keys(data).some((key) => !allowedFinalKeys.includes(key))) {
        throw codedError(409, 'This job is finalized and cannot be edited.');
      }
      const next = { ...record, ...data, updatedAt: nowISO() };
      if (has(data, 'notes')) next.internalNotes = data.notes;
      if (next.scheduledDate && next.startTime && next.estimatedDurationMinutes == null) {
        next.estimatedDurationMinutes = 60;
      }
      return next;
    });
    if (!updated) return res.status(404).json({ ok: false, error: 'Job not found.' });

    const customer = updated.customerId ? await crmStore.getById('customers', updated.customerId) : null;
    const payments = await crmStore.readAll('payments');
    const assignments = await crmStore.listAssignments({ jobId: updated.id });
    const responseJob = deriveJobAssignedTo(updated, assignments);
    const warnings = await conflictsForCandidate(responseJob, responseJob.id);
    return res.json({ ok: true, job: jobView(updated, { customer, payments, assignments }), warnings });
  } catch (err) {
    return sendError(res, err, 'Unable to update job.');
  }
}

function jobStatusUpdater(target, body) {
  return (current) => {
    if (current.status === target) return current;
    const allowed = JOB_TRANSITIONS[current.status] || [];
    if (!allowed.includes(target)) {
      throw codedError(409, `Cannot move a job from ${current.status} to ${target}.`);
    }
    const now = nowISO();
    const next = {
      ...current,
      status: target,
      statusHistory: [...(current.statusHistory || []), historyEntry(target)],
      updatedAt: now,
    };

    if (target === 'scheduled') {
      if (has(body, 'scheduledDate')) next.scheduledDate = body.scheduledDate;
      if (has(body, 'startTime')) next.startTime = body.startTime;
      if (has(body, 'estimatedDurationMinutes')) next.estimatedDurationMinutes = body.estimatedDurationMinutes;
      if (!next.scheduledDate || !next.startTime) {
        throw codedError(400, 'A scheduled date and start time are required to schedule a job.');
      }
      if (next.estimatedDurationMinutes == null) next.estimatedDurationMinutes = 60;
    }
    if (target === 'completed') {
      if (has(body, 'finalPrice') && body.finalPrice != null) next.finalPrice = body.finalPrice;
      if (next.finalPrice == null) {
        throw codedError(400, 'Final price is required to complete a job.');
      }
      next.completionDate = body.completionDate || current.completionDate || todayString();
      next.completedAt = now;
    }
    if (target === 'cancelled') next.cancelledAt = now;
    return next;
  };
}

async function updateJobStatus(req, res) {
  try {
    const body = req.body || {};
    const target = String(body.status || '').trim();
    if (!JOB_STATUSES.includes(target)) {
      return res.status(400).json({ ok: false, error: 'Invalid job status.' });
    }
    const { errors, data } = validateJob(body, { partial: true, includeCustomer: false, includeOrigin: false });
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const updated = await crmStore.update('jobs', req.params.id, jobStatusUpdater(target, data));
    if (!updated) return res.status(404).json({ ok: false, error: 'Job not found.' });
    const customer = updated.customerId ? await crmStore.getById('customers', updated.customerId) : null;
    const payments = await crmStore.readAll('payments');
    const assignments = await crmStore.listAssignments({ jobId: updated.id });
    const responseJob = deriveJobAssignedTo(updated, assignments);
    const warnings = await conflictsForCandidate(responseJob, responseJob.id);
    return res.json({ ok: true, job: jobView(updated, { customer, payments, assignments }), warnings });
  } catch (err) {
    return sendError(res, err, 'Unable to update job status.');
  }
}

async function rescheduleJob(req, res) {
  try {
    const body = req.body || {};
    const { errors, data } = validateJob(body, { partial: true, includeCustomer: false, includeOrigin: false });
    if (!data.scheduledDate) errors.scheduledDate = 'Scheduled date is required.';
    if (!data.startTime) errors.startTime = 'Start time is required.';
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const updated = await crmStore.update('jobs', req.params.id, (current) => {
      if (['completed', 'cancelled'].includes(current.status)) {
        throw codedError(409, 'Completed or cancelled jobs cannot be rescheduled.');
      }
      const status = current.status === 'confirmed' ? 'confirmed' : 'scheduled';
      const entry = historyEntry(status, {
        action: 'rescheduled',
        scheduledDate: data.scheduledDate,
        startTime: data.startTime,
      });
      return {
        ...current,
        scheduledDate: data.scheduledDate,
        startTime: data.startTime,
        estimatedDurationMinutes: data.estimatedDurationMinutes == null ? current.estimatedDurationMinutes || 60 : data.estimatedDurationMinutes,
        status,
        statusHistory: [...(current.statusHistory || []), entry],
        updatedAt: nowISO(),
      };
    });
    if (!updated) return res.status(404).json({ ok: false, error: 'Job not found.' });
    const customer = updated.customerId ? await crmStore.getById('customers', updated.customerId) : null;
    const payments = await crmStore.readAll('payments');
    const assignments = await crmStore.listAssignments({ jobId: updated.id });
    const responseJob = deriveJobAssignedTo(updated, assignments);
    const warnings = await conflictsForCandidate(responseJob, responseJob.id);
    return res.json({ ok: true, job: jobView(updated, { customer, payments, assignments }), warnings });
  } catch (err) {
    return sendError(res, err, 'Unable to reschedule job.');
  }
}

async function listPayments(req, res) {
  try {
    const [payments, customers, jobs, quotes] = await Promise.all([
      crmStore.readAll('payments'),
      crmStore.readAll('customers'),
      crmStore.readAll('jobs'),
      crmStore.readAll('quotes'),
    ]);
    const customerById = new Map(customers.map((item) => [item.id, item]));
    const jobById = new Map(jobs.map((item) => [item.id, item]));
    const quoteById = new Map(quotes.map((item) => [item.id, item]));
    const jobId = req.query.jobId || '';
    const quoteId = req.query.quoteId || '';
    const customerId = req.query.customerId || '';
    const kind = req.query.kind || (req.query.status === 'refunded' ? 'refund' : '');
    const filtered = payments
      .map((item) => paymentView(item, {
        customer: customerById.get(item.customerId) || null,
        job: jobById.get(item.jobId) || null,
        quote: quoteById.get(item.quoteId) || null,
      }))
      .filter((payment) => !jobId || payment.jobId === jobId)
      .filter((payment) => !quoteId || payment.quoteId === quoteId)
      .filter((payment) => !customerId || payment.customerId === customerId)
      .filter((payment) => !kind || payment.kind === kind)
      .sort((a, b) => String(b.paymentDate || '').localeCompare(String(a.paymentDate || '')) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return res.json({ ok: true, payments: filtered, count: filtered.length });
  } catch (err) {
    return sendError(res, err, 'Unable to load payments.');
  }
}

async function createPayment(req, res) {
  try {
    const body = req.body || {};
    const { errors, data } = validatePayment(body);
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });
    if (!data.jobId && !data.quoteId && !data.customerId) {
      return res.status(400).json({
        ok: false,
        error: 'Validation failed.',
        errors: { jobId: 'Select a job, quote, or customer for this payment.' },
      });
    }

    let job = null;
    let quote = null;
    let customer = null;
    if (data.jobId) {
      job = await crmStore.getById('jobs', data.jobId);
      if (!job) errors.jobId = 'Job not found.';
    }
    if (data.quoteId) {
      quote = await crmStore.getById('quotes', data.quoteId);
      if (!quote) errors.quoteId = 'Quote not found.';
    }
    if (data.customerId) {
      customer = await crmStore.getById('customers', data.customerId);
      if (!customer) errors.customerId = 'Customer not found.';
    }
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    if (job && quote && job.originQuoteId && job.originQuoteId !== quote.id) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { quoteId: 'Quote does not match the selected job.' } });
    }
    const resolvedCustomerId = data.customerId || (job && job.customerId) || (quote && quote.customerId) || null;
    if (job && resolvedCustomerId && job.customerId !== resolvedCustomerId) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { customerId: 'Customer does not match the selected job.' } });
    }
    if (quote && resolvedCustomerId && quote.customerId !== resolvedCustomerId) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { customerId: 'Customer does not match the selected quote.' } });
    }
    if (resolvedCustomerId && !customer) {
      customer = await crmStore.getById('customers', resolvedCustomerId);
      if (!customer) return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { customerId: 'Customer not found.' } });
    }

    const idempotencyKey = getIdempotencyKey(req, body);
    const now = nowISO();
    const record = {
      id: crmStore.newId(),
      createdAt: now,
      updatedAt: now,
      version: 1,
      jobId: data.jobId || null,
      quoteId: data.quoteId || (job && job.originQuoteId) || null,
      customerId: resolvedCustomerId,
      amount: data.amount,
      kind: data.kind || 'payment',
      method: data.method || 'Other',
      paymentDate: data.paymentDate || todayString(),
      reference: data.reference || '',
      idempotencyKey,
    };
    const result = await crmStore.create('payments', record, {
      uniqueField: idempotencyKey ? 'idempotencyKey' : null,
      uniqueValue: idempotencyKey,
    });

    const payments = await crmStore.readAll('payments');
    const savedJob = job
      ? jobView(job, {
        customer,
        payments,
        assignments: await crmStore.listAssignments({ jobId: job.id }),
      })
      : null;
    const savedQuote = quote ? quoteView(quote, payments) : null;
    return res.status(result.created ? 201 : 200).json({
      ok: true,
      payment: paymentView(result.record, { customer, job, quote }),
      job: savedJob,
      quote: savedQuote,
      deduplicated: !result.created,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to record payment.');
  }
}

async function getPayment(req, res) {
  try {
    const payment = await crmStore.getById('payments', req.params.id);
    if (!payment) return res.status(404).json({ ok: false, error: 'Payment not found.' });
    const customer = payment.customerId ? await crmStore.getById('customers', payment.customerId) : null;
    const job = payment.jobId ? await crmStore.getById('jobs', payment.jobId) : null;
    const quote = payment.quoteId ? await crmStore.getById('quotes', payment.quoteId) : null;
    return res.json({ ok: true, payment: paymentView(payment, { customer, job, quote }) });
  } catch (err) {
    return sendError(res, err, 'Unable to load payment.');
  }
}

async function updatePayment(req, res) {
  try {
    const current = await crmStore.getById('payments', req.params.id);
    if (!current) return res.status(404).json({ ok: false, error: 'Payment not found.' });
    const { errors, data } = validatePayment(req.body || {}, { partial: true });
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const picked = {};
    for (const key of ['amount', 'kind', 'method', 'paymentDate', 'reference']) {
      if (has(data, key)) picked[key] = data[key];
    }
    const updated = await crmStore.update('payments', req.params.id, (record) => ({
      ...record,
      ...picked,
      updatedAt: nowISO(),
    }));
    if (!updated) return res.status(404).json({ ok: false, error: 'Payment not found.' });
    const customer = updated.customerId ? await crmStore.getById('customers', updated.customerId) : null;
    const job = updated.jobId ? await crmStore.getById('jobs', updated.jobId) : null;
    const quote = updated.quoteId ? await crmStore.getById('quotes', updated.quoteId) : null;
    return res.json({ ok: true, payment: paymentView(updated, { customer, job, quote }) });
  } catch (err) {
    return sendError(res, err, 'Unable to update payment.');
  }
}

function parseDateRange(query) {
  const from = query.from || '';
  const to = query.to || '';
  const errors = {};
  if (from && !isValidDateOnly(from)) errors.from = 'Invalid from date.';
  if (to && !isValidDateOnly(to)) errors.to = 'Invalid to date.';
  if (from && to && from > to) errors.to = 'To date must be on or after from date.';
  return { errors, from, to };
}

function inRange(value, from, to) {
  if (!value) return !from && !to;
  const date = String(value).slice(0, 10);
  if (from && date < from) return false;
  if (to && date > to) return false;
  return true;
}

async function getOverview(req, res) {
  try {
    const { errors, from, to } = parseDateRange(req.query || {});
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    const [customers, rawLeads, quotes, jobs, payments, submissions, assignments] = await Promise.all([
      crmStore.readAll('customers'),
      crmStore.readAll('leads'),
      crmStore.readAll('quotes'),
      crmStore.readAll('jobs'),
      crmStore.readAll('payments'),
      submissionStore.readAll(),
      crmStore.readAll('assignments'),
    ]);
    const customerById = new Map(customers.map((item) => [item.id, item]));
    const leadViews = rawLeads.map(leadView);
    const convertedLegacyIds = new Set(leadViews.map((lead) => lead.legacySubmissionId).filter(Boolean));
    const legacyViews = submissions
      .map((item) => submissionStore.normalizeSubmission(item))
      .filter((item) => item && typeof item === 'object' && item.id && !convertedLegacyIds.has(item.id) && item.status !== 'deleted')
      .map(legacyVirtualLead);
    const allLeads = [...leadViews, ...legacyViews];
    const quoteViews = quotes.map((item) => quoteView(item, payments));
    const jobViews = jobs.map((item) => jobView(item, { customer: customerById.get(item.customerId) || null, payments, assignments }));
    const today = todayString();

    const newLeads = allLeads.filter((lead) => lead.status === 'new' && inRange(lead.createdAt, from, to)).length;
    const quotesAwaiting = quoteViews.filter((quote) => (
      ['draft', 'sent'].includes(quote.status)
      && (!quote.expiryDate || quote.expiryDate >= today)
      && inRange(quote.createdAt, from, to)
    )).length;
    const acceptedQuotes = quoteViews.filter((quote) => quote.status === 'accepted' && inRange(quote.createdAt, from, to)).length;
    const acceptedQuoteValueCents = quoteViews
      .filter((quote) => quote.status === 'accepted' && inRange(quote.createdAt, from, to))
      .reduce((sum, quote) => sum + toCents(quote.estimatedPrice), 0);
    const sentQuoteValueCents = quoteViews
      .filter((quote) => ['draft', 'sent'].includes(quote.status) && inRange(quote.createdAt, from, to))
      .reduce((sum, quote) => sum + toCents(quote.estimatedPrice), 0);

    const upcomingJobs = jobViews
      .filter((job) => ['scheduled', 'confirmed'].includes(job.status) && job.scheduledDate && job.scheduledDate >= today)
      .filter((job) => inRange(job.scheduledDate, from, to))
      .sort((a, b) => String(a.scheduledDate).localeCompare(String(b.scheduledDate)) || String(a.startTime || '').localeCompare(String(b.startTime || '')));
    const jobsInProgress = jobViews.filter((job) => job.status === 'in_progress' && inRange(job.scheduledDate || job.createdAt, from, to)).length;
    const completedJobsList = jobViews.filter((job) => job.status === 'completed' && inRange(job.completionDate || job.completedAt || job.updatedAt, from, to));
    const cancelledJobs = jobViews.filter((job) => job.status === 'cancelled' && inRange(job.cancelledAt || job.updatedAt, from, to)).length;
    const completedRevenueCents = completedJobsList.reduce((sum, job) => sum + toCents(job.finalPrice), 0);

    let outstandingCents = 0;
    for (const job of jobViews) {
      if (job.status === 'cancelled') continue;
      if (from || to) {
        const relevantDate = job.scheduledDate || job.createdAt;
        if (relevantDate && !inRange(relevantDate, from, to)) continue;
      }
      outstandingCents += toCents(job.outstandingBalance);
    }
    const jobOriginQuoteIds = new Set(jobViews.map((job) => job.originQuoteId).filter(Boolean));
    for (const quote of quoteViews) {
      if (quote.status !== 'accepted' || jobOriginQuoteIds.has(quote.id)) continue;
      if (!inRange(quote.createdAt, from, to)) continue;
      outstandingCents += toCents(quote.outstandingBalance);
    }

    return res.json({
      ok: true,
      generatedAt: nowISO(),
      metrics: {
        newLeads,
        quotesAwaitingResponse: quotesAwaiting,
        acceptedQuotes,
        upcomingJobs: upcomingJobs.length,
        jobsInProgress,
        completedJobs: completedJobsList.length,
        cancelledJobs,
        outstandingBalances: fromCents(outstandingCents),
        completedRevenue: fromCents(completedRevenueCents),
        acceptedQuoteValue: fromCents(acceptedQuoteValueCents),
        sentQuoteValue: fromCents(sentQuoteValueCents),
      },
      upcomingJobs: upcomingJobs.slice(0, 10),
    });
  } catch (err) {
    return sendError(res, err, 'Unable to load overview.');
  }
}

async function getCalendar(req, res) {
  try {
    const { errors, from, to } = parseDateRange(req.query || {});
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });
    if (!from || !to) {
      return res.status(400).json({
        ok: false,
        error: 'Validation failed.',
        errors: { from: 'From date is required.', to: 'To date is required.' },
      });
    }
    const [jobs, payments, customers, assignments] = await Promise.all([
      crmStore.readAll('jobs'),
      crmStore.readAll('payments'),
      crmStore.readAll('customers'),
      crmStore.readAll('assignments'),
    ]);
    const customerById = new Map(customers.map((item) => [item.id, item]));
    const scheduled = jobs
      .map((item) => jobView(item, { customer: customerById.get(item.customerId) || null, payments, assignments }))
      .filter((job) => job.scheduledDate && job.scheduledDate >= from && job.scheduledDate <= to)
      .sort((a, b) => String(a.scheduledDate).localeCompare(String(b.scheduledDate)) || String(a.startTime || '').localeCompare(String(b.startTime || '')));
    return res.json({ ok: true, from, to, jobs: scheduled, count: scheduled.length });
  } catch (err) {
    return sendError(res, err, 'Unable to load calendar.');
  }
}

// ===== Contracts =====

const CONTRACT_STATUSES = crmStore.COLLECTIONS.contracts.statuses;
const PRICING_MODELS = ['per_visit', 'per_period'];
const BILLING_FREQUENCIES = ['weekly', 'biweekly', 'monthly', 'quarterly'];
const DAYS_OF_WEEK = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

const CONTRACT_TRANSITIONS = {
  draft: ['active', 'cancelled'],
  active: ['paused', 'completed', 'cancelled'],
  paused: ['active', 'completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

const CONTRACT_SCHEDULING_FIELDS = ['cleaningDays', 'preferredTime', 'estimatedDurationMinutes', 'startDate', 'endDate', 'priceCents', 'pricingModel'];

function validateContract(bodyInput, { partial = false } = {}) {
  const body = { ...(bodyInput || {}) };
  const errors = {};
  const data = {};

  valString(errors, data, body, 'customerId', { max: 120 });
  if (data.customerId === '') data.customerId = null;

  valString(errors, data, body, 'businessName', { max: 200, required: !partial });
  valString(errors, data, body, 'contactName', { max: 160, required: !partial });
  valString(errors, data, body, 'contactPhone', { max: 40 });
  valString(errors, data, body, 'contactEmail', { max: 254 });
  valString(errors, data, body, 'cleaningAddress', { max: 500, required: !partial });
  valString(errors, data, body, 'billingAddress', { max: 500 });
  valDate(errors, data, body, 'startDate', { required: !partial });
  valDate(errors, data, body, 'endDate');
  valEnum(errors, data, body, 'pricingModel', PRICING_MODELS, { required: !partial });
  valInt(errors, data, body, 'priceCents', { min: 0, max: 10000000, required: !partial });
  valEnum(errors, data, body, 'billingFrequency', BILLING_FREQUENCIES, { required: !partial });

  if (has(body, 'cleaningDays')) {
    const days = body.cleaningDays;
    if (Array.isArray(days) && days.length > 0 && days.every((d) => DAYS_OF_WEEK.includes(d))) {
      data.cleaningDays = [...new Set(days)];
    } else if (days === null || days === undefined) {
      data.cleaningDays = null;
    } else {
      errors.cleaningDays = 'Cleaning days must be a non-empty array of weekday codes.';
    }
  }

  valTime(errors, data, body, 'preferredTime');
  valInt(errors, data, body, 'estimatedDurationMinutes', { min: 1, max: 1440 });
  valInt(errors, data, body, 'employeeCount', { min: 1, max: 50 });
  valString(errors, data, body, 'instructions', { max: 2000 });

  if (!partial) {
    ensureDefaults(data, {
      customerId: null,
      businessName: '',
      contactName: '',
      contactPhone: '',
      contactEmail: '',
      cleaningAddress: '',
      billingAddress: '',
      startDate: null,
      endDate: null,
      pricingModel: 'per_visit',
      priceCents: 0,
      billingFrequency: 'weekly',
      cleaningDays: ['mon', 'tue', 'wed', 'thu', 'fri'],
      preferredTime: null,
      estimatedDurationMinutes: null,
      employeeCount: null,
      instructions: '',
    });
  }

  validateEmailPhone(errors, { phone: data.contactPhone || '', email: data.contactEmail || '' });

  if (data.startDate && data.endDate && data.endDate < data.startDate) {
    errors.endDate = 'End date must be on or after start date.';
  }

  if (data.priceCents != null && data.priceCents <= 0) {
    errors.priceCents = 'Price must be greater than zero.';
  }

  return { errors, data };
}

function contractView(record) {
  const contract = crmStore.normalizeRecord('contracts', record);
  return {
    ...contract,
    customerId: contract.customerId || null,
    businessName: contract.businessName || '',
    contactName: contract.contactName || '',
    contactPhone: contract.contactPhone || '',
    contactEmail: contract.contactEmail || '',
    cleaningAddress: contract.cleaningAddress || '',
    billingAddress: contract.billingAddress || '',
    startDate: contract.startDate || null,
    endDate: contract.endDate || null,
    pricingModel: PRICING_MODELS.includes(contract.pricingModel) ? contract.pricingModel : 'per_visit',
    priceCents: Number(contract.priceCents || 0),
    billingFrequency: BILLING_FREQUENCIES.includes(contract.billingFrequency) ? contract.billingFrequency : 'weekly',
    cleaningDays: Array.isArray(contract.cleaningDays) ? contract.cleaningDays : ['mon', 'tue', 'wed', 'thu', 'fri'],
    preferredTime: contract.preferredTime || null,
    estimatedDurationMinutes: contract.estimatedDurationMinutes == null ? null : Number(contract.estimatedDurationMinutes),
    employeeCount: contract.employeeCount == null ? null : Number(contract.employeeCount),
    instructions: contract.instructions || '',
    lastGeneratedThrough: contract.lastGeneratedThrough || null,
    statusHistory: Array.isArray(contract.statusHistory) ? contract.statusHistory : [],
  };
}

function contractStatusUpdater(target) {
  return (current) => {
    if (current.status === target) return current;
    const allowed = CONTRACT_TRANSITIONS[current.status] || [];
    if (!allowed.includes(target)) {
      throw codedError(409, `Cannot move a contract from ${current.status} to ${target}.`);
    }
    // Block status changes while a generation lock is held by another attempt
    const lock = current.generationLock;
    if (lock && !crmStore.isGenerationLockExpired(lock)) {
      throw codedError(409, 'Generation in progress, retry later.');
    }
    const now = nowISO();
    return {
      ...current,
      status: target,
      statusHistory: [...(current.statusHistory || []), historyEntry(target)],
      updatedAt: now,
    };
  };
}

function addDays(date, days) {
  const result = new Date(date);
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

function generateEligibleDates(contract, horizonDays = 30) {
  const today = new Date();
  today.setUTCHours(0, 0, 0, 0);
  const todayStr = today.toISOString().slice(0, 10);
  const horizonEnd = new Date(today);
  horizonEnd.setUTCDate(horizonEnd.getUTCDate() + horizonDays);
  const horizonEndStr = horizonEnd.toISOString().slice(0, 10);

  const cleaningDays = contract.cleaningDays || ['mon', 'tue', 'wed', 'thu', 'fri'];
  const startDate = contract.startDate || todayStr;
  const endContractDate = contract.endDate || horizonEndStr;

  const dates = [];
  let current = new Date(today);
  while (true) {
    const dateStr = current.toISOString().slice(0, 10);
    if (dateStr > horizonEndStr) break;
    if (dateStr < startDate) {
      current = addDays(current, 1);
      continue;
    }
    if (dateStr > endContractDate) break;

    const dayCode = DAYS_OF_WEEK[current.getUTCDay()];
    if (cleaningDays.includes(dayCode)) {
      dates.push(dateStr);
    }
    current = addDays(current, 1);
  }
  return dates;
}

function isJobProtected(job, assignments) {
  const protectedStatuses = ['completed', 'in_progress', 'confirmed', 'cancelled', 'no_show'];
  if (protectedStatuses.includes(job.status)) return true;
  // Use the authoritative derived assignment state, not the stale stored
  // `jobs.assignedTo` projection. A job is protected from contract
  // cancellation when it has an accepted assignment.
  const assignedTo = Array.isArray(assignments)
    ? crmStore.deriveAssignedToFromAssignments(assignments, job.id)
    : job.assignedTo || '';
  if (assignedTo && String(assignedTo).trim() !== '') return true;
  return false;
}

function buildContractJob(contract, dateStr) {
  const isScheduled = Boolean(contract.preferredTime);
  const status = isScheduled ? 'scheduled' : 'unscheduled';
  const jobId = `contract_${contract.id}_${dateStr.replace(/-/g, '')}`;

  return {
    id: jobId,
    createdAt: nowISO(),
    updatedAt: nowISO(),
    version: 1,
    status,
    statusHistory: [historyEntry(status)],
    customerId: contract.customerId || null,
    originContractId: contract.id,
    generatedFromContract: true,
    contractPricingModel: contract.pricingModel,
    contractPriceCents: contract.priceCents,
    service: 'Commercial Cleaning',
    serviceAddress: contract.cleaningAddress,
    scheduledDate: dateStr,
    startTime: contract.preferredTime || null,
    estimatedDurationMinutes: contract.estimatedDurationMinutes || null,
    assignedTo: '',
    instructions: contract.instructions || '',
    notes: '',
    internalNotes: '',
    quotedAmount: contract.pricingModel === 'per_visit' ? contract.priceCents / 100 : 0,
    depositAmount: 0,
    finalPrice: null,
    completionDate: null,
    completedAt: null,
    cancelledAt: null,
  };
}

async function listContracts(req, res) {
  try {
    const records = await crmStore.readAll('contracts');
    const search = req.query.search || '';
    const status = req.query.status || '';
    const customerId = req.query.customerId || '';

    const filtered = records
      .map(contractView)
      .filter((c) => !status || c.status === status)
      .filter((c) => !customerId || c.customerId === customerId)
      .filter((c) => searchMatches(
        [c.businessName, c.contactName, c.contactPhone, c.contactEmail, c.cleaningAddress, c.billingAddress, c.instructions],
        search
      ))
      .sort(sortByUpdatedDesc);

    return res.json({ ok: true, contracts: filtered, count: filtered.length });
  } catch (err) {
    return sendError(res, err, 'Unable to load contracts.');
  }
}

async function createContract(req, res) {
  try {
    const body = req.body || {};
    const { errors, data } = validateContract(body);
    if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });

    if (data.customerId) {
      const customer = await assertCustomerExists(errors, data.customerId);
      if (Object.keys(errors).length) return res.status(400).json({ ok: false, error: 'Validation failed.', errors });
    }

    const idempotencyKey = getIdempotencyKey(req, body);
    const now = nowISO();
    const record = {
      id: crmStore.newId(),
      createdAt: now,
      updatedAt: now,
      version: 1,
      status: 'draft',
      statusHistory: [historyEntry('draft')],
      ...data,
      lastGeneratedThrough: null,
      idempotencyKey,
    };

    const result = await crmStore.create('contracts', record, {
      uniqueField: idempotencyKey ? 'idempotencyKey' : null,
      uniqueValue: idempotencyKey,
    });

    return res.status(result.created ? 201 : 200).json({
      ok: true,
      contract: contractView(result.record),
      deduplicated: !result.created,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to create contract.');
  }
}

async function getContract(req, res) {
  try {
    const contract = await crmStore.getById('contracts', req.params.id);
    if (!contract) return res.status(404).json({ ok: false, error: 'Contract not found.' });

    const jobs = await crmStore.readAll('jobs');
    const assignments = await crmStore.readAll('assignments');
    const contractJobs = jobs
      .filter((job) => job.originContractId === contract.id)
      .map((job) => jobView(crmStore.normalizeRecord('jobs', job), { assignments }));

    return res.json({
      ok: true,
      contract: contractView(contract),
      jobs: contractJobs,
    });
  } catch (err) {
    return sendError(res, err, 'Unable to load contract.');
  }
}

async function updateContract(req, res) {
  let claim = null;
  let ownerToken = null;
  let fence = null;
  let response = null;
  let failure = null;

  try {
    const body = req.body || {};
    const { errors, data } = validateContract(body, { partial: true });
    if (Object.keys(errors).length) {
      response = { status: 400, body: { ok: false, error: 'Validation failed.', errors } };
    } else {
      if (data.customerId) await assertCustomerExists(errors, data.customerId);
      if (Object.keys(errors).length) {
        response = { status: 400, body: { ok: false, error: 'Validation failed.', errors } };
      } else {
        const schedulingFieldsChanged = CONTRACT_SCHEDULING_FIELDS.some((field) => has(data, field));

        // Acquire the generation lock BEFORE mutating the contract. The claim is the
        // fencing token for this edit; it fails with 409 when a generation attempt
        // currently owns the lock, so a scheduling edit can never interleave with a
        // generation that is reading/creating jobs. Every contract status is allowed
        // here so edits remain possible regardless of status.
        claim = await crmStore.claimGenerationLock(req.params.id, {
          allowedStatuses: CONTRACT_STATUSES,
          ttlMs: GENERATION_LOCK_TTL_MS,
        });
        if (!claim.ok) {
          response = claim.reason === 'not_found'
            ? { status: 404, body: { ok: false, error: 'Contract not found.' } }
            : { status: 409, body: { ok: false, error: 'Generation in progress, retry later.' } };
        } else {
          ownerToken = claim.ownerToken;
          fence = claim.fence;

          // Re-read the current contract after acquiring the lock so the write never
          // bases itself on a pre-claim snapshot. The authoritative read happens again
          // inside the updater below; this read catches a concurrent delete with a 404.
          const current = await crmStore.getById('contracts', req.params.id);
          if (!current) {
            response = { status: 404, body: { ok: false, error: 'Contract not found.' } };
          } else {
            const updated = await crmStore.update('contracts', req.params.id, (record) => {
              // Fencing: only the current lock owner may write. If generation replaced
              // or cleared our lock (e.g. after expiry), abort instead of overwriting
              // a newer scheduling decision.
              const lock = record.generationLock;
              if (!lock || lock.ownerToken !== ownerToken || Number(lock.fence) !== Number(fence)) {
                throw codedError(409, 'Generation in progress, retry later.');
              }
              const next = { ...record, ...data, updatedAt: nowISO() };

              if (has(data, 'startDate') && data.startDate && has(data, 'endDate') && data.endDate && data.endDate < data.startDate) {
                throw codedError(400, 'End date must be on or after start date.');
              }
              if (has(data, 'priceCents') && data.priceCents <= 0) {
                throw codedError(400, 'Price must be greater than zero.');
              }
              return next;
            });

            if (!updated) {
              response = { status: 404, body: { ok: false, error: 'Contract not found.' } };
            } else {
              if (schedulingFieldsChanged) {
                // Hold the lock through the scheduling sync so generation cannot create or
                // cancel jobs between this contract write and the job reconciliation.
                await syncContractJobs(updated.id, updated, ownerToken, fence);
              }
              response = { status: 200, body: { ok: true, contract: contractView(updated) } };
            }
          }
        }
      }
    }
  } catch (err) {
    failure = err;
  } finally {
    // Release only the lock this request acquired, and only with its exact
    // ownerToken/fence. releaseGenerationLock is ownership-checked, so a lock
    // that generation already replaced is left untouched. The TTL is a safety
    // net if release ever fails; it must never mask the original response. The
    // response is sent only after this release completes, so a caller observing
    // the result never sees a still-held lock from a finished request.
    if (claim && claim.ok) {
      try {
        await crmStore.releaseGenerationLock(req.params.id, { ownerToken, fence });
      } catch (releaseErr) {
        console.error('[crm] failed to release contract generation lock:', releaseErr.message);
      }
    }
  }

  if (failure) return sendError(res, failure, 'Unable to update contract.');
  if (response) return res.status(response.status).json(response.body);
  return res.status(500).json({ ok: false, error: 'Unable to update contract.' });
}

async function assertContractGenerationOwnership(contractId, ownerToken, fence) {
  const contracts = await crmStore.readAll('contracts');
  const contract = contracts.find((record) => record && record.id === contractId);
  const lock = contract && contract.generationLock;
  if (!lock
    || lock.ownerToken !== ownerToken
    || Number(lock.fence) !== Number(fence)
    || crmStore.isGenerationLockExpired(lock)) {
    throw codedError(409, 'Generation in progress, retry later.');
  }
}

function leaseRejectionError(reason) {
  // Lease/ownership failures mean another owner took over (or the lease
  // expired): the caller is stale and must stop writing immediately.
  if (reason === 'ownership_mismatch' || reason === 'expired' || reason === 'invalid_lock'
    || reason === 'invalid_status') {
    return codedError(409, 'Generation in progress, retry later.');
  }
  if (reason === 'not_found') {
    return codedError(404, 'Contract not found.');
  }
  // contract_mismatch / origin_mismatch / invalid_id / invalid_field are
  // invariant violations of the deterministic-job contract, not races.
  return codedError(500, 'Unable to reconcile contract jobs.');
}

async function syncContractJobs(contractId, contract, ownerToken, fence) {
  // Reconciliation is fenced by the contract generation lease. A stale owner
  // (or an expired lease) must not cancel or create jobs after another owner
  // has taken over, so every phase re-checks ownership and every individual
  // write goes through the lease-guarded storage APIs, which re-verify the
  // lock (ownerToken + fence + expiry) atomically at insertion/update time.
  await assertContractGenerationOwnership(contractId, ownerToken, fence);

  const dates = generateEligibleDates(contract);
  const dateSet = new Set(dates);

  const jobs = await crmStore.readAll('jobs');
  const contractJobs = jobs.filter((job) => job.originContractId === contractId);
  const assignments = await crmStore.readAll('assignments');

  await assertContractGenerationOwnership(contractId, ownerToken, fence);

  // Cancellation phase: jobs whose dates fell out of the schedule are cancelled
  // through cancelContractJobLease. Protected jobs (completed/in_progress/
  // confirmed/no_show or assigned) are refused by storage with reason
  // 'protected' and left untouched; already-cancelled jobs return
  // cancelled:false idempotently.
  for (const jobRecord of contractJobs) {
    const job = crmStore.normalizeRecord('jobs', jobRecord);
    const jobDate = job.scheduledDate;

    if (isJobProtected(job, assignments)) continue;

    if (jobDate && !dateSet.has(jobDate)) {
      const result = await crmStore.cancelContractJobLease(job.id, {
        contractId,
        ownerToken,
        fence,
        assignments,
      });
      if (result.ok) continue;
      if (result.reason === 'not_found') continue; // already gone; idempotent
      throw leaseRejectionError(result.reason);
    }
  }

  await assertContractGenerationOwnership(contractId, ownerToken, fence);

  // Creation phase: missing dates are created through createContractJobLease,
  // which is idempotent for same-contract duplicates (created:false) and
  // verifies ownership/expiry/version/status per write.
  let expectedVersion = Number(contract.version);
  let retriedVersion = false;
  for (const dateStr of dates) {
    const jobId = `contract_${contractId}_${dateStr.replace(/-/g, '')}`;
    const existing = contractJobs.find((j) => j.id === jobId);
    if (existing) continue;

    const jobRecord = buildContractJob(contract, dateStr);
    let result = await crmStore.createContractJobLease(jobRecord, {
      contractId,
      ownerToken,
      fence,
      expectedVersion,
      allowedStatuses: CONTRACT_STATUSES,
    });

    if (!result.ok && result.reason === 'version_conflict' && !retriedVersion) {
      // The contract version moved (e.g. a concurrent bookkeeping write under
      // the same lease). Re-read once and retry with the fresh version; the
      // lease ownership check inside storage still guards against takeover.
      const current = await crmStore.getById('contracts', contractId);
      if (!current) throw codedError(404, 'Contract not found.');
      const lock = current.generationLock;
      if (!lock || lock.ownerToken !== ownerToken || Number(lock.fence) !== Number(fence)
        || crmStore.isGenerationLockExpired(lock)) {
        throw codedError(409, 'Generation in progress, retry later.');
      }
      expectedVersion = Number(current.version);
      retriedVersion = true;
      result = await crmStore.createContractJobLease(jobRecord, {
        contractId,
        ownerToken,
        fence,
        expectedVersion,
        allowedStatuses: CONTRACT_STATUSES,
      });
    }

    if (result.ok) continue; // created or idempotent duplicate
    throw leaseRejectionError(result.reason);
  }
}

async function updateContractStatus(req, res) {
  try {
    const body = req.body || {};
    const target = String(body.status || '').trim();
    if (!CONTRACT_STATUSES.includes(target)) {
      return res.status(400).json({ ok: false, error: 'Invalid contract status.' });
    }

    const updated = await crmStore.update('contracts', req.params.id, contractStatusUpdater(target));
    if (!updated) return res.status(404).json({ ok: false, error: 'Contract not found.' });

    return res.json({ ok: true, contract: contractView(updated) });
  } catch (err) {
    return sendError(res, err, 'Unable to update contract status.');
  }
}

async function generateJobs(req, res) {
  let claimResult = null;
  let ownerToken = null;
  let fence = null;
  let contractId = null;
  let generationError = null;
  let response = null;

  try {
    const contract = await crmStore.getById('contracts', req.params.id);
    if (!contract) {
      response = { status: 404, body: { ok: false, error: 'Contract not found.' } };
    } else {
      contractId = contract.id;

      // Claim the generation lock via the storage layer. Default policy is active-only;
      // the claim atomically verifies version/status/expiry and returns ownerToken + fence.
      claimResult = await crmStore.claimGenerationLock(contractId, {
        allowedStatuses: ['active'],
        ttlMs: GENERATION_LOCK_TTL_MS,
      });
      if (!claimResult.ok) {
        if (claimResult.reason === 'not_found') {
          response = { status: 404, body: { ok: false, error: 'Contract not found.' } };
        } else if (claimResult.reason === 'invalid_status') {
          response = { status: 409, body: { ok: false, error: 'Only active contracts can generate jobs.' } };
        } else {
          response = { status: 409, body: { ok: false, error: 'Generation in progress, retry later.' } };
        }
      } else {
        ownerToken = claimResult.ownerToken;
        fence = claimResult.fence;
        const claimed = claimResult.contract;

        const dates = generateEligibleDates(claimed);

        // Read existing jobs once to deduplicate before batch creation
        const existingJobs = await crmStore.readAll('jobs');
        const existingJobIds = new Set(existingJobs.filter((j) => j.originContractId === contractId).map((j) => j.id));

        const jobRecords = [];
        const skippedIds = [];
        for (const dateStr of dates) {
          const jobId = `contract_${contractId}_${dateStr.replace(/-/g, '')}`;
          if (existingJobIds.has(jobId)) {
            skippedIds.push(jobId);
          } else {
            jobRecords.push(buildContractJob(claimed, dateStr));
          }
        }

        // Batch-create with insertion-time fencing validation on every job.
        // Each insertion atomically verifies: contract active, version matches fence,
        // lock held by this attempt, lock not expired, and job ID unique.
        const result = jobRecords.length > 0
          ? await crmStore.createMany('jobs', jobRecords, {
              uniqueField: 'id',
              generationContext: {
                contractId: contractId,
                contractKey: crmStore.COLLECTIONS.contracts.key,
                ownerToken,
                fence,
              },
            })
          : { created: [], skipped: [] };

        const lastGeneratedThrough = dates.length > 0 ? dates[dates.length - 1] : null;
        const updatedContract = await crmStore.update('contracts', contractId, (current) => {
          // Fence the bookkeeping write with the same lease that guarded job creation.
          // If the lease was replaced (e.g. after expiry) this attempt is stale and
          // must not overwrite lastGeneratedThrough or bump the version over the
          // replacement owner's write. The release in finally is ownership-checked
          // and will leave the replacement lock intact.
          const lock = current.generationLock;
          if (!lock || lock.ownerToken !== ownerToken || Number(lock.fence) !== Number(fence)) {
            throw codedError(409, 'Generation in progress, retry later.');
          }
          return {
            ...current,
            lastGeneratedThrough,
            updatedAt: nowISO(),
            version: current.version + 1,
          };
        });

        if (!updatedContract) {
          response = { status: 404, body: { ok: false, error: 'Contract not found.' } };
        } else {
          const assignments = await crmStore.readAll('assignments');
          response = {
            status: 200,
            body: {
              ok: true,
              contract: contractView(updatedContract),
              generated: result.created.map((j) => jobView(crmStore.normalizeRecord('jobs', j), { assignments })),
              skipped: skippedIds.length + (result.skipped || []).length,
              totalEligible: dates.length,
            },
          };
        }
      }
    }
  } catch (err) {
    generationError = err;
  } finally {
    // Release the lock only when this attempt successfully claimed it, using the
    // exact ownerToken and fence from the claim. If claim failed, never release.
    // The release completes before the response is sent, so a caller observing a
    // 200 response sees a contract whose lock has already been released.
    if (claimResult && claimResult.ok) {
      try {
        await crmStore.releaseGenerationLock(contractId, { ownerToken, fence });
      } catch (releaseErr) {
        // Preserve the original generation error; only record a release failure
        // when there is no generation error to report. Do not silently hide a
        // lock-ownership failure when generation itself succeeded.
        if (!generationError) generationError = releaseErr;
      }
    }
  }

  if (generationError) {
    return sendError(res, generationError, 'Unable to generate jobs.');
  }
  return res.status(response.status).json(response.body);
}

// ===== Phase C2 Step 3: employee assignments (admin only) =====

async function assignEmployees(req, res) {
  try {
    const job = await crmStore.getById('jobs', req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: 'Job not found.' });

    const jobRecord = crmStore.normalizeRecord('jobs', job);
    if (jobRecord.status === 'completed' || jobRecord.status === 'cancelled') {
      return res.status(409).json({ ok: false, error: 'Cannot assign employees to a completed or cancelled job.' });
    }

    const body = req.body || {};
    if (!Array.isArray(body.employeeIds)) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { employeeIds: 'employeeIds must be an array.' } });
    }
    if (body.employeeIds.length === 0) {
      return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { employeeIds: 'employeeIds must not be empty.' } });
    }

    const seen = new Set();
    for (const employeeId of body.employeeIds) {
      if (typeof employeeId !== 'string') {
        return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { employeeIds: 'employeeIds must contain strings.' } });
      }
      if (seen.has(employeeId)) {
        return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { employeeIds: 'Duplicate employee IDs in request.' } });
      }
      seen.add(employeeId);
    }

    const employees = await crmStore.readAll('employees');
    const employeeById = new Map();
    for (const emp of employees) {
      employeeById.set(emp.id, emp);
    }
    for (const employeeId of body.employeeIds) {
      const emp = employeeById.get(employeeId);
      if (!emp) {
        return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { employeeIds: `Employee ${employeeId} not found.` } });
      }
      const empRecord = crmStore.normalizeRecord('employees', emp);
      if (empRecord.status !== 'active') {
        return res.status(400).json({ ok: false, error: 'Validation failed.', errors: { employeeIds: `Employee ${employeeId} is not active.` } });
      }
    }

    const now = new Date().toISOString();
    const records = body.employeeIds.map((employeeId) => ({
      jobId: req.params.id,
      employeeId,
      assignedBy: 'admin',
      assignedAt: now,
    }));

    const result = await crmStore.createAssignments(records);
    if (!result.ok) {
      if (result.reason === 'duplicate_active') {
        return res.status(409).json({ ok: false, error: 'One or more employees already have an active assignment for this job.', record: result.record });
      }
      if (result.reason === 'invalid_field') {
        return res.status(400).json({ ok: false, error: 'Validation failed.' });
      }
      return res.status(500).json({ ok: false, error: 'Unable to create assignments.' });
    }

    return res.status(201).json({ ok: true, assignments: result.created.map((c) => c.record) });
  } catch (err) {
    return sendError(res, err, 'Unable to assign employees.');
  }
}

async function listJobAssignments(req, res) {
  try {
    const job = await crmStore.getById('jobs', req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: 'Job not found.' });

    const assignments = await crmStore.listAssignments({ jobId: req.params.id });

    const employees = await crmStore.readAll('employees');
    const employeeById = new Map();
    for (const emp of employees) {
      const view = crmStore.sanitizeEmployee(crmStore.normalizeRecord('employees', emp));
      const firstName = view.firstName || '';
      const lastName = view.lastName || '';
      const fallbackName = view.name || '';
      const displayName = (firstName || lastName) ? `${firstName} ${lastName}`.trim() : fallbackName;
      employeeById.set(view.id, {
        id: view.id,
        name: displayName,
        email: view.email || '',
        phone: view.phone || '',
        status: view.status,
      });
    }

    const enriched = assignments.map((a) => {
      const emp = employeeById.get(a.employeeId);
      return {
        ...a,
        employee: emp || null,
      };
    });

    return res.json({ ok: true, assignments: enriched, count: enriched.length });
  } catch (err) {
    return sendError(res, err, 'Unable to load assignments.');
  }
}

async function cancelAssignment(req, res) {
  try {
    const result = await crmStore.cancelAssignment(req.params.id);
    if (!result.ok) {
      if (result.reason === 'not_found') {
        return res.status(404).json({ ok: false, error: 'Assignment not found.' });
      }
      if (result.reason === 'invalid_status') {
        return res.status(409).json({ ok: false, error: 'This assignment cannot be cancelled.' });
      }
      return res.status(500).json({ ok: false, error: 'Unable to cancel assignment.' });
    }
    return res.json({ ok: true, assignment: result.record });
  } catch (err) {
    return sendError(res, err, 'Unable to cancel assignment.');
  }
}

module.exports = {
  assignEmployees,
  cancelAssignment,
  listJobAssignments,
  createCustomer,
  createJob,
  createLead,
  createPayment,
  createQuote,
  createContract,
  createWebsiteLead,
  convertLeadToQuote,
  convertQuoteToJob,
  convertSubmissionToLead,
  generateJobs,
  getCalendar,
  getContract,
  getCustomer,
  getJob,
  getLead,
  getOverview,
  getPayment,
  getQuote,
  listContracts,
  listCustomers,
  listJobs,
  listLeads,
  listPayments,
  listQuotes,
  rescheduleJob,
  updateContract,
  updateContractStatus,
  updateCustomer,
  updateJob,
  updateJobStatus,
  updateLead,
  updateLeadStatus,
  updatePayment,
  updateQuote,
  updateQuoteStatus,
  jobView,
  isJobProtected,
};
