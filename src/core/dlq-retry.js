// src/core/dlq-retry.js - Dead-Letter Auto-Retry Background Daemon
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getMeshDir } = require('../config');
const { metrics } = require('./metrics');
const {
  retryNtfsOperation,
  withLock,
  withLockSync,
  validateAgentName,
  resolveSafePath,
  atomicWriteFile,
  atomicWriteFileSync,
  safeMkdirSync,
  safeReadFile,
  safeRename,
  DIR_MODE,
  SecurityError
} = require('./mesh');
const { UUID_REGEX } = require('./message');
const {
  getDlqDir,
  isTransientError,
  isTransientFailure,
  normalizeDlqRecord
} = require('./dlq');

const CLAIM_LEASE_MS = 30000;

function computeBackoffDelay(retryCount = 0, baseDelayMs = 50, maxDelayMs = 2000) {
  const count = Number.isFinite(retryCount) ? Math.max(0, retryCount) : 0;
  const exp = Math.min(count, 8);
  const raw = baseDelayMs * Math.pow(2, exp);
  const jitter = Math.floor(Math.random() * 15);
  return Math.min(raw + jitter, maxDelayMs);
}

/**
 * Builds a MessageEnvelope-compatible input object from a DLQ item while preserving
 * all standard envelope fields (id, sender, from, recipient, to, type, priority,
 * payload, correlationId, parentId, metadata, ttl, ttlMs, expiresAt).
 * @param {object} item
 * @returns {object}
 */
function buildRetryEnvelope(item) {
  const sender = item.sender || item.from || 'dlq_retry_daemon';
  const recipient = item.recipient || item.to;
  let payload;
  if (item.payload !== undefined) {
    payload = item.payload;
  } else if (item.message !== undefined) {
    payload = { message: item.message };
  } else if (item.body !== undefined) {
    payload = { message: item.body };
  } else {
    payload = item;
  }

  const envelopeData = {
    sender,
    from: item.from || sender,
    recipient,
    to: item.to || recipient,
    type: item.type || 'task_dispatch',
    priority: item.priority || 'HIGH',
    payload
  };

  if (typeof item.id === 'string' && UUID_REGEX.test(item.id)) {
    envelopeData.id = item.id;
  }
  if (item.correlationId !== undefined) envelopeData.correlationId = item.correlationId;
  if (item.parentId !== undefined) envelopeData.parentId = item.parentId;
  if (item.metadata && typeof item.metadata === 'object' && !Array.isArray(item.metadata)) {
    envelopeData.metadata = { ...item.metadata };
  }
  if (item.ttl !== undefined) envelopeData.ttl = item.ttl;
  if (item.ttlMs !== undefined) envelopeData.ttlMs = item.ttlMs;
  if (item.expiresAt !== undefined) envelopeData.expiresAt = item.expiresAt;

  return envelopeData;
}

class DlqRetryDaemon {
  constructor(meshDir = undefined, options = {}) {
    const hasExplicitMeshDir = Boolean(meshDir);
    this.meshDir = meshDir || getMeshDir();
    this.dlqDir = options.dlqDir || (hasExplicitMeshDir ? path.join(this.meshDir, 'dlq') : getDlqDir());
    this.poisonDir = path.join(this.dlqDir, 'poison');
    this.maxRetries = options.maxRetries !== undefined ? options.maxRetries : 3;
    this.baseDelayMs = options.baseDelayMs !== undefined ? options.baseDelayMs : 50;
    this.maxDelayMs = options.maxDelayMs !== undefined ? options.maxDelayMs : 2000;
    this.timer = null;
    this.running = false;
    this.isProcessing = false;

    if (!fs.existsSync(this.dlqDir)) {
      try { safeMkdirSync(this.dlqDir, { recursive: true, mode: DIR_MODE, baseDir: this.dlqDir }); } catch (err) { if (err instanceof SecurityError) throw err; }
    }
    if (!fs.existsSync(this.poisonDir)) {
      try { safeMkdirSync(this.poisonDir, { recursive: true, mode: DIR_MODE, baseDir: this.dlqDir }); } catch (err) { if (err instanceof SecurityError) throw err; }
    }

    this.stats = {
      scanned: 0,
      retried: 0,
      poisoned: 0,
      skippedPending: 0
    };
  }

  isTransientError(errorStr) {
    return isTransientError(errorStr);
  }

  isTransientFailure(errorStr) {
    return isTransientError(errorStr);
  }

  calculateBackoff(retryCount) {
    return computeBackoffDelay(retryCount, this.baseDelayMs, this.maxDelayMs);
  }

  enqueueDeadLetter(record = {}) {
    const rawId = record.id !== undefined && record.id !== null
      ? String(record.id)
      : `dlq_${crypto.randomUUID().slice(0, 8)}`;
    const id = validateAgentName(rawId);
    const filePath = resolveSafePath(this.dlqDir, `${id}.json`);

    return withLockSync('dlq_storage', () => {
      if (!fs.existsSync(this.dlqDir)) {
        safeMkdirSync(this.dlqDir, { recursive: true, mode: DIR_MODE, baseDir: this.dlqDir });
      }

      const reason = record.lastError || record.failureReason || 'UNKNOWN_ERROR';
      const baseRetryCount = record.retryCount !== undefined
        ? record.retryCount
        : (record.retries !== undefined ? record.retries : 0);

      const dlqItem = normalizeDlqRecord({
        ...record,
        id,
        failureReason: reason,
        lastError: reason,
        retries: baseRetryCount,
        retryCount: baseRetryCount,
        isTransient: this.isTransientError(reason)
      }, {
        defaultReason: 'UNKNOWN_ERROR',
        incrementRetries: false
      });

      atomicWriteFileSync(filePath, JSON.stringify(dlqItem, null, 2));
      metrics.recordDlqEnqueue(dlqItem.lastError);
      return dlqItem;
    }, { ttlMs: 5000, timeoutMs: 5000, meshDir: this.meshDir });
  }

  async _moveToPoison(filePath, file) {
    try {
      safeMkdirSync(this.poisonDir, { recursive: true, mode: DIR_MODE, baseDir: this.dlqDir });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
    const poisonPath = resolveSafePath(this.poisonDir, file);
    await retryNtfsOperation(() => safeRename(filePath, poisonPath, { baseDir: this.dlqDir }));
  }

  async processDlqOnce(deliveryFn = null) {
    if (this.isProcessing) return;
    if (!fs.existsSync(this.dlqDir)) return;

    this.isProcessing = true;
    const lockOpts = { ttlMs: 5000, timeoutMs: 5000, meshDir: this.meshDir };
    try {
      // Phase 1 (Short Lock): Scan, triage fatal/exhausted items, and claim ready items
      const claimed = await withLock('dlq_storage', async () => {
        if (!fs.existsSync(this.dlqDir)) return [];
        const files = (await fs.promises.readdir(this.dlqDir)).filter(
          (f) => f.endsWith('.json') && !f.startsWith('.')
        );
        this.stats.scanned += files.length;
        const now = Date.now();
        const ready = [];

        for (const file of files) {
          const filePath = resolveSafePath(this.dlqDir, file);
          let item;
          try {
            item = JSON.parse(await safeReadFile(filePath, 'utf8', { baseDir: this.dlqDir }));
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            continue;
          }

          const errorReason = item.lastError || item.failureReason || '';
          const retryCount = item.retryCount ?? item.retries ?? 0;

          // Re-evaluate transient status cleanly
          const transient = item.isTransient !== undefined
            ? (Boolean(item.isTransient) && this.isTransientError(errorReason))
            : this.isTransientError(errorReason);

          // 1. Permanent / Fatal Error -> move to poison immediately
          if (!transient) {
            try {
              await this._moveToPoison(filePath, file);
            } catch {
              try { metrics.recordDlqIoError('move_to_poison'); } catch {}
            }
            this.stats.poisoned++;
            try { metrics.recordDlqPoisoned(errorReason || 'FATAL_ERROR'); } catch {}
            continue;
          }

          // 2. Not yet ready for retry or actively claimed by another worker
          if ((item.nextRetryAt && item.nextRetryAt > now) || (item.claimedUntil && item.claimedUntil > now)) {
            this.stats.skippedPending++;
            continue;
          }

          // 3. Exceeded max retries -> move to poison
          if (retryCount >= this.maxRetries) {
            try {
              await this._moveToPoison(filePath, file);
            } catch {
              try { metrics.recordDlqIoError('move_to_poison'); } catch {}
            }
            this.stats.poisoned++;
            try { metrics.recordDlqPoisoned('MAX_RETRIES_EXCEEDED'); } catch {}
            continue;
          }

          // 4. Claim item with a short lease before releasing the storage lock
          const claimToken = crypto.randomUUID();
          const claimedUntil = now + CLAIM_LEASE_MS;
          const cleanItem = { ...item };
          delete cleanItem.claimToken;
          delete cleanItem.claimedUntil;

          try {
            await atomicWriteFile(filePath, JSON.stringify({
              ...cleanItem,
              claimToken,
              claimedUntil
            }, null, 2));
            ready.push({ file, filePath, item: cleanItem, retryCount, claimToken });
          } catch {
            try { metrics.recordDlqIoError('claim_write'); } catch {}
          }
        }

        return ready;
      }, lockOpts);

      if (!claimed || claimed.length === 0) return;

      // Phase 2 (Unlocked): Perform async delivery outside 'dlq_storage' lock
      // Phase 3 (Short Lock): Commit delivery outcome back to DLQ storage
      for (const entry of claimed) {
        const { file, filePath, item, retryCount, claimToken } = entry;
        let delivered = false;
        let deliveryError = null;
        const retryStartMs = performance.now();

        try {
          if (deliveryFn) {
            await deliveryFn(item.recipient || item.to, item.payload || item);
          } else {
            const { writeMessage } = require('./mesh');
            const recipient = item.recipient || item.to;
            const envelopeData = buildRetryEnvelope(item);
            await writeMessage(recipient, envelopeData, { meshDir: this.meshDir });
          }
          delivered = true;
        } catch (err) {
          deliveryError = err;
        }

        await withLock('dlq_storage', async () => {
          // Verify the file still exists and belongs to our claim before mutating
          let current;
          try {
            current = JSON.parse(await fs.promises.readFile(filePath, 'utf8'));
          } catch {
            // File was concurrently removed/cleared; count success if delivered, otherwise do not resurrect
            if (delivered) {
              this.stats.retried++;
            }
            return;
          }

          if (current.claimToken !== claimToken) {
            return;
          }

          if (delivered) {
            try {
              await retryNtfsOperation(() => fs.promises.unlink(filePath));
            } catch {
              try { metrics.recordDlqIoError('unlink'); } catch {}
            }
            this.stats.retried++;
            try {
              metrics.recordMessageDelivered(
                item.type || 'task_dispatch',
                item.recipient || item.to || 'unknown',
                'dlq_retried',
                Math.max(0.01, performance.now() - retryStartMs),
                'dlq_retry'
              );
            } catch {}
            return;
          }

          const errMsg = (deliveryError && deliveryError.message)
            ? deliveryError.message
            : String(deliveryError);
          try { metrics.recordDlqRetryFailure(deliveryError || errMsg); } catch {}
          const nextRetryCount = retryCount + 1;
          const isTransient = this.isTransientError(errMsg);
          const updated = {
            ...current,
            retryCount: nextRetryCount,
            retries: nextRetryCount,
            lastError: errMsg,
            failureReason: errMsg,
            isTransient
          };
          delete updated.claimToken;
          delete updated.claimedUntil;

          if (!isTransient) {
            // Fatal error on retry (e.g. SecurityError): poison-pill immediately
            try {
              await atomicWriteFile(filePath, JSON.stringify(updated, null, 2));
              await this._moveToPoison(filePath, file);
            } catch {
              try { metrics.recordDlqIoError('move_to_poison'); } catch {}
            }
            this.stats.poisoned++;
            try { metrics.recordDlqPoisoned(deliveryError || errMsg); } catch {}
          } else {
            const delay = this.calculateBackoff(nextRetryCount);
            updated.nextRetryAt = Date.now() + delay;
            try {
              await atomicWriteFile(filePath, JSON.stringify(updated, null, 2));
            } catch {
              try { metrics.recordDlqIoError('reschedule_write'); } catch {}
            }
          }
        }, lockOpts);
      }
    } finally {
      this.isProcessing = false;
    }
  }

  start(intervalMs = 5000) {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(async () => {
      if (this.isProcessing) return;
      try {
        await this.processDlqOnce();
      } catch {
        try { metrics.recordDlqIoError('poll_tick'); } catch {}
      }
    }, intervalMs);
    this.timer.unref?.();
  }

  stop() {
    this.running = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

async function processDlqRetries(options = {}) {
  const daemon = new DlqRetryDaemon(options.meshDir, options);
  await daemon.processDlqOnce(options.deliveryFn);
  return daemon.stats;
}

module.exports = {
  DlqRetryDaemon,
  isTransientError,
  isTransientFailure,
  computeBackoffDelay,
  processDlqRetries
};
