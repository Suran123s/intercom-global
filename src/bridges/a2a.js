// src/bridges/a2a.js - Agent2Agent (A2A) Protocol Bridge & Agent Card Provider
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  listActiveMailboxes,
  atomicWriteFile,
  atomicWriteFileSync,
  withLock,
  withLockSync,
  resolveSafePath,
  assertNoSymlinkPath,
  assertNoSymlinkPathSync,
  safeMkdir,
  safeMkdirSync,
  safeReadFile,
  safeReadFileSync,
  safeUnlink,
  safeUnlinkSync,
  retryNtfsOperation,
  retryNtfsOperationSync,
  registerPostAckHook,
  DIR_MODE,
  FILE_MODE,
  SecurityError
} = require('../core/mesh');
const { CONTROL_CHARS_REGEX, DOS_DEVICE_REGEX } = require('../core/safe-fs');
const { getMessageStatus, getMessageStatusAsync } = require('../core/dlq');
const { getPort, getMeshDir } = require('../config');
const { resolveCanonicalBaseUrl, isStrictAgentAuthEnabled } = require('../core/auth');
const { metrics, logStructuredError } = require('../core/metrics');

const DEFAULT_MAX_A2A_TASKS = 1000;
const DEFAULT_A2A_TASK_TTL_MS = 60 * 60 * 1000; // 1 hour
const SAFE_TASK_ID_REGEX = /^[A-Za-z0-9._-]+$/;
const MAX_TASK_ID_LENGTH = 128;

const JSON_RPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  FORBIDDEN: -32003
});

const TERMINAL_A2A_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELED']);

const tasks = new Map();
const meshIdToTaskId = new Map();
const legacyIndexBootstrappedDirs = new Set();
const legacyBootstrapPromises = new Map();
let lastDiskPruneAt = 0;
let activePrunePromise = null;

function getMaxA2ATasks() {
  const raw = process.env.INTERCOM_A2A_MAX_TASKS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = parseInt(String(raw).trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_MAX_A2A_TASKS;
}

function getA2ATaskTtlMs() {
  const raw = process.env.INTERCOM_A2A_TASK_TTL_MS;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const parsed = parseInt(String(raw).trim(), 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return DEFAULT_A2A_TASK_TTL_MS;
}

function getA2ATasksDir() {
  const configured = process.env.INTERCOM_A2A_TASKS_DIR && process.env.INTERCOM_A2A_TASKS_DIR.trim();
  if (configured) {
    return path.isAbsolute(configured) ? configured : path.resolve(process.cwd(), configured);
  }
  return path.join(getMeshDir(), 'a2a-tasks');
}

function ensureA2ATasksDir() {
  const dir = getA2ATasksDir();
  try {
    safeMkdirSync(dir, { recursive: true, mode: DIR_MODE });
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  return dir;
}

async function ensureA2ATasksDirAsync() {
  const dir = getA2ATasksDir();
  try {
    await safeMkdir(dir, { recursive: true, mode: DIR_MODE });
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  return dir;
}

const LEGACY_INDEX_COMPLETE_MARKER = '.legacy-index-complete';

function getA2AMeshIndexDir(tasksDir) {
  return path.join(tasksDir, 'by-mesh');
}

function getLegacyMeshIndexMarkerPath(tasksDir) {
  const indexDir = getA2AMeshIndexDir(tasksDir);
  return resolveSafePath(indexDir, LEGACY_INDEX_COMPLETE_MARKER);
}

function getMeshIndexCacheKey(tasksDir, safeMeshId) {
  return `${tasksDir}\0${safeMeshId}`;
}

function resolveMeshIndexFilePath(tasksDir, meshId) {
  const safeMeshId = sanitizeTaskId(String(meshId));
  const indexDir = getA2AMeshIndexDir(tasksDir);
  return {
    safeMeshId,
    indexDir,
    filePath: resolveSafePath(indexDir, `${safeMeshId}.json`)
  };
}

function putMeshIndexCacheEntry(cacheKey, safeTaskId) {
  const maxEntries = getMaxA2ATasks();
  if (meshIdToTaskId.has(cacheKey)) {
    meshIdToTaskId.delete(cacheKey);
  }
  while (meshIdToTaskId.size >= maxEntries) {
    const oldestKey = meshIdToTaskId.keys().next().value;
    if (oldestKey === undefined) break;
    meshIdToTaskId.delete(oldestKey);
  }
  meshIdToTaskId.set(cacheKey, safeTaskId);
}

function evictMeshIndexCacheForTask(tasksDir, taskRecord, expectedTaskId = null) {
  const meshId = taskRecord && taskRecord.metadata && taskRecord.metadata.meshId;
  if (!meshId) return;
  try {
    const safeMeshId = sanitizeTaskId(String(meshId));
    const cacheKey = getMeshIndexCacheKey(tasksDir, safeMeshId);
    const taskIdToMatch = expectedTaskId !== null
      ? String(expectedTaskId)
      : (taskRecord.taskId ? String(taskRecord.taskId) : null);
    if (!taskIdToMatch || meshIdToTaskId.get(cacheKey) === taskIdToMatch) {
      meshIdToTaskId.delete(cacheKey);
    }
  } catch {}
}

function setMeshIndexCache(tasksDir, taskRecord) {
  const meshId = taskRecord && taskRecord.metadata && taskRecord.metadata.meshId;
  if (!meshId || !taskRecord.taskId) return;
  try {
    const safeMeshId = sanitizeTaskId(String(meshId));
    const safeTaskId = sanitizeTaskId(String(taskRecord.taskId));
    putMeshIndexCacheEntry(getMeshIndexCacheKey(tasksDir, safeMeshId), safeTaskId);
  } catch {}
}

function writeMeshIndexEntrySync(tasksDir, taskRecord) {
  const meshId = taskRecord && taskRecord.metadata && taskRecord.metadata.meshId;
  if (!meshId || !taskRecord.taskId) return;
  const safeTaskId = sanitizeTaskId(String(taskRecord.taskId));
  const { safeMeshId, indexDir, filePath } = resolveMeshIndexFilePath(tasksDir, meshId);
  if (!fs.existsSync(indexDir)) {
    try {
      safeMkdirSync(indexDir, { recursive: true, mode: DIR_MODE, baseDir: tasksDir });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }
  const indexRecord = {
    taskId: safeTaskId,
    meshId: safeMeshId,
    recipient: taskRecord.recipient || null,
    updatedTime: taskRecord.updatedTime || taskRecord.createdTime || new Date().toISOString()
  };
  atomicWriteFileSync(filePath, JSON.stringify(indexRecord), {
    baseDir: tasksDir,
    fsync: false,
    mode: FILE_MODE
  });
  putMeshIndexCacheEntry(getMeshIndexCacheKey(tasksDir, safeMeshId), safeTaskId);
}

async function writeMeshIndexEntryAsync(tasksDir, taskRecord) {
  const meshId = taskRecord && taskRecord.metadata && taskRecord.metadata.meshId;
  if (!meshId || !taskRecord.taskId) return;
  const safeTaskId = sanitizeTaskId(String(taskRecord.taskId));
  const { safeMeshId, indexDir, filePath } = resolveMeshIndexFilePath(tasksDir, meshId);
  try {
    await safeMkdir(indexDir, { recursive: true, mode: DIR_MODE, baseDir: tasksDir });
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  const indexRecord = {
    taskId: safeTaskId,
    meshId: safeMeshId,
    recipient: taskRecord.recipient || null,
    updatedTime: taskRecord.updatedTime || taskRecord.createdTime || new Date().toISOString()
  };
  await atomicWriteFile(filePath, JSON.stringify(indexRecord), {
    baseDir: tasksDir,
    fsync: false,
    mode: FILE_MODE
  });
  putMeshIndexCacheEntry(getMeshIndexCacheKey(tasksDir, safeMeshId), safeTaskId);
}

function removeMeshIndexEntrySync(tasksDir, meshId, expectedTaskId = null) {
  if (!meshId) return;
  try {
    const { safeMeshId, filePath } = resolveMeshIndexFilePath(tasksDir, meshId);
    const cacheKey = getMeshIndexCacheKey(tasksDir, safeMeshId);
    if (!expectedTaskId || meshIdToTaskId.get(cacheKey) === expectedTaskId) {
      meshIdToTaskId.delete(cacheKey);
    }
    try {
      retryNtfsOperationSync(() => safeUnlinkSync(filePath, { baseDir: tasksDir }));
    } catch (unlinkErr) {
      if (unlinkErr instanceof SecurityError) throw unlinkErr;
      if (!unlinkErr || unlinkErr.code !== 'ENOENT') {
        // Ignore transient cleanup failure
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
}

async function removeMeshIndexEntryAsync(tasksDir, meshId, expectedTaskId = null) {
  if (!meshId) return;
  try {
    const { safeMeshId, filePath } = resolveMeshIndexFilePath(tasksDir, meshId);
    const cacheKey = getMeshIndexCacheKey(tasksDir, safeMeshId);
    if (!expectedTaskId || meshIdToTaskId.get(cacheKey) === expectedTaskId) {
      meshIdToTaskId.delete(cacheKey);
    }
    try {
      await retryNtfsOperation(() => safeUnlink(filePath, { baseDir: tasksDir }));
    } catch (unlinkErr) {
      if (unlinkErr instanceof SecurityError) throw unlinkErr;
      if (!unlinkErr || unlinkErr.code !== 'ENOENT') {
        // Ignore transient cleanup failure
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
}

async function bootstrapLegacyMeshIndexOnceAsync(tasksDir) {
  if (legacyIndexBootstrappedDirs.has(tasksDir)) return;
  if (legacyBootstrapPromises.has(tasksDir)) {
    return legacyBootstrapPromises.get(tasksDir);
  }

  const promise = (async () => {
    try {
      try {
        await fs.promises.lstat(tasksDir);
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          legacyIndexBootstrappedDirs.add(tasksDir);
        }
        return;
      }

      const indexDir = getA2AMeshIndexDir(tasksDir);
      const markerPath = getLegacyMeshIndexMarkerPath(tasksDir);
      try {
        await fs.promises.lstat(markerPath);
        legacyIndexBootstrappedDirs.add(tasksDir);
        return;
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          return;
        }
      }

      // Legacy layout or incomplete migration detected: build reverse index asynchronously once.
      let files = [];
      try {
        files = await retryNtfsOperation(() => fs.promises.readdir(tasksDir));
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          legacyIndexBootstrappedDirs.add(tasksDir);
        }
        return;
      }

      const jsonFiles = files.filter((f) => f.endsWith('.json') && !f.startsWith('.'));

      try {
        await safeMkdir(indexDir, { recursive: true, mode: DIR_MODE, baseDir: tasksDir });
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        return;
      }

      for (const f of jsonFiles) {
        const fullPath = path.join(tasksDir, f);
        try {
          const raw = await safeReadFile(fullPath, 'utf8', { baseDir: tasksDir });
          const parsed = JSON.parse(raw);
          if (parsed && parsed.taskId && parsed.metadata && parsed.metadata.meshId && !isTaskExpired(parsed)) {
            const { safeMeshId, filePath: indexFilePath } = resolveMeshIndexFilePath(tasksDir, parsed.metadata.meshId);
            let indexExists = false;
            try {
              await fs.promises.lstat(indexFilePath);
              indexExists = true;
            } catch (statErr) {
              if (statErr && statErr.code !== 'ENOENT') {
                throw statErr;
              }
            }
            if (indexExists) {
              const cacheKey = getMeshIndexCacheKey(tasksDir, safeMeshId);
              if (!meshIdToTaskId.has(cacheKey)) {
                setMeshIndexCache(tasksDir, parsed);
              }
            } else {
              await writeMeshIndexEntryAsync(tasksDir, parsed);
            }
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
        }
      }

      try {
        await atomicWriteFile(markerPath, JSON.stringify({ completedAt: new Date().toISOString() }), {
          baseDir: tasksDir,
          fsync: false,
          mode: FILE_MODE
        });
      } catch (err) {
        if (err instanceof SecurityError) throw err;
        return;
      }

      legacyIndexBootstrappedDirs.add(tasksDir);
    } finally {
      legacyBootstrapPromises.delete(tasksDir);
    }
  })();

  legacyBootstrapPromises.set(tasksDir, promise);
  return promise;
}

function sanitizeTaskId(taskId) {
  if (typeof taskId !== 'string') {
    throw new SecurityError('Invalid A2A taskId: must be a non-empty string');
  }
  const trimmed = taskId.trim();
  if (!trimmed || trimmed.length > MAX_TASK_ID_LENGTH) {
    throw new SecurityError('Invalid A2A taskId: empty or exceeds maximum length');
  }
  if (
    trimmed === '.' ||
    trimmed === '..' ||
    trimmed.includes('..') ||
    trimmed.includes('/') ||
    trimmed.includes('\\') ||
    CONTROL_CHARS_REGEX.test(trimmed) ||
    DOS_DEVICE_REGEX.test(trimmed) ||
    !SAFE_TASK_ID_REGEX.test(trimmed)
  ) {
    throw new SecurityError(`Invalid A2A taskId rejected: "${trimmed}"`);
  }
  return trimmed;
}

function getCacheKey(tasksDir, safeTaskId) {
  return `${tasksDir}\0${safeTaskId}`;
}

function getTaskLockKey(safeTaskId) {
  const normalized = sanitizeTaskId(String(safeTaskId));
  const digest = crypto.createHash('sha256').update(normalized, 'utf8').digest('hex');
  return `a2a_task_${digest}`;
}

function buildFileFingerprint(stat) {
  if (!stat || typeof stat !== 'object') return null;
  return {
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    size: stat.size,
    ino: stat.ino
  };
}

function fingerprintsMatch(a, b) {
  if (!a || !b) return false;
  return (
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs &&
    a.size === b.size &&
    a.ino === b.ino
  );
}

function statTaskFileSync(filePath) {
  try {
    return retryNtfsOperationSync(() => fs.lstatSync(filePath));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

async function statTaskFileAsync(filePath) {
  try {
    return await retryNtfsOperation(() => fs.promises.lstat(filePath));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function resolveTaskFilePath(tasksDir, taskId) {
  const safeTaskId = sanitizeTaskId(taskId);
  return {
    safeTaskId,
    filePath: resolveSafePath(tasksDir, `${safeTaskId}.json`)
  };
}

function getTaskTimestampMs(taskRecord) {
  if (!taskRecord || typeof taskRecord !== 'object') return 0;
  const raw = taskRecord.updatedTime || taskRecord.createdTime;
  const parsed = raw ? Date.parse(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

function isTaskExpired(taskRecord, now = Date.now()) {
  const ttlMs = getA2ATaskTtlMs();
  const ts = getTaskTimestampMs(taskRecord);
  if (ts <= 0) return false;
  return (ts + ttlMs) <= now;
}

function cacheTask(tasksDir, safeTaskId, taskRecord, fingerprint = null) {
  const now = Date.now();
  const maxTasks = getMaxA2ATasks();
  const ttlMs = getA2ATaskTtlMs();
  const key = getCacheKey(tasksDir, safeTaskId);
  const previousEntry = tasks.get(key);

  for (const [id, entry] of tasks.entries()) {
    if (entry.expiresAt <= now) {
      tasks.delete(id);
      if (entry && entry.task) {
        const sepIdx = id.indexOf('\0');
        const entryTasksDir = sepIdx >= 0 ? id.slice(0, sepIdx) : tasksDir;
        const entryTaskId = sepIdx >= 0 ? id.slice(sepIdx + 1) : entry.task.taskId;
        evictMeshIndexCacheForTask(entryTasksDir, entry.task, entryTaskId);
      }
    }
  }
  if (tasks.has(key)) {
    tasks.delete(key);
  } else {
    while (tasks.size >= maxTasks) {
      const oldestKey = tasks.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestEntry = tasks.get(oldestKey);
      tasks.delete(oldestKey);
      if (oldestEntry && oldestEntry.task) {
        const sepIdx = oldestKey.indexOf('\0');
        const entryTasksDir = sepIdx >= 0 ? oldestKey.slice(0, sepIdx) : tasksDir;
        const entryTaskId = sepIdx >= 0 ? oldestKey.slice(sepIdx + 1) : oldestEntry.task.taskId;
        evictMeshIndexCacheForTask(entryTasksDir, oldestEntry.task, entryTaskId);
      }
    }
  }

  const taskTs = getTaskTimestampMs(taskRecord);
  let expiresAt;
  if (taskTs > 0) {
    expiresAt = taskTs + ttlMs;
  } else if (previousEntry && Number.isFinite(previousEntry.expiresAt)) {
    expiresAt = previousEntry.expiresAt;
  } else {
    expiresAt = now + ttlMs;
  }

  tasks.set(key, {
    task: taskRecord,
    expiresAt,
    fingerprint: fingerprint !== undefined && fingerprint !== null
      ? fingerprint
      : (previousEntry ? previousEntry.fingerprint : null)
  });
}

function pruneExpiredTaskFiles(tasksDir, force = false, options = {}) {
  const now = Date.now();
  const ttlMs = getA2ATaskTtlMs();
  const maxTasks = getMaxA2ATasks();
  const excludeTaskId = options && options.excludeTaskId ? String(options.excludeTaskId) : null;
  const minInterval = Math.min(60000, Math.max(10, ttlMs));
  if (!force && (now - lastDiskPruneAt) < minInterval) {
    return 0;
  }
  lastDiskPruneAt = now;

  assertNoSymlinkPathSync(tasksDir, tasksDir);
  if (!fs.existsSync(tasksDir)) return 0;

  let removed = 0;
  const activeEntries = [];
  try {
    const files = retryNtfsOperationSync(() => fs.readdirSync(tasksDir));
    for (const f of files) {
      if (!f.endsWith('.json') || f.startsWith('.')) continue;
      const fullPath = path.join(tasksDir, f);
      try {
        const raw = safeReadFileSync(fullPath, 'utf8', { baseDir: tasksDir });
        const parsed = JSON.parse(raw);
        const parsedTaskId = parsed && parsed.taskId ? String(parsed.taskId) : null;
        const isExcluded = excludeTaskId !== null && (parsedTaskId === excludeTaskId || f === `${excludeTaskId}.json`);
        if (!isExcluded && isTaskExpired(parsed, now)) {
          try {
            retryNtfsOperationSync(() => safeUnlinkSync(fullPath, { baseDir: tasksDir }));
          } catch (unlinkErr) {
            if (unlinkErr instanceof SecurityError) throw unlinkErr;
            if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
          }
          if (parsedTaskId) {
            tasks.delete(getCacheKey(tasksDir, parsedTaskId));
          }
          if (parsed && parsed.metadata && parsed.metadata.meshId) {
            removeMeshIndexEntrySync(tasksDir, parsed.metadata.meshId, parsedTaskId);
          }
          removed++;
        } else {
          activeEntries.push({
            fullPath,
            taskId: parsedTaskId,
            meshId: parsed && parsed.metadata && parsed.metadata.meshId ? String(parsed.metadata.meshId) : null,
            ts: getTaskTimestampMs(parsed),
            protected: isExcluded
          });
        }
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }

    if (activeEntries.length > maxTasks) {
      activeEntries.sort((a, b) => a.ts - b.ts);
      let excess = activeEntries.length - maxTasks;
      for (let i = 0; i < activeEntries.length && excess > 0; i++) {
        if (activeEntries[i].protected) continue;
        try {
          try {
            retryNtfsOperationSync(() => safeUnlinkSync(activeEntries[i].fullPath, { baseDir: tasksDir }));
          } catch (unlinkErr) {
            if (unlinkErr instanceof SecurityError) throw unlinkErr;
            if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
          }
          if (activeEntries[i].taskId) {
            tasks.delete(getCacheKey(tasksDir, activeEntries[i].taskId));
          }
          if (activeEntries[i].meshId) {
            removeMeshIndexEntrySync(tasksDir, activeEntries[i].meshId, activeEntries[i].taskId);
          }
          removed++;
          excess--;
        } catch (err) {
          if (err instanceof SecurityError) throw err;
        }
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  return removed;
}

async function pruneExpiredTaskFilesAsync(tasksDir, force = false, options = {}) {
  const now = Date.now();
  const ttlMs = getA2ATaskTtlMs();
  const maxTasks = getMaxA2ATasks();
  const excludeTaskId = options && options.excludeTaskId ? String(options.excludeTaskId) : null;
  const minInterval = Math.min(60000, Math.max(10, ttlMs));
  if (!force && activePrunePromise) {
    return activePrunePromise;
  }
  if (!force && (now - lastDiskPruneAt) < minInterval) {
    return 0;
  }

  const runPrune = async () => {
    lastDiskPruneAt = Date.now();
    await assertNoSymlinkPath(tasksDir, tasksDir);
    try {
      await fs.promises.lstat(tasksDir);
    } catch {
      return 0;
    }

    let removed = 0;
    const activeEntries = [];
    try {
      const files = await retryNtfsOperation(() => fs.promises.readdir(tasksDir));
      for (const f of files) {
        if (!f.endsWith('.json') || f.startsWith('.')) continue;
        const fullPath = path.join(tasksDir, f);
        try {
          const raw = await safeReadFile(fullPath, 'utf8', { baseDir: tasksDir });
          const parsed = JSON.parse(raw);
          const parsedTaskId = parsed && parsed.taskId ? String(parsed.taskId) : null;
          const parsedMeshId = parsed && parsed.metadata && parsed.metadata.meshId ? String(parsed.metadata.meshId) : null;
          const isExcluded = excludeTaskId !== null && (parsedTaskId === excludeTaskId || f === `${excludeTaskId}.json`);
          if (!isExcluded && isTaskExpired(parsed, now)) {
            try {
              await retryNtfsOperation(() => safeUnlink(fullPath, { baseDir: tasksDir }));
            } catch (unlinkErr) {
              if (unlinkErr instanceof SecurityError) throw unlinkErr;
              if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
            }
            if (parsedTaskId) {
              tasks.delete(getCacheKey(tasksDir, parsedTaskId));
            }
            if (parsedMeshId) {
              await removeMeshIndexEntryAsync(tasksDir, parsedMeshId, parsedTaskId);
            }
            removed++;
          } else {
            activeEntries.push({
              fullPath,
              taskId: parsedTaskId,
              meshId: parsedMeshId,
              ts: getTaskTimestampMs(parsed),
              protected: isExcluded
            });
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
        }
      }

      if (activeEntries.length > maxTasks) {
        activeEntries.sort((a, b) => a.ts - b.ts);
        let excess = activeEntries.length - maxTasks;
        for (let i = 0; i < activeEntries.length && excess > 0; i++) {
          if (activeEntries[i].protected) continue;
          try {
            try {
              await retryNtfsOperation(() => safeUnlink(activeEntries[i].fullPath, { baseDir: tasksDir }));
            } catch (unlinkErr) {
              if (unlinkErr instanceof SecurityError) throw unlinkErr;
              if (!unlinkErr || unlinkErr.code !== 'ENOENT') throw unlinkErr;
            }
            if (activeEntries[i].taskId) {
              tasks.delete(getCacheKey(tasksDir, activeEntries[i].taskId));
            }
            if (activeEntries[i].meshId) {
              await removeMeshIndexEntryAsync(tasksDir, activeEntries[i].meshId, activeEntries[i].taskId);
            }
            removed++;
            excess--;
          } catch (err) {
            if (err instanceof SecurityError) throw err;
          }
        }
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }

    return removed;
  };

  if (force) {
    return runPrune();
  }

  activePrunePromise = runPrune().finally(() => {
    activePrunePromise = null;
  });
  return activePrunePromise;
}

function scheduleBackgroundPrune(tasksDir, excludeTaskId = null) {
  const ttlMs = getA2ATaskTtlMs();
  const minInterval = Math.min(60000, Math.max(10, ttlMs));
  if (activePrunePromise || (Date.now() - lastDiskPruneAt) < minInterval) {
    return;
  }
  const timer = setImmediate(() => {
    pruneExpiredTaskFilesAsync(tasksDir, false, { excludeTaskId }).catch(() => {});
  });
  if (typeof timer.unref === 'function') {
    timer.unref();
  }
}

function persistTaskRecordUnlockedSync(tasksDir, safeTaskId, filePath, taskRecord) {
  atomicWriteFileSync(filePath, JSON.stringify(taskRecord, null, 2), { baseDir: tasksDir, fsync: false, mode: FILE_MODE });
  let fingerprint = null;
  try {
    fingerprint = buildFileFingerprint(statTaskFileSync(filePath));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  writeMeshIndexEntrySync(tasksDir, taskRecord);
  cacheTask(tasksDir, safeTaskId, taskRecord, fingerprint);
  setMeshIndexCache(tasksDir, taskRecord);
  return taskRecord;
}

async function persistTaskRecordUnlockedAsync(tasksDir, safeTaskId, filePath, taskRecord) {
  await atomicWriteFile(filePath, JSON.stringify(taskRecord, null, 2), {
    baseDir: tasksDir,
    fsync: false,
    mode: FILE_MODE
  });
  let fingerprint = null;
  try {
    fingerprint = buildFileFingerprint(await statTaskFileAsync(filePath));
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }
  await writeMeshIndexEntryAsync(tasksDir, taskRecord);
  cacheTask(tasksDir, safeTaskId, taskRecord, fingerprint);
  setMeshIndexCache(tasksDir, taskRecord);
  return taskRecord;
}

function persistTaskRecord(taskRecord, options = {}) {
  const tasksDir = ensureA2ATasksDir();
  const { safeTaskId, filePath } = resolveTaskFilePath(tasksDir, taskRecord.taskId);

  withLockSync(getTaskLockKey(safeTaskId), () => {
    persistTaskRecordUnlockedSync(tasksDir, safeTaskId, filePath, taskRecord);
  });

  if (options.prune) {
    pruneExpiredTaskFiles(tasksDir, false, { excludeTaskId: safeTaskId });
  }

  return taskRecord;
}

async function persistTaskRecordAsync(taskRecord, options = {}) {
  const tasksDir = await ensureA2ATasksDirAsync();
  const { safeTaskId, filePath } = resolveTaskFilePath(tasksDir, taskRecord.taskId);

  await withLock(getTaskLockKey(safeTaskId), async () => {
    await persistTaskRecordUnlockedAsync(tasksDir, safeTaskId, filePath, taskRecord);
  });

  if (options.prune) {
    scheduleBackgroundPrune(tasksDir, safeTaskId);
  }

  return taskRecord;
}

function loadTaskWithStatSync(tasksDir, safeTaskId) {
  const filePath = resolveSafePath(tasksDir, `${safeTaskId}.json`);
  assertNoSymlinkPathSync(filePath, tasksDir);
  let stat = null;
  try {
    stat = statTaskFileSync(filePath);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }
  if (!stat) return null;

  try {
    const content = safeReadFileSync(filePath, 'utf8', { baseDir: tasksDir });
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || !parsed.taskId) {
      return null;
    }
    if (isTaskExpired(parsed)) {
      try {
        retryNtfsOperationSync(() => safeUnlinkSync(filePath, { baseDir: tasksDir }));
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
      tasks.delete(getCacheKey(tasksDir, safeTaskId));
      if (parsed.metadata && parsed.metadata.meshId) {
        removeMeshIndexEntrySync(tasksDir, parsed.metadata.meshId, safeTaskId);
      }
      return null;
    }
    setMeshIndexCache(tasksDir, parsed);
    return {
      task: parsed,
      fingerprint: buildFileFingerprint(stat)
    };
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }
}

function loadTaskFromDisk(tasksDir, safeTaskId) {
  const loaded = loadTaskWithStatSync(tasksDir, safeTaskId);
  return loaded ? loaded.task : null;
}

async function loadTaskWithStatAsync(tasksDir, safeTaskId) {
  const filePath = resolveSafePath(tasksDir, `${safeTaskId}.json`);
  let stat = null;
  try {
    stat = await statTaskFileAsync(filePath);
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }
  if (!stat) return null;

  let content;
  try {
    content = await safeReadFile(filePath, 'utf8', { baseDir: tasksDir });
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }

  try {
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || !parsed.taskId) {
      return null;
    }
    if (isTaskExpired(parsed)) {
      try {
        await retryNtfsOperation(() => safeUnlink(filePath, { baseDir: tasksDir }));
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
      tasks.delete(getCacheKey(tasksDir, safeTaskId));
      if (parsed.metadata && parsed.metadata.meshId) {
        await removeMeshIndexEntryAsync(tasksDir, parsed.metadata.meshId, safeTaskId);
      }
      return null;
    }
    setMeshIndexCache(tasksDir, parsed);
    return {
      task: parsed,
      fingerprint: buildFileFingerprint(stat)
    };
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }
}

async function loadTaskFromDiskAsync(tasksDir, safeTaskId) {
  const loaded = await loadTaskWithStatAsync(tasksDir, safeTaskId);
  return loaded ? loaded.task : null;
}

function mapMeshStatusToA2AStatus(meshStatus) {
  if (typeof meshStatus !== 'string') return null;
  switch (meshStatus.toUpperCase()) {
    case 'COMPLETED':
      return 'COMPLETED';
    case 'ACKNOWLEDGED':
    case 'PROCESSING':
      return 'WORKING';
    case 'FAILED':
    case 'DLQ_FAILED':
    case 'DLQ_POISONED':
      return 'FAILED';
    default:
      return null;
  }
}

function applyMeshStatusToTask(taskRecord, meshStatus, result, statusUpdatedAt) {
  if (!taskRecord || TERMINAL_A2A_STATUSES.has(taskRecord.status)) {
    return { changed: false, task: taskRecord };
  }

  const mappedStatus = mapMeshStatusToA2AStatus(meshStatus);
  const nextStatus = mappedStatus || taskRecord.status;
  const hasResult = result !== undefined && result !== null;
  const resultChanged = hasResult && JSON.stringify(taskRecord.result) !== JSON.stringify(result);
  const statusChanged = nextStatus !== taskRecord.status;

  if (!statusChanged && !resultChanged) {
    return { changed: false, task: taskRecord };
  }

  const nextTask = {
    ...taskRecord,
    status: nextStatus,
    updatedTime: statusUpdatedAt || new Date().toISOString()
  };

  if (hasResult) {
    nextTask.result = result;
  }

  return { changed: true, task: nextTask };
}

function reconcileTaskWithMesh(taskRecord, _options = {}) {
  if (!taskRecord || !taskRecord.taskId || TERMINAL_A2A_STATUSES.has(taskRecord.status)) {
    return taskRecord;
  }

  let workingTask = taskRecord;
  if (!_options.diskValidated) {
    const tasksDir = getA2ATasksDir();
    const { safeTaskId, filePath } = resolveTaskFilePath(tasksDir, workingTask.taskId);
    const key = getCacheKey(tasksDir, safeTaskId);
    const cached = tasks.get(key);
    let fileStat = null;
    try {
      fileStat = statTaskFileSync(filePath);
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
    if (fileStat) {
      const diskFp = fileStat.isSymbolicLink() ? null : buildFileFingerprint(fileStat);
      const cacheIsFresh = Boolean(
        cached &&
        cached.task === workingTask &&
        diskFp &&
        fingerprintsMatch(cached.fingerprint, diskFp)
      );
      if (!cacheIsFresh) {
        const loaded = loadTaskWithStatSync(tasksDir, safeTaskId);
        if (loaded) {
          workingTask = loaded.task;
          cacheTask(tasksDir, safeTaskId, loaded.task, loaded.fingerprint);
          if (TERMINAL_A2A_STATUSES.has(workingTask.status)) {
            return workingTask;
          }
        }
      }
    }
  }

  const recipient = workingTask.recipient;
  const meshId = workingTask.metadata && workingTask.metadata.meshId;
  if (!recipient || !meshId) {
    return workingTask;
  }

  let meshRecord = null;
  try {
    meshRecord = getMessageStatus(recipient, meshId);
  } catch {
    return workingTask;
  }
  if (!meshRecord) {
    return workingTask;
  }

  const effectiveResult = meshRecord.result !== undefined && meshRecord.result !== null
    ? meshRecord.result
    : (meshRecord.status === 'DLQ_FAILED' || meshRecord.status === 'DLQ_POISONED'
      ? (meshRecord.failureReason || meshRecord.lastError || null)
      : null);

  const preview = applyMeshStatusToTask(
    workingTask,
    meshRecord.status,
    effectiveResult,
    meshRecord.statusUpdatedAt
  );
  if (!preview.changed) {
    return workingTask;
  }

  const tasksDir = ensureA2ATasksDir();
  const { safeTaskId, filePath } = resolveTaskFilePath(tasksDir, workingTask.taskId);

  return withLockSync(getTaskLockKey(safeTaskId), () => {
    const loaded = loadTaskWithStatSync(tasksDir, safeTaskId);
    const latestTask = loaded ? loaded.task : null;
    const latestFingerprint = loaded ? loaded.fingerprint : null;
    const currentTask = latestTask || workingTask;
    if (latestTask && TERMINAL_A2A_STATUSES.has(latestTask.status)) {
      cacheTask(tasksDir, safeTaskId, latestTask, latestFingerprint);
      return latestTask;
    }

    const { changed, task: updatedTask } = applyMeshStatusToTask(
      currentTask,
      meshRecord.status,
      effectiveResult,
      meshRecord.statusUpdatedAt
    );

    if (changed) {
      const persisted = persistTaskRecordUnlockedSync(tasksDir, safeTaskId, filePath, updatedTask);
      if (TERMINAL_A2A_STATUSES.has(updatedTask.status)) {
        try { metrics.recordA2ATask(updatedTask.status); } catch {}
      }
      return persisted;
    }
    if (latestTask) {
      cacheTask(tasksDir, safeTaskId, latestTask, latestFingerprint);
      return latestTask;
    }
    return currentTask;
  });
}

async function reconcileTaskWithMeshAsync(taskRecord, _options = {}) {
  if (!taskRecord || !taskRecord.taskId || TERMINAL_A2A_STATUSES.has(taskRecord.status)) {
    return taskRecord;
  }

  let workingTask = taskRecord;
  if (!_options.diskValidated) {
    const tasksDir = getA2ATasksDir();
    const { safeTaskId, filePath } = resolveTaskFilePath(tasksDir, workingTask.taskId);
    const key = getCacheKey(tasksDir, safeTaskId);
    const cached = tasks.get(key);
    let fileStat = null;
    try {
      fileStat = await statTaskFileAsync(filePath);
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
    if (fileStat) {
      const diskFp = fileStat.isSymbolicLink() ? null : buildFileFingerprint(fileStat);
      const cacheIsFresh = Boolean(
        cached &&
        cached.task === workingTask &&
        diskFp &&
        fingerprintsMatch(cached.fingerprint, diskFp)
      );
      if (!cacheIsFresh) {
        const loaded = await loadTaskWithStatAsync(tasksDir, safeTaskId);
        if (loaded) {
          workingTask = loaded.task;
          cacheTask(tasksDir, safeTaskId, loaded.task, loaded.fingerprint);
          if (TERMINAL_A2A_STATUSES.has(workingTask.status)) {
            return workingTask;
          }
        }
      }
    }
  }

  const recipient = workingTask.recipient;
  const meshId = workingTask.metadata && workingTask.metadata.meshId;
  if (!recipient || !meshId) {
    return workingTask;
  }

  let meshRecord = null;
  try {
    meshRecord = await getMessageStatusAsync(recipient, meshId);
  } catch {
    return workingTask;
  }
  if (!meshRecord) {
    return workingTask;
  }

  const effectiveResult = meshRecord.result !== undefined && meshRecord.result !== null
    ? meshRecord.result
    : (meshRecord.status === 'DLQ_FAILED' || meshRecord.status === 'DLQ_POISONED'
      ? (meshRecord.failureReason || meshRecord.lastError || null)
      : null);

  const preview = applyMeshStatusToTask(
    workingTask,
    meshRecord.status,
    effectiveResult,
    meshRecord.statusUpdatedAt
  );
  if (!preview.changed) {
    return workingTask;
  }

  const tasksDir = await ensureA2ATasksDirAsync();
  const { safeTaskId, filePath } = resolveTaskFilePath(tasksDir, workingTask.taskId);

  return withLock(getTaskLockKey(safeTaskId), async () => {
    const loaded = await loadTaskWithStatAsync(tasksDir, safeTaskId);
    const latestTask = loaded ? loaded.task : null;
    const latestFingerprint = loaded ? loaded.fingerprint : null;
    const currentTask = latestTask || workingTask;
    if (latestTask && TERMINAL_A2A_STATUSES.has(latestTask.status)) {
      cacheTask(tasksDir, safeTaskId, latestTask, latestFingerprint);
      return latestTask;
    }

    const { changed, task: updatedTask } = applyMeshStatusToTask(
      currentTask,
      meshRecord.status,
      effectiveResult,
      meshRecord.statusUpdatedAt
    );

    if (changed) {
      const persisted = await persistTaskRecordUnlockedAsync(tasksDir, safeTaskId, filePath, updatedTask);
      if (TERMINAL_A2A_STATUSES.has(updatedTask.status)) {
        try { metrics.recordA2ATask(updatedTask.status); } catch {}
      }
      return persisted;
    }
    if (latestTask) {
      cacheTask(tasksDir, safeTaskId, latestTask, latestFingerprint);
      return latestTask;
    }
    return currentTask;
  });
}

function syncA2ATaskFromMeshAck(recipient, meshId, status, result = null, statusUpdatedAt = null) {
  if (!meshId) return [];
  const targetMeshId = String(meshId);
  const tasksDir = getA2ATasksDir();
  const updatedTasks = [];
  const candidateIds = new Set();

  const collectCandidate = (taskRecord) => {
    if (!taskRecord || !taskRecord.taskId) return;
    if (!taskRecord.metadata || String(taskRecord.metadata.meshId) !== targetMeshId) return;
    if (recipient && taskRecord.recipient && String(taskRecord.recipient).toLowerCase() !== String(recipient).toLowerCase()) {
      return;
    }
    try {
      candidateIds.add(sanitizeTaskId(String(taskRecord.taskId)));
    } catch {}
  };

  // 1. Check in-memory cache first
  const prefix = `${tasksDir}\0`;
  for (const [key, entry] of tasks.entries()) {
    if (key.startsWith(prefix) && entry && entry.task) {
      collectCandidate(entry.task);
    }
  }

  // 2. Scan discrete files on disk for restart-safe synchronization
  if (fs.existsSync(tasksDir)) {
    try {
      const files = retryNtfsOperationSync(() => fs.readdirSync(tasksDir));
      for (const f of files) {
        if (!f.endsWith('.json') || f.startsWith('.')) continue;
        const fullPath = path.join(tasksDir, f);
        try {
          const parsed = JSON.parse(safeReadFileSync(fullPath, 'utf8', { baseDir: tasksDir }));
          collectCandidate(parsed);
        } catch {}
      }
    } catch {}
  }

  for (const safeTaskId of candidateIds) {
    const { filePath } = resolveTaskFilePath(tasksDir, safeTaskId);
    const updated = withLockSync(getTaskLockKey(safeTaskId), () => {
      const loaded = loadTaskWithStatSync(tasksDir, safeTaskId);
      const currentTask = loaded ? loaded.task : null;
      if (!currentTask) return null;
      if (!currentTask.metadata || String(currentTask.metadata.meshId) !== targetMeshId) {
        return null;
      }
      if (recipient && currentTask.recipient && String(currentTask.recipient).toLowerCase() !== String(recipient).toLowerCase()) {
        return null;
      }
      const { changed, task: nextTask } = applyMeshStatusToTask(
        currentTask,
        status,
        result,
        statusUpdatedAt || new Date().toISOString()
      );
      if (changed) {
        ensureA2ATasksDir();
        const persisted = persistTaskRecordUnlockedSync(tasksDir, safeTaskId, filePath, nextTask);
        if (TERMINAL_A2A_STATUSES.has(nextTask.status)) {
          try { metrics.recordA2ATask(nextTask.status); } catch {}
        }
        return persisted;
      }
      cacheTask(tasksDir, safeTaskId, currentTask, loaded.fingerprint);
      return null;
    });
    if (updated) {
      updatedTasks.push(updated);
    }
  }

  return updatedTasks;
}

async function syncA2ATaskFromMeshAckAsync(recipient, meshId, status, result = null, statusUpdatedAt = null) {
  if (!meshId) return [];
  const tasksDir = getA2ATasksDir();
  const { safeMeshId, filePath: indexFilePath } = resolveMeshIndexFilePath(tasksDir, meshId);
  const cacheKey = getMeshIndexCacheKey(tasksDir, safeMeshId);

  let taskId = meshIdToTaskId.get(cacheKey) || null;

  if (!taskId) {
    try {
      const rawIndex = await safeReadFile(indexFilePath, 'utf8', { baseDir: tasksDir });
      const parsedIndex = JSON.parse(rawIndex);
      if (parsedIndex && typeof parsedIndex.taskId === 'string') {
        taskId = sanitizeTaskId(parsedIndex.taskId);
        putMeshIndexCacheEntry(cacheKey, taskId);
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      if (err && err.code === 'ENOENT') {
        // One-time cold-start async fallback when legacy index migration marker is not yet present
        await bootstrapLegacyMeshIndexOnceAsync(tasksDir);
        taskId = meshIdToTaskId.get(cacheKey) || null;
        if (!taskId) {
          return [];
        }
      } else {
        return [];
      }
    }
  }

  if (!taskId) return [];

  const { safeTaskId, filePath } = resolveTaskFilePath(tasksDir, taskId);

  return withLock(getTaskLockKey(safeTaskId), async () => {
    const loaded = await loadTaskWithStatAsync(tasksDir, safeTaskId);
    const taskRecord = loaded ? loaded.task : null;
    if (!taskRecord) {
      await removeMeshIndexEntryAsync(tasksDir, safeMeshId, safeTaskId);
      return [];
    }

    if (!taskRecord.metadata || String(taskRecord.metadata.meshId) !== safeMeshId) {
      return [];
    }
    if (recipient && taskRecord.recipient && String(taskRecord.recipient).toLowerCase() !== String(recipient).toLowerCase()) {
      return [];
    }

    const { changed, task: nextTask } = applyMeshStatusToTask(
      taskRecord,
      status,
      result,
      statusUpdatedAt || new Date().toISOString()
    );

    if (changed) {
      await ensureA2ATasksDirAsync();
      await persistTaskRecordUnlockedAsync(tasksDir, safeTaskId, filePath, nextTask);
      if (TERMINAL_A2A_STATUSES.has(nextTask.status)) {
        try { metrics.recordA2ATask(nextTask.status); } catch {}
      }
      return [nextTask];
    }
    cacheTask(tasksDir, safeTaskId, taskRecord, loaded.fingerprint);
    return [];
  });
}

function clearA2ATaskCache() {
  tasks.clear();
  meshIdToTaskId.clear();
  legacyIndexBootstrappedDirs.clear();
  legacyBootstrapPromises.clear();
  lastDiskPruneAt = 0;
}

function getA2ACacheStats() {
  return {
    tasksSize: tasks.size,
    meshIndexSize: meshIdToTaskId.size,
    maxTasks: getMaxA2ATasks()
  };
}

function createValidationError(message) {
  const err = new Error(message);
  err.statusCode = 400;
  err.rpcCode = JSON_RPC_ERRORS.INVALID_PARAMS;
  return err;
}

function createJsonRpcResult(id, result) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    result
  };
}

function createJsonRpcError(id, code, message, data) {
  try { metrics.recordA2ARpcError(code); } catch {}
  const errorObj = { code, message };
  if (data !== undefined) {
    errorObj.data = data;
  }
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: errorObj
  };
}

function isJsonRpcRequest(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return false;
  }
  return Object.prototype.hasOwnProperty.call(payload, 'jsonrpc') ||
    Object.prototype.hasOwnProperty.call(payload, 'method');
}

async function generateAgentCard(host = `http://localhost:${getPort()}`) {
  const canonicalHost = resolveCanonicalBaseUrl(host, getPort());
  const mailboxes = await listActiveMailboxes({ excludeEphemeral: true, mode: 'totals' });
  const skills = [
    {
      id: "universal-mesh-relay",
      name: "Cross-IDE & Cross-Agent Mesh Relay",
      description: "Delivers instructions, questions, and tasks directly to AI companion agents running across local IDEs (Cursor, Antigravity, Pi, OpenCode) and cloud instances.",
      tags: ["intercom", "multi-agent", "coordination", "task-delegation"],
      inputModes: ["application/json", "text/plain"],
      outputModes: ["application/json", "text/plain"],
      examples: [
        "Run unit tests across backend modules and report failures",
        "Perform schema review on database models"
      ]
    }
  ];

  mailboxes.forEach(m => {
    skills.push({
      id: `agent-mailbox-${m.name.toLowerCase()}`,
      name: `Companion Agent Mailbox: ${m.name.toUpperCase()}`,
      description: `Targeted task queue for AI companion agent '${m.name}' with ${m.total} total logged messages.`,
      tags: ["companion", m.name.toLowerCase(), "agent-inbox"],
      inputModes: ["application/json", "text/plain"],
      outputModes: ["application/json", "text/plain"]
    });
  });

  return {
    name: "Intercom Global Mesh Coordinator",
    description: "Universal multi-IDE and multi-CLI Agent2Agent (A2A) communication mesh and task coordination broker.",
    version: "1.0.0",
    protocolVersion: "1.0",
    supportedInterfaces: [
      {
        url: `${canonicalHost}/a2a/v1`,
        protocolBinding: "HTTP+JSON",
        protocolVersion: "1.0"
      },
      {
        url: `${canonicalHost}/a2a/sendMessage`,
        protocolBinding: "JSONRPC",
        protocolVersion: "1.0"
      }
    ],
    provider: {
      organization: "Intercom Global Open Project",
      url: "https://github.com/Suran123s/intercom-global"
    },
    capabilities: {
      streaming: false,
      pushNotifications: false,
      extendedAgentCard: true
    },
    defaultInputModes: ["application/json", "text/plain"],
    defaultOutputModes: ["application/json", "text/plain"],
    skills: skills
  };
}

function extractA2AText(body) {
  if (typeof body.text === 'string' && body.text.trim()) {
    return body.text;
  }
  if (typeof body.prompt === 'string' && body.prompt.trim()) {
    return body.prompt;
  }
  if (typeof body.message === 'string' && body.message.trim()) {
    return body.message;
  }
  if (body.message && typeof body.message === 'object' && !Array.isArray(body.message)) {
    const msg = body.message;
    if (msg.content && typeof msg.content === 'object' && typeof msg.content.text === 'string' && msg.content.text.trim()) {
      return msg.content.text;
    }
    if (typeof msg.content === 'string' && msg.content.trim()) {
      return msg.content;
    }
    if (typeof msg.text === 'string' && msg.text.trim()) {
      return msg.text;
    }
    if (Array.isArray(msg.parts)) {
      const partTexts = msg.parts
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part && typeof part === 'object') {
            if (typeof part.text === 'string') return part.text;
            if (typeof part.content === 'string') return part.content;
          }
          return '';
        })
        .filter(Boolean);
      if (partTexts.length > 0) {
        return partTexts.join('\n');
      }
    }
    if (msg.content !== undefined) {
      return JSON.stringify(msg.content);
    }
    if (Object.keys(msg).length > 0) {
      return JSON.stringify(msg);
    }
  }
  return '';
}

function parseA2AMessageRequest(payload, dispatchFn, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw createValidationError("Invalid A2A request payload: payload must be a non-null JSON object");
  }
  if (typeof dispatchFn !== 'function') {
    const err = new Error("Invalid A2A dispatch handler");
    err.statusCode = 500;
    err.rpcCode = JSON_RPC_ERRORS.INTERNAL_ERROR;
    throw err;
  }

  // Normalize JSON-RPC params wrapper and flat schemas uniformly
  const body = (payload.params && typeof payload.params === 'object' && !Array.isArray(payload.params))
    ? { ...payload, ...payload.params }
    : payload;

  const principal = (options && typeof options === 'object' && options.principal !== undefined)
    ? options.principal
    : null;

  const candidateSenders = [
    body.sender,
    body.from,
    body.message?.sender,
    body.metadata?.sender
  ];
  const explicitSender = candidateSenders.find((value) => typeof value === 'string' && value.trim().length > 0);
  const from = explicitSender
    ? explicitSender.trim()
    : (principal && principal.role === 'agent' && typeof principal.agent === 'string' && principal.agent.trim())
      ? principal.agent.trim()
      : 'a2a-client';

  const rawTo = body.recipient
    ?? body.to
    ?? body.target
    ?? body.message?.recipient
    ?? body.metadata?.recipient
    ?? process.env.INTERCOM_DEFAULT_RECIPIENT;
  const to = (typeof rawTo === 'string') ? rawTo.trim() : '';

  if (!to) {
    throw createValidationError("Invalid A2A request payload: missing target recipient ('recipient' or 'to')");
  }

  const text = extractA2AText(body);
  if (!text || (typeof text === 'string' && !text.trim())) {
    throw createValidationError("Invalid A2A request payload: missing message text content");
  }

  return { from, to, text };
}

function buildA2ATaskRecord(taskId, from, to, resolvedDispatch) {
  const nowIso = new Date().toISOString();
  return {
    taskId,
    status: "SUBMITTED",
    createdTime: nowIso,
    updatedTime: nowIso,
    recipient: to,
    sender: from,
    message: {
      role: "agent",
      content: {
        text: `Delivered to companion '${to}' inbox via Intercom Global mesh. (Message ID: ${resolvedDispatch.id})`
      }
    },
    metadata: {
      meshId: resolvedDispatch.id,
      timestamp: resolvedDispatch.timestamp
    }
  };
}

function processA2AMessage(payload, dispatchFn, options = {}) {
  const { from, to, text } = parseA2AMessageRequest(payload, dispatchFn, options);
  const taskId = `task-${crypto.randomUUID()}`;
  const dispatched = dispatchFn(from, to, text);

  const finalizeTask = (resolvedDispatch) => {
    const taskRecord = buildA2ATaskRecord(taskId, from, to, resolvedDispatch);
    const persisted = persistTaskRecord(taskRecord, { prune: true });
    try { metrics.recordA2ATask('SUBMITTED'); } catch {}
    return persisted;
  };

  if (dispatched && typeof dispatched.then === 'function') {
    return dispatched.then(finalizeTask);
  }
  return finalizeTask(dispatched);
}

async function processA2AMessageAsync(payload, dispatchFn, options = {}) {
  const { from, to, text } = parseA2AMessageRequest(payload, dispatchFn, options);
  const taskId = `task-${crypto.randomUUID()}`;
  const resolvedDispatch = await dispatchFn(from, to, text);
  const taskRecord = buildA2ATaskRecord(taskId, from, to, resolvedDispatch);
  const persisted = await persistTaskRecordAsync(taskRecord, { prune: true });
  try { metrics.recordA2ATask('SUBMITTED'); } catch {}
  return persisted;
}

function getA2ATask(taskId) {
  if (!taskId) return null;
  const safeTaskId = sanitizeTaskId(taskId);
  const tasksDir = getA2ATasksDir();
  const key = getCacheKey(tasksDir, safeTaskId);
  const filePath = resolveSafePath(tasksDir, `${safeTaskId}.json`);
  let taskRecord = null;
  let fingerprint = null;

  if (tasks.has(key)) {
    const entry = tasks.get(key);
    const fileStat = statTaskFileSync(filePath);
    if (!fileStat) {
      tasks.delete(key);
      evictMeshIndexCacheForTask(tasksDir, entry.task, safeTaskId);
      return null;
    }

    const diskFingerprint = fileStat.isSymbolicLink() ? null : buildFileFingerprint(fileStat);
    if (diskFingerprint && fingerprintsMatch(entry.fingerprint, diskFingerprint)) {
      if (entry.expiresAt <= Date.now() || isTaskExpired(entry.task)) {
        tasks.delete(key);
        try {
          retryNtfsOperationSync(() => safeUnlinkSync(filePath, { baseDir: tasksDir }));
        } catch (err) {
          if (err instanceof SecurityError) throw err;
        }
        if (entry.task && entry.task.metadata && entry.task.metadata.meshId) {
          removeMeshIndexEntrySync(tasksDir, entry.task.metadata.meshId, safeTaskId);
        }
        return null;
      }
      taskRecord = entry.task;
      fingerprint = entry.fingerprint;
    } else {
      const loaded = loadTaskWithStatSync(tasksDir, safeTaskId);
      if (!loaded) {
        tasks.delete(key);
        evictMeshIndexCacheForTask(tasksDir, entry.task, safeTaskId);
        return null;
      }
      taskRecord = loaded.task;
      fingerprint = loaded.fingerprint;
    }
  } else {
    const loaded = loadTaskWithStatSync(tasksDir, safeTaskId);
    if (!loaded) return null;
    taskRecord = loaded.task;
    fingerprint = loaded.fingerprint;
  }

  const reconciled = reconcileTaskWithMesh(taskRecord, { diskValidated: true });
  if (reconciled === taskRecord || !tasks.has(key)) {
    cacheTask(tasksDir, safeTaskId, reconciled, fingerprint);
  }
  return reconciled;
}

async function getA2ATaskAsync(taskId) {
  if (!taskId) return null;
  const safeTaskId = sanitizeTaskId(taskId);
  const tasksDir = getA2ATasksDir();
  const key = getCacheKey(tasksDir, safeTaskId);
  const filePath = resolveSafePath(tasksDir, `${safeTaskId}.json`);
  let taskRecord = null;
  let fingerprint = null;

  if (tasks.has(key)) {
    const entry = tasks.get(key);
    const fileStat = await statTaskFileAsync(filePath);
    if (!fileStat) {
      tasks.delete(key);
      evictMeshIndexCacheForTask(tasksDir, entry.task, safeTaskId);
      return null;
    }

    const diskFingerprint = fileStat.isSymbolicLink() ? null : buildFileFingerprint(fileStat);
    if (diskFingerprint && fingerprintsMatch(entry.fingerprint, diskFingerprint)) {
      if (entry.expiresAt <= Date.now() || isTaskExpired(entry.task)) {
        tasks.delete(key);
        try {
          await retryNtfsOperation(() => safeUnlink(filePath, { baseDir: tasksDir }));
        } catch (err) {
          if (err instanceof SecurityError) throw err;
        }
        if (entry.task && entry.task.metadata && entry.task.metadata.meshId) {
          await removeMeshIndexEntryAsync(tasksDir, entry.task.metadata.meshId, safeTaskId);
        }
        return null;
      }
      taskRecord = entry.task;
      fingerprint = entry.fingerprint;
    } else {
      const loaded = await loadTaskWithStatAsync(tasksDir, safeTaskId);
      if (!loaded) {
        tasks.delete(key);
        evictMeshIndexCacheForTask(tasksDir, entry.task, safeTaskId);
        return null;
      }
      taskRecord = loaded.task;
      fingerprint = loaded.fingerprint;
    }
  } else {
    const loaded = await loadTaskWithStatAsync(tasksDir, safeTaskId);
    if (!loaded) return null;
    taskRecord = loaded.task;
    fingerprint = loaded.fingerprint;
  }

  const reconciled = await reconcileTaskWithMeshAsync(taskRecord, { diskValidated: true });
  if (reconciled === taskRecord || !tasks.has(key)) {
    cacheTask(tasksDir, safeTaskId, reconciled, fingerprint);
  }
  return reconciled;
}

function cancelA2ATask(taskId) {
  if (!taskId) return null;
  const safeTaskId = sanitizeTaskId(taskId);
  const preChecked = getA2ATask(safeTaskId);
  if (!preChecked) return null;

  if (preChecked.status === 'CANCELED') {
    return preChecked;
  }

  if (TERMINAL_A2A_STATUSES.has(preChecked.status)) {
    const err = new Error(`Task '${safeTaskId}' is already ${preChecked.status} and cannot be canceled`);
    err.statusCode = 409;
    err.rpcCode = JSON_RPC_ERRORS.TASK_NOT_CANCELABLE;
    throw err;
  }

  const tasksDir = ensureA2ATasksDir();
  const { filePath } = resolveTaskFilePath(tasksDir, safeTaskId);

  return withLockSync(getTaskLockKey(safeTaskId), () => {
    const loaded = loadTaskWithStatSync(tasksDir, safeTaskId);
    const existing = loaded ? loaded.task : null;
    if (!existing) return null;

    if (existing.status === 'CANCELED') {
      cacheTask(tasksDir, safeTaskId, existing, loaded.fingerprint);
      return existing;
    }

    if (TERMINAL_A2A_STATUSES.has(existing.status)) {
      cacheTask(tasksDir, safeTaskId, existing, loaded.fingerprint);
      const err = new Error(`Task '${safeTaskId}' is already ${existing.status} and cannot be canceled`);
      err.statusCode = 409;
      err.rpcCode = JSON_RPC_ERRORS.TASK_NOT_CANCELABLE;
      throw err;
    }

    const canceledTask = {
      ...existing,
      status: 'CANCELED',
      updatedTime: new Date().toISOString()
    };

    const persisted = persistTaskRecordUnlockedSync(tasksDir, safeTaskId, filePath, canceledTask);
    try { metrics.recordA2ATask('CANCELED'); } catch {}
    return persisted;
  });
}

async function cancelA2ATaskAsync(taskId) {
  if (!taskId) return null;
  const safeTaskId = sanitizeTaskId(taskId);
  const preChecked = await getA2ATaskAsync(safeTaskId);
  if (!preChecked) return null;

  if (preChecked.status === 'CANCELED') {
    return preChecked;
  }

  if (TERMINAL_A2A_STATUSES.has(preChecked.status)) {
    const err = new Error(`Task '${safeTaskId}' is already ${preChecked.status} and cannot be canceled`);
    err.statusCode = 409;
    err.rpcCode = JSON_RPC_ERRORS.TASK_NOT_CANCELABLE;
    throw err;
  }

  const tasksDir = await ensureA2ATasksDirAsync();
  const { filePath } = resolveTaskFilePath(tasksDir, safeTaskId);

  return withLock(getTaskLockKey(safeTaskId), async () => {
    const loaded = await loadTaskWithStatAsync(tasksDir, safeTaskId);
    const existing = loaded ? loaded.task : null;
    if (!existing) return null;

    if (existing.status === 'CANCELED') {
      cacheTask(tasksDir, safeTaskId, existing, loaded.fingerprint);
      return existing;
    }

    if (TERMINAL_A2A_STATUSES.has(existing.status)) {
      cacheTask(tasksDir, safeTaskId, existing, loaded.fingerprint);
      const err = new Error(`Task '${safeTaskId}' is already ${existing.status} and cannot be canceled`);
      err.statusCode = 409;
      err.rpcCode = JSON_RPC_ERRORS.TASK_NOT_CANCELABLE;
      throw err;
    }

    const canceledTask = {
      ...existing,
      status: 'CANCELED',
      updatedTime: new Date().toISOString()
    };

    const persisted = await persistTaskRecordUnlockedAsync(tasksDir, safeTaskId, filePath, canceledTask);
    try { metrics.recordA2ATask('CANCELED'); } catch {}
    return persisted;
  });
}

function authorizeA2ATaskAccess(principal, task, options = {}) {
  if (!principal) {
    return { allowed: true };
  }
  const allowObserver = Boolean(options && options.allowObserver);
  if (principal.role === 'admin') {
    return { allowed: true };
  }
  if (principal.role === 'observer') {
    if (allowObserver) {
      return { allowed: true };
    }
    return { allowed: false, error: 'Forbidden: observer token is read-only' };
  }
  if (principal.role === 'agent') {
    const agent = typeof principal.agent === 'string' ? principal.agent : '';
    if (agent && task && (task.sender === agent || task.recipient === agent)) {
      return { allowed: true };
    }
    return { allowed: false, error: 'Forbidden: token is not authorized for requested task' };
  }
  return { allowed: false, error: 'Forbidden: unsupported token scope' };
}

async function handleA2AJsonRpc(payload, dispatchFn, options = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return createJsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: payload must be a JSON object');
  }

  const hasId = Object.prototype.hasOwnProperty.call(payload, 'id');
  if (hasId) {
    const rawId = payload.id;
    const validId = rawId === null || typeof rawId === 'string' || (typeof rawId === 'number' && Number.isFinite(rawId));
    if (!validId) {
      return createJsonRpcError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: id must be a string, number, or null');
    }
  }
  const id = hasId ? payload.id : null;

  if (payload.jsonrpc !== '2.0') {
    return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"');
  }

  if (typeof payload.method !== 'string' || !payload.method.trim()) {
    return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: method must be a non-empty string');
  }

  const method = payload.method.trim();
  const params = payload.params;
  const principal = (options && typeof options === 'object' && options.principal !== undefined)
    ? options.principal
    : null;
  const strictAgentAuth = isStrictAgentAuthEnabled(
    (options && typeof options === 'object') ? options.strictAgentAuth : undefined
  );

  if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
    return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid params: params must be a JSON object');
  }

  try {
    switch (method) {
      case 'message/send': {
        if (principal) {
          if (principal.role === 'observer') {
            return createJsonRpcError(id, JSON_RPC_ERRORS.FORBIDDEN, 'Forbidden: observer token is read-only');
          }
          if (principal.role === 'admin') {
            if (principal.isMaster && strictAgentAuth) {
              return createJsonRpcError(id, JSON_RPC_ERRORS.FORBIDDEN, 'Forbidden: strict agent auth requires a scoped agent token');
            }
          } else if (principal.role !== 'agent') {
            return createJsonRpcError(id, JSON_RPC_ERRORS.FORBIDDEN, 'Forbidden: unsupported token scope');
          }
        }
        if (!params || typeof params !== 'object') {
          return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid params: message/send requires a params object');
        }
        const task = await processA2AMessageAsync(params, dispatchFn, { principal });
        return createJsonRpcResult(id, task);
      }

      case 'tasks/get': {
        const rawTaskId = params && (params.id ?? params.taskId);
        if (typeof rawTaskId !== 'string' || !rawTaskId.trim()) {
          return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid params: tasks/get requires 'id' or 'taskId'");
        }
        if (principal && principal.role !== 'admin' && principal.role !== 'observer' && principal.role !== 'agent') {
          return createJsonRpcError(id, JSON_RPC_ERRORS.FORBIDDEN, 'Forbidden: unsupported token scope');
        }
        const task = await getA2ATaskAsync(rawTaskId.trim());
        if (!task) {
          return createJsonRpcError(id, JSON_RPC_ERRORS.TASK_NOT_FOUND, `Task not found: ${rawTaskId.trim()}`);
        }
        const authCheck = authorizeA2ATaskAccess(principal, task, { allowObserver: true });
        if (!authCheck.allowed) {
          return createJsonRpcError(id, JSON_RPC_ERRORS.FORBIDDEN, authCheck.error);
        }
        return createJsonRpcResult(id, task);
      }

      case 'tasks/cancel': {
        const rawTaskId = params && (params.id ?? params.taskId);
        if (typeof rawTaskId !== 'string' || !rawTaskId.trim()) {
          return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid params: tasks/cancel requires 'id' or 'taskId'");
        }
        if (principal) {
          if (principal.role === 'observer') {
            return createJsonRpcError(id, JSON_RPC_ERRORS.FORBIDDEN, 'Forbidden: observer token is read-only');
          }
          if (principal.role === 'admin') {
            if (principal.isMaster && strictAgentAuth) {
              return createJsonRpcError(id, JSON_RPC_ERRORS.FORBIDDEN, 'Forbidden: strict agent auth requires a scoped agent token');
            }
          } else if (principal.role !== 'agent') {
            return createJsonRpcError(id, JSON_RPC_ERRORS.FORBIDDEN, 'Forbidden: unsupported token scope');
          }
          if (principal.role === 'agent') {
            const existingTask = await getA2ATaskAsync(rawTaskId.trim());
            if (!existingTask) {
              return createJsonRpcError(id, JSON_RPC_ERRORS.TASK_NOT_FOUND, `Task not found: ${rawTaskId.trim()}`);
            }
            const authCheck = authorizeA2ATaskAccess(principal, existingTask, { allowObserver: false });
            if (!authCheck.allowed) {
              return createJsonRpcError(id, JSON_RPC_ERRORS.FORBIDDEN, authCheck.error);
            }
          }
        }
        const task = await cancelA2ATaskAsync(rawTaskId.trim());
        if (!task) {
          return createJsonRpcError(id, JSON_RPC_ERRORS.TASK_NOT_FOUND, `Task not found: ${rawTaskId.trim()}`);
        }
        return createJsonRpcResult(id, task);
      }

      default:
        return createJsonRpcError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  } catch (err) {
    if (err instanceof SecurityError) {
      return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, err.message);
    }
    if (err && Number.isInteger(err.rpcCode)) {
      if (err.rpcCode === JSON_RPC_ERRORS.INTERNAL_ERROR) {
        logStructuredError({
          event: 'a2a_internal_error',
          subsystem: 'a2a',
          route: '/a2a/sendMessage',
          rpcCode: JSON_RPC_ERRORS.INTERNAL_ERROR,
          err
        });
      }
      return createJsonRpcError(id, err.rpcCode, err.message);
    }
    if (err && err.statusCode === 403) {
      return createJsonRpcError(id, JSON_RPC_ERRORS.FORBIDDEN, err.message || 'Forbidden');
    }
    logStructuredError({
      event: 'a2a_internal_error',
      subsystem: 'a2a',
      route: '/a2a/sendMessage',
      rpcCode: JSON_RPC_ERRORS.INTERNAL_ERROR,
      err
    });
    return createJsonRpcError(id, JSON_RPC_ERRORS.INTERNAL_ERROR, 'Internal error');
  }
}

if (typeof registerPostAckHook === 'function') {
  registerPostAckHook(async (event) => {
    if (!event || !event.messageId) return;
    await syncA2ATaskFromMeshAckAsync(
      event.agent,
      event.messageId,
      event.status || 'ACKNOWLEDGED',
      event.result !== undefined ? event.result : null,
      event.statusUpdatedAt || null
    );
  });
}

module.exports = {
  JSON_RPC_ERRORS,
  generateAgentCard,
  processA2AMessage,
  processA2AMessageAsync,
  getA2ATask,
  getA2ATaskAsync,
  cancelA2ATask,
  cancelA2ATaskAsync,
  isJsonRpcRequest,
  authorizeA2ATaskAccess,
  handleA2AJsonRpc,
  createJsonRpcResult,
  createJsonRpcError,
  syncA2ATaskFromMeshAck,
  syncA2ATaskFromMeshAckAsync,
  persistTaskRecord,
  persistTaskRecordAsync,
  loadTaskFromDisk,
  loadTaskFromDiskAsync,
  reconcileTaskWithMesh,
  reconcileTaskWithMeshAsync,
  getA2ATasksDir,
  getA2AMeshIndexDir,
  getTaskLockKey,
  sanitizeTaskId,
  extractA2AText,
  pruneExpiredTaskFiles,
  pruneExpiredTaskFilesAsync,
  clearA2ATaskCache,
  getA2ACacheStats
};
