// src/core/jules-delegator.js - Google Jules Delegation Routing, Limits & Governance
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const julesBridge = require('../bridges/jules-bridge');
const { getMeshDir } = require('../config');
const { withLock, withLockSync } = require('./mesh');
const { safeAtomicWriteFileSync, safeReadFileSync, safeMkdirSync } = require('./safe-fs');
const { readSafeJsonConfigSync } = require('./policy');

class FileBoundaryExceededError extends Error {
  constructor(message, fileCount, files) {
    super(message);
    this.name = 'FileBoundaryExceededError';
    this.fileCount = fileCount;
    this.files = files;
  }
}

class PartialDispatchError extends Error {
  constructor(message, details = {}) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = 'PartialDispatchError';
    this.sessions = Array.isArray(details.sessions) ? details.sessions : [];
    this.dispatchedFiles = Array.isArray(details.dispatchedFiles)
      ? details.dispatchedFiles
      : this.sessions.flatMap((s) => (Array.isArray(s.files) ? s.files : []));
    this.remainingFiles = Array.isArray(details.remainingFiles) ? details.remainingFiles : [];
    this.failedChunkFiles = Array.isArray(details.failedChunkFiles) ? details.failedChunkFiles : [];
    this.failedChunkIndex = Number.isInteger(details.failedChunkIndex) ? details.failedChunkIndex : 0;
    this.ledger = details.ledger || null;
    if (details.cause !== undefined) {
      this.cause = details.cause;
    }
  }
}

const JULES_LIMITS = {
  MAX_FILES: 3,
  MAX_CONCURRENT_SESSIONS: 15,
  MAX_DAILY_SESSIONS: 100,
  HEAVY_LOC_THRESHOLD: 100,
  EXTENSIVE_TEST_THRESHOLD: 50
};

const DEFAULT_SESSION_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const DEFAULT_RESERVATION_TTL_MS = 60 * 1000; // 60 seconds for in-flight dispatch reservations

const ACTIVE_REMOTE_STATUSES = new Set(['EXECUTING', 'PLANNING', 'QUEUED', 'TESTING']);
const TERMINAL_REMOTE_STATUSES = new Set(['COMPLETED', 'DONE', 'FAILED', 'ERROR', 'CANCELLED', 'CANCELED']);

function parseStrictInt(val) {
  if (typeof val === 'number') {
    if (!Number.isInteger(val)) return null;
    return val === 0 ? 0 : val;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (trimmed === '') return null;
    const n = Number(trimmed);
    if (!Number.isInteger(n)) return null;
    return n === 0 ? 0 : n;
  }
  return null;
}

function parsePositiveInt(val, fallback) {
  const n = parseStrictInt(val);
  return n !== null && n > 0 ? n : fallback;
}

function parseNonNegativeInt(val, fallback) {
  const n = parseStrictInt(val);
  return n !== null && n >= 0 ? n : fallback;
}

function getJulesLimits() {
  let fileConfig = {};
  const baseDir = path.dirname(getMeshDir());
  const cfgPath = path.join(baseDir, 'jules.config.json');
  const loaded = readSafeJsonConfigSync(cfgPath, { baseDir });
  if (!loaded.ok) {
    if (loaded.code !== 'ENOENT') {
      const label = loaded.code === 'JSON_PARSE_ERROR' ? 'malformed' : 'unsafe';
      console.warn(`[JulesDelegator] Ignoring ${label} jules.config.json: ${loaded.reason}`);
    }
  } else if (loaded.data && typeof loaded.data === 'object' && !Array.isArray(loaded.data)) {
    fileConfig = loaded.data;
  }

  return {
    MAX_FILES: parsePositiveInt(
      process.env.JULES_MAX_FILES,
      parsePositiveInt(fileConfig.MAX_FILES, JULES_LIMITS.MAX_FILES)
    ),
    MAX_CONCURRENT_SESSIONS: parseNonNegativeInt(
      process.env.JULES_MAX_CONCURRENT_SESSIONS,
      parseNonNegativeInt(fileConfig.MAX_CONCURRENT_SESSIONS, JULES_LIMITS.MAX_CONCURRENT_SESSIONS)
    ),
    MAX_DAILY_SESSIONS: parseNonNegativeInt(
      process.env.JULES_MAX_DAILY_SESSIONS,
      parseNonNegativeInt(fileConfig.MAX_DAILY_SESSIONS, JULES_LIMITS.MAX_DAILY_SESSIONS)
    ),
    HEAVY_LOC_THRESHOLD: parseNonNegativeInt(
      process.env.JULES_HEAVY_LOC_THRESHOLD,
      parseNonNegativeInt(fileConfig.HEAVY_LOC_THRESHOLD, JULES_LIMITS.HEAVY_LOC_THRESHOLD)
    ),
    EXTENSIVE_TEST_THRESHOLD: parseNonNegativeInt(
      process.env.JULES_EXTENSIVE_TEST_THRESHOLD,
      parseNonNegativeInt(fileConfig.EXTENSIVE_TEST_THRESHOLD, JULES_LIMITS.EXTENSIVE_TEST_THRESHOLD)
    )
  };
}

function getSessionTtlMs() {
  return parseNonNegativeInt(process.env.JULES_SESSION_TTL_MS, DEFAULT_SESSION_TTL_MS);
}

function getReservationTtlMs() {
  return parseNonNegativeInt(process.env.JULES_RESERVATION_TTL_MS, DEFAULT_RESERVATION_TTL_MS);
}

function getLedgerPath() {
  const explicitFile = process.env.JULES_LEDGER_FILE && process.env.JULES_LEDGER_FILE.trim();
  if (explicitFile) {
    const resolved = path.isAbsolute(explicitFile) ? explicitFile : path.resolve(process.cwd(), explicitFile);
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) {
      try { safeMkdirSync(dir, { recursive: true }); } catch {}
    }
    return resolved;
  }

  const meshEnv = process.env.INTERCOM_MESH_DIR && process.env.INTERCOM_MESH_DIR.trim();
  const dir = meshEnv ? getMeshDir() : path.join(os.homedir(), '.intercom-global');
  if (!fs.existsSync(dir)) {
    try { safeMkdirSync(dir, { recursive: true }); } catch {}
  }
  return path.join(dir, 'jules-ledger.json');
}

function getLedgerLockMeshDir() {
  const meshEnv = process.env.INTERCOM_MESH_DIR && process.env.INTERCOM_MESH_DIR.trim();
  return meshEnv ? getMeshDir() : path.dirname(getLedgerPath());
}

function pruneStaleSessions(ledger, ttlMs = getSessionTtlMs(), reservationTtlMs = getReservationTtlMs()) {
  if (!ledger || !Array.isArray(ledger.activeSessions)) return false;
  if (ttlMs <= 0) return false;
  const now = Date.now();
  const before = ledger.activeSessions.length;
  ledger.activeSessions = ledger.activeSessions.filter((s) => {
    if (!s || typeof s !== 'object') return false;
    if (!s.startedAt) return false;
    const startedMs = new Date(s.startedAt).getTime();
    if (!Number.isFinite(startedMs)) return false;

    if (s.pending === true || s.status === 'PENDING') {
      if (s.expiresAt !== undefined && s.expiresAt !== null) {
        const expiresMs = new Date(s.expiresAt).getTime();
        if (!Number.isFinite(expiresMs) || now > expiresMs) return false;
      }
      const effectivePendingTtl = reservationTtlMs > 0 ? Math.min(ttlMs, reservationTtlMs) : ttlMs;
      return (now - startedMs) <= effectivePendingTtl;
    }

    return (now - startedMs) <= ttlMs;
  });
  return ledger.activeSessions.length !== before;
}

function readLedgerUnlocked() {
  const filePath = getLedgerPath();
  const today = new Date().toISOString().slice(0, 10);
  const defaultLedger = {
    dailyDate: today,
    dailyCount: 0,
    activeSessions: []
  };

  if (!fs.existsSync(filePath)) {
    return defaultLedger;
  }

  try {
    const raw = safeReadFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return defaultLedger;

    // Reset daily count if date has rolled over
    if (parsed.dailyDate !== today) {
      parsed.dailyDate = today;
      parsed.dailyCount = 0;
    }
    if (!Array.isArray(parsed.activeSessions)) {
      parsed.activeSessions = [];
    }
    return parsed;
  } catch {
    return defaultLedger;
  }
}

function writeLedgerUnlocked(ledger) {
  const filePath = getLedgerPath();
  safeAtomicWriteFileSync(filePath, JSON.stringify(ledger, null, 2));
}

function readLedger() {
  const ledger = readLedgerUnlocked();
  pruneStaleSessions(ledger);
  return ledger;
}

function writeLedger(ledger) {
  return withLockSync('jules_ledger', () => {
    writeLedgerUnlocked(ledger);
  }, { meshDir: getLedgerLockMeshDir() });
}

/**
 * Classifies a coding task to determine optimal routing
 * Routes single-file heavy edits (>100 LOC modifications, complex AST rewrites, or extensive test suites) to Jules
 * @param {object} taskSpec
 * @param {object} [options] { autoPartition?: boolean }
 * @returns {{ route: 'JULES'|'LOCAL_WORKER'|'IN_SITU_ANTIGRAVITY', reason: string, isHeavy: boolean, fileCount: number, needsPartitioning: boolean }}
 */
function classifyTask(taskSpec = {}, options = {}) {
  const limits = getJulesLimits();
  const autoPartition = Boolean(options && options.autoPartition === true);
  const targetFiles = Array.isArray(taskSpec.targetFiles)
    ? taskSpec.targetFiles.filter(Boolean)
    : (taskSpec.file ? [taskSpec.file] : []);
  const fileCount = targetFiles.length;
  const loc = taskSpec.locModifications || taskSpec.loc || 0;
  const testCount = taskSpec.testCount || 0;
  const desc = ((taskSpec.description || '') + ' ' + (taskSpec.prompt || '')).toLowerCase();

  const isAstRewrite = taskSpec.isAstRewrite === true ||
    desc.includes('ast rewrite') ||
    desc.includes('ast refactor') ||
    desc.includes('parser overhaul') ||
    desc.includes('syntax tree');

  const isExtensiveTests = testCount >= limits.EXTENSIVE_TEST_THRESHOLD ||
    desc.includes('extensive test suite') ||
    desc.includes('broad test generation') ||
    desc.includes('50+ tests');

  const isHeavyLoc = loc >= limits.HEAVY_LOC_THRESHOLD ||
    desc.includes('>100 loc') ||
    desc.includes('heavy edit') ||
    desc.includes('heavy-lift') ||
    desc.includes('major overhaul');

  const isHeavy = isHeavyLoc || isAstRewrite || isExtensiveTests;
  const needsPartitioning = fileCount > limits.MAX_FILES;

  if (needsPartitioning) {
    if (autoPartition && isHeavy) {
      return {
        route: 'JULES',
        reason: `Multi-file heavy edit (${fileCount} files > ${limits.MAX_FILES}) with autoPartition enabled. Partitioning into bounded 1-${limits.MAX_FILES} file Jules dispatches.`,
        isHeavy: true,
        fileCount,
        needsPartitioning: true
      };
    }
    return {
      route: 'LOCAL_WORKER',
      reason: `Task touches ${fileCount} files, exceeding Jules 1-${limits.MAX_FILES} files boundary. Must be partitioned into single-file dispatches coordinated by local teamwork agents.`,
      isHeavy,
      fileCount,
      needsPartitioning: true
    };
  }

  if (isHeavy && fileCount >= 1 && fileCount <= limits.MAX_FILES) {
    return {
      route: 'JULES',
      reason: `Single-file or bounded (${fileCount} files) heavy edit detected (${isHeavyLoc ? loc + ' LOC' : (isAstRewrite ? 'AST rewrite' : 'extensive test suite')}). Optimal for Google Jules cloud VM offloading.`,
      isHeavy: true,
      fileCount,
      needsPartitioning: false
    };
  }

  if (loc > 0 && loc < 25 && fileCount === 1) {
    return {
      route: 'IN_SITU_ANTIGRAVITY',
      reason: `Contained edit (${loc} LOC, 1 file). Direct in-situ execution is fastest.`,
      isHeavy: false,
      fileCount,
      needsPartitioning: false
    };
  }

  return {
    route: 'LOCAL_WORKER',
    reason: `Standard task scope (${fileCount} files, ${loc} LOC). Best handled by local teamwork subagent cell.`,
    isHeavy: false,
    fileCount,
    needsPartitioning: false
  };
}

/**
 * Partitions an array of target files into chunks of 1 to 3 files
 * @param {string[]} files
 * @param {number} maxPerChunk
 * @returns {string[][]}
 */
function partitionFiles(files, maxPerChunk = getJulesLimits().MAX_FILES) {
  if (!Number.isInteger(maxPerChunk) || maxPerChunk <= 0) {
    throw new RangeError(`maxPerChunk must be a positive integer (received: ${maxPerChunk})`);
  }
  if (!Array.isArray(files)) return [];
  const chunks = [];
  for (let i = 0; i < files.length; i += maxPerChunk) {
    chunks.push(files.slice(i, i + maxPerChunk));
  }
  return chunks;
}

/**
 * Validates target files against strict 1-3 files boundary
 * @param {string[]} files
 * @param {boolean} autoPartition (default: false)
 * @returns {string[][]} Array of partitioned file arrays
 * @throws {FileBoundaryExceededError} if >3 files and autoPartition is false
 */
function validateFileBoundary(files, autoPartition = false) {
  const limits = getJulesLimits();
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error('targetFiles must be a non-empty array of file paths');
  }

  if (files.length > limits.MAX_FILES) {
    if (!autoPartition) {
      throw new FileBoundaryExceededError(
        `File Boundary Exceeded: Google Jules dispatches must strictly target 1 to ${limits.MAX_FILES} files (received: ${files.length}). Multi-file spans must be broken into single-file dispatches coordinated by teamwork agents.`,
        files.length,
        files
      );
    }
    return partitionFiles(files, limits.MAX_FILES);
  }

  return [files];
}

/**
 * Generates unambiguous 5-Pillar Markdown prompt with fixing values
 * Adheres strictly to .agents/rules/jules-delegation.md Lines 36-54
 * @param {object} spec
 * @returns {string} Formatted Markdown prompt
 */
function generatePillars(spec = {}) {
  const targetFiles = Array.isArray(spec.targetFiles) ? spec.targetFiles : (spec.file ? [spec.file] : []);
  const targetLines = spec.targetLines || 'Entire specified module';
  const symptomContext = spec.symptomContext || spec.reproductionContext || spec.errorLog || 'None specified';
  const acceptanceCriteria = Array.isArray(spec.acceptanceCriteria)
    ? spec.acceptanceCriteria.map((c, i) => `${i + 1}. ${c}`).join('\n')
    : (spec.acceptanceCriteria || '1. Clean compilation and passing tests');
  const testCommand = spec.testCommand || 'npm test';
  const lintCommand = spec.lintCommand || 'npm run lint';
  const boundaries = Array.isArray(spec.boundaries)
    ? spec.boundaries.map((b) => `- ${b}`).join('\n')
    : (spec.boundaries || '- Only modify target files; do not refactor outside scope');

  return `# GOOGLE JULES TASK SPECIFICATION (5-PILLAR FIXING VALUES)

## Pillar 1: Exact Target Files & Scope
- **Target Files**:
${targetFiles.map(f => `  - \`${f}\``).join('\n')}
- **Target Lines / Code Span**: ${targetLines}
- **Task Summary**: ${spec.summary || spec.title || 'Execute targeted heavy edit overhaul'}

## Pillar 2: Observed Symptom & Reproduction Context
\`\`\`text
${symptomContext}
\`\`\`

## Pillar 3: Concrete Acceptance Criteria
${acceptanceCriteria}

## Pillar 4: Mandatory Verification & Test Commands
- **Primary Test Command**: \`${testCommand}\`
- **Lint Verification**: \`${lintCommand}\`
- **Exit Criteria**: All tests pass cleanly with exit code 0; zero regressions.

## Pillar 5: Strict Guardrails & Non-Goals
${boundaries}
- **Integrity Directive**: Real implementation only. No hardcoded outputs, facade methods, or bypassed validations.
`;
}

/**
 * Validates that a Jules prompt or spec contains all 5 required fixing-value pillars
 * @param {object|string} promptOrSpec
 * @returns {boolean}
 * @throws {Error} if any pillar is missing or invalid
 */
function validateJulesPrompt(promptOrSpec) {
  const limits = getJulesLimits();
  if (!promptOrSpec) {
    throw new Error('Prompt specification is required');
  }

  if (typeof promptOrSpec === 'string') {
    const p = promptOrSpec;
    const requiredHeadings = [
      'Pillar 1:',
      'Pillar 2:',
      'Pillar 3:',
      'Pillar 4:',
      'Pillar 5:'
    ];
    for (const h of requiredHeadings) {
      if (!p.includes(h)) {
        throw new Error(`Invalid Jules prompt: Missing mandatory 5-pillar heading "${h}"`);
      }
    }
    return true;
  }

  const spec = promptOrSpec;
  const targetFiles = Array.isArray(spec.targetFiles) ? spec.targetFiles.filter(Boolean) : (spec.file ? [spec.file] : []);

  if (targetFiles.length < 1 || targetFiles.length > limits.MAX_FILES) {
    throw new FileBoundaryExceededError(
      `File Boundary Exceeded: Jules dispatches must target 1 to ${limits.MAX_FILES} files. Received: ${targetFiles.length}`,
      targetFiles.length,
      targetFiles
    );
  }

  const requiredFields = [
    { key: 'targetFiles', name: 'Pillar 1 (Target Files)' },
    { key: 'symptomContext', alt: ['reproductionContext', 'errorLog'], name: 'Pillar 2 (Symptom/Reproduction Context)' },
    { key: 'acceptanceCriteria', name: 'Pillar 3 (Acceptance Criteria)' },
    { key: 'testCommand', name: 'Pillar 4 (Test Commands)' },
    { key: 'boundaries', alt: ['nonGoals', 'guardrails'], name: 'Pillar 5 (Guardrails/Non-Goals)' }
  ];

  for (const field of requiredFields) {
    const val = spec[field.key] || (field.alt && field.alt.map(k => spec[k]).find(Boolean));
    if (!val || (Array.isArray(val) && val.length === 0)) {
      throw new Error(`Missing mandatory 5-pillar fixing value: ${field.name}`);
    }
  }

  return true;
}

function evaluateQuotaAgainstLedger(ledger, limits) {
  const activeCount = ledger.activeSessions.length;
  const dailyCount = ledger.dailyCount;

  if (activeCount >= limits.MAX_CONCURRENT_SESSIONS) {
    return {
      available: false,
      activeSessions: activeCount,
      dailySessions: dailyCount,
      quotaExceeded: true,
      reason: `Jules concurrency cap reached: ${activeCount}/${limits.MAX_CONCURRENT_SESSIONS} active sessions.`
    };
  }

  if (dailyCount >= limits.MAX_DAILY_SESSIONS) {
    return {
      available: false,
      activeSessions: activeCount,
      dailySessions: dailyCount,
      quotaExceeded: true,
      reason: `Jules daily session cap reached: ${dailyCount}/${limits.MAX_DAILY_SESSIONS} daily sessions.`
    };
  }

  return {
    available: true,
    activeSessions: activeCount,
    dailySessions: dailyCount,
    quotaExceeded: false
  };
}

/**
 * Checks Jules concurrency and daily quota limits under CAS lock
 * @param {object} options { dryRun?: boolean, syncRemote?: boolean }
 * @returns {Promise<{ available: boolean, activeSessions: number, dailySessions: number, quotaExceeded: boolean, reason?: string }>}
 */
async function checkQuota(options = {}) {
  const limits = getJulesLimits();
  let remoteSyncData = null;
  const syncStartedAtMs = Date.now();

  // Optionally query live sessions outside lock to avoid holding lock over subprocess call
  if (options.syncRemote && !options.dryRun) {
    try {
      const live = await julesBridge.listSessions();
      const active = [];
      const terminalIds = new Set();
      const unknownIds = new Set();

      for (const s of Array.isArray(live) ? live : []) {
        if (!s || !s.id) continue;
        const normalizedStatus = String(s.status || '').toUpperCase();
        if (ACTIVE_REMOTE_STATUSES.has(normalizedStatus)) {
          const tsMs = s.timestamp ? new Date(s.timestamp).getTime() : NaN;
          active.push({
            id: s.id,
            status: normalizedStatus,
            startedAt: Number.isFinite(tsMs) ? new Date(tsMs).toISOString() : new Date(syncStartedAtMs).toISOString(),
            repo: s.repo
          });
        } else if (TERMINAL_REMOTE_STATUSES.has(normalizedStatus)) {
          terminalIds.add(s.id);
        } else {
          unknownIds.add(s.id);
        }
      }

      remoteSyncData = { active, terminalIds, unknownIds };
    } catch {}
  }

  return withLock('jules_ledger', async () => {
    const ledger = readLedgerUnlocked();
    const pruned = pruneStaleSessions(ledger);

    if (remoteSyncData !== null) {
      const existingById = new Map();
      for (const local of ledger.activeSessions) {
        if (local && local.id) {
          existingById.set(local.id, local);
        }
      }

      const merged = new Map();

      // 1. Add remote active sessions (including TESTING), preserving local metadata where present
      for (const remote of remoteSyncData.active) {
        const local = existingById.get(remote.id);
        const localStartedMs = local && local.startedAt ? new Date(local.startedAt).getTime() : NaN;
        merged.set(remote.id, {
          ...(local || {}),
          id: remote.id,
          status: remote.status,
          startedAt: Number.isFinite(localStartedMs) ? local.startedAt : remote.startedAt,
          ...(remote.repo && !(local && local.repo) ? { repo: remote.repo } : {})
        });
      }

      // 2. Preserve in-flight pending reservations, concurrent dispatches started after remote query began,
      //    and tracked sessions whose remote status is unrecognized/UNKNOWN (fail-closed until terminal or TTL-pruned)
      for (const local of ledger.activeSessions) {
        if (!local || !local.id) continue;
        if (merged.has(local.id)) continue;
        if (remoteSyncData.terminalIds.has(local.id)) continue;

        const isPending = local.pending === true || local.status === 'PENDING';
        const startedMs = new Date(local.startedAt).getTime();
        const startedAfterSync = Number.isFinite(startedMs) && startedMs >= syncStartedAtMs;
        const isUnknownRemote = remoteSyncData.unknownIds.has(local.id);

        if (isPending || startedAfterSync || isUnknownRemote) {
          merged.set(local.id, local);
        }
      }

      ledger.activeSessions = Array.from(merged.values());
      writeLedgerUnlocked(ledger);
    } else if (pruned && !options.dryRun) {
      writeLedgerUnlocked(ledger);
    }

    return evaluateQuotaAgainstLedger(ledger, limits);
  }, { meshDir: getLedgerLockMeshDir() });
}

/**
 * Idempotently releases an active or pending Jules session slot from the ledger.
 * Does not decrement dailyCount because daily caps measure total UTC-day dispatches.
 * @param {string} sessionId
 * @returns {Promise<{ released: boolean, sessionId: string, removedCount: number, activeSessions: number, dailySessions: number, available: boolean, quotaExceeded: boolean, reason?: string }>}
 */
async function releaseSession(sessionId) {
  if (!sessionId || typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('Session ID is required to release a Jules session');
  }
  const cleanId = sessionId.trim();
  const limits = getJulesLimits();

  return withLock('jules_ledger', async () => {
    const ledger = readLedgerUnlocked();
    const pruned = pruneStaleSessions(ledger);
    const before = ledger.activeSessions.length;

    ledger.activeSessions = ledger.activeSessions.filter(
      (s) => s && s.id !== cleanId && s.reservationId !== cleanId
    );
    const removedCount = before - ledger.activeSessions.length;

    if (removedCount > 0 || pruned) {
      writeLedgerUnlocked(ledger);
    }

    const quota = evaluateQuotaAgainstLedger(ledger, limits);
    return {
      released: removedCount > 0,
      sessionId: cleanId,
      removedCount,
      activeSessions: quota.activeSessions,
      dailySessions: quota.dailySessions,
      available: quota.available,
      quotaExceeded: quota.quotaExceeded,
      ...(quota.reason ? { reason: quota.reason } : {})
    };
  }, { meshDir: getLedgerLockMeshDir() });
}

/**
 * Reconciles a session's status; automatically releases the slot on terminal statuses
 * (COMPLETED, DONE, FAILED, ERROR, CANCELLED, CANCELED).
 * @param {string} sessionId
 * @param {string} status
 * @returns {Promise<object>}
 */
async function syncSessionStatus(sessionId, status) {
  if (!sessionId || typeof sessionId !== 'string' || !sessionId.trim()) {
    throw new Error('Session ID is required to synchronize session status');
  }
  const cleanId = sessionId.trim();
  const normalizedStatus = String(status || '').trim().toUpperCase();

  if (TERMINAL_REMOTE_STATUSES.has(normalizedStatus)) {
    const releaseRes = await releaseSession(cleanId);
    return { ...releaseRes, status: normalizedStatus };
  }

  const limits = getJulesLimits();
  return withLock('jules_ledger', async () => {
    const ledger = readLedgerUnlocked();
    const pruned = pruneStaleSessions(ledger);
    let updated = false;

    for (const s of ledger.activeSessions) {
      if (s && (s.id === cleanId || s.reservationId === cleanId)) {
        if (normalizedStatus && s.status !== normalizedStatus) {
          s.status = normalizedStatus;
          updated = true;
        }
      }
    }

    if (updated || pruned) {
      writeLedgerUnlocked(ledger);
    }

    const quota = evaluateQuotaAgainstLedger(ledger, limits);
    return {
      released: false,
      updated,
      sessionId: cleanId,
      status: normalizedStatus,
      activeSessions: quota.activeSessions,
      dailySessions: quota.dailySessions,
      available: quota.available,
      quotaExceeded: quota.quotaExceeded,
      ...(quota.reason ? { reason: quota.reason } : {})
    };
  }, { meshDir: getLedgerLockMeshDir() });
}

/**
 * Acquires the ledger lock, prunes stale active sessions and expired pending reservations,
 * persists any changes, and returns updated quota stats.
 * @param {object} [options] { ttlMs?: number, reservationTtlMs?: number }
 * @returns {Promise<{ prunedCount: number, activeSessions: number, dailySessions: number, available: boolean, quotaExceeded: boolean, reason?: string }>}
 */
async function pruneLedger(options = {}) {
  const limits = getJulesLimits();
  const ttlMs = options.ttlMs !== undefined ? options.ttlMs : getSessionTtlMs();
  const reservationTtlMs = options.reservationTtlMs !== undefined ? options.reservationTtlMs : getReservationTtlMs();

  return withLock('jules_ledger', async () => {
    const ledger = readLedgerUnlocked();
    const before = ledger.activeSessions.length;
    const pruned = pruneStaleSessions(ledger, ttlMs, reservationTtlMs);
    const prunedCount = before - ledger.activeSessions.length;

    if (pruned) {
      writeLedgerUnlocked(ledger);
    }

    const quota = evaluateQuotaAgainstLedger(ledger, limits);
    return {
      prunedCount,
      activeSessions: quota.activeSessions,
      dailySessions: quota.dailySessions,
      available: quota.available,
      quotaExceeded: quota.quotaExceeded,
      ...(quota.reason ? { reason: quota.reason } : {})
    };
  }, { meshDir: getLedgerLockMeshDir() });
}

/**
 * Handles automatic fallback routing when Jules is throttled or unavailable
 * Invariant: sets disallowJulesReDelegation: true to prevent recursive fallback
 * @param {object} taskSpec
 * @param {string} failureReason
 * @param {object} options
 * @returns {{ fallbackActivated: true, type: 'IN_SITU'|'TEAMWORK_WORKER', reason: string, disallowJulesReDelegation: true, taskSpec: object }}
 */
function handleFallback(taskSpec = {}, failureReason, options = {}) {
  const targetFiles = Array.isArray(taskSpec.targetFiles)
    ? taskSpec.targetFiles.filter(Boolean)
    : (taskSpec.file ? [taskSpec.file] : []);
  const loc = taskSpec.locModifications || 0;

  // Fallback A: Contained, small changes executed in-situ by Antigravity
  // Fallback B: Large, multi-file or broad changes delegated to teamwork subagents
  const isSmall = targetFiles.length <= 1 && loc < 50;
  const fallbackType = isSmall ? 'IN_SITU' : 'TEAMWORK_WORKER';

  return {
    fallbackActivated: true,
    type: fallbackType,
    reason: failureReason || 'Jules offloading unavailable or quota throttled',
    disallowJulesReDelegation: true,
    taskSpec: {
      ...taskSpec,
      disallowJulesReDelegation: true
    }
  };
}

/**
 * Full orchestration entry point: validates boundary, checks quota, generates 5 pillars, and dispatches
 * @param {object} taskSpec
 * @param {object} options { dryRun?: boolean, autoPartition?: boolean }
 * @returns {Promise<object>}
 */
async function dispatchTask(taskSpec = {}, options = {}) {
  const spec = taskSpec || {};
  // If fallback flag already set, prevent recursive loop
  if (spec.disallowJulesReDelegation === true) {
    return handleFallback(spec, 'Task marked with disallowJulesReDelegation: true');
  }

  // 1. Classify Task
  const classification = classifyTask(spec, { autoPartition: options.autoPartition === true });
  if (classification.route !== 'JULES' && !options.forceJules) {
    return handleFallback(spec, `Task classification decided: ${classification.route} (${classification.reason})`);
  }

  // 2. Validate File Boundary (1-3 files)
  const targetFiles = Array.isArray(spec.targetFiles)
    ? spec.targetFiles.filter(Boolean)
    : (spec.file ? [spec.file] : []);
  const fileChunks = validateFileBoundary(targetFiles, options.autoPartition === true);

  // 3. Pre-Flight Quota Check (under CAS lock)
  const quota = await checkQuota(options);
  if (!quota.available) {
    return handleFallback(spec, quota.reason);
  }

  // 4. Verify Jules Environment
  const env = await julesBridge.checkJulesEnvironment(options);
  if (!env.installed || !env.authenticated) {
    return handleFallback(
      spec,
      `Jules environment check failed (installed: ${env.installed}, authenticated: ${env.authenticated})`
    );
  }

  // 5-8. Dispatch one bounded session per partitioned file chunk
  const limits = getJulesLimits();
  const reservationTtlMs = getReservationTtlMs();
  const dispatchedSessions = [];
  let lastLedgerSummary = {
    activeSessions: quota.activeSessions,
    dailyCount: quota.dailySessions
  };

  for (let chunkIndex = 0; chunkIndex < fileChunks.length; chunkIndex++) {
    const chunkFiles = fileChunks[chunkIndex];

    // 5. Generate & Validate 5-Pillar Prompt for this chunk
    const prompt = generatePillars({ ...spec, targetFiles: chunkFiles });
    validateJulesPrompt(prompt);

    // 6. Phase 1: Reserve slot under CAS lock before spawning remote session
    const reservation = await withLock('jules_ledger', async () => {
      const ledger = readLedgerUnlocked();
      const pruned = pruneStaleSessions(ledger);
      const currentQuota = evaluateQuotaAgainstLedger(ledger, limits);
      if (!currentQuota.available) {
        if (pruned && !options.dryRun) {
          writeLedgerUnlocked(ledger);
        }
        return { reserved: false, reason: currentQuota.reason };
      }

      const nowMs = Date.now();
      const reservationId = `pending_${process.pid}_${nowMs}_${crypto.randomUUID().slice(0, 8)}`;
      ledger.dailyCount += 1;
      ledger.activeSessions.push({
        id: reservationId,
        reservationId,
        startedAt: new Date(nowMs).toISOString(),
        expiresAt: new Date(nowMs + reservationTtlMs).toISOString(),
        status: 'PENDING',
        pending: true,
        files: chunkFiles,
        repo: spec.repo || 'current'
      });
      writeLedgerUnlocked(ledger);
      return {
        reserved: true,
        reservationId,
        dailyDate: ledger.dailyDate
      };
    }, { meshDir: getLedgerLockMeshDir() });

    if (!reservation.reserved) {
      if (dispatchedSessions.length === 0) {
        return handleFallback(spec, reservation.reason);
      }
      const remainingFiles = fileChunks.slice(chunkIndex).flat();
      const fallback = handleFallback(
        { ...spec, targetFiles: remainingFiles },
        reservation.reason
      );
      return {
        ...fallback,
        partialDispatch: true,
        partitioned: true,
        sessions: dispatchedSessions,
        dispatchedFiles: dispatchedSessions.flatMap((s) => s.files),
        remainingFiles,
        ledger: lastLedgerSummary
      };
    }

    // 7. Dispatch via Jules Bridge outside lock (subprocess may take up to 30s)
    let sessionResult;
    try {
      sessionResult = await julesBridge.newSession(prompt, {
        repo: spec.repo,
        parallel: spec.parallel,
        dryRun: options.dryRun
      });
      if (!sessionResult || !sessionResult.sessionId) {
        throw new Error('Jules bridge did not return a valid sessionId');
      }
    } catch (err) {
      // Phase 2a: Roll back ONLY this chunk's pending reservation and dailyCount increment on error/timeout
      const rolledBackLedger = await withLock('jules_ledger', async () => {
        const ledger = readLedgerUnlocked();
        const before = ledger.activeSessions.length;
        ledger.activeSessions = ledger.activeSessions.filter(
          (s) => s && s.id !== reservation.reservationId && s.reservationId !== reservation.reservationId
        );
        const removed = before - ledger.activeSessions.length;
        if (removed > 0 && ledger.dailyDate === reservation.dailyDate && ledger.dailyCount > 0) {
          ledger.dailyCount -= 1;
        }
        writeLedgerUnlocked(ledger);
        return {
          activeSessions: ledger.activeSessions.length,
          dailyCount: ledger.dailyCount
        };
      }, { meshDir: getLedgerLockMeshDir() });

      if (dispatchedSessions.length > 0) {
        const remainingFiles = fileChunks.slice(chunkIndex).flat();
        const dispatchedFiles = dispatchedSessions.flatMap((s) => s.files);
        const errMessage = err && err.message ? err.message : String(err);
        throw new PartialDispatchError(
          `Partial Jules dispatch failure on chunk ${chunkIndex + 1}/${fileChunks.length} (${dispatchedSessions.length} session(s) already committed): ${errMessage}`,
          {
            sessions: dispatchedSessions,
            dispatchedFiles,
            remainingFiles,
            failedChunkFiles: chunkFiles,
            failedChunkIndex: chunkIndex,
            ledger: rolledBackLedger,
            cause: err
          }
        );
      }

      throw err;
    }

    // 8. Phase 2b: Commit reservation with returned sessionId (or release if terminal)
    const normalizedResultStatus = String(sessionResult.status || 'QUEUED').toUpperCase();
    const isTerminalResult = TERMINAL_REMOTE_STATUSES.has(normalizedResultStatus);

    lastLedgerSummary = await withLock('jules_ledger', async () => {
      const ledger = readLedgerUnlocked();
      pruneStaleSessions(ledger);

      const pendingIdx = ledger.activeSessions.findIndex(
        (s) => s && (s.id === reservation.reservationId || s.reservationId === reservation.reservationId)
      );

      if (isTerminalResult) {
        if (pendingIdx !== -1) {
          ledger.activeSessions.splice(pendingIdx, 1);
        }
      } else {
        const committedEntry = {
          id: sessionResult.sessionId,
          startedAt: new Date().toISOString(),
          status: normalizedResultStatus,
          files: chunkFiles,
          repo: sessionResult.repo
        };

        if (pendingIdx !== -1) {
          ledger.activeSessions[pendingIdx] = committedEntry;
        } else if (!ledger.activeSessions.some((s) => s && s.id === sessionResult.sessionId)) {
          ledger.activeSessions.push(committedEntry);
        }
      }

      writeLedgerUnlocked(ledger);
      return {
        activeSessions: ledger.activeSessions.length,
        dailyCount: ledger.dailyCount
      };
    }, { meshDir: getLedgerLockMeshDir() });

    dispatchedSessions.push({
      sessionId: sessionResult.sessionId,
      status: normalizedResultStatus,
      prompt,
      pillars: 5,
      files: chunkFiles
    });
  }

  if (dispatchedSessions.length === 1) {
    const single = dispatchedSessions[0];
    return {
      status: 'DISPATCHED',
      sessionId: single.sessionId,
      route: 'JULES',
      prompt: single.prompt,
      pillars: 5,
      files: single.files,
      ledger: {
        activeSessions: lastLedgerSummary.activeSessions,
        dailyCount: lastLedgerSummary.dailyCount
      }
    };
  }

  return {
    status: 'DISPATCHED',
    sessionId: dispatchedSessions[0].sessionId,
    route: 'JULES',
    partitioned: true,
    sessions: dispatchedSessions,
    prompt: dispatchedSessions[0].prompt,
    pillars: 5,
    files: targetFiles,
    ledger: {
      activeSessions: lastLedgerSummary.activeSessions,
      dailyCount: lastLedgerSummary.dailyCount
    }
  };
}

module.exports = {
  JULES_LIMITS,
  DEFAULT_SESSION_TTL_MS,
  DEFAULT_RESERVATION_TTL_MS,
  ACTIVE_REMOTE_STATUSES,
  TERMINAL_REMOTE_STATUSES,
  getJulesLimits,
  getLedgerPath,
  FileBoundaryExceededError,
  PartialDispatchError,
  classifyTask,
  partitionFiles,
  validateFileBoundary,
  generatePillars,
  validateJulesPrompt,
  pruneStaleSessions,
  pruneLedger,
  checkQuota,
  releaseSession,
  syncSessionStatus,
  handleFallback,
  dispatchTask,
  readLedger,
  writeLedger
};
