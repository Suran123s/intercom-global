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

const MAX_RECIPIENT_CARDINALITY = 200;
const MAX_CHANNEL_CARDINALITY = 200;
const MAX_DLQ_REASON_CARDINALITY = 50;
const DEFAULT_LATENCY_BUCKETS = [1, 5, 10, 25, 50, 100, 250, 500, 1000];
const DEFAULT_GAUGE_CACHE_TTL_MS = 1500;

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

    // Default compaction metrics counters
    this.compactionRuns = 0;
    this.compactionPrunedDirs = 0;
    this.compactionReclaimedBytes = 0;

    // Short TTL cache for async filesystem gauge scans (protects against scrape storms)
    this.gaugeCacheTtlMs = DEFAULT_GAUGE_CACHE_TTL_MS;
    this._gaugeCache = new Map(); // cacheKey -> { expiresAt, data }
    this._inFlightGaugeScans = new Map(); // cacheKey -> Promise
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

  /**
   * Records a sent message event.
   */
  recordMessageSent(type = 'task_dispatch', priority = 'NORMAL', recipient = 'unknown') {
    this.increment('intercom_messages_total', {
      status: 'sent',
      type: String(type || 'task_dispatch').slice(0, 48),
      priority: String(priority || 'NORMAL').toUpperCase().slice(0, 16)
    });
  }

  /**
   * Records a delivered message event and its latency with bounded label cardinality.
   */
  recordMessageDelivered(type = 'task_dispatch', recipient = 'unknown', status = 'delivered', latencyMs = 0) {
    const boundedRecipient = this._boundRecipientLabel(recipient);
    this.increment('intercom_messages_total', {
      status: String(status || 'delivered').slice(0, 32),
      recipient: boundedRecipient,
      type: String(type || 'task_dispatch').slice(0, 48)
    });
    if (latencyMs > 0) {
      this.observe('intercom_delivery_latency_ms', { transport: 'atomic_discrete' }, latencyMs);
    }
  }

  /**
   * Records an in-memory fast-queue delivery event.
   */
  recordFastQueueDelivery(mode = 'fast-path-memory') {
    this.increment('intercom_fast_queue_delivered_total', { mode });
  }

  /**
   * Records a dead-letter queue enqueue event with normalized bounded error code label.
   */
  recordDlqEnqueue(reason = 'UNKNOWN') {
    const boundedReason = this._boundDlqReasonLabel(reason);
    this.increment('intercom_dlq_enqueued_total', { reason: boundedReason });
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
      const inFlight = this._inFlightGaugeScans.get(cacheKey);
      if (inFlight) {
        return inFlight;
      }
    }

    const scanPromise = (async () => {
      let activeMailboxes = 0;
      const mailboxCounts = new Map();
      let dlqCount = 0;
      let dlqPoisonCount = 0;
      let activeLocks = 0;

      const inboxBase = path.join(meshDir, 'inbox');
      try {
        const dirs = await fs.promises.readdir(inboxBase, { withFileTypes: true });
        const subdirs = dirs.filter((d) => d.isDirectory());
        activeMailboxes = subdirs.length;
        if (includeMailboxCounts && subdirs.length > 0) {
          const BATCH_SIZE = 32;
          for (let i = 0; i < subdirs.length; i += BATCH_SIZE) {
            const batch = subdirs.slice(i, i + BATCH_SIZE);
            await Promise.all(
              batch.map(async (d) => {
                const fullDir = path.join(inboxBase, d.name);
                try {
                  const files = await fs.promises.readdir(fullDir);
                  mailboxCounts.set(
                    d.name,
                    files.filter((f) => f.endsWith('.json') && !f.startsWith('.tmp')).length
                  );
                } catch {}
              })
            );
          }
        }
      } catch {}

      const dlqBase = path.join(meshDir, 'dlq');
      const poisonBase = path.join(dlqBase, 'poison');
      const locksBase = path.join(meshDir, 'locks');

      const [dlqFiles, poisonFiles, lockFiles] = await Promise.all([
        fs.promises.readdir(dlqBase).catch(() => null),
        fs.promises.readdir(poisonBase).catch(() => null),
        fs.promises.readdir(locksBase).catch(() => null)
      ]);

      if (Array.isArray(dlqFiles)) {
        dlqCount = dlqFiles.filter((f) => f.endsWith('.json')).length;
      }
      if (Array.isArray(poisonFiles)) {
        dlqPoisonCount = poisonFiles.filter((f) => f.endsWith('.json')).length;
      }
      if (Array.isArray(lockFiles)) {
        activeLocks = lockFiles.filter((f) => f.endsWith('.lock')).length;
      }

      const result = {
        activeMailboxes,
        mailboxCounts,
        dlqCount,
        dlqPoisonCount,
        activeLocks
      };

      if (ttlMs > 0) {
        this._gaugeCache.set(cacheKey, {
          expiresAt: Date.now() + ttlMs,
          data: result
        });
      }

      return result;
    })();

    if (!forceRefresh && ttlMs > 0) {
      this._inFlightGaugeScans.set(cacheKey, scanPromise);
    }

    try {
      return await scanPromise;
    } finally {
      if (this._inFlightGaugeScans.get(cacheKey) === scanPromise) {
        this._inFlightGaugeScans.delete(cacheKey);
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

    const inboxBase = path.join(meshDir, 'inbox');
    if (fs.existsSync(inboxBase)) {
      try {
        const dirs = fs.readdirSync(inboxBase, { withFileTypes: true });
        for (const d of dirs) {
          if (d.isDirectory()) {
            activeMailboxes++;
            if (includeMailboxCounts) {
              const fullDir = path.join(inboxBase, d.name);
              try {
                const files = fs.readdirSync(fullDir).filter(f => f.endsWith('.json') && !f.startsWith('.tmp'));
                mailboxCounts.set(d.name, files.length);
              } catch {}
            }
          }
        }
      } catch {}
    }

    const dlqBase = path.join(meshDir, 'dlq');
    if (fs.existsSync(dlqBase)) {
      try {
        const dlqFiles = fs.readdirSync(dlqBase).filter(f => f.endsWith('.json'));
        dlqCount = dlqFiles.length;
      } catch {}

      const poisonBase = path.join(dlqBase, 'poison');
      if (fs.existsSync(poisonBase)) {
        try {
          dlqPoisonCount = fs.readdirSync(poisonBase).filter(f => f.endsWith('.json')).length;
        } catch {}
      }
    }

    const locksBase = path.join(meshDir, 'locks');
    if (fs.existsSync(locksBase)) {
      try {
        activeLocks = fs.readdirSync(locksBase).filter(f => f.endsWith('.lock')).length;
      } catch {}
    }

    return {
      activeMailboxes,
      mailboxCounts,
      dlqCount,
      dlqPoisonCount,
      activeLocks
    };
  }

  _applyFilesystemGauges(fsGauges) {
    this.setGauge('intercom_mailboxes_total', {}, fsGauges.activeMailboxes);
    this.setGauge('intercom_dlq_messages_total', {}, fsGauges.dlqCount);
    this.setGauge('intercom_dlq_poison_messages', {}, fsGauges.dlqPoisonCount);
    this.setGauge('intercom_active_locks_total', {}, fsGauges.activeLocks);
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
    if (msgCounters.length === 0) {
      lines.push('intercom_messages_total{status="delivered"} 0');
    } else {
      for (const c of msgCounters) {
        lines.push(`intercom_messages_total${this.formatLabels(c.labels)} ${c.value}`);
      }
    }

    // 2. intercom_delivery_latency_ms
    lines.push('# HELP intercom_delivery_latency_ms Message delivery latency in milliseconds');
    lines.push('# TYPE intercom_delivery_latency_ms histogram');
    const latencies = Array.from(this.histograms.values()).filter((h) => h.name === 'intercom_delivery_latency_ms');
    if (latencies.length === 0) {
      for (const le of DEFAULT_LATENCY_BUCKETS) {
        lines.push(`intercom_delivery_latency_ms_bucket{le="${le}"} 0`);
      }
      lines.push('intercom_delivery_latency_ms_bucket{le="+Inf"} 0');
      lines.push('intercom_delivery_latency_ms_sum 0');
      lines.push('intercom_delivery_latency_ms_count 0');
    } else {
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

    // 6b. FastQueue & DLQ enqueue counters (when recorded)
    const fastCounters = Array.from(this.counters.values()).filter((c) => c.name === 'intercom_fast_queue_delivered_total');
    if (fastCounters.length > 0) {
      lines.push('# HELP intercom_fast_queue_delivered_total Total in-memory fast-queue deliveries');
      lines.push('# TYPE intercom_fast_queue_delivered_total counter');
      for (const c of fastCounters) {
        lines.push(`intercom_fast_queue_delivered_total${this.formatLabels(c.labels)} ${c.value}`);
      }
    }

    const dlqEnqueueCounters = Array.from(this.counters.values()).filter((c) => c.name === 'intercom_dlq_enqueued_total');
    if (dlqEnqueueCounters.length > 0) {
      lines.push('# HELP intercom_dlq_enqueued_total Total messages enqueued to dead-letter queue');
      lines.push('# TYPE intercom_dlq_enqueued_total counter');
      for (const c of dlqEnqueueCounters) {
        lines.push(`intercom_dlq_enqueued_total${this.formatLabels(c.labels)} ${c.value}`);
      }
    }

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
    const expectedPort = (req.socket && req.socket.localPort) || port;
    const hostCheck = validateLoopbackHost(req.headers && req.headers.host, expectedPort, expectedPort);
    if (!hostCheck.valid) {
      res.writeHead(403, getSecurityHeaders({ 'Content-Type': 'application/json' }));
      res.end(JSON.stringify({ error: 'Forbidden: invalid Host header' }));
      return;
    }

    if (!isAuthorizedRequest(req, authInit.token)) {
      res.writeHead(401, getSecurityHeaders({
        'Content-Type': 'application/json',
        'WWW-Authenticate': 'Bearer realm="intercom-global"'
      }));
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (req.url === '/metrics' || req.url === '/') {
      try {
        const payload = await metrics.formatPrometheusAsync();
        res.writeHead(200, getSecurityHeaders({ 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }));
        res.end(payload);
      } catch {
        res.writeHead(500, getSecurityHeaders({ 'Content-Type': 'application/json' }));
        res.end(JSON.stringify({ error: 'Internal server error' }));
      }
    } else {
      res.writeHead(404, getSecurityHeaders({ 'Content-Type': 'text/plain; charset=utf-8' }));
      res.end('Not Found');
    }
  });
  server.authToken = authInit.token;
  server.on('close', () => {
    cleanupServerAuthToken(authInit.token, authInit.ownedFiles);
  });
  server.on('error', (err) => {
    console.error('[Metrics Server Error]:', err.message);
  });
  server.listen(port, host);
  return server;
}

module.exports = {
  MetricsRegistry,
  MetricsCollector,
  metrics,
  startMetricsServer,
  DEFAULT_LATENCY_BUCKETS
};
