const crmStore = require('../models/crmStore');
const { eraseRecord, previewErasure } = require('../models/recordEraser');

const STORAGE_ERROR_CODES = new Set(['STORAGE_CONFIG', 'STORAGE_PARSE', 'STORAGE_UPSTREAM']);
const NOT_FOUND = 'Record not found. It may already have been deleted.';

function sendError(res, err) {
  if (STORAGE_ERROR_CODES.has(err.code)) {
    // A lost reply can arrive after the delete already ran.
    return res.status(503).json({ ok: false, error: 'Storage did not confirm this. Reload to check before trying again.' });
  }
  if (err.statusCode) {
    return res.status(err.statusCode).json({ ok: false, error: err.message, blockers: err.blockers || [] });
  }
  console.error('[erasure] request failed:', err);
  return res.status(500).json({ ok: false, error: 'Unable to delete this record.' });
}

// The admin list shows a website request without a lead as "legacy:<id>".
function resolveTarget(type, id) {
  return type === 'leads' && id.startsWith('legacy:') ? ['submissions', id.slice('legacy:'.length)] : [type, id];
}

const previewDelete = (type) => async (req, res) => {
  try {
    const preview = await previewErasure(...resolveTarget(type, req.params.id));
    if (!preview) return res.status(404).json({ ok: false, error: NOT_FOUND });
    return res.json({ ok: true, canDelete: preview.blockers.length === 0, ...preview });
  } catch (err) {
    return sendError(res, err);
  }
};

const permanentlyDelete = (type) => async (req, res) => {
  if (req.body?.confirm !== 'DELETE') {
    return res.status(400).json({ ok: false, error: 'Type DELETE to confirm permanent deletion.' });
  }
  try {
    const deleted = await eraseRecord(...resolveTarget(type, req.params.id));
    if (!deleted) return res.status(404).json({ ok: false, error: NOT_FOUND });
    return res.json({ ok: true, deleted });
  } catch (err) {
    return sendError(res, err);
  }
};

async function listDeletions(req, res) {
  try {
    const items = await crmStore.readAll('deletions');
    return res.json({ ok: true, items: [...items].sort((a, b) => String(b.at).localeCompare(String(a.at))) });
  } catch (err) {
    return sendError(res, err);
  }
}

module.exports = { listDeletions, permanentlyDelete, previewDelete };
