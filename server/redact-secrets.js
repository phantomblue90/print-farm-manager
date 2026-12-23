// Removes printer credentials (`api_key`) from JSON API responses.
//
// Printer rows are read with SELECT * in many routes, so filtering each query
// is easy to miss when a new route is added. This middleware wraps res.json
// once: every `api_key` field is dropped and replaced by `has_api_key`
// (true/false), so the UI can still show whether a key is stored.
//
// Exempt routes:
//   GET  /api/backup           the export must carry the keys, or a restore
//                              would leave every printer without credentials
//   POST /api/printers/import  echoes the caller's own CSV rows; the client
//                              re-sends flagged rows, key included

const EXEMPT = [
  { method: 'GET',  path: '/api/backup' },
  { method: 'POST', path: '/api/printers/import' },
];

// Checked by tag, not by prototype: rows from better-sqlite3 (a native addon)
// can come from another realm, where `Object.prototype` is a different object.
// Dates, Buffers and other built-ins have their own tags and pass through.
function isPlainObject(value) {
  return value !== null && typeof value === 'object'
    && Object.prototype.toString.call(value) === '[object Object]';
}

function redactApiKeys(value) {
  if (Array.isArray(value)) return value.map(redactApiKeys);
  if (!isPlainObject(value)) return value;
  const out = {};
  for (const [key, v] of Object.entries(value)) {
    if (key === 'api_key') continue;
    out[key] = redactApiKeys(v);
  }
  if (Object.prototype.hasOwnProperty.call(value, 'api_key') && !('has_api_key' in out)) {
    out.has_api_key = Boolean(value.api_key);
  }
  return out;
}

function redactApiKeysMiddleware(req, res, next) {
  const path = (req.originalUrl || req.url).split('?')[0].replace(/\/+$/, '');
  if (EXEMPT.some(e => e.method === req.method && e.path === path)) return next();
  const json = res.json.bind(res);
  res.json = body => json(redactApiKeys(body));
  next();
}

module.exports = { redactApiKeys, redactApiKeysMiddleware };
