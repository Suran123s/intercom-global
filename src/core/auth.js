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
 * Returns Authorization header object if a local bearer token is available.
 */
function getAuthHeaders(port = null, meshDir = getMeshDir()) {
  const token = loadAuthToken(port, meshDir);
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
 * Verifies whether an incoming HTTP request carries a valid bearer token.
 * Fail-closed when no expected token is configured or available.
 */
function isAuthorizedRequest(req, expectedToken = null) {
  const target = (typeof expectedToken === 'string' && expectedToken.trim())
    ? expectedToken.trim()
    : loadAuthToken();
  if (!target) return false;
  const provided = extractBearerToken(req);
  if (!provided) return false;
  return verifyBearerToken(provided, target);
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
  generateBearerToken,
  getDefaultTokenPath,
  getPortTokenPath,
  loadAuthToken,
  getAuthHeaders,
  initServerAuthToken,
  persistServerAuthToken,
  cleanupServerAuthToken,
  extractBearerToken,
  verifyBearerToken,
  isAuthorizedRequest,
  getSecurityHeaders,
  validateLoopbackHost,
  resolveCanonicalBaseUrl,
  sanitizeInterruptOptions
};
