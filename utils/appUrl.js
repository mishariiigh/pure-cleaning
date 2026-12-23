/**
 * Canonical application base URL resolution for invitation links.
 *
 * Security properties:
 * - Never derives URLs from request headers (Host, Origin, X-Forwarded-*),
 *   which are attacker-controllable (host-header injection).
 * - Production requires an explicitly configured, validated APP_URL and
 *   fails closed (returns null) when it is missing or invalid: no relative
 *   URLs, no header fallbacks, no unusable invitations.
 * - Preview deployments use Vercel's trusted, system-injected VERCEL_URL
 *   (a bare hostname such as 'project-hash-team.vercel.app'), validated
 *   strictly. VERCEL_PROJECT_PRODUCTION_URL is deliberately NOT used: it
 *   points at the Production domain even in Preview deployments.
 * - HTTPS is enforced everywhere except explicit loopback in non-production.
 * - Environment is determined by VERCEL_ENV on the Vercel platform
 *   (VERCEL=1). If running on Vercel but VERCEL_ENV is missing or unknown,
 *   fail closed rather than treating it as local development.
 */

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

function isLoopbackHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return LOCAL_HOSTNAMES.has(host);
}

// Resolve the deployment environment: 'production' | 'preview' | 'development' | null.
// null means running on Vercel (VERCEL=1) but the environment cannot be
// safely identified — callers must fail closed.
function resolveEnvironment(env = process.env) {
  const isOnVercel = env.VERCEL === '1';
  if (isOnVercel) {
    const vercelEnv = String(env.VERCEL_ENV || '').toLowerCase();
    if (vercelEnv === 'production' || vercelEnv === 'preview') {
      return vercelEnv;
    }
    return null;
  }
  // Not on Vercel: local development (or self-hosted production via NODE_ENV).
  return env.NODE_ENV === 'production' ? 'production' : 'development';
}

function isProduction(env = process.env) {
  return resolveEnvironment(env) === 'production';
}

// Vercel deployment hostnames: lowercase labels of [a-z0-9-] separated by
// dots, ending in the .vercel.app suffix (e.g. 'my-app-abc123-team.vercel.app').
// Every label starts and ends with an alphanumeric character; hyphens may
// appear only internally. No scheme, port, credentials, path, whitespace or
// underscores. Arbitrary domains such as evil.com are rejected.
const VERCEL_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.vercel\.app$/i;

function validateHttpUrl(raw, { allowHttpLoopback }) {
  if (typeof raw !== 'string') return null;
  let url;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  // No credentials in the URL.
  if (url.username || url.password) return null;
  // No query, hash, or non-root path.
  if (url.search || url.hash) return null;
  if (url.pathname && url.pathname !== '/') return null;

  const isHttps = url.protocol === 'https:';
  const isLoopback = isLoopbackHost(url.hostname);
  if (!isHttps && !(allowHttpLoopback && isLoopback)) return null;

  return url.origin; // normalizes trailing slash, default ports, host casing
}

/**
 * Resolve the canonical application base URL, or null when no safe URL can
 * be determined. Pure function of the environment — no request data.
 *
 * @param {NodeJS.ProcessEnv} [env] environment to read (defaults to process.env)
 * @returns {string|null} absolute base URL without trailing slash, or null
 */
function resolveAppBaseUrl(env = process.env) {
  const environment = resolveEnvironment(env);
  const isProd = environment === 'production';
  const isPreview = environment === 'preview';

  // Running on Vercel but environment unknown -> fail closed.
  if (env.VERCEL === '1' && environment === null) {
    return null;
  }

  // 1. Explicit configuration wins (recommended for Production).
  //    Invalid APP_URL always fails closed: never fall through to a
  //    different origin than the operator configured.
  if (env.APP_URL && String(env.APP_URL).trim() !== '') {
    const resolved = validateHttpUrl(env.APP_URL, {
      // HTTP is acceptable only for explicit loopback URLs (local dev / non-production).
      allowHttpLoopback: !isProd,
    });
    if (resolved) return resolved;
    return null;
  }

  // 2. Preview deployments: Vercel injects VERCEL_URL (bare hostname).
  //    Production never falls through to VERCEL_URL: APP_URL is required.
  if (isPreview && env.VERCEL_URL && typeof env.VERCEL_URL === 'string') {
    const raw = String(env.VERCEL_URL);
    const hostname = raw.trim();
    if (hostname !== '' &&
      !/\s/.test(raw) &&
      !hostname.includes('/') &&
      !hostname.includes('@') &&
      !hostname.includes(':') &&
      !/\s/.test(hostname) &&
      VERCEL_HOSTNAME_RE.test(hostname)
    ) {
      return `https://${hostname.toLowerCase()}`;
    }
    // Explicitly provided but malformed VERCEL_URL in preview: fail closed.
    return null;
  }

  // 3. Local development default.
  if (environment === 'development') {
    return 'http://localhost:4000';
  }

  // 4. Production/preview without valid configuration: fail closed.
  return null;
}

module.exports = { resolveAppBaseUrl };
