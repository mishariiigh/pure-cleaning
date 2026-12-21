const submissionStore = require('../models/submissionStore');
const { createWebsiteLead } = require('./crmController');
const { sendQuoteNotification } = require('../utils/mailer');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const VALID_SERVICES = [
  'Residential Cleaning',
  'Commercial Cleaning',
  'Deep Cleaning',
  'Move In / Move Out',
  'Recurring Plan',
];

const QUOTE_STATUSES = submissionStore.QUOTE_STATUSES;
const NOTES_MAX_LENGTH = 5000;

// Allowed forward/backward status changes. Deleting is handled as a status
// change to 'deleted' (soft delete) or via the dedicated DELETE endpoint;
// restoring a deleted quote is only possible through the restore endpoint.
// 'new' is reachable again from 'accepted'/'declined' so an accidental action
// can be undone, which the dashboard UI relies on.
const STATUS_TRANSITIONS = {
  new: ['accepted', 'declined', 'deleted'],
  accepted: ['in_progress', 'declined', 'new', 'deleted'],
  in_progress: ['completed', 'deleted'],
  completed: ['deleted'],
  declined: ['new', 'deleted'],
  deleted: [],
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

function sendMutationError(res, err, fallbackMessage) {
  if (isStorageError(err)) {
    return res.status(503).json({ ok: false, error: err.message });
  }
  if (err.statusCode) {
    return res.status(err.statusCode).json({ ok: false, error: err.message });
  }
  console.error('[contact] quote mutation failed:', err);
  return res.status(500).json({ ok: false, error: fallbackMessage });
}

function validate(body) {
  const errors = {};
  const name = (body.name || '').trim();
  const email = (body.email || '').trim();
  const phone = (body.phone || '').trim();
  const service = (body.service || '').trim();
  const message = (body.message || '').trim();

  if (!name || name.length < 2) errors.name = 'Name is required.';
  if (!email || !EMAIL_RE.test(email)) errors.email = 'A valid email is required.';
  if (phone && phone.replace(/\D/g, '').length < 7) errors.phone = 'Phone number looks incomplete.';
  if (service && !VALID_SERVICES.includes(service)) errors.service = 'Unrecognized service selected.';
  if (message.length > 2000) errors.message = 'Message is too long (max 2000 characters).';

  return {
    errors,
    valid: Object.keys(errors).length === 0,
    data: { name, email, phone, service: service || 'Not specified', message },
  };
}

async function submitQuoteRequest(req, res) {
  const { valid, errors, data } = validate(req.body || {});

  if (!valid) {
    return res.status(400).json({ ok: false, errors });
  }

  try {
    const record = await submissionStore.save(data);
    try {
      await createWebsiteLead(record);
    } catch (leadErr) {
      console.error('[contact] failed to create CRM lead for submission:', leadErr);
    }
    const mailResult = await sendQuoteNotification(data);

    return res.status(201).json({
      ok: true,
      id: record.id,
      emailSent: mailResult.sent,
    });
  } catch (err) {
    console.error('[contact] failed to process submission:', err);
    if (isStorageError(err)) {
      return res.status(503).json({ ok: false, error: err.message });
    }
    return res.status(500).json({ ok: false, error: 'Something went wrong. Please try again shortly.' });
  }
}

async function listSubmissions(req, res) {
  try {
    const all = await submissionStore.readAll();
    const submissions = all.map((record) => submissionStore.normalizeSubmission(record));
    return res.json({ ok: true, count: submissions.length, submissions });
  } catch (err) {
    console.error('[contact] failed to list submissions:', err);
    const status = isStorageError(err) ? 503 : 500;
    return res.status(status).json({ ok: false, error: err.message || 'Unable to load submissions.' });
  }
}

async function updateQuoteStatus(req, res) {
  const targetStatus = String(req.body?.status || '').trim();

  if (!QUOTE_STATUSES.includes(targetStatus)) {
    return res.status(400).json({ ok: false, error: 'Invalid status.' });
  }

  try {
    const quote = await submissionStore.update(req.params.id, (current) => {
      if (current.status === 'deleted') {
        throw codedError(409, 'This quote is deleted. Restore it before changing its status.');
      }
      if (current.status === targetStatus) {
        return current;
      }
      const allowed = STATUS_TRANSITIONS[current.status] || [];
      if (!allowed.includes(targetStatus)) {
        throw codedError(409, `Cannot move a quote from ${current.status} to ${targetStatus}.`);
      }
      const next = {
        ...current,
        status: targetStatus,
        previousStatus: targetStatus === 'deleted' ? current.status : null,
        updatedAt: new Date().toISOString(),
      };
      return next;
    });

    if (!quote) {
      return res.status(404).json({ ok: false, error: 'Quote not found.' });
    }
    return res.json({ ok: true, message: 'Quote status updated.', quote });
  } catch (err) {
    return sendMutationError(res, err, 'Something went wrong while updating this quote.');
  }
}

async function softDeleteQuote(req, res) {
  try {
    const quote = await submissionStore.update(req.params.id, (current) => {
      if (current.status === 'deleted') {
        return current;
      }
      return {
        ...current,
        status: 'deleted',
        previousStatus: current.status,
        updatedAt: new Date().toISOString(),
      };
    });

    if (!quote) {
      return res.status(404).json({ ok: false, error: 'Quote not found.' });
    }
    return res.json({ ok: true, message: 'Quote deleted. It can be restored from Deleted Quotes.', quote });
  } catch (err) {
    return sendMutationError(res, err, 'Something went wrong while deleting this quote.');
  }
}

async function restoreQuote(req, res) {
  try {
    const quote = await submissionStore.update(req.params.id, (current) => {
      if (current.status !== 'deleted') {
        throw codedError(409, 'Only deleted quotes can be restored.');
      }
      const restoreTo =
        QUOTE_STATUSES.includes(current.previousStatus) && current.previousStatus !== 'deleted'
          ? current.previousStatus
          : 'new';
      return {
        ...current,
        status: restoreTo,
        previousStatus: null,
        updatedAt: new Date().toISOString(),
      };
    });

    if (!quote) {
      return res.status(404).json({ ok: false, error: 'Quote not found.' });
    }
    return res.json({ ok: true, message: 'Quote restored.', quote });
  } catch (err) {
    return sendMutationError(res, err, 'Something went wrong while restoring this quote.');
  }
}

async function updateQuoteNotes(req, res) {
  const rawNotes = req.body?.notes;

  if (typeof rawNotes !== 'string') {
    return res.status(400).json({ ok: false, error: 'Notes must be text.' });
  }
  const notes = rawNotes.trim();
  if (notes.length > NOTES_MAX_LENGTH) {
    return res.status(400).json({ ok: false, error: `Notes are too long (max ${NOTES_MAX_LENGTH} characters).` });
  }

  try {
    const quote = await submissionStore.update(req.params.id, (current) => ({
      ...current,
      notes,
      updatedAt: new Date().toISOString(),
    }));

    if (!quote) {
      return res.status(404).json({ ok: false, error: 'Quote not found.' });
    }
    return res.json({ ok: true, message: 'Notes saved.', quote });
  } catch (err) {
    return sendMutationError(res, err, 'Something went wrong while saving notes.');
  }
}

module.exports = {
  submitQuoteRequest,
  listSubmissions,
  updateQuoteStatus,
  updateQuoteNotes,
  softDeleteQuote,
  restoreQuote,
};
