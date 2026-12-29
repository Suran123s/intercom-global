// src/core/dlq-retry.js - Dead-Letter Auto-Retry Background Daemon
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getMeshDir } = require('../config');
const { metrics, logStructuredError } = require('./metrics');
const {
  retryNtfsOperation,
  withLock,
  withLockSync,
  renewLock,
  validateAgentName,
  resolveSafePath,
  atomicWriteFile,
  atomicWriteFileSync,
  safeMkdirSync,
  safeReadFile,
  safeRename,
  isEnvelopeExpired,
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
const DEFAULT_MAX_BATCH_SIZE = 25;
const DEFAULT_PHASE1_BUDGET_MS = 1500;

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
  const hasValidTimestamp = typeof item.timestamp === 'string' && Number.isFinite(Date.parse(item.timestamp));
  const hasValidEpochMs = Number.isInteger(item.epochMs) && item.epochMs >= 0;
  if (hasValidTimestamp) {
    envelopeData.timestamp = item.timestamp;
  } else if (hasValidEpochMs) {
    envelopeData.timestamp = new Date(item.epochMs).toISOString();
  }
  if (hasValidEpochMs) {
    envelopeData.epochMs = item.epochMs;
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
    this.maxBatchSize = (Number.isFinite(options.maxBatchSize) && options.maxBatchSize > 0)
      ? Math.floor(options.maxBatchSize)
      : DEFAULT_MAX_BATCH_SIZE;
    this.phase1BudgetMs = (Number.isFinite(options.phase1BudgetMs) && options.phase1BudgetMs > 0)
      ? options.phase1BudgetMs
      : DEFAULT_PHASE1_BUDGET_MS;
    this._scanCursor = null;
    this._immediateTimer = null;
    this._lastStoppedEarly = false;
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

  async _moveToPoison(filePath, file, messageId = null) {
    try {
      safeMkdirSync(this.poisonDir, { recursive: true, mode: DIR_MODE, baseDir: this.dlqDir });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
    let targetFile = file;
    if (
      typeof file === 'string' &&
      file.startsWith('expired_') &&
      (typeof messageId === 'string' || typeof messageId === 'number')
    ) {
      try {
        const safeId = validateAgentName(String(messageId));
        targetFile = `${safeId}.json`;
      } catch {
        targetFile = file;
      }
    }
    const poisonPath = resolveSafePath(this.poisonDir, targetFile);
    await retryNtfsOperation(() => safeRename(filePath, poisonPath, { baseDir: this.dlqDir }));
  }

  async processDlqOnce(deliveryFn = null) {
    if (this.isProcessing) return;
    if (!fs.existsSync(this.dlqDir)) return;

    this.isProcessing = true;
    this._lastStoppedEarly = false;
    const lockOpts = { ttlMs: 5000, timeoutMs: 5000, meshDir: this.meshDir };
    const renewThresholdMs = Math.max(250, Math.floor(lockOpts.ttlMs / 2));
    let stoppedEarly = false;

    try {
      // Phase 1 (Bounded Short Lock): Scan from cursor, triage fatal/exhausted items, and claim up to maxBatchSize within phase1BudgetMs
      const phase1Result = await withLock('dlq_storage', async (lockHandle) => {
        if (!fs.existsSync(this.dlqDir)) {
          this._scanCursor = null;
          return { ready: [], stoppedEarly: false };
        }
        const files = (await fs.promises.readdir(this.dlqDir))
          .filter((f) => f.endsWith('.json') && !f.startsWith('.'))
          .sort();

        if (files.length === 0) {
          this._scanCursor = null;
          return { ready: [], stoppedEarly: false };
        }

        let startIdx = 0;
        if (this._scanCursor !== null) {
          const nextIdx = files.findIndex((f) => f > this._scanCursor);
          startIdx = nextIdx === -1 ? 0 : nextIdx;
        }

        const phase1Start = Date.now();
        let lastRenewAt = phase1Start;
        const ready = [];
        let scannedInPass = 0;
        let hitLimit = false;
        let leaseLost = false;

        for (let offset = 0; offset < files.length; offset++) {
          const now = Date.now();
          if (ready.length >= this.maxBatchSize || (now - phase1Start) >= this.phase1BudgetMs) {
            hitLimit = true;
            break;
          }

          if ((now - lastRenewAt) >= renewThresholdMs) {
            const renewed = await renewLock(lockHandle, lockOpts.ttlMs);
            if (!renewed) {
              leaseLost = true;
              break;
            }
            lastRenewAt = Date.now();
          }

          const file = files[(startIdx + offset) % files.length];
          scannedInPass++;
          this._scanCursor = file;

          const filePath = resolveSafePath(this.dlqDir, file);
          let item;
          try {
            item = JSON.parse(await safeReadFile(filePath, 'utf8', { baseDir: this.dlqDir }));
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            if (err && err.code === 'ENOENT') continue;
            try { metrics.recordDlqIoError('read_parse'); } catch {}
            logStructuredError({
              event: 'dlq_read_parse_error',
              subsystem: 'dlq_retry',
              err
            });
            if (err instanceof SyntaxError) {
              try {
                await this._moveToPoison(filePath, file);
                this.stats.poisoned++;
                try { metrics.recordDlqPoisoned('CORRUPT_JSON'); } catch {}
              } catch (moveErr) {
                if (moveErr instanceof SecurityError) throw moveErr;
                try { metrics.recordDlqIoError('move_to_poison'); } catch {}
                logStructuredError({
                  event: 'dlq_move_to_poison_error',
                  subsystem: 'dlq_retry',
                  err: moveErr,
                  message: `Failed to quarantine corrupt DLQ file ${file}`
                });
              }
            }
            continue;
          }

          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            try { metrics.recordDlqIoError('read_parse'); } catch {}
            logStructuredError({
              event: 'dlq_read_parse_error',
              subsystem: 'dlq_retry',
              errorName: 'TypeError',
              message: `Corrupt DLQ payload in ${file}: expected JSON object`
            });
            try {
              await this._moveToPoison(filePath, file);
              this.stats.poisoned++;
              try { metrics.recordDlqPoisoned('CORRUPT_JSON'); } catch {}
            } catch (moveErr) {
              if (moveErr instanceof SecurityError) throw moveErr;
              try { metrics.recordDlqIoError('move_to_poison'); } catch {}
              logStructuredError({
                event: 'dlq_move_to_poison_error',
                subsystem: 'dlq_retry',
                err: moveErr,
                message: `Failed to quarantine corrupt DLQ file ${file}`
              });
            }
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
              await this._moveToPoison(filePath, file, item.id);
              this.stats.poisoned++;
              try { metrics.recordDlqPoisoned(errorReason || 'FATAL_ERROR'); } catch {}
            } catch (moveErr) {
              if (moveErr instanceof SecurityError) throw moveErr;
              try { metrics.recordDlqIoError('move_to_poison'); } catch {}
              logStructuredError({
                event: 'dlq_move_to_poison_error',
                subsystem: 'dlq_retry',
                err: moveErr,
                message: `Failed to move fatal DLQ file ${file} to poison`
              });
            }
            continue;
          }

          // 2. Actively claimed by another worker
          if (item.claimedUntil && item.claimedUntil > now) {
            this.stats.skippedPending++;
            continue;
          }

          // 3. TTL / expiresAt exceeded -> poison immediately with EXPIRED_TTL
          if (isEnvelopeExpired(item, now)) {
            const expiredRecord = {
              ...item,
              deadLetterReason: 'EXPIRED_TTL',
              failureReason: 'EXPIRED_TTL',
              lastError: 'EXPIRED_TTL',
              isTransient: false
            };
            delete expiredRecord.claimToken;
            delete expiredRecord.claimedUntil;
            try {
              await atomicWriteFile(filePath, JSON.stringify(expiredRecord, null, 2), {
                baseDir: this.dlqDir,
                fsync: true
              });
              await this._moveToPoison(filePath, file, expiredRecord.id);
              this.stats.poisoned++;
              try { metrics.recordDlqPoisoned('EXPIRED_TTL'); } catch {}
            } catch (moveErr) {
              if (moveErr instanceof SecurityError) throw moveErr;
              try { metrics.recordDlqIoError('move_to_poison'); } catch {}
              logStructuredError({
                event: 'dlq_move_to_poison_error',
                subsystem: 'dlq_retry',
                err: moveErr,
                message: `Failed to poison expired DLQ file ${file}`
              });
              continue;
            }
            continue;
          }

          // 4. Not yet ready for retry
          if (item.nextRetryAt && item.nextRetryAt > now) {
            this.stats.skippedPending++;
            continue;
          }

          // 5. Exceeded max retries -> move to poison
          if (retryCount >= this.maxRetries) {
            try {
              await this._moveToPoison(filePath, file, item.id);
              this.stats.poisoned++;
              try { metrics.recordDlqPoisoned('MAX_RETRIES_EXCEEDED'); } catch {}
            } catch (moveErr) {
              if (moveErr instanceof SecurityError) throw moveErr;
              try { metrics.recordDlqIoError('move_to_poison'); } catch {}
              logStructuredError({
                event: 'dlq_move_to_poison_error',
                subsystem: 'dlq_retry',
                err: moveErr,
                message: `Failed to move exhausted DLQ file ${file} to poison`
              });
            }
            continue;
          }

          // 4. Claim item with a short lease before releasing the storage lock (transient lease write skips fsync)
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
            }, null, 2), { baseDir: this.dlqDir, fsync: false });
            ready.push({ file, filePath, item: cleanItem, retryCount, claimToken });
          } catch (claimErr) {
            if (claimErr instanceof SecurityError) throw claimErr;
            try { metrics.recordDlqIoError('claim_write'); } catch {}
            logStructuredError({
              event: 'dlq_io_error',
              subsystem: 'dlq_retry',
              operation: 'claim_write',
              err: claimErr,
              message: `Failed writing DLQ claim lease for ${file}`
            });
          }
        }

        this.stats.scanned += scannedInPass;
        const moreRemaining = (hitLimit || leaseLost) && scannedInPass < files.length;
        if (!moreRemaining) {
          this._scanCursor = null;
        }
        return { ready, stoppedEarly: moreRemaining };
      }, lockOpts);

      const claimed = (phase1Result && phase1Result.ready) || [];
      stoppedEarly = Boolean(phase1Result && phase1Result.stoppedEarly);
      this._lastStoppedEarly = stoppedEarly;

      if (claimed.length === 0) return;

      // Phase 2 (Unlocked): Perform async delivery outside 'dlq_storage' lock and collect outcomes
      const outcomes = [];
      for (const entry of claimed) {
        const { item } = entry;
        let delivered = false;
        let expired = false;
        let deliveryError = null;
        const retryStartMs = performance.now();

        if (isEnvelopeExpired(item, Date.now())) {
          expired = true;
        } else {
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
        }

        outcomes.push({
          entry,
          delivered,
          expired,
          deliveryError,
          durationMs: Math.max(0.01, performance.now() - retryStartMs)
        });
      }

      // Phase 3 (Single Batched Lock): Commit all delivery outcomes in one dlq_storage lock pass
      await withLock('dlq_storage', async (lockHandle) => {
        let lastRenewAt = Date.now();

        for (const outcome of outcomes) {
          if ((Date.now() - lastRenewAt) >= renewThresholdMs) {
            const renewed = await renewLock(lockHandle, lockOpts.ttlMs);
            if (!renewed) {
              break;
            }
            lastRenewAt = Date.now();
          }

          const { entry, delivered, expired, deliveryError, durationMs } = outcome;
          const { file, filePath, item, retryCount, claimToken } = entry;

          // Verify the file still exists and belongs to our claim before mutating
          let current;
          try {
            current = JSON.parse(await safeReadFile(filePath, 'utf8', { baseDir: this.dlqDir }));
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            // File was concurrently removed/cleared; count success if delivered, otherwise do not resurrect
            if (delivered) {
              this.stats.retried++;
            }
            continue;
          }

          if (current.claimToken !== claimToken) {
            continue;
          }

          if (expired) {
            const expiredRecord = {
              ...current,
              deadLetterReason: 'EXPIRED_TTL',
              failureReason: 'EXPIRED_TTL',
              lastError: 'EXPIRED_TTL',
              isTransient: false
            };
            delete expiredRecord.claimToken;
            delete expiredRecord.claimedUntil;
            try {
              await atomicWriteFile(filePath, JSON.stringify(expiredRecord, null, 2), {
                baseDir: this.dlqDir,
                fsync: true
              });
              await this._moveToPoison(filePath, file, expiredRecord.id ?? item.id);
              this.stats.poisoned++;
              try { metrics.recordDlqPoisoned('EXPIRED_TTL'); } catch {}
            } catch (moveErr) {
              if (moveErr instanceof SecurityError) throw moveErr;
              try { metrics.recordDlqIoError('move_to_poison'); } catch {}
              logStructuredError({
                event: 'dlq_move_to_poison_error',
                subsystem: 'dlq_retry',
                err: moveErr,
                message: `Failed to poison expired DLQ file ${file}`
              });
              continue;
            }
            continue;
          }

          if (delivered) {
            try {
              await retryNtfsOperation(() => fs.promises.unlink(filePath));
            } catch (unlinkErr) {
              if (unlinkErr instanceof SecurityError) throw unlinkErr;
              try { metrics.recordDlqIoError('unlink'); } catch {}
              logStructuredError({
                event: 'dlq_io_error',
                subsystem: 'dlq_retry',
                operation: 'unlink',
                err: unlinkErr,
                message: `Failed unlinking delivered DLQ file ${file}`
              });
            }
            this.stats.retried++;
            try {
              metrics.recordMessageDelivered(
                item.type || 'task_dispatch',
                item.recipient || item.to || 'unknown',
                'dlq_retried',
                durationMs,
                'dlq_retry'
              );
            } catch {}
            continue;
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
            // Fatal error on retry (e.g. SecurityError): poison-pill immediately (durable fsync)
            try {
              await atomicWriteFile(filePath, JSON.stringify(updated, null, 2), {
                baseDir: this.dlqDir,
                fsync: true
              });
              await this._moveToPoison(filePath, file, updated.id ?? item.id);
              this.stats.poisoned++;
              try { metrics.recordDlqPoisoned(deliveryError || errMsg); } catch {}
            } catch (moveErr) {
              if (moveErr instanceof SecurityError) throw moveErr;
              try { metrics.recordDlqIoError('move_to_poison'); } catch {}
              logStructuredError({
                event: 'dlq_move_to_poison_error',
                subsystem: 'dlq_retry',
                err: moveErr,
                message: `Failed to move fatally retried DLQ file ${file} to poison`
              });
            }
          } else {
            const delay = this.calculateBackoff(nextRetryCount);
            updated.nextRetryAt = Date.now() + delay;
            try {
              await atomicWriteFile(filePath, JSON.stringify(updated, null, 2), {
                baseDir: this.dlqDir,
                fsync: true
              });
            } catch (rescheduleErr) {
              if (rescheduleErr instanceof SecurityError) throw rescheduleErr;
              try { metrics.recordDlqIoError('reschedule_write'); } catch {}
              logStructuredError({
                event: 'dlq_io_error',
                subsystem: 'dlq_retry',
                operation: 'reschedule_write',
                err: rescheduleErr,
                message: `Failed rescheduling DLQ file ${file}`
              });
            }
          }
        }
      }, lockOpts);
    } finally {
      this.isProcessing = false;
      if (this.running && stoppedEarly && !this._immediateTimer) {
        this._immediateTimer = setTimeout(async () => {
          this._immediateTimer = null;
          if (!this.running || this.isProcessing) return;
          try {
            await this.processDlqOnce(deliveryFn);
          } catch (err) {
            try { metrics.recordDlqIoError('poll_tick'); } catch {}
            logStructuredError({
              event: 'dlq_poll_tick_error',
              subsystem: 'dlq_retry',
              err
            });
          }
        }, 0);
        this._immediateTimer.unref?.();
      }
    }
  }

  start(intervalMs = 5000) {
    if (this.running) return;
    this.running = true;
    this.timer = setInterval(async () => {
      if (this.isProcessing) return;
      try {
        await this.processDlqOnce();
      } catch (err) {
        try { metrics.recordDlqIoError('poll_tick'); } catch {}
        logStructuredError({
          event: 'dlq_poll_tick_error',
          subsystem: 'dlq_retry',
          err
        });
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
    if (this._immediateTimer) {
      clearTimeout(this._immediateTimer);
      this._immediateTimer = null;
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
  buildRetryEnvelope,
  isTransientError,
  isTransientFailure,
  computeBackoffDelay,
  processDlqRetries
};
