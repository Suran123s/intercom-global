// src/core/session-sync.js - Multi-Harness Session Ledger Synchronization
const fs = require('fs');
const path = require('path');
const { getMeshDir } = require('../config');
const {
  validateAgentName,
  resolveSafePath,
  withLockSync,
  atomicWriteFileSync,
  safeMkdirSync,
  safeLstat,
  safeReaddir,
  safeReadFile,
  safeReadFileSync,
  DIR_MODE,
  SecurityError
} = require('./mesh');

const DEFAULT_EXDELEGATE_DIR = process.env.EXDELEGATE_DIR || path.resolve(
  process.env.USERPROFILE || process.env.HOME || '',
  '.mcp-servers',
  'ex-delegate-mcp'
);

function parseTimestamp(value) {
  if (value === undefined || value === null || value === '') return NaN;
  if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) return NaN;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

function getExplicitUpdatedAt(session) {
  if (!session || typeof session !== 'object') return undefined;
  if (!Number.isNaN(parseTimestamp(session.updatedAt))) return session.updatedAt;
  if (!Number.isNaN(parseTimestamp(session.endTime))) return session.endTime;
  return undefined;
}

function getExplicitCreatedAt(session) {
  if (!session || typeof session !== 'object') return undefined;
  if (!Number.isNaN(parseTimestamp(session.createdAt))) return session.createdAt;
  if (!Number.isNaN(parseTimestamp(session.startTime))) return session.startTime;
  return undefined;
}

function shouldPreferCandidate(existing, candidate) {
  if (!existing) return true;
  const existingTime = parseTimestamp(getExplicitUpdatedAt(existing));
  const candidateTime = parseTimestamp(getExplicitUpdatedAt(candidate));
  const existingHasTime = !Number.isNaN(existingTime);
  const candidateHasTime = !Number.isNaN(candidateTime);

  if (candidateHasTime && !existingHasTime) return true;
  if (!candidateHasTime && existingHasTime) return false;
  if (candidateHasTime && existingHasTime) return candidateTime > existingTime;
  return false;
}

function buildExternalSessionPayload(safeId, session, isNew) {
  const nowIso = new Date().toISOString();
  const explicitCreatedAt = getExplicitCreatedAt(session);
  const explicitUpdatedAt = getExplicitUpdatedAt(session);

  if (isNew) {
    return {
      sessionId: safeId,
      name: session.name || session.session_name || null,
      source: 'ex-delegate',
      harness: session.harness || 'auto',
      model: session.model || null,
      agent: session.agent || 'general',
      status: session.status || 'active',
      pid: session.pid || null,
      workingDirectory: session.working_directory || session.workingDirectory || null,
      createdAt: explicitCreatedAt || nowIso,
      updatedAt: explicitUpdatedAt || nowIso,
      lastSyncedAt: nowIso,
      taskIds: session.taskIds || (session.taskId ? [session.taskId] : []),
      metadata: session.metadata || {}
    };
  }

  const payload = {
    sessionId: safeId,
    source: 'ex-delegate',
    lastSyncedAt: nowIso
  };

  const name = session.name !== undefined ? session.name : session.session_name;
  if (name !== undefined) payload.name = name;
  if (session.harness !== undefined) payload.harness = session.harness;
  if (session.model !== undefined) payload.model = session.model;
  if (session.agent !== undefined) payload.agent = session.agent;
  if (session.status !== undefined) payload.status = session.status;
  if (session.pid !== undefined) payload.pid = session.pid;

  const workingDirectory = session.working_directory !== undefined
    ? session.working_directory
    : session.workingDirectory;
  if (workingDirectory !== undefined) payload.workingDirectory = workingDirectory;

  if (explicitCreatedAt !== undefined) payload.createdAt = explicitCreatedAt;
  if (explicitUpdatedAt !== undefined) payload.updatedAt = explicitUpdatedAt;

  if (session.taskIds !== undefined) {
    payload.taskIds = session.taskIds;
  } else if (session.taskId !== undefined) {
    payload.taskIds = session.taskId ? [session.taskId] : [];
  }

  if (session.metadata !== undefined) payload.metadata = session.metadata;

  return payload;
}

class SessionLedgerSync {
  constructor(meshDir = getMeshDir()) {
    this.meshDir = meshDir || getMeshDir();
    this.sessionsDir = path.join(this.meshDir, 'sessions');
    if (!fs.existsSync(this.sessionsDir)) {
      try { safeMkdirSync(this.sessionsDir, { recursive: true, mode: DIR_MODE, baseDir: this.meshDir }); } catch (err) { if (err instanceof SecurityError) throw err; }
    }
  }

  recordSession(record) {
    if (!record || !record.sessionId) {
      throw new Error('sessionId is required for session ledger');
    }

    const safeId = validateAgentName(String(record.sessionId));
    const filePath = resolveSafePath(this.sessionsDir, `${safeId}.json`);
    if (!fs.existsSync(this.sessionsDir)) {
      safeMkdirSync(this.sessionsDir, { recursive: true, mode: DIR_MODE, baseDir: this.meshDir });
    }

    return withLockSync(`session_${safeId}`, () => {
      const incoming = {};
      for (const [key, value] of Object.entries(record)) {
        if (value !== undefined) {
          incoming[key] = value;
        }
      }
      incoming.sessionId = safeId;

      const hasExplicitUpdatedAt = Object.prototype.hasOwnProperty.call(incoming, 'updatedAt');
      const newTime = parseTimestamp(incoming.updatedAt);

      let existing = null;
      if (fs.existsSync(filePath)) {
        try {
          const parsed = JSON.parse(safeReadFileSync(filePath, 'utf8', { baseDir: this.meshDir }));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            existing = parsed;
          }
        } catch (err) {
          if (err instanceof SecurityError) throw err;
        }
      }

      if (existing) {
        const existingTime = parseTimestamp(existing.updatedAt ?? existing.createdAt);
        // Reject updates lacking a valid timestamp when an existing timestamped record exists
        // or when an explicitly provided updatedAt is invalid.
        if (Number.isNaN(newTime)) {
          if (!Number.isNaN(existingTime) || hasExplicitUpdatedAt) {
            return existing;
          }
        } else if (!Number.isNaN(existingTime) && existingTime > newTime) {
          // Conflict resolution: newest timestamp wins
          return existing;
        }

        const toSave = { ...existing, ...incoming };
        atomicWriteFileSync(filePath, JSON.stringify(toSave, null, 2), { baseDir: this.meshDir });
        return toSave;
      }

      // Creating a new record (or recovering from a corrupt file): ensure a valid updatedAt
      const toSave = {
        ...incoming,
        updatedAt: Number.isNaN(newTime) ? new Date().toISOString() : incoming.updatedAt
      };
      atomicWriteFileSync(filePath, JSON.stringify(toSave, null, 2), { baseDir: this.meshDir });
      return toSave;
    }, { meshDir: this.meshDir });
  }

  getSession(sessionId) {
    const safeId = validateAgentName(String(sessionId));
    const filePath = resolveSafePath(this.sessionsDir, `${safeId}.json`);
    if (!fs.existsSync(filePath)) return null;
    try {
      return JSON.parse(safeReadFileSync(filePath, 'utf8', { baseDir: this.meshDir }));
    } catch (err) {
      if (err instanceof SecurityError) throw err;
      return null;
    }
  }

  listSessions(filter = {}) {
    if (!fs.existsSync(this.sessionsDir)) return [];
    const files = fs.readdirSync(this.sessionsDir).filter((f) => f.endsWith('.json') && !f.startsWith('.tmp'));
    const sessions = [];

    for (const f of files) {
      try {
        const s = JSON.parse(safeReadFileSync(path.join(this.sessionsDir, f), 'utf8', { baseDir: this.meshDir }));
        if (filter.harness && s.harness !== filter.harness) continue;
        if (filter.status && s.status !== filter.status) continue;
        if (filter.agent && s.agent !== filter.agent) continue;
        sessions.push(s);
      } catch (err) {
        if (err instanceof SecurityError) throw err;
      }
    }

    // Sort newest updated first
    sessions.sort((a, b) => new Date(b.updatedAt || 0).getTime() - new Date(a.updatedAt || 0).getTime());
    return sessions;
  }
}

async function syncFromExdelegate(exdelegateDir = DEFAULT_EXDELEGATE_DIR, meshDir = getMeshDir()) {
  const ledger = new SessionLedgerSync(meshDir);
  const report = { synced: 0, updated: 0, skipped: 0, unchanged: 0, errors: [], activeSessions: [] };

  try {
    const rootStat = await safeLstat(exdelegateDir, { baseDir: exdelegateDir });
    if (!rootStat.isDirectory()) {
      return report;
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
    return report;
  }

  const sessionsDir = path.join(exdelegateDir, 'sessions');
  const indexFile = path.join(exdelegateDir, 'sessions-index.json');
  const discovered = new Map();

  try {
    const content = await safeReadFile(indexFile, 'utf8', { baseDir: exdelegateDir });
    const parsed = JSON.parse(content);
    const list = Array.isArray(parsed) ? parsed : Object.values(parsed);
    for (const s of list) {
      if (s && (s.sessionId || s.id)) {
        const id = String(s.sessionId || s.id);
        if (shouldPreferCandidate(discovered.get(id), s)) {
          discovered.set(id, s);
        }
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  try {
    const files = await safeReaddir(sessionsDir, { baseDir: exdelegateDir });
    const jsonFiles = files.filter((f) => f.endsWith('.json'));
    const BATCH_SIZE = 32;
    for (let i = 0; i < jsonFiles.length; i += BATCH_SIZE) {
      const batch = jsonFiles.slice(i, i + BATCH_SIZE);
      const parsedBatch = await Promise.all(
        batch.map(async (f) => {
          try {
            const raw = await safeReadFile(path.join(sessionsDir, f), 'utf8', { baseDir: exdelegateDir });
            const s = JSON.parse(raw);
            return { f, s };
          } catch (err) {
            if (err instanceof SecurityError) throw err;
            return null;
          }
        })
      );
      for (const item of parsedBatch) {
        if (!item || !item.s) continue;
        const rawId = item.s.sessionId || item.s.id || item.f.replace(/\.json$/, '');
        if (!rawId) continue;
        const id = String(rawId);
        if (shouldPreferCandidate(discovered.get(id), item.s)) {
          discovered.set(id, item.s);
        }
      }
    }
  } catch (err) {
    if (err instanceof SecurityError) throw err;
  }

  for (const [id, session] of discovered.entries()) {
    let safeId;
    try {
      safeId = validateAgentName(String(id));
    } catch (err) {
      report.skipped++;
      report.errors.push({
        sessionId: String(id),
        error: err && err.message ? err.message : String(err)
      });
      continue;
    }

    const targetPath = resolveSafePath(ledger.sessionsDir, `${safeId}.json`);
    let existingParsed = null;
    try {
      const existingRaw = await safeReadFile(targetPath, 'utf8', { baseDir: ledger.meshDir });
      try {
        const parsed = JSON.parse(existingRaw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          existingParsed = parsed;
        }
      } catch {
        existingParsed = null;
      }
    } catch (err) {
      if (err instanceof SecurityError) throw err;
    }

    const isNew = !existingParsed;
    const payload = buildExternalSessionPayload(safeId, session, isNew);
    const saved = ledger.recordSession(payload);

    if (isNew) {
      report.synced++;
    } else if (JSON.stringify(existingParsed) !== JSON.stringify(saved)) {
      report.updated++;
    } else {
      report.unchanged++;
    }

    report.activeSessions.push(saved);
  }

  return report;
}

function listSynchronizedSessions(meshDir = getMeshDir()) {
  const ledger = new SessionLedgerSync(meshDir);
  return ledger.listSessions();
}

module.exports = {
  SessionLedgerSync,
  syncFromExdelegate,
  listSynchronizedSessions,
  DEFAULT_EXDELEGATE_DIR
};
