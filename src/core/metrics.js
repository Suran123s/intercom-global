/**
 * src/core/metrics.js
 *
 * Improvement #94: Prometheus Metrics Collector & Exposition Engine.
 * Provides a zero-dependency Prometheus metrics collector and exposition formatter
 * conforming to Prometheus Text Format 0.0.4 (RFC 0004):
 * - Counter metrics (messages_total, compaction_runs_total)
 * - Histogram metrics (delivery_latency_ms)
 * - Gauge metrics (mailboxes_total, dlq_messages_total, active_locks_total, process memory)
 * - Live mesh directory gauge synchronizer
 * - Standalone HTTP exporter and router integration
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const { getMeshDir } = require('../config');
const { safeReaddir, safeReaddirSync, SecurityError } = require('./safe-fs');

async function isRealDirectoryEntry(dirPath, entry) {
  if (!entry || entry.isSymbolicLink()) return false;
  if (entry.isDirectory()) return true;
  if (entry.isFile() || entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()) {
    return false;
  }
  try {
    const st = await fs.promises.lstat(path.join(dirPath, entry.name));
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

async function isRegularFileEntry(dirPath, entry) {
  if (!entry || entry.isSymbolicLink()) return false;
  if (entry.isFile()) return true;
  if (entry.isDirectory() || entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()) {
    return false;
  }
  try {
    const st = await fs.promises.lstat(path.join(dirPath, entry.name));
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

async function isNonSymlinkLockEntry(dirPath, entry) {
  if (!entry || entry.isSymbolicLink()) return false;
  if (entry.isFile() || entry.isDirectory()) return true;
  if (entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()) {
    return false;
  }
  try {
    const st = await fs.promises.lstat(path.join(dirPath, entry.name));
    return !st.isSymbolicLink() && (st.isFile() || st.isDirectory());
  } catch {
    return false;
  }
}

function isRealDirectoryEntrySync(dirPath, entry) {
  if (!entry || entry.isSymbolicLink()) return false;
  if (entry.isDirectory()) return true;
  if (entry.isFile() || entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()) {
    return false;
  }
  try {
    const st = fs.lstatSync(path.join(dirPath, entry.name));
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function isRegularFileEntrySync(dirPath, entry) {
  if (!entry || entry.isSymbolicLink()) return false;
  if (entry.isFile()) return true;
  if (entry.isDirectory() || entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()) {
    return false;
  }
  try {
    const st = fs.lstatSync(path.join(dirPath, entry.name));
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function isNonSymlinkLockEntrySync(dirPath, entry) {
  if (!entry || entry.isSymbolicLink()) return false;
  if (entry.isFile() || entry.isDirectory()) return true;
  if (entry.isBlockDevice() || entry.isCharacterDevice() || entry.isFIFO() || entry.isSocket()) {
    return false;
  }
  try {
    const st = fs.lstatSync(path.join(dirPath, entry.name));
    return !st.isSymbolicLink() && (st.isFile() || st.isDirectory());
  } catch {
    return false;
  }
}

const MAX_RECIPIENT_CARDINALITY = 200;
const MAX_CHANNEL_CARDINALITY = 200;
const MAX_DLQ_REASON_CARDINALITY = 50;
const MAX_SPAWN_PROFILE_CARDINALITY = 50;
const DEFAULT_LATENCY_BUCKETS = [1, 5, 10, 25, 50, 100, 250, 500, 1000];
const DEFAULT_GAUGE_CACHE_TTL_MS = 1500;

const VALID_TRANSPORTS = new Set([
  'atomic_discrete',
  'fast_path_sse',
  'safe_path_disk',
  'dlq_retry',
  'legacy_http'
]);
const VALID_FAST_QUEUE_DELIVERY_MODES = new Set([
  ...VALID_TRANSPORTS,
  'fast_path_memory'
]);
const FAST_QUEUE_DELIVERY_MODE_ALIASES = {
  'fast-path-sse': 'fast_path_sse',
  'fast-path-memory': 'fast_path_memory'
};
const VALID_A2A_STATUSES = new Set(['SUBMITTED', 'WORKING', 'COMPLETED', 'FAILED', 'CANCELED']);
const VALID_LOCK_MODES = new Set(['async', 'sync']);
const VALID_FAST_QUEUE_FALLBACK_REASONS = new Set(['worker_error', 'unregistered_agent', 'unregister_flush']);
const VALID_FAST_QUEUE_ERROR_SOURCES = new Set(['worker_handler', 'subscriber_handler', 'unregister_flush']);
const VALID_DLQ_IO_OPERATIONS = new Set(['move_to_poison', 'claim_write', 'unlink', 'reschedule_write', 'poll_tick', 'read_parse']);
const VALID_BACKGROUND_SUBSYSTEMS = new Set([
  'compaction',
  'sse_backlog',
  'a2a_ack_sync',
  'mcp_server',
  'session_bridge',
  'antigravity_bridge',
  'pi_intercom',
  'jules_bridge',
  'metrics_server',
  'metrics_gauge_scan',
  'daemon'
]);
const VALID_WAKE_CHANNELS = new Set([
  'pi-intercom-ipc',
  'durable-mailbox',
  'opencode-rest',
  'hermes-gateway',
  'devin-cloud'
]);
const VALID_WAKE_STATUSES = new Set([
  'delivered',
  'failed',
  'blocked',
  'rate_limited',
  'offline',
  'http_error',
  'timeout',
  'skipped'
]);
const VALID_SPAWN_STATUSES = new Set([
  'started',
  'ready',
  'already_running',
  'failed',
  'timeout',
  'exited_early',
  'blocked',
  'not_found'
]);
const VALID_INTERRUPT_TIERS = new Set([
  'pty_stdin_preemption',
  'jsonrpc_in_band_cancellation',
  'out_of_band_http_daemon',
  'mesh',
  'flag_consume'
]);
const VALID_INTERRUPT_STATUSES = new Set(['attempted', 'succeeded', 'failed', 'timeout']);
const VALID_CONTROLLER_CONFIG_SOURCES = new Set(['agents_config']);
const VALID_CONTROLLER_CONFIG_REASONS = new Set(['parse_error', 'unsafe_file', 'invalid_schema', 'read_error']);
const VALID_MESSAGE_TYPES = new Set(['task_dispatch', 'task_response', 'interrupt', 'heartbeat', 'ack']);
const VALID_MESSAGE_PRIORITIES = new Set(['LOW', 'NORMAL', 'HIGH', 'CRITICAL']);
const VALID_DELIVERY_STATUSES = new Set(['delivered', 'delivered_fast_path', 'delivered_safe_path', 'dlq_retried']);
const VALID_MCP_TOOLS = new Set([
  'send_message',
  'receive_messages',
  'interrupt_agent',
  'get_agent_status',
  'list_agents',
  'intercom_send',
  'intercom_wake',
  'intercom_watch',
  'intercom_read',
  'intercom_clear',
  'intercom_list_peers'
]);
const VALID_MCP_TOOL_OUTCOMES = new Set(['success', 'error', 'denied', 'unknown_tool']);
const VALID_MCP_FALLBACK_REASONS = new Set(['http_error', 'timeout', 'network_error', 'other']);

const MAX_STACK_LENGTH = 2048;

function sanitizeErrorText(rawText, maxLen = 500) {
  let str = String(rawText || '')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/Authorization\s*[:=]\s*[^\s,;]+/gi, 'Authorization: [REDACTED]');
  const devinKey = process.env.DEVIN_API_KEY;
  if (devinKey && devinKey.length >= 6 && str.includes(devinKey)) {
    str = str.split(devinKey).join('[REDACTED]');
  }
  return str.slice(0, maxLen);
}

function sanitizeErrorMessage(rawMessage) {
  return sanitizeErrorText(rawMessage || 'Unknown error', 500);
}

/**
 * Emits a single structured JSON error record to process.stderr.
 * Respects INTERCOM_LOG_LEVEL=silent and never logs bearer tokens, auth headers, or payloads.
 * @param {object} [fields={}]
 */
function logStructuredError(fields = {}) {
  try {
    const level = String(process.env.INTERCOM_LOG_LEVEL || '').trim().toLowerCase();
    if (level === 'silent') return;

    const err = fields.err;
    const errorName = fields.errorName
      || (err && typeof err === 'object' && err.name ? String(err.name) : 'Error');
    const rawMsg = fields.message
      || (typeof err === 'string' ? err : (err && err.message ? err.message : 'Unknown error'));
    const errorCode = fields.errorCode
      || (err && typeof err === 'object' && err.code !== undefined ? String(err.code) : undefined);

    const record = {
      timestamp: new Date().toISOString(),
      level: 'error',
      event: String(fields.event || 'error')
    };
    if (fields.subsystem) record.subsystem = String(fields.subsystem);
    if (fields.operation) record.operation = String(fields.operation).slice(0, 64);
    if (fields.tool) record.tool = String(fields.tool).slice(0, 64);
    if (fields.method) record.method = String(fields.method).toUpperCase().slice(0, 16);
    if (fields.route) record.route = String(fields.route).slice(0, 64);
    if (Number.isInteger(fields.statusCode)) record.statusCode = fields.statusCode;
    if (Number.isInteger(fields.rpcCode)) record.rpcCode = fields.rpcCode;
    record.errorName = errorName.slice(0, 64);
    if (errorCode) record.errorCode = errorCode.slice(0, 64);
    record.message = sanitizeErrorMessage(rawMsg);
    if (fields.includeStack === true) {
      const rawStack = typeof fields.stack === 'string'
        ? fields.stack
        : (err && typeof err === 'object' && typeof err.stack === 'string' ? err.stack : '');
      if (rawStack) {
        record.stack = sanitizeErrorText(rawStack, MAX_STACK_LENGTH);
      }
    }

    process.stderr.write(`${JSON.stringify(record)}\n`);
  } catch {}
}

/**
 * Creates a bounded per-key error log throttler for polling loops so repeated
 * failures on the same corrupt file do not flood stderr on every poll tick.
 * Callers should still increment metrics on every failure before calling log().
 * @param {object} [options={}]
 * @returns {{ log: (key: string, fields: object) => boolean, reset: () => void }}
 */
function createErrorLogThrottler(options = {}) {
  const defaultWindowMs = 60000;
  const maxKeys = (Number.isFinite(options.maxKeys) && options.maxKeys > 0) ? Math.floor(options.maxKeys) : 500;
  const lastLoggedAt = new Map();

  const resolveWindowMs = () => {
    if (Number.isFinite(options.windowMs) && options.windowMs >= 0) {
      return options.windowMs;
    }
    const envVal = Number(process.env.INTERCOM_ERROR_LOG_THROTTLE_MS);
    if (Number.isFinite(envVal) && envVal >= 0 && process.env.INTERCOM_ERROR_LOG_THROTTLE_MS !== undefined && process.env.INTERCOM_ERROR_LOG_THROTTLE_MS !== '') {
      return envVal;
    }
    return defaultWindowMs;
  };

  return {
    log(key, fields) {
      const now = Date.now();
      const windowMs = resolveWindowMs();
      const normalizedKey = String(key || 'default');
      const prev = lastLoggedAt.get(normalizedKey);
      if (prev !== undefined && windowMs > 0 && (now - prev) < windowMs) {
        return false;
      }
      if (lastLoggedAt.has(normalizedKey)) {
        lastLoggedAt.delete(normalizedKey);
      } else if (lastLoggedAt.size >= maxKeys) {
        const oldest = lastLoggedAt.keys().next().value;
        if (oldest !== undefined) lastLoggedAt.delete(oldest);
      }
      lastLoggedAt.set(normalizedKey, now);
      logStructuredError(fields);
      return true;
    },
    reset() {
      lastLoggedAt.clear();
    }
  };
}

function normalizeDlqReason(reason) {
  if (!reason) return 'UNKNOWN';
  let fallbackName = '';
  if (typeof reason === 'object') {
    if (reason.code && typeof reason.code === 'string') {
      return reason.code.toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 32) || 'UNKNOWN';
    }
    if (reason.name && typeof reason.name === 'string' && reason.name !== 'Error') {
      fallbackName = reason.name.toUpperCase().replace(/[^A-Z0-9_]/g, '_').slice(0, 32);
    }
    if (reason.message) {
      reason = reason.message;
    } else if (fallbackName) {
      return fallbackName;
    }
  }
  const str = String(reason).trim();
  if (!str) return fallbackName || 'UNKNOWN';
  // Extract leading error code if present (e.g. "ENOENT: ...", "SecurityError: ...")
  const codeMatch = str.match(/^([A-Za-z][A-Za-z0-9_]{1,31})(?:\s*:|$)/);
  if (codeMatch) {
    return codeMatch[1].toUpperCase();
  }
  if (/timeout|timed out/i.test(str)) return 'TIMEOUT';
  if (/enoent|not found/i.test(str)) return 'ENOENT';
  if (/eperm|ebusy|eacces|lock/i.test(str)) return 'LOCK_OR_ACCESS_ERROR';
  if (/security|traversal|invalid/i.test(str)) return 'VALIDATION_ERROR';
  if (/json|parse/i.test(str)) return 'PARSE_ERROR';
  return fallbackName || str.toUpperCase().replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'UNKNOWN';
}

class MetricsRegistry {
  constructor(baseMeshDir = null) {
    this._explicitBaseMeshDir = baseMeshDir || null;
    this.counters = new Map();
    this.gauges = new Map();
    this.histograms = new Map();
    this._knownRecipients = new Set();
    this._knownChannels = new Set();
    this._knownDlqReasons = new Set();
    this._knownSpawnProfiles = new Set();

    // Default compaction metrics counters
    this.compactionRuns = 0;
    this.compactionPrunedDirs = 0;
    this.compactionReclaimedBytes = 0;

    // Short TTL cache for async filesystem gauge scans (protects against scrape storms)
    this.gaugeCacheTtlMs = DEFAULT_GAUGE_CACHE_TTL_MS;
    this._gaugeCache = new Map(); // cacheKey -> { expiresAt, data }
    this._gaugeScanGeneration = new Map(); // cacheKey -> monotonic scan generation
    this._gaugeCacheGeneration = new Map(); // cacheKey -> latest committed generation
    this._inFlightGaugeScans = new Map(); // cacheKey -> Promise
    this._gaugeErrorLogThrottler = createErrorLogThrottler();
  }

  get baseMeshDir() {
    return this._explicitBaseMeshDir || getMeshDir();
  }

  set baseMeshDir(val) {
    this._explicitBaseMeshDir = val || null;
  }

  _normalizeLabels(labels = {}) {
    if (!labels || typeof labels !== 'object') return {};
    const sorted = {};
    for (const key of Object.keys(labels).sort()) {
      if (labels[key] !== undefined) {
        sorted[key] = labels[key];
      }
    }
    return sorted;
  }

  _seriesKey(name, normalizedLabels) {
    return `${name}:${JSON.stringify(normalizedLabels)}`;
  }

  /**
   * Increments a counter metric.
   * @param {string} name
   * @param {object} [labels={}]
   * @param {number} [value=1]
   */
  increment(name, labels = {}, value = 1) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
    const normalizedLabels = this._normalizeLabels(labels);
    const key = this._seriesKey(name, normalizedLabels);
    const current = this.counters.get(key) || { name, labels: normalizedLabels, value: 0 };
    current.value += value;
    this.counters.set(key, current);
  }

  /**
   * Sets a gauge metric.
   * @param {string} name
   * @param {object} [labels={}]
   * @param {number} [value=0]
   */
  setGauge(name, labels = {}, value = 0) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return;
    const normalizedLabels = this._normalizeLabels(labels);
    const key = this._seriesKey(name, normalizedLabels);
    this.gauges.set(key, { name, labels: normalizedLabels, value });
  }

  /**
   * Records an observation in a histogram metric with cumulative bucket counts.
   * @param {string} name
   * @param {object} [labels={}]
   * @param {number} [value=0]
   */
  observe(name, labels = {}, value = 0) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return;
    const normalizedLabels = this._normalizeLabels(labels);
    const key = this._seriesKey(name, normalizedLabels);
    const current = this.histograms.get(key) || {
      name,
      labels: normalizedLabels,
      count: 0,
      sum: 0,
      buckets: DEFAULT_LATENCY_BUCKETS.map((le) => ({ le, count: 0 }))
    };
    current.count++;
    current.sum += value;
    for (const bucket of current.buckets) {
      if (value <= bucket.le) {
        bucket.count++;
      }
    }
    this.histograms.set(key, current);
  }

  /**
   * Formats a label dictionary into Prometheus label syntax: {k="v",...}
   * Escapes backslash, double-quote, CR, and LF per Prometheus Text Format 0.0.4.
   * @param {object} [labels={}]
   * @returns {string}
   */
  formatLabels(labels = {}) {
    const entries = Object.entries(labels);
    if (entries.length === 0) return '';
    const formatted = entries
      .map(([k, v]) => {
        const escaped = String(v)
          .replace(/\\/g, '\\\\')
          .replace(/"/g, '\\"')
          .replace(/\r/g, '\\r')
          .replace(/\n/g, '\\n');
        return `${k}="${escaped}"`;
      })
      .join(',');
    return `{${formatted}}`;
  }

  _boundRecipientLabel(recipient = 'unknown') {
    const clean = String(recipient || 'unknown').slice(0, 64);
    if (this._knownRecipients.has(clean)) return clean;
    if (this._knownRecipients.size < MAX_RECIPIENT_CARDINALITY) {
      this._knownRecipients.add(clean);
      return clean;
    }
    return '_other';
  }

  _boundChannelLabel(channel = 'unknown') {
    const clean = String(channel || 'unknown').slice(0, 64);
    if (this._knownChannels.has(clean)) return clean;
    if (this._knownChannels.size < MAX_CHANNEL_CARDINALITY) {
      this._knownChannels.add(clean);
      return clean;
    }
    return '_other';
  }

  _boundDlqReasonLabel(reason = 'UNKNOWN') {
    const code = normalizeDlqReason(reason);
    if (this._knownDlqReasons.has(code)) return code;
    if (this._knownDlqReasons.size < MAX_DLQ_REASON_CARDINALITY) {
      this._knownDlqReasons.add(code);
      return code;
    }
    return 'OTHER';
  }

  _boundSpawnProfileLabel(profile = 'unknown') {
    const clean = String(profile || 'unknown').trim().toLowerCase().slice(0, 48) || 'unknown';
    if (this._knownSpawnProfiles.has(clean)) return clean;
    if (this._knownSpawnProfiles.size < MAX_SPAWN_PROFILE_CARDINALITY) {
      this._knownSpawnProfiles.add(clean);
      return clean;
    }
    return '_other';
  }

  /**
   * Records a sent message event with bounded label cardinality.
   */
  recordMessageSent(type = 'task_dispatch', priority = 'NORMAL', recipient = 'unknown') {
    const rawType = String(type || 'task_dispatch');
    const cleanType = VALID_MESSAGE_TYPES.has(rawType) ? rawType : 'other';
    const rawPriority = String(priority || 'NORMAL').toUpperCase();
    const cleanPriority = VALID_MESSAGE_PRIORITIES.has(rawPriority) ? rawPriority : 'OTHER';
    const boundedRecipient = this._boundRecipientLabel(recipient);
    this.increment('intercom_messages_sent_total', {
      priority: cleanPriority,
      recipient: boundedRecipient,
      type: cleanType
    });
  }

  /**
   * Records a delivered message event and its latency with bounded label cardinality.
   */
  recordMessageDelivered(
    type = 'task_dispatch',
    recipient = 'unknown',
    status = 'delivered',
    latencyMs = 0,
    transport = 'atomic_discrete'
  ) {
    const rawType = String(type || 'task_dispatch');
    const cleanType = VALID_MESSAGE_TYPES.has(rawType) ? rawType : 'other';
    const rawStatus = String(status || 'delivered');
    const cleanStatus = VALID_DELIVERY_STATUSES.has(rawStatus) ? rawStatus : 'other';
    const boundedRecipient = this._boundRecipientLabel(recipient);
    this.increment('intercom_messages_total', {
      status: cleanStatus,
      recipient: boundedRecipient,
      type: cleanType
    });
    if (latencyMs > 0) {
      const cleanTransport = transport
        ? (VALID_TRANSPORTS.has(String(transport)) ? String(transport) : 'other')
        : 'atomic_discrete';
      this.observe('intercom_delivery_latency_ms', { transport: cleanTransport }, latencyMs);
    }
  }

  /**
   * Records an HTTP request outcome and (for non-streaming routes) its duration histogram observation.
   * @param {string} method
   * @param {string} route Static low-cardinality route template or guard outcome
   * @param {number|string} status HTTP status code
   * @param {number|null} [durationMs=null]
   * @param {object} [options={}] { observeDuration: boolean }
   */
  recordHttpRequest(method = 'GET', route = 'unmatched', status = 200, durationMs = null, options = {}) {
    const cleanMethod = String(method || 'GET').toUpperCase().slice(0, 16);
    const cleanRoute = String(route || 'unmatched').slice(0, 64);
    const cleanStatus = String(status || 200).slice(0, 8);
    this.increment('intercom_http_requests_total', {
      method: cleanMethod,
      route: cleanRoute,
      status: cleanStatus
    });
    if (
      options.observeDuration !== false &&
      typeof durationMs === 'number' &&
      Number.isFinite(durationMs) &&
      durationMs >= 0
    ) {
      this.observe('intercom_http_request_duration_ms', {
        method: cleanMethod,
        route: cleanRoute
      }, durationMs);
    }
  }

  /**
   * Records an A2A task lifecycle event (creation or terminal state transition).
   * @param {string} status
   */
  recordA2ATask(status = 'SUBMITTED') {
    const normalized = String(status || 'SUBMITTED').toUpperCase();
    const cleanStatus = VALID_A2A_STATUSES.has(normalized) ? normalized : 'OTHER';
    this.increment('intercom_a2a_tasks_total', { status: cleanStatus });
  }

  /**
   * Records an A2A JSON-RPC 2.0 error response by numeric error code.
   * @param {number|string} code
   */
  recordA2ARpcError(code = -32603) {
    const num = Number(code);
    const cleanCode = Number.isInteger(num) ? String(num) : 'unknown';
    this.increment('intercom_a2a_rpc_errors_total', { code: cleanCode });
  }

  /**
   * Records a caught background daemon or async sync exception by subsystem.
   * @param {string} subsystem
   */
  recordBackgroundError(subsystem = 'other') {
    const clean = VALID_BACKGROUND_SUBSYSTEMS.has(String(subsystem)) ? String(subsystem) : 'other';
    this.increment('intercom_background_errors_total', { subsystem: clean });
  }

  /**
   * Records an auto-wake outcome by fixed channel and status allowlists.
   * @param {string} [channel='other']
   * @param {string} [status='failed']
   */
  recordWakeOutcome(channel = 'other', status = 'failed') {
    const cleanChannel = VALID_WAKE_CHANNELS.has(String(channel)) ? String(channel) : 'other';
    const cleanStatus = VALID_WAKE_STATUSES.has(String(status)) ? String(status) : 'other';
    this.increment('intercom_controller_wake_total', {
      channel: cleanChannel,
      status: cleanStatus
    });
  }

  /**
   * Records a spawner outcome by bounded profile label and fixed status allowlist.
   * @param {string} [profile='unknown']
   * @param {string} [status='failed']
   */
  recordSpawnOutcome(profile = 'unknown', status = 'failed') {
    const boundedProfile = this._boundSpawnProfileLabel(profile);
    const cleanStatus = VALID_SPAWN_STATUSES.has(String(status)) ? String(status) : 'other';
    this.increment('intercom_controller_spawn_total', {
      profile: boundedProfile,
      status: cleanStatus
    });
  }

  /**
   * Records an interrupt tier outcome by fixed tier and status allowlists.
   * @param {string} [tier='other']
   * @param {string} [status='attempted']
   */
  recordInterruptOutcome(tier = 'other', status = 'attempted') {
    const cleanTier = VALID_INTERRUPT_TIERS.has(String(tier)) ? String(tier) : 'other';
    const cleanStatus = VALID_INTERRUPT_STATUSES.has(String(status)) ? String(status) : 'other';
    this.increment('intercom_controller_interrupt_total', {
      tier: cleanTier,
      status: cleanStatus
    });
  }

  /**
   * Records a controller config load or parse error by fixed source and reason allowlists.
   * @param {string} [source='agents_config']
   * @param {string} [reason='parse_error']
   */
  recordControllerConfigError(source = 'agents_config', reason = 'parse_error') {
    const cleanSource = VALID_CONTROLLER_CONFIG_SOURCES.has(String(source)) ? String(source) : 'other';
    const cleanReason = VALID_CONTROLLER_CONFIG_REASONS.has(String(reason)) ? String(reason) : 'other';
    this.increment('intercom_controller_config_errors_total', {
      source: cleanSource,
      reason: cleanReason
    });
  }

  /**
   * Records an MCP tool invocation outcome with bounded static label cardinality.
   * @param {string} [tool='other']
   * @param {string} [outcome='success']
   */
  recordMcpToolCall(tool = 'other', outcome = 'success') {
    const cleanTool = VALID_MCP_TOOLS.has(String(tool)) ? String(tool) : 'other';
    const cleanOutcome = VALID_MCP_TOOL_OUTCOMES.has(String(outcome)) ? String(outcome) : 'other';
    this.increment('intercom_mcp_tool_calls_total', { tool: cleanTool, outcome: cleanOutcome });
  }

  /**
   * Records an MCP daemon fast-path fallback to disk with bounded static label cardinality.
   * @param {string} [tool='send_message']
   * @param {string} [reason='other']
   */
  recordMcpFallback(tool = 'send_message', reason = 'other') {
    const cleanTool = VALID_MCP_TOOLS.has(String(tool)) ? String(tool) : 'other';
    const cleanReason = VALID_MCP_FALLBACK_REASONS.has(String(reason)) ? String(reason) : 'other';
    this.increment('intercom_mcp_fallbacks_total', { tool: cleanTool, reason: cleanReason });
  }

  /**
   * Records an in-memory fast-queue delivery event with a bounded snake_case allowlist.
   */
  recordFastQueueDelivery(mode = 'fast_path_memory') {
    const raw = String(mode || 'fast_path_memory');
    const normalized = FAST_QUEUE_DELIVERY_MODE_ALIASES[raw] || raw;
    const cleanMode = VALID_FAST_QUEUE_DELIVERY_MODES.has(normalized) ? normalized : 'other';
    this.increment('intercom_fast_queue_delivered_total', { mode: cleanMode });
  }

  /**
   * Records an in-memory fast-queue overflow eviction (oldest item shifted out).
   */
  recordFastQueueEviction() {
    this.increment('intercom_fast_queue_evictions_total', {});
  }

  /**
   * Records a fast-queue fallback to durable disk storage.
   * @param {string} [reason='unregistered_agent']
   */
  recordFastQueueFallback(reason = 'unregistered_agent') {
    const cleanReason = VALID_FAST_QUEUE_FALLBACK_REASONS.has(String(reason)) ? String(reason) : 'other';
    this.increment('intercom_fast_queue_fallbacks_total', { reason: cleanReason });
  }

  /**
   * Records an error caught inside a fast-queue worker, subscriber, or flush handler.
   * @param {string} [source='worker_handler']
   */
  recordFastQueueError(source = 'worker_handler') {
    const cleanSource = VALID_FAST_QUEUE_ERROR_SOURCES.has(String(source)) ? String(source) : 'other';
    this.increment('intercom_fast_queue_errors_total', { source: cleanSource });
  }

  /**
   * Records a message filtered out by a FastQueue subscription filter.
   */
  recordFastQueueFiltered() {
    this.increment('intercom_fast_queue_filtered_total', {});
  }

  /**
   * Records a dead-letter queue enqueue event with normalized bounded error code label.
   */
  recordDlqEnqueue(reason = 'UNKNOWN') {
    const boundedReason = this._boundDlqReasonLabel(reason);
    this.increment('intercom_dlq_enqueued_total', { reason: boundedReason });
  }

  /**
   * Records a failed DLQ retry attempt with normalized bounded error code label.
   * @param {string|Error} [reason='UNKNOWN']
   */
  recordDlqRetryFailure(reason = 'UNKNOWN') {
    const boundedReason = this._boundDlqReasonLabel(reason);
    this.increment('intercom_dlq_retry_failures_total', { reason: boundedReason });
  }

  /**
   * Records a DLQ message transitioned to poison-pill quarantine.
   * @param {string|Error} [reason='UNKNOWN']
   */
  recordDlqPoisoned(reason = 'UNKNOWN') {
    const boundedReason = this._boundDlqReasonLabel(reason);
    this.increment('intercom_dlq_poisoned_total', { reason: boundedReason });
  }

  /**
   * Records a filesystem or I/O error caught during DLQ retry processing.
   * @param {string} [operation='unknown']
   */
  recordDlqIoError(operation = 'unknown') {
    const cleanOp = VALID_DLQ_IO_OPERATIONS.has(String(operation)) ? String(operation) : 'other';
    this.increment('intercom_dlq_io_errors_total', { operation: cleanOp });
  }

  /**
   * Records a CAS lock contention event (EEXIST retry).
   * @param {string} [mode='async']
   */
  recordLockContention(mode = 'async') {
    const cleanMode = VALID_LOCK_MODES.has(String(mode)) ? String(mode) : 'async';
    this.increment('intercom_lock_contention_total', { mode: cleanMode });
  }

  /**
   * Records a CAS stale lock reclaim event.
   * @param {string} [mode='async']
   */
  recordLockStaleReclaim(mode = 'async') {
    const cleanMode = VALID_LOCK_MODES.has(String(mode)) ? String(mode) : 'async';
    this.increment('intercom_lock_stale_reclaims_total', { mode: cleanMode });
  }

  /**
   * Records a CAS lock acquisition timeout.
   * @param {string} [mode='async']
   */
  recordLockTimeout(mode = 'async') {
    const cleanMode = VALID_LOCK_MODES.has(String(mode)) ? String(mode) : 'async';
    this.increment('intercom_lock_timeouts_total', { mode: cleanMode });
  }

  /**
   * Records CAS lock wait duration in milliseconds.
   * @param {string} [mode='async']
   * @param {number} [durationMs=0]
   */
  recordLockWait(mode = 'async', durationMs = 0) {
    if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return;
    const cleanMode = VALID_LOCK_MODES.has(String(mode)) ? String(mode) : 'async';
    this.observe('intercom_lock_wait_duration_ms', { mode: cleanMode }, durationMs);
  }

  /**
   * Records a compaction execution.
   */
  recordCompactionRun(prunedDirs = 0, reclaimedBytes = 0) {
    this.compactionRuns++;
    this.compactionPrunedDirs += prunedDirs;
    this.compactionReclaimedBytes += reclaimedBytes;
  }

  /**
   * Updates the active SSE client count gauge.
   * @param {number} count
   */
  recordSseClientCount(count = 0) {
    if (typeof count !== 'number' || !Number.isFinite(count)) return;
    this.setGauge('intercom_sse_clients_active', {}, Math.max(0, Math.floor(count)));
  }

  /**
   * Records an HTTP 429 SSE connection rejection.
   * @param {string} [reason='global_limit']
   */
  recordSseRejection(reason = 'global_limit') {
    const cleanReason = String(reason || 'global_limit').slice(0, 32);
    this.increment('intercom_sse_rejections_total', { reason: cleanReason });
  }

  /**
   * Records an SSE client eviction (e.g., 1 MB backpressure limit or write error).
   * @param {string} [reason='backpressure']
   */
  recordSseEviction(reason = 'backpressure') {
    const cleanReason = String(reason || 'backpressure').slice(0, 32);
    this.increment('intercom_sse_evictions_total', { reason: cleanReason });
  }

  /**
   * Records a pub/sub channel message write with bounded channel label cardinality.
   * @param {string} [channel='#general']
   */
  recordChannelMessage(channel = '#general') {
    const boundedChannel = this._boundChannelLabel(channel);
    this.increment('intercom_channel_messages_total', { channel: boundedChannel });
  }

  /**
   * Records messages trimmed from a pub/sub channel by bounded retention.
   * @param {string} [channel='#general']
   * @param {number} [trimmedCount=0]
   */
  recordChannelTrim(channel = '#general', trimmedCount = 0) {
    if (typeof trimmedCount !== 'number' || !Number.isFinite(trimmedCount) || trimmedCount <= 0) return;
    const boundedChannel = this._boundChannelLabel(channel);
    this.increment('intercom_channel_trimmed_messages_total', { channel: boundedChannel }, trimmedCount);
  }

  /**
   * Clears any cached filesystem gauge snapshots.
   */
  invalidateGaugeCache() {
    this._gaugeCache.clear();
    for (const [k, gen] of this._gaugeScanGeneration.entries()) {
      this._gaugeCacheGeneration.set(k, Math.max(this._gaugeCacheGeneration.get(k) || 0, gen));
    }
  }

  _recordGaugeScanError(scanErrors, subdir, err, meshDir) {
    if (!err) return;
    const isSecurityError = Boolean(err instanceof SecurityError || err.name === 'SecurityError');
    if (!isSecurityError && err.code === 'ENOENT') return;

    const code = err.code !== undefined && err.code !== null
      ? String(err.code)
      : (isSecurityError ? 'SECURITY_ERROR' : 'UNKNOWN');
    const errorName = err.name ? String(err.name) : 'Error';
    const message = sanitizeErrorMessage(err.message || String(err));

    scanErrors.push({
      subdir,
      code,
      errorName,
      message,
      isSecurityError
    });

    this.recordBackgroundError('metrics_gauge_scan');
    this._gaugeErrorLogThrottler.log(`${meshDir || ''}:${subdir}:${code}:${errorName}`, {
      event: 'metrics_gauge_scan_error',
      subsystem: 'metrics_gauge_scan',
      operation: `scan_${subdir}`,
      err
    });
  }

  /**
   * Asynchronously scans filesystem for active mailboxes, DLQ messages, poison pills, and held CAS locks.
   * Caches results briefly (default 1500ms) to protect the daemon against Prometheus scrape storms.
   * Skips per-mailbox message file scans unless options.includeMailboxCounts is true.
   */
  async gatherFilesystemGauges(meshDir = this.baseMeshDir, options = {}) {
    const includeMailboxCounts = Boolean(options && options.includeMailboxCounts === true);
    const forceRefresh = Boolean(options && options.forceRefresh === true);
    const ttlMs = (options && Number.isFinite(options.cacheTtlMs))
      ? options.cacheTtlMs
      : this.gaugeCacheTtlMs;
    const cacheKey = `${meshDir}:${includeMailboxCounts ? '1' : '0'}`;

    if (!forceRefresh && ttlMs > 0) {
      const cached = this._gaugeCache.get(cacheKey);
      if (cached && Date.now() < cached.expiresAt) {
        return cached.data;
      }
    }

    const inFlightKey = forceRefresh ? `${cacheKey}:force` : cacheKey;
    const inFlight = this._inFlightGaugeScans.get(inFlightKey)
      || (!forceRefresh ? this._inFlightGaugeScans.get(`${cacheKey}:force`) : null);
    if (inFlight) {
      return inFlight;
    }

    const scanGen = (this._gaugeScanGeneration.get(cacheKey) || 0) + 1;
    this._gaugeScanGeneration.set(cacheKey, scanGen);

    const scanPromise = (async () => {
      let activeMailboxes = 0;
      const mailboxCounts = new Map();
      let dlqCount = 0;
      let dlqPoisonCount = 0;
      let activeLocks = 0;
      const scanErrors = [];

      const inboxBase = path.join(meshDir, 'inbox');
      try {
        const dirs = await safeReaddir(inboxBase, { baseDir: meshDir, withFileTypes: true });
        const subdirs = [];
        for (const d of dirs) {
          if (await isRealDirectoryEntry(inboxBase, d)) {
            subdirs.push(d);
          }
        }
        activeMailboxes = subdirs.length;
        if (includeMailboxCounts && subdirs.length > 0) {
          const BATCH_SIZE = 32;
          for (let i = 0; i < subdirs.length; i += BATCH_SIZE) {
            const batch = subdirs.slice(i, i + BATCH_SIZE);
            await Promise.all(
              batch.map(async (d) => {
                const fullDir = path.join(inboxBase, d.name);
                try {
                  const entries = await safeReaddir(fullDir, { baseDir: meshDir, withFileTypes: true });
                  let count = 0;
                  for (const entry of entries) {
                    if (
                      entry.name.endsWith('.json') &&
                      !entry.name.startsWith('.tmp') &&
                      await isRegularFileEntry(fullDir, entry)
                    ) {
                      count++;
                    }
                  }
                  mailboxCounts.set(d.name, count);
                } catch (err) {
                  this._recordGaugeScanError(scanErrors, `inbox/${d.name}`, err, meshDir);
                }
              })
            );
          }
        }
      } catch (err) {
        this._recordGaugeScanError(scanErrors, 'inbox', err, meshDir);
      }

      const dlqBase = path.join(meshDir, 'dlq');
      const poisonBase = path.join(dlqBase, 'poison');
      const locksBase = path.join(meshDir, 'locks');

      const [dlqEntries, poisonEntries, lockEntries] = await Promise.all([
        safeReaddir(dlqBase, { baseDir: meshDir, withFileTypes: true }).catch((err) => {
          this._recordGaugeScanError(scanErrors, 'dlq', err, meshDir);
          return null;
        }),
        safeReaddir(poisonBase, { baseDir: meshDir, withFileTypes: true }).catch((err) => {
          this._recordGaugeScanError(scanErrors, 'dlq/poison', err, meshDir);
          return null;
        }),
        safeReaddir(locksBase, { baseDir: meshDir, withFileTypes: true }).catch((err) => {
          this._recordGaugeScanError(scanErrors, 'locks', err, meshDir);
          return null;
        })
      ]);

      if (Array.isArray(dlqEntries)) {
        for (const entry of dlqEntries) {
          if (entry.name.endsWith('.json') && await isRegularFileEntry(dlqBase, entry)) {
            dlqCount++;
          }
        }
      }
      if (Array.isArray(poisonEntries)) {
        for (const entry of poisonEntries) {
          if (entry.name.endsWith('.json') && await isRegularFileEntry(poisonBase, entry)) {
            dlqPoisonCount++;
          }
        }
      }
      if (Array.isArray(lockEntries)) {
        for (const entry of lockEntries) {
          if (entry.name.endsWith('.lock') && await isNonSymlinkLockEntry(locksBase, entry)) {
            activeLocks++;
          }
        }
      }

      const result = {
        activeMailboxes,
        mailboxCounts,
        dlqCount,
        dlqPoisonCount,
        activeLocks,
        scanErrors
      };

      if (scanErrors.length > 0) {
        this._gaugeCache.delete(cacheKey);
      } else if (ttlMs > 0 && scanGen > (this._gaugeCacheGeneration.get(cacheKey) || 0)) {
        this._gaugeCacheGeneration.set(cacheKey, scanGen);
        this._gaugeCache.set(cacheKey, {
          expiresAt: Date.now() + ttlMs,
          data: result
        });
      }

      return result;
    })();

    this._inFlightGaugeScans.set(inFlightKey, scanPromise);

    try {
      return await scanPromise;
    } finally {
      if (this._inFlightGaugeScans.get(inFlightKey) === scanPromise) {
        this._inFlightGaugeScans.delete(inFlightKey);
      }
    }
  }

  /**
   * Synchronous filesystem gauge scan retained for backward-compatible synchronous render().
   */
  gatherFilesystemGaugesSync(meshDir = this.baseMeshDir, options = {}) {
    const includeMailboxCounts = options && options.includeMailboxCounts === true;
    let activeMailboxes = 0;
    const mailboxCounts = new Map();
    let dlqCount = 0;
    let dlqPoisonCount = 0;
    let activeLocks = 0;
    const scanErrors = [];

    const inboxBase = path.join(meshDir, 'inbox');
    try {
      const dirs = safeReaddirSync(inboxBase, { baseDir: meshDir, withFileTypes: true });
      for (const d of dirs) {
        if (isRealDirectoryEntrySync(inboxBase, d)) {
          activeMailboxes++;
          if (includeMailboxCounts) {
            const fullDir = path.join(inboxBase, d.name);
            try {
              const entries = safeReaddirSync(fullDir, { baseDir: meshDir, withFileTypes: true });
              let count = 0;
              for (const entry of entries) {
                if (
                  entry.name.endsWith('.json') &&
                  !entry.name.startsWith('.tmp') &&
                  isRegularFileEntrySync(fullDir, entry)
                ) {
                  count++;
                }
              }
              mailboxCounts.set(d.name, count);
            } catch (err) {
              this._recordGaugeScanError(scanErrors, `inbox/${d.name}`, err, meshDir);
            }
          }
        }
      }
    } catch (err) {
      this._recordGaugeScanError(scanErrors, 'inbox', err, meshDir);
    }

    const dlqBase = path.join(meshDir, 'dlq');
    try {
      const dlqEntries = safeReaddirSync(dlqBase, { baseDir: meshDir, withFileTypes: true });
      for (const entry of dlqEntries) {
        if (entry.name.endsWith('.json') && isRegularFileEntrySync(dlqBase, entry)) {
          dlqCount++;
        }
      }
    } catch (err) {
      this._recordGaugeScanError(scanErrors, 'dlq', err, meshDir);
    }

    const poisonBase = path.join(dlqBase, 'poison');
    try {
      const poisonEntries = safeReaddirSync(poisonBase, { baseDir: meshDir, withFileTypes: true });
      for (const entry of poisonEntries) {
        if (entry.name.endsWith('.json') && isRegularFileEntrySync(poisonBase, entry)) {
          dlqPoisonCount++;
        }
      }
    } catch (err) {
      this._recordGaugeScanError(scanErrors, 'dlq/poison', err, meshDir);
    }

    const locksBase = path.join(meshDir, 'locks');
    try {
      const lockEntries = safeReaddirSync(locksBase, { baseDir: meshDir, withFileTypes: true });
      for (const entry of lockEntries) {
        if (entry.name.endsWith('.lock') && isNonSymlinkLockEntrySync(locksBase, entry)) {
          activeLocks++;
        }
      }
    } catch (err) {
      this._recordGaugeScanError(scanErrors, 'locks', err, meshDir);
    }

    return {
      activeMailboxes,
      mailboxCounts,
      dlqCount,
      dlqPoisonCount,
      activeLocks,
      scanErrors
    };
  }

  _applyFilesystemGauges(fsGauges) {
    const failedSubdirs = new Set(
      Array.isArray(fsGauges && fsGauges.scanErrors)
        ? fsGauges.scanErrors.map((e) => e && e.subdir).filter(Boolean)
        : []
    );
    if (!failedSubdirs.has('inbox')) {
      this.setGauge('intercom_mailboxes_total', {}, fsGauges.activeMailboxes);
    }
    if (!failedSubdirs.has('dlq')) {
      this.setGauge('intercom_dlq_messages_total', {}, fsGauges.dlqCount);
    }
    if (!failedSubdirs.has('dlq/poison')) {
      this.setGauge('intercom_dlq_poison_messages', {}, fsGauges.dlqPoisonCount);
    }
    if (!failedSubdirs.has('locks')) {
      this.setGauge('intercom_active_locks_total', {}, fsGauges.activeLocks);
    }
    return fsGauges;
  }

  /**
   * Asynchronously syncs live gauges with disk state (with TTL caching).
   */
  async syncLiveGaugesAsync(meshDir = this.baseMeshDir, options = {}) {
    const fsGauges = await this.gatherFilesystemGauges(meshDir, options);
    return this._applyFilesystemGauges(fsGauges);
  }

  /**
   * Syncs live gauges with disk state dynamically on every synchronous render call.
   */
  syncLiveGauges(meshDir = this.baseMeshDir, options = {}) {
    const fsGauges = this.gatherFilesystemGaugesSync(meshDir, options);
    return this._applyFilesystemGauges(fsGauges);
  }

  _appendCounterBlock(lines, name, help) {
    const series = Array.from(this.counters.values()).filter((c) => c.name === name);
    if (series.length === 0) return;
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} counter`);
    for (const c of series) {
      lines.push(`${name}${this.formatLabels(c.labels)} ${c.value}`);
    }
  }

  _appendHistogramBlock(lines, name, help) {
    const series = Array.from(this.histograms.values()).filter((h) => h.name === name);
    if (series.length === 0) return;
    lines.push(`# HELP ${name} ${help}`);
    lines.push(`# TYPE ${name} histogram`);
    for (const h of series) {
      const lbl = this.formatLabels(h.labels);
      const buckets = Array.isArray(h.buckets)
        ? h.buckets
        : DEFAULT_LATENCY_BUCKETS.map((le) => ({ le, count: 0 }));
      for (const b of buckets) {
        const bucketLbl = this.formatLabels({ ...h.labels, le: String(b.le) });
        lines.push(`${name}_bucket${bucketLbl} ${b.count}`);
      }
      const infLbl = this.formatLabels({ ...h.labels, le: '+Inf' });
      lines.push(`${name}_bucket${infLbl} ${h.count}`);
      lines.push(`${name}_sum${lbl} ${h.sum.toFixed(2)}`);
      lines.push(`${name}_count${lbl} ${h.count}`);
    }
  }

  /**
   * Formats all registered counters, histograms, gauges, and process metrics
   * into Prometheus Text Format 0.0.4.
   * @returns {string}
   */
  _formatMetricsText() {
    const lines = [];

    // 1. intercom_messages_total
    lines.push('# HELP intercom_messages_total Total count of messages dispatched across mesh');
    lines.push('# TYPE intercom_messages_total counter');
    const msgCounters = Array.from(this.counters.values()).filter((c) => c.name === 'intercom_messages_total');
    for (const c of msgCounters) {
      lines.push(`intercom_messages_total${this.formatLabels(c.labels)} ${c.value}`);
    }

    // 1b. intercom_messages_sent_total (when recorded)
    this._appendCounterBlock(lines, 'intercom_messages_sent_total', 'Total count of messages written to mesh storage');

    // 2. intercom_delivery_latency_ms
    lines.push('# HELP intercom_delivery_latency_ms Message delivery latency in milliseconds');
    lines.push('# TYPE intercom_delivery_latency_ms histogram');
    const latencies = Array.from(this.histograms.values()).filter((h) => h.name === 'intercom_delivery_latency_ms');
    for (const h of latencies) {
      const lbl = this.formatLabels(h.labels);
      const buckets = Array.isArray(h.buckets)
        ? h.buckets
        : DEFAULT_LATENCY_BUCKETS.map((le) => ({ le, count: 0 }));
      for (const b of buckets) {
        const bucketLbl = this.formatLabels({ ...h.labels, le: String(b.le) });
        lines.push(`intercom_delivery_latency_ms_bucket${bucketLbl} ${b.count}`);
      }
      const infLbl = this.formatLabels({ ...h.labels, le: '+Inf' });
      lines.push(`intercom_delivery_latency_ms_bucket${infLbl} ${h.count}`);
      lines.push(`intercom_delivery_latency_ms_sum${lbl} ${h.sum.toFixed(2)}`);
      lines.push(`intercom_delivery_latency_ms_count${lbl} ${h.count}`);
    }

    // 3. intercom_mailboxes_total
    lines.push('# HELP intercom_mailboxes_total Total active mailboxes currently in mesh');
    lines.push('# TYPE intercom_mailboxes_total gauge');
    const mboxGauges = Array.from(this.gauges.values()).filter((g) => g.name === 'intercom_mailboxes_total');
    if (mboxGauges.length === 0) {
      lines.push('intercom_mailboxes_total 0');
    } else {
      for (const g of mboxGauges) {
        lines.push(`intercom_mailboxes_total${this.formatLabels(g.labels)} ${g.value}`);
      }
    }

    // 4. intercom_dlq_messages_total
    lines.push('# HELP intercom_dlq_messages_total Total count of dead-letter messages in DLQ');
    lines.push('# TYPE intercom_dlq_messages_total gauge');
    const dlqGauges = Array.from(this.gauges.values()).filter((g) => g.name === 'intercom_dlq_messages_total');
    if (dlqGauges.length === 0) {
      lines.push('intercom_dlq_messages_total 0');
    } else {
      for (const g of dlqGauges) {
        lines.push(`intercom_dlq_messages_total${this.formatLabels(g.labels)} ${g.value}`);
      }
    }

    // 4b. intercom_dlq_poison_messages
    lines.push('# HELP intercom_dlq_poison_messages Total count of poison-pill messages quarantined in DLQ');
    lines.push('# TYPE intercom_dlq_poison_messages gauge');
    const poisonGauges = Array.from(this.gauges.values()).filter((g) => g.name === 'intercom_dlq_poison_messages');
    if (poisonGauges.length === 0) {
      lines.push('intercom_dlq_poison_messages 0');
    } else {
      for (const g of poisonGauges) {
        lines.push(`intercom_dlq_poison_messages${this.formatLabels(g.labels)} ${g.value}`);
      }
    }

    // 5. intercom_active_locks_total
    lines.push('# HELP intercom_active_locks_total Current number of held NTFS CAS locks');
    lines.push('# TYPE intercom_active_locks_total gauge');
    const lockGauges = Array.from(this.gauges.values()).filter((g) => g.name === 'intercom_active_locks_total');
    if (lockGauges.length === 0) {
      lines.push('intercom_active_locks_total 0');
    } else {
      for (const g of lockGauges) {
        lines.push(`intercom_active_locks_total${this.formatLabels(g.labels)} ${g.value}`);
      }
    }

    // 6. Compaction metrics (if any compaction occurred)
    if (this.compactionRuns > 0) {
      lines.push('# HELP intercom_compaction_runs_total Total number of compaction executions');
      lines.push('# TYPE intercom_compaction_runs_total counter');
      lines.push(`intercom_compaction_runs_total ${this.compactionRuns}`);

      lines.push('# HELP intercom_compaction_pruned_dirs_total Total empty directories pruned');
      lines.push('# TYPE intercom_compaction_pruned_dirs_total counter');
      lines.push(`intercom_compaction_pruned_dirs_total ${this.compactionPrunedDirs}`);

      lines.push('# HELP intercom_compaction_reclaimed_bytes_total Total bytes reclaimed by compaction runs');
      lines.push('# TYPE intercom_compaction_reclaimed_bytes_total counter');
      lines.push(`intercom_compaction_reclaimed_bytes_total ${this.compactionReclaimedBytes}`);
    }

    // 6b. FastQueue & DLQ counters (when recorded)
    this._appendCounterBlock(lines, 'intercom_fast_queue_delivered_total', 'Total in-memory fast-queue deliveries');
    this._appendCounterBlock(lines, 'intercom_fast_queue_evictions_total', 'Total buffered messages evicted from FastQueue due to maxQueueDepth overflow');
    this._appendCounterBlock(lines, 'intercom_fast_queue_fallbacks_total', 'Total FastQueue deliveries fallen back to durable disk storage');
    this._appendCounterBlock(lines, 'intercom_fast_queue_errors_total', 'Total errors caught inside FastQueue workers, subscribers, or flush handlers');
    this._appendCounterBlock(lines, 'intercom_fast_queue_filtered_total', 'Total FastQueue messages filtered out by subscription filters');

    this._appendCounterBlock(lines, 'intercom_dlq_enqueued_total', 'Total messages enqueued to dead-letter queue');
    this._appendCounterBlock(lines, 'intercom_dlq_retry_failures_total', 'Total failed DLQ retry delivery attempts');
    this._appendCounterBlock(lines, 'intercom_dlq_poisoned_total', 'Total DLQ messages quarantined as poison pills');
    this._appendCounterBlock(lines, 'intercom_dlq_io_errors_total', 'Total filesystem or I/O errors caught during DLQ retry processing');

    // 6b2. CAS lock telemetry (when recorded)
    this._appendCounterBlock(lines, 'intercom_lock_contention_total', 'Total CAS lock contention retries on EEXIST');
    this._appendCounterBlock(lines, 'intercom_lock_stale_reclaims_total', 'Total stale CAS locks reclaimed');
    this._appendCounterBlock(lines, 'intercom_lock_timeouts_total', 'Total CAS lock acquisition timeouts');
    this._appendHistogramBlock(lines, 'intercom_lock_wait_duration_ms', 'CAS lock acquisition wait duration in milliseconds');

    // 6b3. HTTP, A2A, and background error telemetry (when recorded)
    this._appendCounterBlock(lines, 'intercom_http_requests_total', 'Total HTTP requests handled by the Intercom daemon router');
    this._appendHistogramBlock(lines, 'intercom_http_request_duration_ms', 'Non-streaming HTTP request duration in milliseconds');
    this._appendCounterBlock(lines, 'intercom_a2a_tasks_total', 'Total A2A tasks created and transitioned to terminal states');
    this._appendCounterBlock(lines, 'intercom_a2a_rpc_errors_total', 'Total A2A JSON-RPC 2.0 error responses by error code');
    this._appendCounterBlock(lines, 'intercom_background_errors_total', 'Total caught background daemon and async sync errors by subsystem');
    this._appendCounterBlock(lines, 'intercom_mcp_tool_calls_total', 'Total MCP tool invocations by tool name and outcome');
    this._appendCounterBlock(lines, 'intercom_mcp_fallbacks_total', 'Total MCP daemon fast-path fallbacks to safe-path disk by tool name and reason');

    // 6b4. Orchestration controller telemetry (when recorded)
    this._appendCounterBlock(lines, 'intercom_controller_wake_total', 'Total agent auto-wake outcomes by channel and status');
    this._appendCounterBlock(lines, 'intercom_controller_spawn_total', 'Total agent spawn outcomes by profile and status');
    this._appendCounterBlock(lines, 'intercom_controller_interrupt_total', 'Total agent interrupt outcomes by tier and status');
    this._appendCounterBlock(lines, 'intercom_controller_config_errors_total', 'Total controller configuration load or parse errors');

    // 6c. SSE stream gauges and counters
    lines.push('# HELP intercom_sse_clients_active Current number of active SSE client connections');
    lines.push('# TYPE intercom_sse_clients_active gauge');
    const sseActiveGauges = Array.from(this.gauges.values()).filter((g) => g.name === 'intercom_sse_clients_active');
    if (sseActiveGauges.length === 0) {
      lines.push('intercom_sse_clients_active 0');
    } else {
      for (const g of sseActiveGauges) {
        lines.push(`intercom_sse_clients_active${this.formatLabels(g.labels)} ${g.value}`);
      }
    }

    const sseRejectionCounters = Array.from(this.counters.values()).filter((c) => c.name === 'intercom_sse_rejections_total');
    if (sseRejectionCounters.length > 0) {
      lines.push('# HELP intercom_sse_rejections_total Total SSE connection attempts rejected with HTTP 429');
      lines.push('# TYPE intercom_sse_rejections_total counter');
      for (const c of sseRejectionCounters) {
        lines.push(`intercom_sse_rejections_total${this.formatLabels(c.labels)} ${c.value}`);
      }
    }

    const sseEvictionCounters = Array.from(this.counters.values()).filter((c) => c.name === 'intercom_sse_evictions_total');
    if (sseEvictionCounters.length > 0) {
      lines.push('# HELP intercom_sse_evictions_total Total SSE clients evicted due to backpressure or write errors');
      lines.push('# TYPE intercom_sse_evictions_total counter');
      for (const c of sseEvictionCounters) {
        lines.push(`intercom_sse_evictions_total${this.formatLabels(c.labels)} ${c.value}`);
      }
    }

    // 6d. Pub/sub channel counters (when recorded)
    const channelMsgCounters = Array.from(this.counters.values()).filter((c) => c.name === 'intercom_channel_messages_total');
    if (channelMsgCounters.length > 0) {
      lines.push('# HELP intercom_channel_messages_total Total messages published to pub/sub channels');
      lines.push('# TYPE intercom_channel_messages_total counter');
      for (const c of channelMsgCounters) {
        lines.push(`intercom_channel_messages_total${this.formatLabels(c.labels)} ${c.value}`);
      }
    }

    const channelTrimCounters = Array.from(this.counters.values()).filter((c) => c.name === 'intercom_channel_trimmed_messages_total');
    if (channelTrimCounters.length > 0) {
      lines.push('# HELP intercom_channel_trimmed_messages_total Total pub/sub channel messages trimmed by retention limits');
      lines.push('# TYPE intercom_channel_trimmed_messages_total counter');
      for (const c of channelTrimCounters) {
        lines.push(`intercom_channel_trimmed_messages_total${this.formatLabels(c.labels)} ${c.value}`);
      }
    }

    // 7. Process metrics
    const mem = process.memoryUsage();
    lines.push('# HELP process_uptime_seconds Total process uptime in seconds');
    lines.push('# TYPE process_uptime_seconds gauge');
    lines.push(`process_uptime_seconds ${Math.floor(process.uptime())}`);

    lines.push('# HELP process_resident_memory_bytes Resident memory size in bytes');
    lines.push('# TYPE process_resident_memory_bytes gauge');
    lines.push(`process_resident_memory_bytes ${mem.rss}`);

    lines.push('# HELP process_heap_used_bytes Process heap memory used in bytes');
    lines.push('# TYPE process_heap_used_bytes gauge');
    lines.push(`process_heap_used_bytes ${mem.heapUsed}`);

    lines.push(''); // Final trailing newline
    return lines.join('\n');
  }

  /**
   * Asynchronously collects a JSON snapshot combining filesystem gauges with live
   * counters, histograms, gauges, compaction stats, and process memory/uptime stats.
   * @param {object} [options={}]
   * @returns {Promise<object>}
   */
  async getJsonSnapshotAsync(options = {}) {
    const fsGauges = await this.syncLiveGaugesAsync(this.baseMeshDir, {
      includeMailboxCounts: true,
      ...options
    });
    const mem = process.memoryUsage();
    return {
      activeMailboxes: fsGauges.activeMailboxes,
      mailboxCounts: Object.fromEntries(fsGauges.mailboxCounts || []),
      dlqCount: fsGauges.dlqCount,
      dlqPoisonCount: fsGauges.dlqPoisonCount,
      activeLocks: fsGauges.activeLocks,
      counters: Array.from(this.counters.values()).map((c) => ({
        name: c.name,
        labels: { ...c.labels },
        value: c.value
      })),
      histograms: Array.from(this.histograms.values()).map((h) => ({
        name: h.name,
        labels: { ...h.labels },
        count: h.count,
        sum: Number(h.sum.toFixed(2)),
        buckets: Array.isArray(h.buckets)
          ? h.buckets.map((b) => ({ le: b.le, count: b.count }))
          : DEFAULT_LATENCY_BUCKETS.map((le) => ({ le, count: 0 }))
      })),
      gauges: Array.from(this.gauges.values()).map((g) => ({
        name: g.name,
        labels: { ...g.labels },
        value: g.value
      })),
      compaction: {
        runs: this.compactionRuns,
        prunedDirs: this.compactionPrunedDirs,
        reclaimedBytes: this.compactionReclaimedBytes
      },
      process: {
        pid: process.pid,
        uptimeSeconds: Math.floor(process.uptime()),
        residentMemoryBytes: mem.rss,
        heapUsedBytes: mem.heapUsed
      }
    };
  }

  /**
   * Asynchronously renders the complete Prometheus exposition output without blocking the event loop.
   * @param {object} [options={}]
   * @returns {Promise<string>}
   */
  async renderAsync(options = {}) {
    await this.syncLiveGaugesAsync(this.baseMeshDir, options);
    return this._formatMetricsText();
  }

  /**
   * Renders the complete Prometheus exposition output synchronously.
   * @param {object} [options={}]
   * @returns {string}
   */
  render(options = {}) {
    this.syncLiveGauges(this.baseMeshDir, options);
    return this._formatMetricsText();
  }

  /**
   * Async alias for renderAsync() conforming to Prometheus exposition format.
   * @param {object} [options={}]
   * @returns {Promise<string>}
   */
  async formatPrometheusAsync(options = {}) {
    return this.renderAsync(options);
  }

  /**
   * Alias for render() conforming to Prometheus exposition format.
   * @returns {string}
   */
  formatPrometheus() {
    return this.render();
  }
}

class MetricsCollector extends MetricsRegistry {}

// Singleton default instance
const metrics = new MetricsRegistry();

/**
 * Starts a standalone Prometheus HTTP exposition server bound to loopback 127.0.0.1.
 * @param {number} [port=9102]
 * @param {string} [host='127.0.0.1']
 * @param {object} [options={}]
 * @returns {http.Server}
 */
function startMetricsServer(port = 9102, host = '127.0.0.1', options = {}) {
  const {
    initServerAuthToken,
    cleanupServerAuthToken,
    isAuthorizedRequest,
    getSecurityHeaders,
    validateLoopbackHost
  } = require('./auth');

  const authInit = initServerAuthToken({
    token: options && options.authToken,
    reuseExisting: true
  });

  const server = http.createServer(async (req, res) => {
    const startMs = performance.now();
    const method = (req.method || 'GET').toUpperCase();
    let route = 'unmatched';

    if (typeof res.on === 'function') {
      res.on('finish', () => {
        try {
          const status = res.statusCode || 200;
          const durationMs = Math.max(0, performance.now() - startMs);
          metrics.recordHttpRequest(method, route, status, durationMs);
        } catch {}
      });
    }

    const expectedPort = (req.socket && req.socket.localPort) || port;
    const hostCheck = validateLoopbackHost(req.headers && req.headers.host, expectedPort, expectedPort);
    if (!hostCheck.valid) {
      route = 'host_rejected';
      res.writeHead(403, getSecurityHeaders({ 'Content-Type': 'application/json' }));
      res.end(JSON.stringify({ error: 'Forbidden: invalid Host header' }));
      return;
    }

    if (!isAuthorizedRequest(req, authInit.token)) {
      route = 'unauthorized';
      res.writeHead(401, getSecurityHeaders({
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="intercom-global"'
      }));
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      route = 'bad_request';
      res.writeHead(400, getSecurityHeaders({ 'Content-Type': 'application/json' }));
      res.end(JSON.stringify({ error: 'Bad Request' }));
      return;
    }

    if (parsedUrl.pathname === '/metrics' || parsedUrl.pathname === '/') {
      route = '/metrics';
      try {
        const format = (parsedUrl.searchParams.get('format') || '').toLowerCase();
        if (format === 'json') {
          const refreshParam = (parsedUrl.searchParams.get('refresh') || '').toLowerCase();
          const forceRefresh = refreshParam === '1' || refreshParam === 'true';
          const snapshot = await metrics.getJsonSnapshotAsync(forceRefresh ? { forceRefresh: true } : {});
          res.writeHead(200, getSecurityHeaders({ 'Content-Type': 'application/json; charset=utf-8' }));
          res.end(JSON.stringify({
            daemonRunning: true,
            source: 'daemon',
            ...snapshot
          }));
          return;
        }
        const payload = await metrics.formatPrometheusAsync();
        res.writeHead(200, getSecurityHeaders({ 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }));
        res.end(payload);
      } catch (err) {
        metrics.recordBackgroundError('metrics_server');
        logStructuredError({
          event: 'metrics_server_render_error',
          subsystem: 'metrics_server',
          method,
          route,
          statusCode: 500,
          err
        });
        res.writeHead(500, getSecurityHeaders({ 'Content-Type': 'application/json' }));
        res.end(JSON.stringify({ error: 'Internal server error' }));
      }
    } else {
      route = 'unmatched';
      res.writeHead(404, getSecurityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end('Not Found');
    }
  });
  server.authToken = authInit.token;
  server.on('close', () => {
    cleanupServerAuthToken(authInit.token, authInit.ownedFiles);
  });
  server.on('error', (err) => {
    metrics.recordBackgroundError('metrics_server');
    logStructuredError({
      event: 'metrics_server_error',
      subsystem: 'metrics_server',
      err
    });
  });
  server.listen(port, host);
  return server;
}

module.exports = {
  MetricsRegistry,
  MetricsCollector,
  metrics,
  startMetricsServer,
  logStructuredError,
  sanitizeErrorMessage,
  createErrorLogThrottler,
  VALID_BACKGROUND_SUBSYSTEMS,
  DEFAULT_LATENCY_BUCKETS
};
