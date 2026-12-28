// src/core/governance.js - Teamwork Execution & Governance Invariants
const fs = require('fs');
const path = require('path');
const { getMeshDir } = require('../config');
const {
  withLockSync,
  atomicWriteFileSync,
  safeMkdirSync,
  safeReadFileSync,
  DIR_MODE,
  SecurityError
} = require('./mesh');

class GovernanceViolationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GovernanceViolationError';
  }
}

const DEFAULT_REUSE_LIMITS = {
  SMALL_TASK: 10,
  BIG_TASK: 3
};

const MAX_REUSE_HISTORY_ENTRIES = 50;
const ALLOWED_KILL_STATES = new Set(['DEAD', 'ARCHIVED']);

function parsePositiveInt(val, fallback) {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const parsed = parseInt(String(val).trim(), 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/**
 * Returns configured bounded reuse limits (honoring INTERCOM_REUSE_LIMIT_SMALL / INTERCOM_REUSE_LIMIT_BIG).
 * @returns {{ SMALL_TASK: number, BIG_TASK: number }}
 */
function getReuseLimits() {
  return {
    SMALL_TASK: parsePositiveInt(process.env.INTERCOM_REUSE_LIMIT_SMALL, DEFAULT_REUSE_LIMITS.SMALL_TASK),
    BIG_TASK: parsePositiveInt(process.env.INTERCOM_REUSE_LIMIT_BIG, DEFAULT_REUSE_LIMITS.BIG_TASK)
  };
}

// Bounded reuse limits adhering strictly to ORIGINAL_REQUEST.md line 3025 & ARCHITECTURE.md
const REUSE_LIMITS = {
  get SMALL_TASK() {
    return getReuseLimits().SMALL_TASK;
  },
  get BIG_TASK() {
    return getReuseLimits().BIG_TASK;
  }
};

// In-memory reuse tracking map: agentId -> { turnCount: number, bigTurns: number, smallTurns: number, taskType: string, history: Array }
const reuseStore = new Map();

function normalizeTaskType(taskType) {
  return taskType && String(taskType).toUpperCase().startsWith('B') ? 'BIG' : 'SMALL';
}

function extractTurnCounts(record) {
  if (!record || typeof record !== 'object') {
    return { bigTurns: 0, smallTurns: 0 };
  }

  const hasBigTurns = typeof record.bigTurns === 'number' && Number.isFinite(record.bigTurns) && record.bigTurns >= 0;
  const hasSmallTurns = typeof record.smallTurns === 'number' && Number.isFinite(record.smallTurns) && record.smallTurns >= 0;

  if (hasBigTurns || hasSmallTurns) {
    return {
      bigTurns: hasBigTurns ? Math.floor(record.bigTurns) : 0,
      smallTurns: hasSmallTurns ? Math.floor(record.smallTurns) : 0
    };
  }

  const rawTurnCount = Number(record.turnCount);
  const turnCount = Number.isFinite(rawTurnCount) && rawTurnCount > 0 ? Math.floor(rawTurnCount) : 0;
  const fallbackType = normalizeTaskType(record.taskType);

  if (Array.isArray(record.history) && record.history.length > 0) {
    let bigTurns = 0;
    let smallTurns = 0;
    for (const entry of record.history) {
      if (normalizeTaskType(entry && entry.taskType) === 'BIG') {
        bigTurns += 1;
      } else {
        smallTurns += 1;
      }
    }
    const counted = bigTurns + smallTurns;
    if (turnCount > counted) {
      const remainder = turnCount - counted;
      if (fallbackType === 'BIG') {
        bigTurns += remainder;
      } else {
        smallTurns += remainder;
      }
    }
    return { bigTurns, smallTurns };
  }

  return fallbackType === 'BIG'
    ? { bigTurns: turnCount, smallTurns: 0 }
    : { bigTurns: 0, smallTurns: turnCount };
}

function evaluateWeightedBudget(bigTurns, smallTurns, limits) {
  const weightedUsed = bigTurns * limits.SMALL_TASK + smallTurns * limits.BIG_TASK;
  const weightedCapacity = limits.BIG_TASK * limits.SMALL_TASK;
  const shouldRotate = weightedUsed >= weightedCapacity;
  const budgetUsedPercent = weightedCapacity > 0
    ? Math.round((weightedUsed * 100) / weightedCapacity)
    : 0;
  return { shouldRotate, budgetUsedPercent };
}

function getTrackerFilePath(ensureDir = false) {
  const meshDir = getMeshDir();
  const regDir = path.join(meshDir, 'registry');
  if (ensureDir && !fs.existsSync(regDir)) {
    try { safeMkdirSync(regDir, { recursive: true, mode: DIR_MODE, baseDir: meshDir }); } catch (err) { if (err instanceof SecurityError) throw err; }
  }
  return path.join(regDir, 'reuse-tracker.json');
}

function loadReuseStore(replace = false) {
  const filePath = getTrackerFilePath(false);
  if (replace) {
    reuseStore.clear();
  }
  if (fs.existsSync(filePath)) {
    try {
      const data = JSON.parse(safeReadFileSync(filePath, 'utf8'));
      if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
        for (const [k, v] of Object.entries(data)) {
          reuseStore.set(k, v);
        }
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }
  }
}

function persistReuseStore() {
  const filePath = getTrackerFilePath(true);
  const obj = {};
  for (const [k, v] of reuseStore.entries()) {
    obj[k] = v;
  }
  atomicWriteFileSync(filePath, JSON.stringify(obj, null, 2));
}

/**
 * Validates an action against the Zero-Kill Protocol Invariant (INVIOLABLE)
 * Strictly forbids killing, terminating, or force-pruning agents unless explicitly DEAD or ARCHIVED.
 * @param {string} action 'kill' | 'terminate' | 'resume' | 'message' ...
 * @param {object} agentState { status: string, name: string }
 * @returns {boolean} true if action is compliant
 * @throws {GovernanceViolationError} if illegal kill attempt
 */
function verifyZeroKill(action, agentState = {}) {
  if (!action || typeof action !== 'string') return true;
  const act = action.toLowerCase().trim();

  if (act === 'kill' || act === 'terminate' || act === 'destroy') {
    const status = String((agentState && agentState.status) || 'RUNNING').trim().toUpperCase();
    if (!ALLOWED_KILL_STATES.has(status)) {
      throw new GovernanceViolationError(
        `Zero-Kill Protocol Invariant Violated: Cannot ${act} agent "${(agentState && agentState.name) || 'target'}" in state ${status}. Mandate: Never terminate active or stopped agents; RESUME or send message instead.`
      );
    }
  }
  return true;
}

/**
 * Alias for verifyZeroKill adhering to specification contract
 */
function validateAgentAction(action, agentState) {
  return verifyZeroKill(action, agentState);
}

/**
 * Converts a prohibited kill/terminate action safely into resume or instruction message
 * @param {string} action
 * @param {object} agentState
 * @returns {{ originalAction: string, resolvedAction: string, safe: boolean, reason: string }}
 */
function resolveSafeAction(action, agentState = {}) {
  const act = (action || '').toLowerCase().trim();
  if (act === 'kill' || act === 'terminate' || act === 'destroy') {
    const status = String((agentState && agentState.status) || 'RUNNING').trim().toUpperCase();
    if (status === 'STOPPED' || status === 'PAUSED') {
      return {
        originalAction: action,
        resolvedAction: 'resume',
        safe: true,
        reason: 'Converted illegal termination into RESUME command under Zero-Kill Protocol'
      };
    }
    return {
      originalAction: action,
      resolvedAction: 'message',
      safe: true,
      reason: 'Converted illegal termination into steering MESSAGE instruction under Zero-Kill Protocol'
    };
  }

  return {
    originalAction: action,
    resolvedAction: action,
    safe: true,
    reason: 'Action compliant with Zero-Kill Protocol'
  };
}

/**
 * Records a usage cycle for a subagent under the Bounded Subagent Reuse Protocol
 * @param {string} agentId Identifier of worker/subagent
 * @param {'SMALL'|'BIG'} taskType Size classification of completed task (default: SMALL)
 * @returns {{ agentId: string, turnCount: number, bigTurns: number, smallTurns: number, taskType: string, limit: number, budgetUsedPercent: number, shouldRotate: boolean }}
 */
function recordSubagentUse(agentId, taskType = 'SMALL') {
  if (!agentId || typeof agentId !== 'string') {
    throw new Error('agentId string is required to record subagent reuse');
  }

  const normalizedType = normalizeTaskType(taskType);
  const limits = getReuseLimits();
  const limit = normalizedType === 'BIG' ? limits.BIG_TASK : limits.SMALL_TASK;

  return withLockSync('governance_reuse_tracker', () => {
    loadReuseStore(true);

    const existing = reuseStore.get(agentId);
    const existingCounts = extractTurnCounts(existing);
    const baseTurnCount = existing
      ? Math.max(Number(existing.turnCount) || 0, existingCounts.bigTurns + existingCounts.smallTurns)
      : 0;
    const current = existing
      ? {
          turnCount: baseTurnCount,
          bigTurns: existingCounts.bigTurns,
          smallTurns: existingCounts.smallTurns,
          taskType: normalizedType,
          history: Array.isArray(existing.history) ? [...existing.history] : []
        }
      : {
          turnCount: 0,
          bigTurns: 0,
          smallTurns: 0,
          taskType: normalizedType,
          history: []
        };

    current.turnCount += 1;
    if (normalizedType === 'BIG') {
      current.bigTurns += 1;
    } else {
      current.smallTurns += 1;
    }
    current.taskType = normalizedType;
    current.history.push({
      timestamp: new Date().toISOString(),
      taskType: normalizedType,
      turn: current.turnCount
    });
    if (current.history.length > MAX_REUSE_HISTORY_ENTRIES) {
      current.history = current.history.slice(-MAX_REUSE_HISTORY_ENTRIES);
    }

    reuseStore.set(agentId, current);
    persistReuseStore();

    const { shouldRotate, budgetUsedPercent } = evaluateWeightedBudget(
      current.bigTurns,
      current.smallTurns,
      limits
    );

    return {
      agentId,
      turnCount: current.turnCount,
      bigTurns: current.bigTurns,
      smallTurns: current.smallTurns,
      taskType: normalizedType,
      limit,
      budgetUsedPercent,
      shouldRotate
    };
  });
}

/**
 * Checks whether a worker has reached its bounded reuse limit and should be gracefully rotated
 * @param {string|object} agentIdOrMetadata Agent identifier string or metadata object
 * @returns {boolean} true if worker should be gracefully rotated
 */
function shouldRotateWorker(agentIdOrMetadata) {
  if (!agentIdOrMetadata) return false;
  const limits = getReuseLimits();

  if (typeof agentIdOrMetadata === 'object') {
    const { bigTurns, smallTurns } = extractTurnCounts(agentIdOrMetadata);
    return evaluateWeightedBudget(bigTurns, smallTurns, limits).shouldRotate;
  }

  loadReuseStore(true);
  const agentId = String(agentIdOrMetadata);
  const data = reuseStore.get(agentId);
  if (!data) return false;

  const { bigTurns, smallTurns } = extractTurnCounts(data);
  return evaluateWeightedBudget(bigTurns, smallTurns, limits).shouldRotate;
}

/**
 * Retrieves current reuse usage statistics for an agent
 * @param {string} agentId
 * @returns {{ agentId: string, turnCount: number, bigTurns: number, smallTurns: number, taskType: string, limit: number, budgetUsedPercent: number, shouldRotate: boolean }}
 */
function getWorkerUsage(agentId) {
  loadReuseStore(true);
  const limits = getReuseLimits();
  const data = reuseStore.get(agentId);
  const taskType = normalizeTaskType(data && data.taskType);
  const limit = taskType === 'BIG' ? limits.BIG_TASK : limits.SMALL_TASK;
  const { bigTurns, smallTurns } = extractTurnCounts(data);
  const rawTurnCount = data ? Number(data.turnCount) : 0;
  const turnCount = Number.isFinite(rawTurnCount) && rawTurnCount > 0
    ? Math.max(Math.floor(rawTurnCount), bigTurns + smallTurns)
    : bigTurns + smallTurns;
  const { shouldRotate, budgetUsedPercent } = evaluateWeightedBudget(bigTurns, smallTurns, limits);

  return {
    agentId,
    turnCount,
    bigTurns,
    smallTurns,
    taskType,
    limit,
    budgetUsedPercent,
    shouldRotate
  };
}

/**
 * Resets an agent's reuse usage statistics after graceful rotation
 * @param {string} agentId
 */
function resetWorkerUsage(agentId) {
  if (!agentId) return;
  withLockSync('governance_reuse_tracker', () => {
    loadReuseStore(true);
    reuseStore.delete(agentId);
    persistReuseStore();
  });
}

module.exports = {
  REUSE_LIMITS,
  getReuseLimits,
  GovernanceViolationError,
  verifyZeroKill,
  validateAgentAction,
  resolveSafeAction,
  recordSubagentUse,
  shouldRotateWorker,
  getWorkerUsage,
  resetWorkerUsage
};
