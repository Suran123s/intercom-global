// src/bridges/antigravity-conversations.js
// Documented Connect HTTP+JSON client for Antigravity's local ConversationService.
//
// Contract (from Antigravity's documented `conversations` API):
//   POST http://$ANTIGRAVITY_LS_ADDRESS/product.v1.ConversationService/<Method>
//   Headers:
//     Content-Type: application/json
//     Connect-Protocol-Version: 1
//     x-antigravity-csrf-token: $ANTIGRAVITY_CSRF_TOKEN
//
// Important boundary:
//   - Only the 5 documented lifecycle methods are exposed:
//     CreateConversation, ListConversations, GetConversation, UpdateConversation, DeleteConversation.
//   - Existing-conversation messaging MUST continue using durable mailboxes + Antigravity-side
//     relays (hooks / watchers calling native `send_message`); this client never probes undocumented RPCs.
//   - Tokens are read strictly from environment variables (or explicit call options) and are never
//     persisted to disk, logged, or scraped from HTML.

const { SecurityError } = require('../core/safe-fs');
const { isLoopbackHostname } = require('../core/policy');
const {
  readBoundedResponseBuffer,
  cancelResponseBody
} = require('../core/daemon-client');

const SERVICE_PREFIX = '/product.v1.ConversationService/';
const ALLOWED_METHODS = new Set([
  'CreateConversation',
  'ListConversations',
  'GetConversation',
  'UpdateConversation',
  'DeleteConversation'
]);

const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB

function normalizeLsAddress(rawAddress) {
  if (typeof rawAddress !== 'string') return null;
  const trimmed = rawAddress.trim();
  if (!trimmed) return null;
  if (/[\0\r\n]/.test(trimmed)) {
    throw new SecurityError('Invalid ANTIGRAVITY_LS_ADDRESS: control characters are not allowed');
  }

  let parsed;
  try {
    const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
    parsed = new URL(withScheme);
  } catch (err) {
    throw new SecurityError(`Invalid ANTIGRAVITY_LS_ADDRESS: ${err.message}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SecurityError(
      `Disallowed protocol "${parsed.protocol}" in ANTIGRAVITY_LS_ADDRESS: only http: and https: are permitted`
    );
  }
  if (parsed.username || parsed.password) {
    throw new SecurityError('ANTIGRAVITY_LS_ADDRESS must not contain credentials');
  }
  if (!isLoopbackHostname(parsed.hostname)) {
    throw new SecurityError(
      `SSRF rejected for ANTIGRAVITY_LS_ADDRESS: host "${parsed.hostname}" is not a loopback address`
    );
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new SecurityError('ANTIGRAVITY_LS_ADDRESS must be a host:port origin without a path');
  }
  if (!parsed.port) {
    throw new SecurityError('ANTIGRAVITY_LS_ADDRESS must include an explicit port');
  }
  const portNum = Number(parsed.port);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new SecurityError(`Invalid port "${parsed.port}" in ANTIGRAVITY_LS_ADDRESS`);
  }

  return parsed.origin;
}

/**
 * Reads documented Antigravity ConversationService configuration from env/options.
 * Never scrapes HTML and never persists CSRF tokens.
 *
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env=process.env]
 * @param {string} [options.address]
 * @param {string} [options.csrfToken]
 * @param {string} [options.projectId]
 * @param {string} [options.conversationId]
 * @returns {{ configured: boolean, origin: string|null, address: string|null, csrfToken: string|null, hasCsrfToken: boolean, projectId: string|null, conversationId: string|null }}
 */
function getConversationServiceConfig(options = {}) {
  const env = (options && options.env) || process.env;
  const rawAddress = options.address !== undefined ? options.address : env.ANTIGRAVITY_LS_ADDRESS;
  const origin = rawAddress ? normalizeLsAddress(String(rawAddress)) : null;

  const rawToken = options.csrfToken !== undefined ? options.csrfToken : env.ANTIGRAVITY_CSRF_TOKEN;
  const csrfToken = typeof rawToken === 'string' && rawToken.trim() ? rawToken.trim() : null;
  if (csrfToken && /[\0\r\n]/.test(csrfToken)) {
    throw new SecurityError('Invalid ANTIGRAVITY_CSRF_TOKEN: control characters are not allowed');
  }

  const rawProjectId = options.projectId !== undefined ? options.projectId : env.ANTIGRAVITY_PROJECT_ID;
  const projectId = typeof rawProjectId === 'string' && rawProjectId.trim() ? rawProjectId.trim() : null;

  const rawConvId = options.conversationId !== undefined ? options.conversationId : env.ANTIGRAVITY_CONVERSATION_ID;
  const conversationId = typeof rawConvId === 'string' && rawConvId.trim() ? rawConvId.trim() : null;

  return {
    configured: Boolean(origin && csrfToken),
    origin,
    address: origin ? origin.replace(/^https?:\/\//i, '') : null,
    csrfToken,
    hasCsrfToken: Boolean(csrfToken),
    projectId,
    conversationId
  };
}

/**
 * Calls one of the 5 documented Antigravity ConversationService methods over Connect HTTP+JSON.
 *
 * @param {string} method
 * @param {object} [body={}]
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.address]
 * @param {string} [options.csrfToken]
 * @param {number} [options.timeoutMs=5000]
 * @param {number} [options.maxBytes=1048576]
 * @param {AbortSignal} [options.signal]
 * @param {typeof fetch} [options.fetchImpl=globalThis.fetch]
 * @returns {Promise<{ ok: boolean, status: number, data: object|null, error?: string, method: string }>}
 */
async function callConversationService(method, body = {}, options = {}) {
  if (typeof method !== 'string' || !ALLOWED_METHODS.has(method)) {
    throw new SecurityError(
      `Unsupported ConversationService method "${String(method)}": only documented lifecycle methods are allowed`
    );
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new TypeError(`ConversationService ${method} body must be a plain object`);
  }

  const cfg = getConversationServiceConfig(options);
  if (!cfg.configured) {
    return {
      ok: false,
      status: 0,
      data: null,
      method,
      error: !cfg.origin
        ? 'ANTIGRAVITY_LS_ADDRESS is not set'
        : 'ANTIGRAVITY_CSRF_TOKEN is not set'
    };
  }

  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('fetch is not available in this Node.js runtime');
  }

  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS;
  const maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_MAX_RESPONSE_BYTES;

  const url = `${cfg.origin}${SERVICE_PREFIX}${method}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`ConversationService ${method} timed out after ${timeoutMs}ms`)), timeoutMs);
  if (typeof timer.unref === 'function') timer.unref();

  let onExternalAbort = null;
  if (options.signal) {
    if (options.signal.aborted) {
      clearTimeout(timer);
      return { ok: false, status: 0, data: null, method, error: 'Aborted before request started' };
    }
    onExternalAbort = () => controller.abort(options.signal.reason || new Error('Aborted'));
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': cfg.csrfToken
      },
      body: JSON.stringify(body)
    });

    const status = res.status;
    if (status >= 300 && status < 400) {
      await cancelResponseBody(res);
      return {
        ok: false,
        status,
        data: null,
        method,
        error: `HTTP redirects are not permitted (HTTP ${status})`
      };
    }

    const buf = await readBoundedResponseBuffer(res, {
      maxBytes,
      context: `ConversationService.${method} response`
    });
    const text = buf.toString('utf8');
    let parsed = null;
    if (text.trim()) {
      try {
        parsed = JSON.parse(text);
      } catch (err) {
        return {
          ok: false,
          status,
          data: null,
          method,
          error: `Invalid JSON response: ${err.message}`
        };
      }
    }

    if (!res.ok) {
      const msg = (parsed && typeof parsed.message === 'string' && parsed.message) || `HTTP ${status}`;
      return { ok: false, status, data: parsed, method, error: msg };
    }

    return { ok: true, status, data: parsed || {}, method };
  } catch (err) {
    const causeMsg = err && err.cause && typeof err.cause.message === 'string' ? err.cause.message : '';
    const baseMsg = err && err.message ? err.message : String(err);
    const combined = causeMsg && !baseMsg.includes(causeMsg) ? `${baseMsg}: ${causeMsg}` : baseMsg;
    return {
      ok: false,
      status: 0,
      data: null,
      method,
      error: /redirect/i.test(combined)
        ? `HTTP redirects are not permitted (${combined})`
        : combined
    };
  } finally {
    clearTimeout(timer);
    if (options.signal && onExternalAbort) {
      options.signal.removeEventListener('abort', onExternalAbort);
    }
  }
}

async function createConversation(params = {}, options = {}) {
  const cfg = getConversationServiceConfig(options);
  const body = { ...params };
  if (body.projectId === undefined && cfg.projectId) {
    body.projectId = cfg.projectId;
  }
  return callConversationService('CreateConversation', body, options);
}

async function listConversations(params = {}, options = {}) {
  return callConversationService('ListConversations', params, options);
}

async function getConversation(conversationId, options = {}) {
  const id = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!id) throw new TypeError('conversationId must be a non-empty string');
  return callConversationService('GetConversation', { conversationId: id }, options);
}

async function updateConversation(conversationId, annotations, options = {}) {
  const id = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!id) throw new TypeError('conversationId must be a non-empty string');
  if (!annotations || typeof annotations !== 'object' || Array.isArray(annotations)) {
    throw new TypeError('annotations must be a plain object');
  }
  return callConversationService('UpdateConversation', { conversationId: id, annotations }, options);
}

async function deleteConversation(conversationId, options = {}) {
  const id = typeof conversationId === 'string' ? conversationId.trim() : '';
  if (!id) throw new TypeError('conversationId must be a non-empty string');
  return callConversationService('DeleteConversation', { conversationId: id }, options);
}

/**
 * Lightweight, sanctioned health check using documented ConversationService.ListConversations.
 * Never scrapes HTML and never probes undocumented ports/RPCs.
 */
async function probeConversationServiceHealth(options = {}) {
  const cfg = getConversationServiceConfig(options);
  if (!cfg.configured) {
    return {
      online: false,
      configured: false,
      hasCsrfToken: cfg.hasCsrfToken,
      origin: cfg.origin,
      latencyMs: null,
      error: !cfg.origin ? 'ANTIGRAVITY_LS_ADDRESS is not set' : 'ANTIGRAVITY_CSRF_TOKEN is not set'
    };
  }
  const t0 = Date.now();
  const res = await listConversations({ pageSize: 1 }, {
    ...options,
    timeoutMs: options.timeoutMs || 1500
  });
  return {
    online: res.ok,
    configured: true,
    hasCsrfToken: cfg.hasCsrfToken,
    origin: cfg.origin,
    status: res.status,
    latencyMs: Date.now() - t0,
    ...(res.ok ? {} : { error: res.error })
  };
}

module.exports = {
  SERVICE_PREFIX,
  ALLOWED_METHODS,
  normalizeLsAddress,
  getConversationServiceConfig,
  callConversationService,
  createConversation,
  listConversations,
  getConversation,
  updateConversation,
  deleteConversation,
  probeConversationServiceHealth
};
