// src/bridges/a2a.js - Agent2Agent (A2A) Protocol Bridge & Agent Card Provider
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  listActiveMailboxes,
  atomicWriteFileSync,
  withLockSync,
  resolveSafePath,
  safeMkdirSync,
  safeReadFileSync,
  retryNtfsOperationSync,
  DIR_MODE,
  SecurityError
} = require('../core/mesh');
const { CONTROL_CHARS_REGEX, DOS_DEVICE_REGEX } = require('../core/safe-fs');
const { getMessageStatus } = require('../core/dlq');
const { getPort, getMeshDir } = require('../config');
const { resolveCanonicalBaseUrl } = require('../core/auth');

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
  TASK_NOT_CANCELABLE: -32002
});

const TERMINAL_A2A_STATUSES = new Set(['COMPLETED', 'FAILED', 'CANCELED']);

const tasks = new Map();
let lastDiskPruneAt = 0;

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
  if (!fs.existsSync(dir)) {
    try {
      safeMkdirSync(dir, { recursive: true, mode: DIR_MODE });
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }
  return dir;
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

function cacheTask(tasksDir, safeTaskId, taskRecord) {
  const now = Date.now();
  const maxTasks = getMaxA2ATasks();
  const ttlMs = getA2ATaskTtlMs();
  const key = getCacheKey(tasksDir, safeTaskId);

  for (const [id, entry] of tasks.entries()) {
    if (entry.expiresAt <= now) {
      tasks.delete(id);
    }
  }
  if (tasks.has(key)) {
    tasks.delete(key);
  } else if (tasks.size >= maxTasks) {
    const oldestKey = tasks.keys().next().value;
    if (oldestKey !== undefined) {
      tasks.delete(oldestKey);
    }
  }
  tasks.set(key, {
    task: taskRecord,
    expiresAt: now + ttlMs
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
          retryNtfsOperationSync(() => fs.unlinkSync(fullPath));
          if (parsedTaskId) {
            tasks.delete(getCacheKey(tasksDir, parsedTaskId));
          }
          removed++;
        } else {
          activeEntries.push({
            fullPath,
            taskId: parsedTaskId,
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
          retryNtfsOperationSync(() => fs.unlinkSync(activeEntries[i].fullPath));
          if (activeEntries[i].taskId) {
            tasks.delete(getCacheKey(tasksDir, activeEntries[i].taskId));
          }
          removed++;
          excess--;
        } catch {}
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  return removed;
}

function persistTaskRecord(taskRecord, options = {}) {
  const tasksDir = ensureA2ATasksDir();
  const { safeTaskId, filePath } = resolveTaskFilePath(tasksDir, taskRecord.taskId);

  withLockSync(`a2a_task_${safeTaskId}`, () => {
    atomicWriteFileSync(filePath, JSON.stringify(taskRecord, null, 2), { baseDir: tasksDir });
  });

  cacheTask(tasksDir, safeTaskId, taskRecord);

  if (options.prune) {
    pruneExpiredTaskFiles(tasksDir, false, { excludeTaskId: safeTaskId });
  }

  return taskRecord;
}

function loadTaskFromDisk(tasksDir, safeTaskId) {
  const filePath = resolveSafePath(tasksDir, `${safeTaskId}.json`);
  if (!fs.existsSync(filePath)) return null;

  try {
    const content = safeReadFileSync(filePath, 'utf8', { baseDir: tasksDir });
    const parsed = JSON.parse(content);
    if (!parsed || typeof parsed !== 'object' || !parsed.taskId) {
      return null;
    }
    if (isTaskExpired(parsed)) {
      try {
        retryNtfsOperationSync(() => fs.unlinkSync(filePath));
      } catch {}
      tasks.delete(getCacheKey(tasksDir, safeTaskId));
      return null;
    }
    return parsed;
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return null;
  }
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
  if (!taskRecord || taskRecord.status === 'CANCELED') {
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

function reconcileTaskWithMesh(taskRecord) {
  if (!taskRecord || taskRecord.status === 'CANCELED') {
    return taskRecord;
  }
  const recipient = taskRecord.recipient;
  const meshId = taskRecord.metadata && taskRecord.metadata.meshId;
  if (!recipient || !meshId) {
    return taskRecord;
  }

  let meshRecord = null;
  try {
    meshRecord = getMessageStatus(recipient, meshId);
  } catch {
    return taskRecord;
  }
  if (!meshRecord) {
    return taskRecord;
  }

  const effectiveResult = meshRecord.result !== undefined && meshRecord.result !== null
    ? meshRecord.result
    : (meshRecord.status === 'DLQ_FAILED' || meshRecord.status === 'DLQ_POISONED'
      ? (meshRecord.failureReason || meshRecord.lastError || null)
      : null);

  const { changed, task: updatedTask } = applyMeshStatusToTask(
    taskRecord,
    meshRecord.status,
    effectiveResult,
    meshRecord.statusUpdatedAt
  );

  if (changed) {
    return persistTaskRecord(updatedTask);
  }
  return taskRecord;
}

function syncA2ATaskFromMeshAck(recipient, meshId, status, result = null, statusUpdatedAt = null) {
  if (!meshId) return [];
  const targetMeshId = String(meshId);
  const tasksDir = getA2ATasksDir();
  const updatedTasks = [];
  const visitedIds = new Set();

  const tryUpdateTask = (taskRecord) => {
    if (!taskRecord || !taskRecord.taskId || visitedIds.has(taskRecord.taskId)) return;
    if (!taskRecord.metadata || String(taskRecord.metadata.meshId) !== targetMeshId) return;
    if (recipient && taskRecord.recipient && String(taskRecord.recipient).toLowerCase() !== String(recipient).toLowerCase()) {
      return;
    }
    visitedIds.add(taskRecord.taskId);
    const { changed, task: nextTask } = applyMeshStatusToTask(
      taskRecord,
      status,
      result,
      statusUpdatedAt || new Date().toISOString()
    );
    if (changed) {
      persistTaskRecord(nextTask);
      updatedTasks.push(nextTask);
    }
  };

  // 1. Check in-memory cache first
  const prefix = `${tasksDir}\0`;
  for (const [key, entry] of tasks.entries()) {
    if (key.startsWith(prefix) && entry && entry.task) {
      tryUpdateTask(entry.task);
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
          tryUpdateTask(parsed);
        } catch {}
      }
    } catch {}
  }

  return updatedTasks;
}

function clearA2ATaskCache() {
  tasks.clear();
  lastDiskPruneAt = 0;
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
  const mailboxes = await listActiveMailboxes({ excludeEphemeral: true });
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

function processA2AMessage(payload, dispatchFn) {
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

  const rawFrom = body.sender
    ?? body.from
    ?? body.message?.sender
    ?? body.metadata?.sender
    ?? 'a2a-client';
  const from = (typeof rawFrom === 'string' && rawFrom.trim()) ? rawFrom.trim() : 'a2a-client';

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

  const taskId = `task-${crypto.randomUUID()}`;
  const dispatched = dispatchFn(from, to, text);

  const finalizeTask = (resolvedDispatch) => {
    const nowIso = new Date().toISOString();
    const taskRecord = {
      taskId: taskId,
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

    return persistTaskRecord(taskRecord, { prune: true });
  };

  if (dispatched && typeof dispatched.then === 'function') {
    return dispatched.then(finalizeTask);
  }
  return finalizeTask(dispatched);
}

function getA2ATask(taskId) {
  if (!taskId) return null;
  const safeTaskId = sanitizeTaskId(taskId);
  const tasksDir = getA2ATasksDir();
  const key = getCacheKey(tasksDir, safeTaskId);
  let taskRecord = null;

  if (tasks.has(key)) {
    const entry = tasks.get(key);
    if (entry.expiresAt <= Date.now() || isTaskExpired(entry.task)) {
      tasks.delete(key);
      try {
        const filePath = resolveSafePath(tasksDir, `${safeTaskId}.json`);
        if (fs.existsSync(filePath)) {
          retryNtfsOperationSync(() => fs.unlinkSync(filePath));
        }
      } catch {}
      return null;
    }
    taskRecord = entry.task;
  } else {
    taskRecord = loadTaskFromDisk(tasksDir, safeTaskId);
    if (!taskRecord) return null;
  }

  const reconciled = reconcileTaskWithMesh(taskRecord);
  cacheTask(tasksDir, safeTaskId, reconciled);
  return reconciled;
}

function cancelA2ATask(taskId) {
  if (!taskId) return null;
  const safeTaskId = sanitizeTaskId(taskId);
  const existing = getA2ATask(safeTaskId);
  if (!existing) return null;

  if (existing.status === 'CANCELED') {
    return existing;
  }

  if (TERMINAL_A2A_STATUSES.has(existing.status)) {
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

  return persistTaskRecord(canceledTask);
}

async function handleA2AJsonRpc(payload, dispatchFn) {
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

  if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
    return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid params: params must be a JSON object');
  }

  try {
    switch (method) {
      case 'message/send': {
        if (!params || typeof params !== 'object') {
          return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid params: message/send requires a params object');
        }
        const task = await processA2AMessage(params, dispatchFn);
        return createJsonRpcResult(id, task);
      }

      case 'tasks/get': {
        const rawTaskId = params && (params.id ?? params.taskId);
        if (typeof rawTaskId !== 'string' || !rawTaskId.trim()) {
          return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid params: tasks/get requires 'id' or 'taskId'");
        }
        const task = getA2ATask(rawTaskId.trim());
        if (!task) {
          return createJsonRpcError(id, JSON_RPC_ERRORS.TASK_NOT_FOUND, `Task not found: ${rawTaskId.trim()}`);
        }
        return createJsonRpcResult(id, task);
      }

      case 'tasks/cancel': {
        const rawTaskId = params && (params.id ?? params.taskId);
        if (typeof rawTaskId !== 'string' || !rawTaskId.trim()) {
          return createJsonRpcError(id, JSON_RPC_ERRORS.INVALID_PARAMS, "Invalid params: tasks/cancel requires 'id' or 'taskId'");
        }
        const task = cancelA2ATask(rawTaskId.trim());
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
      return createJsonRpcError(id, err.rpcCode, err.message);
    }
    return createJsonRpcError(id, JSON_RPC_ERRORS.INTERNAL_ERROR, 'Internal error');
  }
}

module.exports = {
  JSON_RPC_ERRORS,
  generateAgentCard,
  processA2AMessage,
  getA2ATask,
  cancelA2ATask,
  isJsonRpcRequest,
  handleA2AJsonRpc,
  createJsonRpcResult,
  createJsonRpcError,
  syncA2ATaskFromMeshAck,
  getA2ATasksDir,
  sanitizeTaskId,
  pruneExpiredTaskFiles,
  clearA2ATaskCache
};
