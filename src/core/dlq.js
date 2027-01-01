// src/core/dlq.js - Dead Letter Queue (DLQ), Exponential Backoff Retry & Task Status Tracking
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getMeshDir } = require('../config');
const { metrics, logStructuredError } = require('./metrics');
const {
  readInbox,
  readInboxAsync,
  readInboxMessageSync,
  readInboxMessageAsync,
  readAckTombstones,
  readAckTombstonesSync,
  ENVELOPE_FILENAME_REGEX,
  safeWriteJson,
  acquireLockSync,
  releaseLockSync,
  retryNtfsOperation,
  retryNtfsOperationSync,
  atomicWriteFile,
  atomicWriteFileSync,
  updateDiscreteEnvelopeAsync,
  updateDiscreteEnvelopeSync,
  getInboxFile,
  getLegacyInboxLockKey,
  withLockAsync,
  withLockSync,
  sanitizeAgentName,
  validateAgentName,
  validateLegacyAgentName,
  SAFE_IDENTIFIER_REGEX,
  resolveSafePath,
  sanitizeName,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  safeMkdir,
  safeMkdirSync,
  safeReadFile,
  safeReadFileSync,
  safeUnlink,
  safeUnlinkSync,
  DIR_MODE,
  SecurityError,
  LockLeaseLostError
} = require('./mesh');

const DEFAULT_DLQ_IO_CONCURRENCY = 32;
const MAX_DLQ_IO_CONCURRENCY = 64;

function resolveDlqConcurrency(options) {
  if (options && typeof options.concurrency === 'number' && Number.isFinite(options.concurrency)) {
    return Math.max(1, Math.min(MAX_DLQ_IO_CONCURRENCY, Math.floor(options.concurrency)));
  }
  return DEFAULT_DLQ_IO_CONCURRENCY;
}

const TRANSIENT_PATTERNS = [
  /EBUSY/i,
  /EPERM/i,
  /EACCES/i,
  /ETIMEDOUT/i,
  /ECONNRESET/i,
  /ECONNREFUSED/i,
  /503_OVERLOAD/i,
  /RATE_LIMITED/i,
  /429/i,
  /LockTimeoutError/i,
  /LockLeaseLostError/i,
  /lock acquisition timed out/i,
  /target offline/i,
  /target unreachable/i,
  /agent busy/i,
  /handoff confirmation timeout/i
];

const FATAL_PATTERNS = [
  /INVALID_SCHEMA/i,
  /SECURITY_VIOLATION/i,
  /MALFORMED_JSON/i,
  /SecurityError/i,
  /path traversal/i,
  /reserved Windows DOS/i,
  /directory jail violation/i,
  /invalid input/i
];

function isTransientError(errorStr = '') {
  const s = String(errorStr);
  for (const fatal of FATAL_PATTERNS) {
    if (fatal.test(s)) return false;
  }
  for (const trans of TRANSIENT_PATTERNS) {
    if (trans.test(s)) return true;
  }
  return false;
}

function isTransientFailure(reason = '') {
  return isTransientError(reason);
}

/**
 * Normalizes a dead-letter record so failureReason/lastError and retries/retryCount
 * are always synchronized alongside isTransient and nextRetryAt.
 * @param {object} record
 * @param {object} [options]
 * @param {string} [options.defaultReason]
 * @param {boolean} [options.incrementRetries=false]
 * @returns {object}
 */
function normalizeDlqRecord(record = {}, options = {}) {
  const {
    defaultReason = 'UNKNOWN_ERROR',
    incrementRetries = false
  } = options;

  const reason = record.failureReason || record.lastError || defaultReason;
  const hasRetries = Number.isFinite(record.retries) && record.retries >= 0;
  const hasRetryCount = Number.isFinite(record.retryCount) && record.retryCount >= 0;
  const baseRetries = hasRetries && hasRetryCount
    ? Math.max(record.retries, record.retryCount)
    : (hasRetries ? record.retries : (hasRetryCount ? record.retryCount : 0));
  const retries = incrementRetries ? baseRetries + 1 : baseRetries;
  const isTransient = record.isTransient !== undefined
    ? Boolean(record.isTransient)
    : isTransientError(reason);

  return {
    ...record,
    failureReason: reason,
    lastError: reason,
    retries,
    retryCount: retries,
    isTransient,
    nextRetryAt: record.nextRetryAt !== undefined ? record.nextRetryAt : Date.now(),
    enqueuedAt: record.enqueuedAt || new Date().toISOString()
  };
}

const VALID_MESSAGE_STATUSES = [
  'QUEUED',
  'PROCESSING',
  'COMPLETED',
  'ACKNOWLEDGED',
  'FAILED',
  'DLQ_FAILED'
];
const VALID_MESSAGE_STATUS_SET = new Set(VALID_MESSAGE_STATUSES);

function validateMessageStatus(status) {
  if (typeof status !== 'string' || !VALID_MESSAGE_STATUS_SET.has(status)) {
    const err = new Error(
      `Invalid status "${String(status)}". Allowed values: ${VALID_MESSAGE_STATUSES.join(', ')}`
    );
    err.statusCode = 400;
    throw err;
  }
  return status;
}

function getDlqFile() {
  return process.env.INTERCOM_DLQ_FILE || path.join(getMeshDir(), 'dlq.json');
}

function getDlqDir() {
  return process.env.INTERCOM_DLQ_DIR || path.join(getMeshDir(), 'dlq');
}

function getPoisonDir() {
  return path.join(getDlqDir(), 'poison');
}

function isPathInsideOrEqualLocal(targetPath, baseDir) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  const baseWithSep = resolvedBase.endsWith(path.sep) ? resolvedBase : resolvedBase + path.sep;
  if (process.platform === 'win32') {
    const normBase = resolvedBase.toLowerCase();
    const normBaseSep = baseWithSep.toLowerCase();
    const normTarget = resolvedTarget.toLowerCase();
    return normTarget === normBase || normTarget.startsWith(normBaseSep);
  }
  return resolvedTarget === resolvedBase || resolvedTarget.startsWith(baseWithSep);
}

function getDlqBaseDir(dlqDir, meshDir = getMeshDir()) {
  return isPathInsideOrEqualLocal(dlqDir, meshDir) ? meshDir : dlqDir;
}

function getDlqFileBaseDir(dlqFile, meshDir = getMeshDir()) {
  return isPathInsideOrEqualLocal(dlqFile, meshDir) ? meshDir : null;
}

function ensureDlqDir() {
  const meshDir = getMeshDir();
  const dir = getDlqDir();
  const baseDir = getDlqBaseDir(dir, meshDir);
  try {
    safeMkdirSync(dir, { recursive: true, mode: DIR_MODE, baseDir });
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  return dir;
}

/**
 * Executes a function holding the CAS lock for the dead-letter queue
 */
function withDlqLockSync(fn) {
  const lock = acquireLockSync('dlq_storage', 5000);
  try {
    return fn();
  } finally {
    releaseLockSync(lock);
  }
}

/**
 * Executes an async function holding the CAS lock for the dead-letter queue
 * without blocking the event loop (uses setTimeout jittered backoff) and with
 * cooperative lease renewal enabled so long-running sweeps retain ownership.
 * @param {Function} fn
 * @param {object} [options]
 */
async function withDlqLockAsync(fn, options = {}) {
  return withLockAsync('dlq_storage', (lockHandle) => fn(lockHandle), {
    ttlMs: 5000,
    timeoutMs: 10000,
    renew: true,
    ...options
  });
}

/**
 * Migrates legacy monolithic dlq.json entries into discrete mesh/dlq/<id>.json files
 * under the 'dlq_storage' CAS lock and retires dlq.json after migration.
 */
function migrateLegacyDlqSync() {
  const dlqFile = getDlqFile();
  if (!fs.existsSync(dlqFile)) return 0;
  return withDlqLockSync(() => {
    if (!fs.existsSync(dlqFile)) return 0;
    let count = 0;
    try {
      const content = safeReadFileSync(dlqFile, 'utf8');
      const items = JSON.parse(content);
      if (Array.isArray(items) && items.length > 0) {
        const dlqDir = ensureDlqDir();
        for (const item of items) {
          const rawId = item && item.id !== undefined && item.id !== null
            ? String(item.id)
            : `${Date.now()}_${crypto.randomUUID()}`;
          const id = validateAgentName(rawId);
          const targetFile = resolveSafePath(dlqDir, `${id}.json`);
          if (!fs.existsSync(targetFile)) {
            atomicWriteFileSync(targetFile, JSON.stringify(item, null, 2), { baseDir: dlqDir });
            count++;
          }
        }
        // Retire legacy dlq.json so deleted or redelivered items are never resurrected
        safeWriteJson(dlqFile, []);
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
    return count;
  });
}

/**
 * Reads all dead-letter messages sorted chronologically by enqueue time.
 * Reads discrete files from mesh/dlq/<id>.json with fallback to monolithic dlq.json.
 * @returns {Array<object>}
 */
function getDlq() {
  const meshDir = getMeshDir();
  const dlqDir = ensureDlqDir();
  const dlqFile = getDlqFile();
  const dlqFileBase = getDlqFileBaseDir(dlqFile, meshDir);
  const items = [];
  const seenIds = new Set();

  // 1. Read discrete DLQ files
  try {
    const files = retryNtfsOperationSync(() => fs.readdirSync(dlqDir));
    for (const f of files) {
      if (!f.endsWith('.json') || f.startsWith('.tmp')) continue;
      try {
        const content = safeReadFileSync(path.join(dlqDir, f), 'utf8', { baseDir: dlqDir });
        const parsed = JSON.parse(content);
        if (parsed && parsed.id) {
          items.push(parsed);
          seenIds.add(String(parsed.id));
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  // 2. Check legacy monolithic file for any un-migrated items
  assertNoSymlinkPathSync(dlqFile, dlqFileBase);
  if (fs.existsSync(dlqFile)) {
    try {
      const content = safeReadFileSync(dlqFile, 'utf8', { baseDir: dlqFileBase });
      const legacy = JSON.parse(content);
      if (Array.isArray(legacy)) {
        for (const item of legacy) {
          if (item && item.id && !seenIds.has(String(item.id))) {
            items.push(item);
            seenIds.add(String(item.id));
          }
        }
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  // Sort chronologically
  items.sort((a, b) => {
    const tA = new Date(a.enqueuedAt || 0).getTime();
    const tB = new Date(b.enqueuedAt || 0).getTime();
    return tA - tB;
  });

  return items;
}

/**
 * Asynchronously reads all dead-letter messages sorted chronologically by enqueue time.
 * Validates dlqDir once and reads discrete .json files in bounded concurrent batches
 * using skipParentWalk: true.
 * @param {object} [options]
 * @param {number} [options.concurrency=32]
 * @returns {Promise<Array<object>>}
 */
async function getDlqAsync(options = {}) {
  const meshDir = getMeshDir();
  const dlqDir = getDlqDir();
  const dlqBaseDir = getDlqBaseDir(dlqDir, meshDir);
  const dlqFile = getDlqFile();
  const dlqFileBase = getDlqFileBaseDir(dlqFile, meshDir);
  const concurrency = resolveDlqConcurrency(options);
  const items = [];
  const seenIds = new Set();

  try {
    await safeMkdir(dlqDir, { recursive: true, mode: DIR_MODE, baseDir: dlqBaseDir });
    const files = await retryNtfsOperation(() => fs.promises.readdir(dlqDir));
    const jsonFiles = files.filter((f) => f.endsWith('.json') && !f.startsWith('.tmp'));

    let securityError = null;
    for (let cursor = 0; cursor < jsonFiles.length; cursor += concurrency) {
      const batch = jsonFiles.slice(cursor, cursor + concurrency);
      const batchResults = await Promise.all(
        batch.map(async (f) => {
          try {
            const content = await safeReadFile(path.join(dlqDir, f), 'utf8', {
              baseDir: dlqDir,
              skipParentWalk: true
            });
            const parsed = JSON.parse(content);
            return (parsed && parsed.id) ? parsed : null;
          } catch (err) {
            if (err instanceof SecurityError) {
              if (!securityError) securityError = err;
            }
            return null;
          }
        })
      );

      if (securityError) {
        throw securityError;
      }

      for (const parsed of batchResults) {
        if (parsed && parsed.id) {
          items.push(parsed);
          seenIds.add(String(parsed.id));
        }
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  try {
    const content = await safeReadFile(dlqFile, 'utf8', { baseDir: dlqFileBase });
    const legacy = JSON.parse(content);
    if (Array.isArray(legacy)) {
      for (const item of legacy) {
        if (item && item.id && !seenIds.has(String(item.id))) {
          items.push(item);
          seenIds.add(String(item.id));
        }
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  items.sort((a, b) => {
    const tA = new Date(a.enqueuedAt || 0).getTime();
    const tB = new Date(b.enqueuedAt || 0).getTime();
    return tA - tB;
  });

  return items;
}

/**
 * Enqueues a failed message into discrete DLQ storage under directory CAS lock (#41, #43)
 * @param {object} msgObj 
 * @param {string} failureReason 
 * @returns {object} enqueued entry
 */
function enqueueDlq(msgObj, failureReason) {
  const dlqDir = ensureDlqDir();
  const rawId = msgObj && msgObj.id !== undefined && msgObj.id !== null
    ? String(msgObj.id)
    : `${Date.now()}_${crypto.randomUUID()}`;
  const entryId = validateAgentName(rawId);
  const targetFile = resolveSafePath(dlqDir, `${entryId}.json`);

  return withDlqLockSync(() => {
    const reason = failureReason || msgObj.failureReason || msgObj.lastError || 'Max delivery attempts exceeded / Target unreachable';
    const entry = normalizeDlqRecord({
      ...msgObj,
      id: entryId,
      failureReason: reason,
      lastError: reason
    }, {
      defaultReason: 'Max delivery attempts exceeded / Target unreachable',
      incrementRetries: true
    });

    atomicWriteFileSync(targetFile, JSON.stringify(entry, null, 2), { baseDir: dlqDir });
    metrics.recordDlqEnqueue(entry.failureReason);

    logStructuredError({
      event: 'dlq_enqueued',
      subsystem: 'dlq',
      operation: 'enqueue',
      message: `Message #${entry.id} to "${entry.to || entry.recipient}" added to Dead Letter Queue (${entry.failureReason})`
    });
    return entry;
  });
}

/**
 * Clears all dead-letter messages under directory CAS lock
 */
function clearDlq() {
  const meshDir = getMeshDir();
  const dlqDir = ensureDlqDir();
  const dlqBaseDir = getDlqBaseDir(dlqDir, meshDir);
  const dlqFile = getDlqFile();
  const dlqFileBase = getDlqFileBaseDir(dlqFile, meshDir);
  withDlqLockSync(() => {
    assertNoSymlinkPathSync(dlqDir, dlqBaseDir);
    try {
      const files = retryNtfsOperationSync(() => fs.readdirSync(dlqDir));
      for (const f of files) {
        if (f.endsWith('.json') || f.startsWith('.tmp')) {
          const target = path.join(dlqDir, f);
          try {
            assertNoSymlinkPathSync(target, dlqDir);
            const st = fs.lstatSync(target);
            if (st.isSymbolicLink()) {
              throw new SecurityError(`Symlink rejected during DLQ clear: "${target}"`);
            }
            if (!st.isFile()) continue;
            retryNtfsOperationSync(() => safeUnlinkSync(target, { baseDir: dlqDir }));
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
        }
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }

    // Clear legacy monolithic file if present
    assertNoSymlinkPathSync(dlqFile, dlqFileBase);
    if (fs.existsSync(dlqFile)) {
      safeWriteJson(dlqFile, []);
    }
  });
}

/**
 * Asynchronously clears all dead-letter messages under a lease-renewed async directory CAS lock.
 * Validates dlqDir once under the lock and unlinks eligible files in bounded concurrent batches
 * using single-pass leaf symlink verification, aborting immediately on SecurityError or lease loss.
 * @param {object} [options]
 * @param {number} [options.concurrency=32]
 * @param {object} [options.lockOptions]
 */
async function clearDlqAsync(options = {}) {
  const meshDir = getMeshDir();
  const dlqDir = getDlqDir();
  const dlqBaseDir = getDlqBaseDir(dlqDir, meshDir);
  const dlqFile = getDlqFile();
  const dlqFileBase = getDlqFileBaseDir(dlqFile, meshDir);
  const concurrency = resolveDlqConcurrency(options);
  const lockOptions = (options && options.lockOptions && typeof options.lockOptions === 'object')
    ? options.lockOptions
    : undefined;
  await safeMkdir(dlqDir, { recursive: true, mode: DIR_MODE, baseDir: dlqBaseDir });

  await withDlqLockAsync(async (lockHandle) => {
    const assertLeaseOwned = () => {
      if (lockHandle && lockHandle.leaseLost) {
        throw lockHandle.leaseError || new LockLeaseLostError(
          'Lock lease lost for resource "dlq_storage" during clearDlqAsync'
        );
      }
    };

    assertLeaseOwned();
    await assertNoSymlinkPath(dlqDir, dlqBaseDir);
    try {
      const files = await retryNtfsOperation(() => fs.promises.readdir(dlqDir));
      const eligibleFiles = files.filter((f) => f.endsWith('.json') || f.startsWith('.tmp'));

      let securityError = null;
      for (let cursor = 0; cursor < eligibleFiles.length; cursor += concurrency) {
        assertLeaseOwned();
        const batch = eligibleFiles.slice(cursor, cursor + concurrency);
        await Promise.all(
          batch.map(async (f) => {
            const target = path.join(dlqDir, f);
            try {
              await retryNtfsOperation(() => safeUnlink(target, {
                baseDir: dlqDir,
                skipParentWalk: true
              }));
            } catch (err) {
              if (err instanceof SecurityError) {
                if (!securityError) securityError = err;
              }
            }
          })
        );
        if (securityError) {
          throw securityError;
        }
      }
    } catch (err) {
      if (err instanceof SecurityError || err instanceof LockLeaseLostError) throw err;
    }

    assertLeaseOwned();
    await assertNoSymlinkPath(dlqFile, dlqFileBase);
    try {
      await fs.promises.access(dlqFile);
      assertLeaseOwned();
      await atomicWriteFile(dlqFile, JSON.stringify([], null, 2), { baseDir: dlqFileBase });
    } catch (err) {
      if (err instanceof SecurityError || err instanceof LockLeaseLostError) throw err;
    }
  }, lockOptions);
}

/**
 * Retrieves a single dead-letter message by ID in O(1) time
 * @param {string} id 
 * @returns {object|null}
 */
function getDlqMessage(id) {
  if (!id) return null;
  const meshDir = getMeshDir();
  const dlqDir = getDlqDir();
  const dlqBaseDir = getDlqBaseDir(dlqDir, meshDir);
  assertNoSymlinkPathSync(dlqDir, dlqBaseDir);
  const safeId = validateAgentName(String(id));
  const file = resolveSafePath(dlqDir, `${safeId}.json`);
  assertNoSymlinkPathSync(file, dlqDir);
  if (fs.existsSync(file)) {
    try {
      return JSON.parse(safeReadFileSync(file, 'utf8', { baseDir: dlqDir }));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }
  // Fallback for pre-existing legacy expired_<epochMs>_<id>.json files
  if (fs.existsSync(dlqDir)) {
    try {
      const files = retryNtfsOperationSync(() => fs.readdirSync(dlqDir));
      for (const f of files) {
        if (!f.startsWith('expired_') || !f.endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(safeReadFileSync(path.join(dlqDir, f), 'utf8', { baseDir: dlqDir }));
          if (parsed && String(parsed.id) === String(id)) {
            return parsed;
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
        }
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }
  // Check monolithic fallback
  const dlqFile = getDlqFile();
  const dlqFileBase = getDlqFileBaseDir(dlqFile, meshDir);
  assertNoSymlinkPathSync(dlqFile, dlqFileBase);
  if (fs.existsSync(dlqFile)) {
    try {
      const legacy = JSON.parse(safeReadFileSync(dlqFile, 'utf8', { baseDir: dlqFileBase }));
      if (Array.isArray(legacy)) {
        return legacy.find(m => String(m.id) === String(id)) || null;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }
  return null;
}

/**
 * Asynchronously retrieves a single dead-letter message by ID in O(1) time.
 * Reads mesh/dlq/<safeId>.json directly and checks legacy mesh/dlq.json only if it exists.
 * @param {string} id
 * @returns {Promise<object|null>}
 */
async function getDlqMessageAsync(id) {
  if (!id) return null;
  const meshDir = getMeshDir();
  const dlqDir = getDlqDir();
  const dlqBaseDir = getDlqBaseDir(dlqDir, meshDir);
  await assertNoSymlinkPath(dlqDir, dlqBaseDir);
  const safeId = validateAgentName(String(id));
  const file = resolveSafePath(dlqDir, `${safeId}.json`);
  await assertNoSymlinkPath(file, dlqDir);
  let fileExists = false;
  try {
    await fs.promises.lstat(file);
    fileExists = true;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (!err || err.code !== 'ENOENT') {
      fileExists = true;
    }
  }
  if (fileExists) {
    try {
      const raw = await retryNtfsOperation(() => safeReadFile(file, 'utf8', { baseDir: dlqDir }));
      return JSON.parse(raw);
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  // Fallback for pre-existing legacy expired_<epochMs>_<id>.json files when direct file is missing
  let dlqDirExists = false;
  try {
    const dirStat = await fs.promises.lstat(dlqDir);
    if (dirStat.isSymbolicLink()) {
      throw new SecurityError(`Symlink rejected in DLQ path: "${dlqDir}"`);
    }
    dlqDirExists = dirStat.isDirectory();
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  if (dlqDirExists) {
    try {
      const files = await retryNtfsOperation(() => fs.promises.readdir(dlqDir));
      for (const f of files) {
        if (!f.startsWith('expired_') || !f.endsWith('.json')) continue;
        const legacyExpiredPath = resolveSafePath(dlqDir, f);
        try {
          await assertNoSymlinkPath(legacyExpiredPath, dlqDir);
          const raw = await retryNtfsOperation(() => safeReadFile(legacyExpiredPath, 'utf8', { baseDir: dlqDir }));
          const parsed = JSON.parse(raw);
          if (parsed && String(parsed.id) === String(id)) {
            return parsed;
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
        }
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }

  // Check monolithic fallback only if it exists
  const dlqFile = getDlqFile();
  const dlqFileBase = getDlqFileBaseDir(dlqFile, meshDir);
  await assertNoSymlinkPath(dlqFile, dlqFileBase);
  try {
    await fs.promises.lstat(dlqFile);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }

  try {
    const raw = await retryNtfsOperation(() => safeReadFile(dlqFile, 'utf8', { baseDir: dlqFileBase }));
    const legacy = JSON.parse(raw);
    if (Array.isArray(legacy)) {
      return legacy.find(m => m && String(m.id) === String(id)) || null;
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  return null;
}

/**
 * Removes a single message from the DLQ by ID under CAS lock
 * @param {string} id 
 * @returns {boolean}
 */
function deleteDlqMessage(id) {
  if (!id) return false;
  const meshDir = getMeshDir();
  const dlqDir = getDlqDir();
  const dlqBaseDir = getDlqBaseDir(dlqDir, meshDir);
  const dlqFile = getDlqFile();
  const dlqFileBase = getDlqFileBaseDir(dlqFile, meshDir);
  const safeId = validateAgentName(String(id));
  const file = resolveSafePath(dlqDir, `${safeId}.json`);
  return withDlqLockSync(() => {
    let removed = false;
    assertNoSymlinkPathSync(dlqDir, dlqBaseDir);
    assertNoSymlinkPathSync(file, dlqDir);
    try {
      const st = fs.lstatSync(file);
      if (st.isSymbolicLink()) {
        throw new SecurityError(`Symlink rejected during DLQ delete: "${file}"`);
      }
      if (st.isFile()) {
        retryNtfsOperationSync(() => safeUnlinkSync(file, { baseDir: dlqDir }));
        removed = true;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (!err || err.code !== 'ENOENT') {
        // Ignore non-security unlink errors
      }
    }
    // Fallback for pre-existing legacy expired_<epochMs>_<id>.json files
    if (fs.existsSync(dlqDir)) {
      try {
        const files = retryNtfsOperationSync(() => fs.readdirSync(dlqDir));
        for (const f of files) {
          if (!f.startsWith('expired_') || !f.endsWith('.json')) continue;
          const legacyExpiredPath = path.join(dlqDir, f);
          try {
            assertNoSymlinkPathSync(legacyExpiredPath, dlqDir);
            const parsed = JSON.parse(safeReadFileSync(legacyExpiredPath, 'utf8', { baseDir: dlqDir }));
            if (parsed && String(parsed.id) === String(id)) {
              const st = fs.lstatSync(legacyExpiredPath);
              if (st.isSymbolicLink()) {
                throw new SecurityError(`Symlink rejected during DLQ delete: "${legacyExpiredPath}"`);
              }
              if (st.isFile()) {
                retryNtfsOperationSync(() => safeUnlinkSync(legacyExpiredPath, { baseDir: dlqDir }));
                removed = true;
              }
            }
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }
    // Remove from legacy dlq.json only if it exists and actually contains the item
    assertNoSymlinkPathSync(dlqFile, dlqFileBase);
    if (fs.existsSync(dlqFile)) {
      try {
        const parsed = JSON.parse(safeReadFileSync(dlqFile, 'utf8', { baseDir: dlqFileBase }));
        if (Array.isArray(parsed) && parsed.some(m => String(m.id) === String(id))) {
          const filtered = parsed.filter(m => String(m.id) !== String(id));
          safeWriteJson(dlqFile, filtered);
          removed = true;
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }
    return removed;
  });
}

/**
 * Atomically updates status/result/read fields on a discrete inbox envelope (or legacy fallback).
 * Never mutates cached MessageEnvelope objects in place.
 * @param {string} agentName
 * @param {string} msgId
 * @param {string} status
 * @param {any} [result=null]
 * @returns {object|null}
 */
function updateMessageStatus(agentName, msgId, status, result = null) {
  const validatedLegacy = validateLegacyAgentName(agentName);
  const validatedStatus = validateMessageStatus(status);
  const applyUpdate = (m) => {
    const next = {
      ...m,
      status: validatedStatus,
      statusUpdatedAt: new Date().toISOString()
    };
    if (result !== null) next.result = result;
    if (validatedStatus === 'COMPLETED' || validatedStatus === 'ACKNOWLEDGED') {
      next.read = true;
      if (next.metadata && typeof next.metadata === 'object') {
        next.metadata = { ...next.metadata, read: true };
      }
    }
    return next;
  };

  // 1. Try discrete envelope update first ONLY when agentName is a valid discrete identifier
  if (SAFE_IDENTIFIER_REGEX.test(validatedLegacy)) {
    const discreteUpdated = updateDiscreteEnvelopeSync(validatedLegacy, msgId, applyUpdate);
    if (discreteUpdated) {
      return discreteUpdated;
    }
  }

  // 2. Legacy monolithic mailbox fallback (mesh/<agent>.json)
  const meshDir = getMeshDir();
  const legacyFile = getInboxFile(validatedLegacy, meshDir);
  assertNoSymlinkPathSync(legacyFile, meshDir);
  if (!fs.existsSync(legacyFile)) return null;

  return withLockSync(getLegacyInboxLockKey(validatedLegacy), () => {
    assertNoSymlinkPathSync(legacyFile, meshDir);
    if (!fs.existsSync(legacyFile)) return null;
    try {
      const raw = retryNtfsOperationSync(() => safeReadFileSync(legacyFile, 'utf8', { baseDir: meshDir }));
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) return null;
      let updatedMsg = null;
      const nextList = list.map((m) => {
        if (m && String(m.id) === String(msgId)) {
          updatedMsg = applyUpdate(m);
          return updatedMsg;
        }
        return m;
      });
      if (updatedMsg) {
        atomicWriteFileSync(legacyFile, JSON.stringify(nextList, null, 2), { baseDir: meshDir });
      }
      return updatedMsg;
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      return null;
    }
  }, { meshDir });
}

function getPoisonedDlqMessage(msgId) {
  if (!msgId) return null;
  const meshDir = getMeshDir();
  const dlqDir = getDlqDir();
  const poisonDir = getPoisonDir();
  const poisonBaseDir = isPathInsideOrEqualLocal(poisonDir, meshDir) ? meshDir : dlqDir;
  assertNoSymlinkPathSync(poisonDir, poisonBaseDir);
  const safeId = validateAgentName(String(msgId));
  const directFile = resolveSafePath(poisonDir, `${safeId}.json`);
  assertNoSymlinkPathSync(directFile, poisonDir);

  try {
    fs.lstatSync(directFile);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') return null;
  }

  try {
    return JSON.parse(safeReadFileSync(directFile, 'utf8', { baseDir: poisonDir }));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }
}

const ARCHIVE_DATE_DIR_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const TERMINAL_ARCHIVED_STATUSES = new Set(['COMPLETED', 'FAILED', 'DLQ_FAILED', 'DLQ_POISONED']);

function matchesRecipient(record, agentName) {
  if (!record || typeof record !== 'object' || !agentName) return false;
  const target = String(agentName).trim().toLowerCase();
  if (!target) return false;
  const rawRecipient = (typeof record.to === 'string' && record.to.trim())
    ? record.to.trim()
    : ((typeof record.recipient === 'string' && record.recipient.trim()) ? record.recipient.trim() : '');
  if (!rawRecipient) return false;
  return rawRecipient.toLowerCase() === target;
}

function normalizeArchivedEnvelope(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const currentStatus = typeof parsed.status === 'string' ? parsed.status.toUpperCase() : '';
  const resolvedStatus = TERMINAL_ARCHIVED_STATUSES.has(currentStatus)
    ? currentStatus
    : 'ACKNOWLEDGED';
  return {
    ...parsed,
    read: parsed.read !== undefined ? parsed.read : true,
    status: resolvedStatus
  };
}

function readArchivedMessageSync(cleanAgent, targetId) {
  const meshDir = getMeshDir();
  const archiveRoot = path.join(meshDir, 'archive');
  if (!fs.existsSync(archiveRoot)) return null;

  assertNoSymlinkPathSync(archiveRoot, meshDir);
  let dateEntries;
  try {
    dateEntries = retryNtfsOperationSync(() => fs.readdirSync(archiveRoot, { withFileTypes: true }));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }

  const dateDirs = dateEntries
    .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory() && ARCHIVE_DATE_DIR_REGEX.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a));

  for (const dateDir of dateDirs) {
    const datePath = resolveSafePath(archiveRoot, dateDir);
    const agentArchiveDir = resolveSafePath(datePath, cleanAgent);
    if (!fs.existsSync(agentArchiveDir)) continue;

    assertNoSymlinkPathSync(agentArchiveDir, meshDir);
    let dirStat;
    try {
      dirStat = fs.lstatSync(agentArchiveDir);
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;

    let files;
    try {
      files = retryNtfsOperationSync(() => fs.readdirSync(agentArchiveDir));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      continue;
    }

    for (const f of files) {
      if (!ENVELOPE_FILENAME_REGEX.test(f)) continue;
      const sepIdx = f.indexOf('_');
      if (f.slice(sepIdx + 1, -5) !== targetId) continue;

      const fullPath = resolveSafePath(agentArchiveDir, f);
      try {
        const raw = retryNtfsOperationSync(() => safeReadFileSync(fullPath, 'utf8', { baseDir: meshDir }));
        const parsed = JSON.parse(raw);
        if (parsed && String(parsed.id) === targetId) {
          return normalizeArchivedEnvelope(parsed);
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }
  }

  return null;
}

async function readArchivedMessageAsync(cleanAgent, targetId) {
  const meshDir = getMeshDir();
  const archiveRoot = path.join(meshDir, 'archive');
  try {
    const rootStat = await fs.promises.lstat(archiveRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') return null;
    return null;
  }

  await assertNoSymlinkPath(archiveRoot, meshDir);
  let dateEntries;
  try {
    dateEntries = await retryNtfsOperation(() => fs.promises.readdir(archiveRoot, { withFileTypes: true }));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }

  const dateDirs = dateEntries
    .filter((entry) => !entry.isSymbolicLink() && entry.isDirectory() && ARCHIVE_DATE_DIR_REGEX.test(entry.name))
    .map((entry) => entry.name)
    .sort((a, b) => b.localeCompare(a));

  for (const dateDir of dateDirs) {
    const datePath = resolveSafePath(archiveRoot, dateDir);
    const agentArchiveDir = resolveSafePath(datePath, cleanAgent);
    let dirStat;
    try {
      dirStat = await fs.promises.lstat(agentArchiveDir);
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      continue;
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    await assertNoSymlinkPath(agentArchiveDir, meshDir);

    let files;
    try {
      files = await retryNtfsOperation(() => fs.promises.readdir(agentArchiveDir));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      continue;
    }

    for (const f of files) {
      if (!ENVELOPE_FILENAME_REGEX.test(f)) continue;
      const sepIdx = f.indexOf('_');
      if (f.slice(sepIdx + 1, -5) !== targetId) continue;

      const fullPath = resolveSafePath(agentArchiveDir, f);
      try {
        const raw = await retryNtfsOperation(() => safeReadFile(fullPath, 'utf8', { baseDir: meshDir }));
        const parsed = JSON.parse(raw);
        if (parsed && String(parsed.id) === targetId) {
          return normalizeArchivedEnvelope(parsed);
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }
  }

  return null;
}

function getMessageStatus(agentName, msgId) {
  const validatedAgent = validateLegacyAgentName(agentName);
  if (msgId === undefined || msgId === null || String(msgId).trim() === '') return null;
  const targetId = validateAgentName(String(msgId));
  const isDiscreteAgent = SAFE_IDENTIFIER_REGEX.test(validatedAgent);

  const found = readInboxMessageSync(validatedAgent, targetId);
  if (found) return found;

  const inDlq = getDlqMessage(targetId);
  if (inDlq && matchesRecipient(inDlq, validatedAgent)) {
    return { ...inDlq, status: 'DLQ_FAILED' };
  }

  const poisonItem = getPoisonedDlqMessage(targetId);
  if (poisonItem && matchesRecipient(poisonItem, validatedAgent)) {
    return { ...poisonItem, status: 'DLQ_POISONED' };
  }

  if (isDiscreteAgent) {
    const archived = readArchivedMessageSync(validatedAgent, targetId);
    if (archived) return archived;

    const tombstones = readAckTombstonesSync(validatedAgent);
    if (tombstones.has(targetId)) {
      return {
        id: targetId,
        to: validatedAgent,
        status: 'ACKNOWLEDGED',
        read: true,
        tombstoned: true
      };
    }
  }

  return null;
}

/**
 * Asynchronously updates status/result/read fields on a discrete inbox envelope (or legacy fallback)
 * without blocking the event loop.
 */
async function updateMessageStatusAsync(agentName, msgId, status, result = null) {
  const validatedLegacy = validateLegacyAgentName(agentName);
  const validatedStatus = validateMessageStatus(status);
  const applyUpdate = (m) => {
    const next = {
      ...m,
      status: validatedStatus,
      statusUpdatedAt: new Date().toISOString()
    };
    if (result !== null) next.result = result;
    if (validatedStatus === 'COMPLETED' || validatedStatus === 'ACKNOWLEDGED') {
      next.read = true;
      if (next.metadata && typeof next.metadata === 'object') {
        next.metadata = { ...next.metadata, read: true };
      }
    }
    return next;
  };

  if (SAFE_IDENTIFIER_REGEX.test(validatedLegacy)) {
    const discreteUpdated = await updateDiscreteEnvelopeAsync(validatedLegacy, msgId, applyUpdate);
    if (discreteUpdated) {
      return discreteUpdated;
    }
  }

  const meshDir = getMeshDir();
  const legacyFile = getInboxFile(validatedLegacy, meshDir);
  await assertNoSymlinkPath(legacyFile, meshDir);
  try {
    await fs.promises.lstat(legacyFile);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }

  return withLockAsync(getLegacyInboxLockKey(validatedLegacy), async () => {
    await assertNoSymlinkPath(legacyFile, meshDir);
    try {
      await fs.promises.lstat(legacyFile);
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      return null;
    }
    try {
      const raw = await retryNtfsOperation(() => safeReadFile(legacyFile, 'utf8', { baseDir: meshDir }));
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) return null;
      let updatedMsg = null;
      const nextList = list.map((m) => {
        if (m && String(m.id) === String(msgId)) {
          updatedMsg = applyUpdate(m);
          return updatedMsg;
        }
        return m;
      });
      if (updatedMsg) {
        await atomicWriteFile(legacyFile, JSON.stringify(nextList, null, 2), { baseDir: meshDir });
      }
      return updatedMsg;
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      return null;
    }
  }, { meshDir, ttlMs: 5000, timeoutMs: 10000 });
}

/**
 * Asynchronously looks up a message in the DLQ poison-pill directory without blocking the event loop.
 */
async function getPoisonedDlqMessageAsync(msgId) {
  if (!msgId) return null;
  const meshDir = getMeshDir();
  const dlqDir = getDlqDir();
  const poisonDir = getPoisonDir();
  const poisonBaseDir = isPathInsideOrEqualLocal(poisonDir, meshDir) ? meshDir : dlqDir;
  await assertNoSymlinkPath(poisonDir, poisonBaseDir);
  const safeId = validateAgentName(String(msgId));
  const directFile = resolveSafePath(poisonDir, `${safeId}.json`);
  await assertNoSymlinkPath(directFile, poisonDir);

  try {
    await fs.promises.lstat(directFile);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') return null;
  }

  try {
    const raw = await retryNtfsOperation(() => safeReadFile(directFile, 'utf8', { baseDir: poisonDir }));
    return JSON.parse(raw);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }
}

/**
 * Asynchronously looks up message status across the recipient's inbox,
 * recipient-scoped DLQ and poison-pill DLQ, archives, and active ack tombstones.
 */
async function getMessageStatusAsync(agentName, msgId) {
  const validatedAgent = validateLegacyAgentName(agentName);
  if (msgId === undefined || msgId === null || String(msgId).trim() === '') return null;
  const targetId = validateAgentName(String(msgId));
  const isDiscreteAgent = SAFE_IDENTIFIER_REGEX.test(validatedAgent);

  const found = await readInboxMessageAsync(validatedAgent, targetId);
  if (found) {
    if (typeof found.toJSON === 'function') {
      const serialized = found.toJSON();
      if (found.status !== undefined) serialized.status = found.status;
      if (found.statusUpdatedAt !== undefined) serialized.statusUpdatedAt = found.statusUpdatedAt;
      if (found.result !== undefined) serialized.result = found.result;
      if (found.deadLetterReason !== undefined) serialized.deadLetterReason = found.deadLetterReason;
      return serialized;
    }
    return found;
  }

  const inDlq = await getDlqMessageAsync(targetId);
  if (inDlq && matchesRecipient(inDlq, validatedAgent)) {
    return { ...inDlq, status: 'DLQ_FAILED' };
  }

  const poisonItem = await getPoisonedDlqMessageAsync(targetId);
  if (poisonItem && matchesRecipient(poisonItem, validatedAgent)) {
    return { ...poisonItem, status: 'DLQ_POISONED' };
  }

  if (isDiscreteAgent) {
    const archived = await readArchivedMessageAsync(validatedAgent, targetId);
    if (archived) return archived;

    const tombstones = await readAckTombstones(validatedAgent);
    if (tombstones.has(targetId)) {
      return {
        id: targetId,
        to: validatedAgent,
        status: 'ACKNOWLEDGED',
        read: true,
        tombstoned: true
      };
    }
  }

  return null;
}

async function retryWithBackoff(taskFn, maxAttempts = 3, initialDelayMs = 1000) {
  let attempt = 0;
  let delay = initialDelayMs;

  while (attempt < maxAttempts) {
    try {
      const result = await taskFn(attempt + 1);
      if (result && result.success) return result;
    } catch (err) {
      // Continue to next attempt
    }
    attempt++;
    if (attempt < maxAttempts) {
      // Exponential backoff with jitter
      const jitter = Math.floor(Math.random() * 200);
      await new Promise(r => setTimeout(r, delay + jitter));
      delay *= 2;
    }
  }
  return { success: false, attempts: attempt, error: 'Max backoff attempts reached' };
}

module.exports = {
  VALID_MESSAGE_STATUSES,
  validateMessageStatus,
  getDlq,
  getDlqAsync,
  enqueueDlq,
  clearDlq,
  clearDlqAsync,
  getDlqMessage,
  getDlqMessageAsync,
  deleteDlqMessage,
  migrateLegacyDlqSync,
  withDlqLockSync,
  withDlqLockAsync,
  updateMessageStatus,
  updateMessageStatusAsync,
  getMessageStatus,
  getMessageStatusAsync,
  getPoisonedDlqMessage,
  getPoisonedDlqMessageAsync,
  retryWithBackoff,
  getDlqFile,
  getDlqDir,
  getPoisonDir,
  isTransientError,
  isTransientFailure,
  normalizeDlqRecord,
  get DLQ_FILE() {
    return getDlqFile();
  },
  get DLQ_DIR() {
    return getDlqDir();
  }
};
