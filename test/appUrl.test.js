const { test } = require('node:test');
const assert = require('node:assert/strict');
const { resolveAppBaseUrl } = require('../utils/appUrl');

// The helper must be a pure function of the provided env object so tests can
// pass isolated environments. Default parameter uses process.env at call time.

test('resolveAppBaseUrl: Production uses validated APP_URL', () => {
  const env = { NODE_ENV: 'production', APP_URL: 'https://app.example.com' };
  assert.equal(resolveAppBaseUrl(env), 'https://app.example.com');
});

test('resolveAppBaseUrl: Production normalizes trailing slash and casing', () => {
  const env = { NODE_ENV: 'production', APP_URL: 'HTTPS://App.Example.com/' };
  assert.equal(resolveAppBaseUrl(env), 'https://app.example.com');
});

test('resolveAppBaseUrl: Production fails closed without APP_URL', () => {
  assert.equal(resolveAppBaseUrl({ NODE_ENV: 'production' }), null);
});

test('resolveAppBaseUrl: Production fails closed on invalid APP_URL (no header or relative fallback)', () => {
  for (const bad of [
    'http://app.example.com',            // non-HTTPS, non-loopback
    'not a url',
    'app.example.com',                   // relative string, not a URL
    'https://user:pass@app.example.com', // credentials
    'https://app.example.com/path',      // path component
    'https://app.example.com?x=1',       // query
    'https://app.example.com#frag',      // hash
    'javascript:alert(1)',
    42,
    true,
  ]) {
    assert.equal(
      resolveAppBaseUrl({ NODE_ENV: 'production', APP_URL: bad }),
      null,
      `expected fail-closed for APP_URL=${JSON.stringify(bad)}`
    );
  }
});

test('resolveAppBaseUrl: Production accepts loopback http only in non-production', () => {
  assert.equal(
    resolveAppBaseUrl({ NODE_ENV: 'production', APP_URL: 'http://localhost:4000' }),
    null,
    'http loopback must not be a valid Production base URL'
  );
  assert.equal(
    resolveAppBaseUrl({ NODE_ENV: 'development', APP_URL: 'http://localhost:4000' }),
    'http://localhost:4000'
  );
  assert.equal(
    resolveAppBaseUrl({ NODE_ENV: 'development', APP_URL: 'http://127.0.0.1:4000' }),
    'http://127.0.0.1:4000'
  );
});

test('resolveAppBaseUrl: Production with only VERCEL_URL returns null (APP_URL required)', () => {
  const env = { NODE_ENV: 'production', VERCEL_URL: 'proj-hash-team.vercel.app' };
  assert.equal(resolveAppBaseUrl(env), null);
});

test('resolveAppBaseUrl: Production without APP_URL returns null', () => {
  assert.equal(resolveAppBaseUrl({ NODE_ENV: 'production', VERCEL_URL: 'proj-hash-team.vercel.app' }), null);
  assert.equal(resolveAppBaseUrl({ NODE_ENV: 'production' }), null);
});

test('resolveAppBaseUrl: Preview APP_URL override takes precedence over VERCEL_URL', () => {
  const env = {
    APP_URL: 'https://app.example.com',
    VERCEL_URL: 'my-app-abc123-team.vercel.app',
  };
  assert.equal(resolveAppBaseUrl(env), 'https://app.example.com');
});

test('resolveAppBaseUrl: Invalid Preview APP_URL returns null (fail closed, no VERCEL_URL fallback)', () => {
  for (const bad of [
    'http://app.example.com',
    'not a url',
    'app.example.com',
    'https://user:pass@app.example.com',
    'https://app.example.com/path',
  ]) {
    const withVercel = { APP_URL: bad, VERCEL_URL: 'my-app-abc123-team.vercel.app' };
    assert.equal(
      resolveAppBaseUrl(withVercel),
      null,
      `expected fail-closed for invalid Preview APP_URL=${JSON.stringify(bad)}`
    );
    const withoutVercel = { APP_URL: bad };
    assert.equal(
      resolveAppBaseUrl(withoutVercel),
      null,
      `expected fail-closed for invalid Preview APP_URL (no VERCEL_URL)=${JSON.stringify(bad)}`
    );
  }
});

test('resolveAppBaseUrl: Preview uses VERCEL_URL with https scheme', () => {
  const env = { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_URL: 'my-app-abc123-team.vercel.app' };
  assert.equal(resolveAppBaseUrl(env), 'https://my-app-abc123-team.vercel.app');
});

test('resolveAppBaseUrl: Preview VERCEL_URL with evil.com returns null', () => {
  assert.equal(
    resolveAppBaseUrl({ VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_URL: 'evil.com' }),
    null,
    'arbitrary domain must not be accepted as VERCEL_URL'
  );
  assert.equal(
    resolveAppBaseUrl({ VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_URL: 'evil.com', NODE_ENV: 'production' }),
    null,
    'evil.com must be rejected in production too'
  );
});

test('resolveAppBaseUrl: explicit APP_URL wins over VERCEL_URL', () => {
  const env = {
    NODE_ENV: 'production',
    APP_URL: 'https://app.example.com',
    VERCEL_URL: 'proj-hash-team.vercel.app',
  };
  assert.equal(resolveAppBaseUrl(env), 'https://app.example.com');
});

test('resolveAppBaseUrl: VERCEL_URL with scheme/credentials/port/path/whitespace is rejected', () => {
  const devDefault = 'http://localhost:4000';
  const previewBase = { VERCEL: '1', VERCEL_ENV: 'preview' };
  for (const bad of [
    'https://evil.test',          // scheme embedded
    'http://evil.test',
    'u@evil.test',                // credentials
    'user:pass@evil.test',
    'evil.test:8080',             // port
    'evil.test/path',             // path
    'evil.test/path?x=1',
    ' evil.test ',                // whitespace
    'evil .test',                 // embedded whitespace
    'evil_host.vercel.app',       // underscore (invalid hostname label)
    '-evil.vercel.app',           // leading hyphen label
    'foo-.vercel.app',            // trailing hyphen label
    'foo.-bar.vercel.app',        // leading hyphen in second label
    'foo.bar-.vercel.app',        // trailing hyphen in second label
  ]) {
    // Preview: malformed VERCEL_URL fails closed.
    assert.equal(
      resolveAppBaseUrl({ ...previewBase, VERCEL_URL: bad }),
      null,
      `expected fail-closed for VERCEL_URL=${JSON.stringify(bad)}`
    );
    // Production: malformed VERCEL_URL fails closed.
    assert.equal(
      resolveAppBaseUrl({ NODE_ENV: 'production', VERCEL: '1', VERCEL_ENV: 'production', VERCEL_URL: bad }),
      null,
      `expected fail-closed for VERCEL_URL=${JSON.stringify(bad)}`
    );
  }
  // Empty/whitespace-only VERCEL_URL in preview is treated as unset: no APP_URL
  // and no valid VERCEL_URL means fail closed (no localhost default in preview).
  assert.equal(resolveAppBaseUrl({ ...previewBase, VERCEL_URL: '' }), null);
  assert.equal(resolveAppBaseUrl({ ...previewBase, VERCEL_URL: '   ' }), null);
  // But in local development (not on Vercel), empty VERCEL_URL falls through to localhost.
  assert.equal(resolveAppBaseUrl({ VERCEL_URL: '' }), devDefault);
  assert.equal(resolveAppBaseUrl({ VERCEL_URL: '   ' }), devDefault);
});

test('resolveAppBaseUrl: Production never returns a non-HTTPS URL', () => {
  const seen = new Set();
  for (const env of [
    { NODE_ENV: 'production', APP_URL: 'http://app.example.com' },
    { NODE_ENV: 'production', APP_URL: 'ftp://app.example.com' },
    { NODE_ENV: 'production', VERCEL_URL: 'proj.vercel.app', APP_URL: 'http://x.example.com' },
  ]) {
    const url = resolveAppBaseUrl(env);
    if (url !== null) {
      assert.ok(url.startsWith('https://'), `expected https, got ${url}`);
      seen.add(url);
    }
  }
});

test('resolveAppBaseUrl: non-production defaults to localhost when nothing configured', () => {
  assert.equal(resolveAppBaseUrl({}), 'http://localhost:4000');
  assert.equal(resolveAppBaseUrl({ NODE_ENV: 'development' }), 'http://localhost:4000');
  assert.equal(resolveAppBaseUrl({ NODE_ENV: 'test' }), 'http://localhost:4000');
});

test('resolveAppBaseUrl: empty/whitespace APP_URL treated as unset', () => {
  assert.equal(resolveAppBaseUrl({ APP_URL: '', NODE_ENV: 'development' }), 'http://localhost:4000');
  assert.equal(resolveAppBaseUrl({ APP_URL: '   ', NODE_ENV: 'development' }), 'http://localhost:4000');
});

test('resolveAppBaseUrl: NODE_ENV=production + VERCEL_ENV=preview + valid VERCEL_URL uses Preview URL', () => {
  const env = {
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    VERCEL_URL: 'preview-proj-team.vercel.app',
  };
  assert.equal(resolveAppBaseUrl(env), 'https://preview-proj-team.vercel.app');
});

test('resolveAppBaseUrl: NODE_ENV=production + VERCEL_ENV=preview + valid APP_URL: APP_URL wins', () => {
  const env = {
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'preview',
    APP_URL: 'https://app.example.com',
    VERCEL_URL: 'preview-proj-team.vercel.app',
  };
  assert.equal(resolveAppBaseUrl(env), 'https://app.example.com');
});

test('resolveAppBaseUrl: VERCEL_ENV=production + VERCEL_URL only returns null (APP_URL required)', () => {
  assert.equal(
    resolveAppBaseUrl({ VERCEL: '1', VERCEL_ENV: 'production', VERCEL_URL: 'proj-hash-team.vercel.app' }),
    null,
    'Production on Vercel requires APP_URL, never falls through to VERCEL_URL'
  );
});

test('resolveAppBaseUrl: VERCEL_ENV=production + valid APP_URL returns APP_URL', () => {
  assert.equal(
    resolveAppBaseUrl({ VERCEL: '1', VERCEL_ENV: 'production', APP_URL: 'https://app.example.com' }),
    'https://app.example.com'
  );
});

test('resolveAppBaseUrl: VERCEL=1 with missing/unknown VERCEL_ENV fails closed', () => {
  assert.equal(
    resolveAppBaseUrl({ VERCEL: '1' }),
    null,
    'Vercel with no VERCEL_ENV must fail closed'
  );
  assert.equal(
    resolveAppBaseUrl({ VERCEL: '1', VERCEL_ENV: 'development' }),
    null,
    'Vercel with unknown VERCEL_ENV must fail closed'
  );
  assert.equal(
    resolveAppBaseUrl({ VERCEL: '1', VERCEL_ENV: '' }),
    null,
    'Vercel with empty VERCEL_ENV must fail closed'
  );
});

test('resolveAppBaseUrl: local development without VERCEL defaults to localhost', () => {
  assert.equal(resolveAppBaseUrl({}), 'http://localhost:4000');
  assert.equal(resolveAppBaseUrl({ NODE_ENV: 'development' }), 'http://localhost:4000');
  assert.equal(resolveAppBaseUrl({ NODE_ENV: 'test' }), 'http://localhost:4000');
});
