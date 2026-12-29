// src/core/auth.js - Per-Instance Bearer Token Auth, Loopback Host Validation & Baseline Security Headers
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { getMeshDir, getPort } = require('../config');
const {
  FILE_MODE,
  assertNoSymlinkPathSync,
  safeReadFileSync,
  safeAtomicWriteFileSync
} = require('./safe-fs');

const BASE_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'",
  'Cache-Control': 'no-store'
});

const ALLOWED_LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

const SCOPED_TOKEN_PREFIX = 'ic1';
const VALID_TOKEN_SCOPES = new Set(['agent', 'observer', 'admin']);
const BASE64URL_REGEX = /^[A-Za-z0-9_-]+$/;
const DEFAULT_SCOPED_TOKEN_TTL_SECONDS = 3600; // 1 hour
const MIN_SCOPED_TOKEN_TTL_SECONDS = 1;
const MAX_SCOPED_TOKEN_TTL_SECONDS = 86400; // 24 hours

function validateScopedAgentName(rawName) {
  const { validateAgentName } = require('./mesh');
  return validateAgentName(rawName);
}

function createAuthError(message, statusCode = 400) {
  const err = new Error(message);
  err.statusCode = statusCode;
  return err;
}

function generateBearerToken() {
  return crypto.randomBytes(32).toString('hex'); // 256-bit CSPRNG token
}

function getDefaultTokenPath(meshDir = getMeshDir()) {
  return path.join(meshDir, 'daemon.token');
}

function getPortTokenPath(port, meshDir = getMeshDir()) {
  return path.join(meshDir, `daemon.${port}.token`);
}

function writeOwnerOnlyFileSync(filePath, content) {
  safeAtomicWriteFileSync(filePath, content, { encoding: 'utf8', mode: FILE_MODE });
}

function readTokenFileSync(filePath) {
  try {
    const raw = safeReadFileSync(filePath, 'utf8').trim();
    return raw || null;
  } catch {
    return null;
  }
}

function unlinkIfMatchesSync(filePath, expectedToken) {
  try {
    assertNoSymlinkPathSync(filePath);
    const current = safeReadFileSync(filePath, 'utf8').trim();
    if (!expectedToken || current === expectedToken) {
      fs.unlinkSync(filePath);
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      // Best-effort cleanup
    }
  }
}

/**
 * Resolves the active bearer token for local clients.
 * Priority: INTERCOM_API_TOKEN env var -> port-specific token file -> default daemon.token file.
 */
function loadAuthToken(port = null, meshDir = getMeshDir()) {
  const envToken = process.env.INTERCOM_API_TOKEN && process.env.INTERCOM_API_TOKEN.trim();
  if (envToken) {
    return envToken;
  }
  if (port !== null && port !== undefined && Number.isInteger(Number(port)) && Number(port) > 0) {
    const portToken = readTokenFileSync(getPortTokenPath(Number(port), meshDir));
    if (portToken) return portToken;
  }
  return readTokenFileSync(getDefaultTokenPath(meshDir));
}

/**
 * Resolves the active bearer token for agent clients.
 * Priority: INTERCOM_AGENT_TOKEN env var -> INTERCOM_API_TOKEN env var -> port-specific token file -> default daemon.token file.
 */
function loadAgentAuthToken(port = null, meshDir = getMeshDir()) {
  const agentToken = process.env.INTERCOM_AGENT_TOKEN && process.env.INTERCOM_AGENT_TOKEN.trim();
  if (agentToken) {
    return agentToken;
  }
  return loadAuthToken(port, meshDir);
}

/**
 * Returns Authorization header object if a local bearer token is available.
 */
function getAuthHeaders(port = null, meshDir = getMeshDir()) {
  const token = loadAuthToken(port, meshDir);
  if (!token) return {};
  return { Authorization: `Bearer ${token}` };
}

/**
 * Returns Authorization header object preferring INTERCOM_AGENT_TOKEN ahead of INTERCOM_API_TOKEN/token files.
 */
function getAgentAuthHeaders(port = null, meshDir = getMeshDir()) {
  const token = loadAgentAuthToken(port, meshDir);
  if (!token) return {};
  return { Authorization: `Bearer ${token}` };
}

/**
 * Initializes or resolves a per-instance bearer token for an HTTP/daemon/metrics server.
 * When INTERCOM_API_TOKEN is unset and no explicit token is passed, generates a 256-bit
 * random token and, when persist is not false, stores it in an owner-only (0600) file
 * inside getMeshDir().
 */
function initServerAuthToken(options = {}) {
  const meshDir = options.meshDir || getMeshDir();
  const port = options.port !== undefined && options.port !== null && Number(options.port) > 0
    ? Number(options.port)
    : null;
  const reuseExisting = Boolean(options.reuseExisting);
  const persist = options.persist !== false;

  const explicit = typeof options.token === 'string' && options.token.trim()
    ? options.token.trim()
    : null;
  if (explicit) {
    return { token: explicit, ownedFiles: [] };
  }

  const envToken = process.env.INTERCOM_API_TOKEN && process.env.INTERCOM_API_TOKEN.trim();
  if (envToken) {
    return { token: envToken, ownedFiles: [] };
  }

  if (reuseExisting) {
    const existing = loadAuthToken(port, meshDir);
    if (existing) {
      return { token: existing, ownedFiles: [] };
    }
  }

  const token = generateBearerToken();
  if (!persist) {
    return { token, ownedFiles: [] };
  }

  const ownedFiles = [];
  const defaultPath = getDefaultTokenPath(meshDir);
  try {
    writeOwnerOnlyFileSync(defaultPath, token);
    ownedFiles.push(defaultPath);
    if (port) {
      const portPath = getPortTokenPath(port, meshDir);
      writeOwnerOnlyFileSync(portPath, token);
      ownedFiles.push(portPath);
    }
  } catch {
    // Still keep the generated in-memory token so the server remains fail-closed
  }

  return { token, ownedFiles };
}

/**
 * Writes an already-initialized token to its port-specific and default owner-only files.
 */
function persistServerAuthToken(token, port = null, meshDir = getMeshDir()) {
  if (!token) return [];
  const envToken = process.env.INTERCOM_API_TOKEN && process.env.INTERCOM_API_TOKEN.trim();
  if (envToken) return [];

  const ownedFiles = [];
  const defaultPath = getDefaultTokenPath(meshDir);
  try {
    writeOwnerOnlyFileSync(defaultPath, token);
    ownedFiles.push(defaultPath);
    if (port && Number(port) > 0) {
      const portPath = getPortTokenPath(Number(port), meshDir);
      writeOwnerOnlyFileSync(portPath, token);
      ownedFiles.push(portPath);
    }
  } catch {
    // Best-effort
  }
  return ownedFiles;
}

/**
 * Removes token files owned by this server instance if they still match its token.
 */
function cleanupServerAuthToken(token, ownedFiles = []) {
  if (!Array.isArray(ownedFiles)) return;
  for (const filePath of ownedFiles) {
    unlinkIfMatchesSync(filePath, token);
  }
}

/**
 * Extracts a bearer token from an HTTP Authorization header.
 */
function extractBearerToken(req) {
  const header = req && req.headers && (req.headers.authorization || req.headers.Authorization);
  if (typeof header !== 'string') return null;
  const match = header.trim().match(/^Bearer\s+(\S+)$/i);
  return match ? match[1] : null;
}

/**
 * Constant-time comparison of two bearer tokens using equal-length SHA-256 digests
 * and crypto.timingSafeEqual.
 */
function verifyBearerToken(providedToken, expectedToken) {
  if (typeof providedToken !== 'string' || typeof expectedToken !== 'string') return false;
  if (!providedToken || !expectedToken) return false;
  const providedDigest = crypto.createHash('sha256').update(providedToken, 'utf8').digest();
  const expectedDigest = crypto.createHash('sha256').update(expectedToken, 'utf8').digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

/**
 * Issues a stateless HMAC-SHA256 scoped token in `ic1.<payload>.<signature>` format
 * signed with the daemon master token.
 */
function issueScopedToken(masterToken, options = {}) {
  const secret = typeof masterToken === 'string' ? masterToken.trim() : '';
  if (!secret) {
    throw createAuthError('Master token is required to issue scoped tokens', 500);
  }
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw createAuthError('Token options must be an object', 400);
  }

  const scope = typeof options.scope === 'string' ? options.scope.trim().toLowerCase() : '';
  if (!VALID_TOKEN_SCOPES.has(scope)) {
    throw createAuthError('Invalid token scope: must be one of "agent", "observer", or "admin"', 400);
  }

  const rawSub = options.agent !== undefined ? options.agent : options.sub;
  let sub = null;
  if (scope === 'agent') {
    if (typeof rawSub !== 'string' || !rawSub.trim()) {
      throw createAuthError('Field "agent" (or "sub") is required for agent-scoped tokens', 400);
    }
    try {
      sub = validateScopedAgentName(rawSub);
    } catch (err) {
      throw createAuthError(err && err.message ? err.message : 'Invalid agent name', 400);
    }
  } else if (rawSub !== undefined && rawSub !== null && rawSub !== '') {
    throw createAuthError(`Field "agent" (or "sub") must be null or omitted for "${scope}" scope`, 400);
  }

  const rawTtl = options.ttlSeconds !== undefined ? options.ttlSeconds : options.ttl;
  let ttlSeconds = DEFAULT_SCOPED_TOKEN_TTL_SECONDS;
  if (rawTtl !== undefined && rawTtl !== null && rawTtl !== '') {
    const parsedTtl = Number(rawTtl);
    if (
      !Number.isFinite(parsedTtl) ||
      !Number.isInteger(parsedTtl) ||
      parsedTtl < MIN_SCOPED_TOKEN_TTL_SECONDS ||
      parsedTtl > MAX_SCOPED_TOKEN_TTL_SECONDS
    ) {
      throw createAuthError(
        `Field "ttlSeconds" must be an integer between ${MIN_SCOPED_TOKEN_TTL_SECONDS} and ${MAX_SCOPED_TOKEN_TTL_SECONDS}`,
        400
      );
    }
    ttlSeconds = parsedTtl;
  }

  const nowSeconds = Number.isInteger(options.nowSeconds)
    ? options.nowSeconds
    : Math.floor(Date.now() / 1000);
  const iat = nowSeconds;
  const exp = iat + ttlSeconds;

  const claims = { sub, scope, iat, exp };
  const payloadB64 = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signingInput = `${SCOPED_TOKEN_PREFIX}.${payloadB64}`;
  const signatureB64 = crypto
    .createHmac('sha256', secret)
    .update(signingInput, 'utf8')
    .digest('base64url');

  return {
    token: `${signingInput}.${signatureB64}`,
    scope,
    agent: scope === 'agent' ? sub : null,
    sub,
    iat,
    exp,
    expiresAt: new Date(exp * 1000).toISOString()
  };
}

/**
 * Verifies a stateless `ic1.<payload>.<signature>` HMAC-SHA256 scoped token.
 * Fails closed (returns null) on any signature, structural, claim, or expiry error.
 */
function verifyScopedToken(token, masterToken, options = {}) {
  if (typeof token !== 'string' || typeof masterToken !== 'string') return null;
  const secret = masterToken.trim();
  if (!secret || !token) return null;

  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [prefix, payloadB64, signatureB64] = parts;
  if (prefix !== SCOPED_TOKEN_PREFIX) return null;
  if (!payloadB64 || !signatureB64) return null;
  if (!BASE64URL_REGEX.test(payloadB64) || !BASE64URL_REGEX.test(signatureB64)) return null;

  let providedSig;
  try {
    providedSig = Buffer.from(signatureB64, 'base64url');
  } catch {
    return null;
  }
  if (providedSig.length !== 32 || providedSig.toString('base64url') !== signatureB64) {
    return null;
  }

  const signingInput = `${prefix}.${payloadB64}`;
  const expectedSig = crypto
    .createHmac('sha256', secret)
    .update(signingInput, 'utf8')
    .digest();

  if (expectedSig.length !== providedSig.length || !crypto.timingSafeEqual(providedSig, expectedSig)) {
    return null;
  }

  let claims;
  try {
    const rawJson = Buffer.from(payloadB64, 'base64url').toString('utf8');
    claims = JSON.parse(rawJson);
  } catch {
    return null;
  }

  if (!claims || typeof claims !== 'object' || Array.isArray(claims)) {
    return null;
  }

  const { sub, scope, iat, exp } = claims;
  if (typeof scope !== 'string' || !VALID_TOKEN_SCOPES.has(scope)) {
    return null;
  }
  if (!Number.isInteger(iat) || !Number.isInteger(exp) || exp <= iat) {
    return null;
  }
  if (exp - iat > MAX_SCOPED_TOKEN_TTL_SECONDS) {
    return null;
  }

  const nowSeconds = Number.isInteger(options.nowSeconds)
    ? options.nowSeconds
    : Math.floor(Date.now() / 1000);
  if (iat > nowSeconds + 60) {
    return null;
  }
  if (nowSeconds >= exp) {
    return null;
  }

  if (scope === 'agent') {
    if (typeof sub !== 'string' || !sub.trim()) return null;
    try {
      const cleanSub = validateScopedAgentName(sub);
      if (cleanSub !== sub) return null;
    } catch {
      return null;
    }
  } else if (sub !== null) {
    return null;
  }

  return {
    role: scope,
    scope,
    agent: scope === 'agent' ? sub : null,
    sub,
    tokenType: 'scoped',
    isMaster: false,
    iat,
    exp
  };
}

/**
 * Authenticates an incoming HTTP request using either the daemon master token
 * (role: 'admin') or a valid unexpired HMAC-signed scoped token.
 * Fail-closed when no expected token is configured or available.
 */
function authenticateRequest(req, expectedToken = null, options = {}) {
  const target = (typeof expectedToken === 'string' && expectedToken.trim())
    ? expectedToken.trim()
    : loadAuthToken();
  if (!target) {
    return { authorized: false, principal: null, reason: 'no_server_token' };
  }

  const provided = extractBearerToken(req);
  if (!provided) {
    return { authorized: false, principal: null, reason: 'missing_token' };
  }

  if (verifyBearerToken(provided, target)) {
    return {
      authorized: true,
      principal: {
        role: 'admin',
        scope: 'admin',
        agent: null,
        sub: null,
        tokenType: 'master',
        isMaster: true
      }
    };
  }

  if (provided.startsWith(`${SCOPED_TOKEN_PREFIX}.`)) {
    const scopedPrincipal = verifyScopedToken(provided, target, options);
    if (scopedPrincipal) {
      return {
        authorized: true,
        principal: scopedPrincipal
      };
    }
  }

  return { authorized: false, principal: null, reason: 'invalid_token' };
}

/**
 * Returns whether strict agent auth mode is enabled (rejecting raw master tokens
 * on agent-only SSE or send calls).
 */
function isStrictAgentAuthEnabled(override = undefined) {
  if (typeof override === 'boolean') return override;
  return String(process.env.INTERCOM_STRICT_AGENT_AUTH || '').trim().toLowerCase() === 'true';
}

/**
 * Evaluates whether an authenticated principal is authorized for an operator endpoint.
 * - When requireMasterAdmin is true (e.g. /api/intercom/doctor or forced metrics rescans),
 *   only master admin tokens (role === 'admin' && isMaster === true) are permitted.
 * - Otherwise (e.g. cached /metrics reads), 'admin' and 'observer' roles are permitted,
 *   while scoped 'agent' tokens and unrecognized roles are rejected with HTTP 403.
 */
function authorizeOperatorPrincipal(principal, { requireMasterAdmin = false } = {}) {
  if (!principal || typeof principal !== 'object') {
    return { allowed: false, statusCode: 401, error: 'Unauthorized' };
  }
  if (requireMasterAdmin) {
    if (principal.role === 'admin' && principal.isMaster === true) {
      return { allowed: true };
    }
    return {
      allowed: false,
      statusCode: 403,
      error: 'Forbidden: master admin token required'
    };
  }
  if (principal.role === 'admin' || principal.role === 'observer') {
    return { allowed: true };
  }
  if (principal.role === 'agent') {
    return {
      allowed: false,
      statusCode: 403,
      error: 'Forbidden: agent token is not authorized for operator metrics'
    };
  }
  return {
    allowed: false,
    statusCode: 403,
    error: 'Forbidden: unsupported token scope'
  };
}

/**
 * Verifies whether an incoming HTTP request carries a valid bearer token.
 * Backward-compatible wrapper around authenticateRequest.
 */
function isAuthorizedRequest(req, expectedToken = null) {
  return authenticateRequest(req, expectedToken).authorized;
}

/**
 * Returns baseline security headers merged with optional extra headers.
 */
function getSecurityHeaders(extra = {}) {
  return {
    ...BASE_SECURITY_HEADERS,
    ...extra
  };
}

/**
 * Validates an HTTP Host header against the loopback allowlist (127.0.0.1, localhost, [::1])
 * and enforces the exact bound port when expectedPort is supplied.
 */
function validateLoopbackHost(rawHost, fallbackPort = getPort(), expectedPort = null) {
  if (rawHost === undefined || rawHost === null || String(rawHost).trim() === '') {
    return { valid: false, host: null };
  }

  const trimmed = String(rawHost).trim();
  if (/[\s/@?#\\]/.test(trimmed)) {
    return { valid: false, host: null };
  }

  try {
    const parsed = new URL(`http://${trimmed}`);
    if (
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.pathname !== '/' ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return { valid: false, host: null };
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!ALLOWED_LOOPBACK_HOSTS.has(hostname)) {
      return { valid: false, host: null };
    }
    if (parsed.port) {
      const portNum = Number(parsed.port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return { valid: false, host: null };
      }
      if (expectedPort !== null && expectedPort !== undefined && portNum !== Number(expectedPort)) {
        return { valid: false, host: null };
      }
    } else if (expectedPort !== null && expectedPort !== undefined && Number(expectedPort) !== 80) {
      return { valid: false, host: null };
    }
    return { valid: true, host: parsed.host };
  } catch {
    return { valid: false, host: null };
  }
}

/**
 * Derives a canonical base URL for Agent Cards from INTERCOM_PUBLIC_URL (if configured and valid)
 * or a validated loopback host.
 */
function resolveCanonicalBaseUrl(rawHost, fallbackPort = getPort()) {
  const configured = process.env.INTERCOM_PUBLIC_URL && process.env.INTERCOM_PUBLIC_URL.trim();
  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return parsed.origin;
      }
    } catch {
      // Ignore malformed INTERCOM_PUBLIC_URL and fall back to validated loopback host
    }
  }

  if (typeof rawHost === 'string' && rawHost.trim()) {
    const candidate = rawHost.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    const checked = validateLoopbackHost(candidate, fallbackPort);
    if (checked.valid && checked.host) {
      return `http://${checked.host}`;
    }
  }

  return `http://127.0.0.1:${fallbackPort}`;
}

/**
 * Sanitizes untrusted body.options for interruptAgent calls using an explicit allowlist.
 * Always forces mode: 'mesh' and skipHttp: true.
 */
function sanitizeInterruptOptions(rawOptions) {
  const safe = {};
  if (rawOptions && typeof rawOptions === 'object' && !Array.isArray(rawOptions)) {
    if (typeof rawOptions.sender === 'string' && rawOptions.sender.trim()) {
      safe.sender = rawOptions.sender.trim().slice(0, 128);
    }
  }
  return {
    ...safe,
    mode: 'mesh',
    skipHttp: true
  };
}

module.exports = {
  BASE_SECURITY_HEADERS,
  SCOPED_TOKEN_PREFIX,
  VALID_TOKEN_SCOPES,
  DEFAULT_SCOPED_TOKEN_TTL_SECONDS,
  MIN_SCOPED_TOKEN_TTL_SECONDS,
  MAX_SCOPED_TOKEN_TTL_SECONDS,
  generateBearerToken,
  getDefaultTokenPath,
  getPortTokenPath,
  loadAuthToken,
  loadAgentAuthToken,
  getAuthHeaders,
  getAgentAuthHeaders,
  initServerAuthToken,
  persistServerAuthToken,
  cleanupServerAuthToken,
  extractBearerToken,
  verifyBearerToken,
  issueScopedToken,
  verifyScopedToken,
  authenticateRequest,
  authorizeOperatorPrincipal,
  isStrictAgentAuthEnabled,
  isAuthorizedRequest,
  getSecurityHeaders,
  validateLoopbackHost,
  resolveCanonicalBaseUrl,
  sanitizeInterruptOptions
};
