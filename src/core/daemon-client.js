// src/core/daemon-client.js - Shared Bounded Loopback HTTP Client for Local Intercom Daemon Calls
const { fetchValidatedEndpoint } = require('./policy');

const DEFAULT_MAX_DAEMON_RESPONSE_BYTES = 64 * 1024; // 64 KB (matches daemon.js & interrupter.js)
const METRICS_MAX_DAEMON_RESPONSE_BYTES = 512 * 1024; // 512 KB for large metrics snapshots
const DEFAULT_DAEMON_TIMEOUT_MS = 1500;
const ERR_RESPONSE_TOO_LARGE = 'ERR_RESPONSE_TOO_LARGE';

class ResponseSizeLimitError extends Error {
  /**
   * @param {string} message
   * @param {{ maxBytes: number, receivedBytes?: number, context?: string }} [details]
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'ResponseSizeLimitError';
    this.code = ERR_RESPONSE_TOO_LARGE;
    this.maxBytes = details.maxBytes;
    if (details.receivedBytes !== undefined) {
      this.receivedBytes = details.receivedBytes;
    }
    if (details.context !== undefined) {
      this.context = details.context;
    }
  }
}

/**
 * Returns true if an error represents a response size-limit violation.
 * @param {unknown} err
 * @returns {boolean}
 */
function isResponseTooLargeError(err) {
  return Boolean(
    err &&
    typeof err === 'object' &&
    (err instanceof ResponseSizeLimitError || err.code === ERR_RESPONSE_TOO_LARGE)
  );
}

/**
 * Safely cancels an unused or rejected fetch Response body stream to avoid leaking sockets.
 * @param {Response|null|undefined} res
 * @returns {Promise<void>}
 */
async function cancelResponseBody(res) {
  try {
    if (res && res.body && typeof res.body.cancel === 'function') {
      await res.body.cancel();
    }
  } catch {}
}

/**
 * Resolves and validates a positive finite byte cap.
 * @param {number|undefined} rawMaxBytes
 * @returns {number}
 */
function resolveMaxBytes(rawMaxBytes) {
  if (rawMaxBytes === undefined) {
    return DEFAULT_MAX_DAEMON_RESPONSE_BYTES;
  }
  if (typeof rawMaxBytes !== 'number' || !Number.isFinite(rawMaxBytes) || rawMaxBytes <= 0) {
    throw new RangeError(`Invalid maxBytes cap: expected a positive finite number, got ${rawMaxBytes}`);
  }
  return Math.floor(rawMaxBytes);
}

/**
 * Reads a fetch Response body into a Buffer while enforcing an upper byte cap.
 * Checks Content-Length up front when present and counts streamed chunks via getReader().
 * Cancels the stream and throws ResponseSizeLimitError if the cap is exceeded.
 *
 * @param {Response} res
 * @param {object} [options]
 * @param {number} [options.maxBytes=DEFAULT_MAX_DAEMON_RESPONSE_BYTES]
 * @param {string} [options.context='local daemon response']
 * @returns {Promise<Buffer>}
 */
async function readBoundedResponseBuffer(res, options = {}) {
  const maxBytes = resolveMaxBytes(options.maxBytes);
  const context = options.context || 'local daemon response';

  const rawContentLength = res && res.headers && typeof res.headers.get === 'function'
    ? res.headers.get('content-length')
    : null;
  if (rawContentLength !== null && rawContentLength !== undefined && String(rawContentLength).trim() !== '') {
    const parsedLength = Number(String(rawContentLength).trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      await cancelResponseBody(res);
      throw new ResponseSizeLimitError(
        `${context} exceeded maximum response size (${parsedLength} > ${maxBytes} bytes)`,
        { maxBytes, receivedBytes: parsedLength, context }
      );
    }
  }

  if (!res || !res.body) {
    return Buffer.alloc(0);
  }

  if (typeof res.body.getReader !== 'function') {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new ResponseSizeLimitError(
        `${context} exceeded maximum response size (${ab.byteLength} > ${maxBytes} bytes)`,
        { maxBytes, receivedBytes: ab.byteLength, context }
      );
    }
    return Buffer.from(ab);
  }

  const reader = res.body.getReader();
  const chunks = [];
  let totalBytes = 0;
  let cancelled = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      const chunk = Buffer.isBuffer(value)
        ? value
        : Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      totalBytes += chunk.length;

      if (totalBytes > maxBytes) {
        cancelled = true;
        try { await reader.cancel(); } catch {}
        throw new ResponseSizeLimitError(
          `${context} exceeded maximum response size (> ${maxBytes} bytes)`,
          { maxBytes, receivedBytes: totalBytes, context }
        );
      }

      chunks.push(chunk);
    }
  } catch (err) {
    if (!cancelled) {
      try { await reader.cancel(); } catch {}
    }
    throw err;
  } finally {
    try { reader.releaseLock(); } catch {}
  }

  return Buffer.concat(chunks, totalBytes);
}

/**
 * Performs a bounded HTTP request to a local loopback Intercom daemon endpoint.
 * Enforces:
 * - http: protocol on a loopback host only (via fetchValidatedEndpoint with no allowlist)
 * - non-overridable redirect: 'error' and 3xx rejection
 * - caller-specified timeout via AbortSignal.timeout
 * - streaming response byte cap (default 64 KB)
 * - stream cancellation on non-2xx, fire-and-forget ('none'), and oversized responses
 *
 * @param {string} rawUrl
 * @param {object} [options]
 * @param {string} [options.method='GET']
 * @param {Record<string, string>} [options.headers]
 * @param {string|Buffer|Uint8Array} [options.body]
 * @param {number} [options.timeoutMs=DEFAULT_DAEMON_TIMEOUT_MS]
 * @param {number} [options.maxBytes=DEFAULT_MAX_DAEMON_RESPONSE_BYTES]
 * @param {'json'|'text'|'none'} [options.responseType='json']
 * @param {boolean} [options.allowInvalidJson=false]
 * @param {string} [options.context='local daemon endpoint']
 * @param {Function} [options.fetchImpl]
 * @returns {Promise<{ ok: boolean, status: number, data: any, text: string|null }>}
 */
async function fetchLoopbackDaemon(rawUrl, options = {}) {
  const context = options.context || 'local daemon endpoint';
  const responseType = options.responseType || 'json';
  const maxBytes = resolveMaxBytes(options.maxBytes);
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_DAEMON_TIMEOUT_MS;

  const fetchOptions = {
    method: options.method || 'GET'
  };
  if (options.headers !== undefined) {
    fetchOptions.headers = options.headers;
  }
  if (options.body !== undefined) {
    fetchOptions.body = options.body;
  }

  // Strictly enforce http: on loopback hosts only (no allowlistedHosts / allowlistEnvVar)
  const res = await fetchValidatedEndpoint(rawUrl, {
    allowedProtocols: ['http:'],
    context,
    fetchOptions,
    timeoutMs,
    fetchImpl: options.fetchImpl
  });

  if (!res.ok) {
    await cancelResponseBody(res);
    return { ok: false, status: res.status, data: null, text: null };
  }

  if (responseType === 'none') {
    await cancelResponseBody(res);
    return { ok: true, status: res.status, data: null, text: null };
  }

  const buf = await readBoundedResponseBuffer(res, { maxBytes, context });
  const text = buf.toString('utf8');

  if (responseType === 'text') {
    return { ok: true, status: res.status, data: null, text };
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch (err) {
    if (options.allowInvalidJson) {
      data = {};
    } else {
      throw err;
    }
  }

  return { ok: true, status: res.status, data, text };
}

module.exports = {
  DEFAULT_MAX_DAEMON_RESPONSE_BYTES,
  METRICS_MAX_DAEMON_RESPONSE_BYTES,
  DEFAULT_DAEMON_TIMEOUT_MS,
  ERR_RESPONSE_TOO_LARGE,
  ResponseSizeLimitError,
  isResponseTooLargeError,
  cancelResponseBody,
  readBoundedResponseBuffer,
  fetchLoopbackDaemon
};
