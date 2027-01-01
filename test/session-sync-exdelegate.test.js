/**
 * test/session-sync-exdelegate.test.js
 *
 * Comprehensive coverage suite for src/core/session-sync.js:
 * - SessionLedgerSync.recordSession validation, timestamp precedence, corrupt file recovery, and directory recreation
 * - SessionLedgerSync.getSession (found, missing, corrupt JSON, invalid SecurityError)
 * - SessionLedgerSync.listSessions (missing dir, corrupt/.tmp skipping, filtering, newest-first sorting)
 * - syncFromExdelegate (missing dir, array & map sessions-index.json, batched sessions/*.json,
 *   corrupt files, field mapping, deduplication, initial sync vs update counts)
 * - listSynchronizedSessions
 */

const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  SessionLedgerSync,
  syncFromExdelegate,
  listSynchronizedSessions
} = require('../src/core/session-sync');
const { SecurityError } = require('../src/core/mesh');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

describe('SessionLedgerSync — recordSession, getSession, and listSessions edge cases', () => {
  test('recordSession validates sessionId, handles invalid timestamps, and recovers from corrupt files', (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-edges-');
    const ledger = new SessionLedgerSync(meshDir);

    // Missing record or sessionId
    assert.throws(() => ledger.recordSession(null), /sessionId is required/);
    assert.throws(() => ledger.recordSession({}), /sessionId is required/);
    assert.throws(() => ledger.recordSession({ sessionId: '../escape' }), SecurityError);

    // Recreate sessionsDir if removed externally
    fs.rmSync(ledger.sessionsDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(ledger.sessionsDir), false);

    // New session with invalid updatedAt falls back to a valid ISO timestamp
    const created = ledger.recordSession({
      sessionId: 'sess_invalid_ts',
      harness: 'opencode',
      status: 'active',
      updatedAt: 'not-a-valid-date'
    });
    assert.equal(created.sessionId, 'sess_invalid_ts');
    assert.equal(Number.isNaN(Date.parse(created.updatedAt)), false);

    // Existing session + invalid updatedAt returns existing unchanged
    const unchanged = ledger.recordSession({
      sessionId: 'sess_invalid_ts',
      status: 'closed',
      updatedAt: 'still-invalid'
    });
    assert.equal(unchanged.status, 'active');

    // Corrupt existing session file is safely overwritten by a valid update
    const sessionFile = path.join(ledger.sessionsDir, 'sess_corrupt.json');
    fs.writeFileSync(sessionFile, '{broken-json', 'utf8');
    const recovered = ledger.recordSession({
      sessionId: 'sess_corrupt',
      harness: 'claude',
      status: 'active'
    });
    assert.equal(recovered.sessionId, 'sess_corrupt');
    assert.equal(recovered.status, 'active');
    assert.equal(ledger.getSession('sess_corrupt').harness, 'claude');
  });

  test('getSession returns record, null for missing/corrupt files, and throws SecurityError on traversal', (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-get-');
    const ledger = new SessionLedgerSync(meshDir);

    assert.equal(ledger.getSession('nonexistent_session'), null);
    assert.throws(() => ledger.getSession('../bad_id'), SecurityError);

    ledger.recordSession({
      sessionId: 'sess_read_01',
      harness: 'jules',
      agent: 'worker',
      status: 'active'
    });
    const fetched = ledger.getSession('sess_read_01');
    assert.equal(fetched.sessionId, 'sess_read_01');
    assert.equal(fetched.harness, 'jules');

    // Corrupted JSON returns null without throwing
    fs.writeFileSync(path.join(ledger.sessionsDir, 'sess_broken.json'), '<<<invalid>>>', 'utf8');
    assert.equal(ledger.getSession('sess_broken'), null);
  });

  test('listSessions handles missing sessionsDir, ignores .tmp/corrupt files, filters, and sorts newest first', (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-list-');
    const ledger = new SessionLedgerSync(meshDir);

    fs.rmSync(ledger.sessionsDir, { recursive: true, force: true });
    assert.deepEqual(ledger.listSessions(), []);

    ledger.recordSession({
      sessionId: 'sess_old',
      harness: 'opencode',
      agent: 'alpha',
      status: 'idle',
      updatedAt: '2026-11-01T08:00:00Z'
    });
    ledger.recordSession({
      sessionId: 'sess_new',
      harness: 'claude',
      agent: 'beta',
      status: 'active',
      updatedAt: '2026-11-01T12:00:00Z'
    });

    // Write noise files that must be skipped cleanly
    fs.writeFileSync(path.join(ledger.sessionsDir, '.tmp_ignore.json'), '{"sessionId":"tmp"}', 'utf8');
    fs.writeFileSync(path.join(ledger.sessionsDir, 'corrupt.json'), 'not json', 'utf8');
    fs.writeFileSync(path.join(ledger.sessionsDir, 'notes.txt'), 'ignore me', 'utf8');

    const all = ledger.listSessions();
    assert.equal(all.length, 2);
    assert.equal(all[0].sessionId, 'sess_new', 'Newest updatedAt must sort first');
    assert.equal(all[1].sessionId, 'sess_old');

    assert.equal(ledger.listSessions({ harness: 'claude' }).length, 1);
    assert.equal(ledger.listSessions({ status: 'idle' }).length, 1);
    assert.equal(ledger.listSessions({ agent: 'alpha' }).length, 1);
    assert.equal(ledger.listSessions({ harness: 'opencode', status: 'active' }).length, 0);
  });
});

describe('syncFromExdelegate & listSynchronizedSessions', () => {
  test('returns empty report when exdelegateDir does not exist', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-missing-');
    const missingDir = path.join(root, 'does-not-exist');

    const report = await syncFromExdelegate(missingDir, meshDir);
    assert.deepEqual(report, { synced: 0, updated: 0, skipped: 0, unchanged: 0, errors: [], activeSessions: [] });
    assert.deepEqual(listSynchronizedSessions(meshDir), []);
  });

  test('syncs array sessions-index.json, batched sessions/*.json (>32), skips corrupt files, and tracks updates', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-array-');
    const exDir = path.join(root, 'exdelegate');
    const exSessionsDir = path.join(exDir, 'sessions');
    fs.mkdirSync(exSessionsDir, { recursive: true });

    // Array-formatted sessions-index.json
    const indexEntries = [
      {
        sessionId: 'idx_sess_01',
        session_name: 'Primary Build',
        harness: 'opencode',
        model: 'gpt-5',
        agent: 'builder',
        status: 'active',
        pid: 4242,
        working_directory: '/workspace/app',
        startTime: '2026-11-02T09:00:00Z',
        endTime: '2026-11-02T09:30:00Z',
        taskId: 'task-101',
        metadata: { env: 'ci' }
      },
      {
        id: 'idx_sess_02',
        name: 'Review Session',
        harness: 'claude',
        workingDirectory: '/workspace/review',
        createdAt: '2026-11-02T10:00:00Z',
        updatedAt: '2026-11-02T10:15:00Z',
        taskIds: ['task-201', 'task-202']
      },
      { invalid: true } // Ignored (no sessionId/id)
    ];
    fs.writeFileSync(path.join(exDir, 'sessions-index.json'), JSON.stringify(indexEntries, null, 2), 'utf8');

    // Duplicate of idx_sess_01 inside sessions/ must not overwrite index entry
    fs.writeFileSync(
      path.join(exSessionsDir, 'idx_sess_01.json'),
      JSON.stringify({ sessionId: 'idx_sess_01', name: 'Duplicate Ignored' }),
      'utf8'
    );

    // Corrupt JSON file inside sessions/ must be skipped cleanly
    fs.writeFileSync(path.join(exSessionsDir, 'broken_session.json'), '{bad json', 'utf8');

    // Non-JSON file ignored
    fs.writeFileSync(path.join(exSessionsDir, 'README.txt'), 'ignore', 'utf8');

    // Create 35 discrete session files to exercise BATCH_SIZE = 32 loop (including filename ID fallback)
    for (let i = 0; i < 35; i++) {
      const payload = i === 0
        ? { harness: 'jules', status: 'idle', updatedAt: '2026-11-02T11:00:00Z' } // exercises filename fallback ID
        : {
            id: `batch_sess_${String(i).padStart(2, '0')}`,
            status: 'active',
            updatedAt: `2026-11-02T11:${String(i).padStart(2, '0')}:00Z`
          };
      const fileName = i === 0 ? 'fallback_name_00.json' : `batch_sess_${String(i).padStart(2, '0')}.json`;
      fs.writeFileSync(path.join(exSessionsDir, fileName), JSON.stringify(payload), 'utf8');
    }

    // First sync: all 37 sessions are newly synced
    const firstReport = await syncFromExdelegate(exDir, meshDir);
    assert.equal(firstReport.synced, 37);
    assert.equal(firstReport.updated, 0);
    assert.equal(firstReport.activeSessions.length, 37);

    // Verify field normalization via listSynchronizedSessions
    const allSynced = listSynchronizedSessions(meshDir);
    assert.equal(allSynced.length, 37);

    const s1 = allSynced.find((s) => s.sessionId === 'idx_sess_01');
    assert.ok(s1);
    assert.equal(s1.source, 'ex-delegate');
    assert.equal(s1.name, 'Primary Build');
    assert.equal(s1.workingDirectory, '/workspace/app');
    assert.deepEqual(s1.taskIds, ['task-101']);
    assert.equal(s1.pid, 4242);

    const sFallback = allSynced.find((s) => s.sessionId === 'fallback_name_00');
    assert.ok(sFallback);
    assert.equal(sFallback.harness, 'jules');
    assert.equal(sFallback.agent, 'general');

    // Second sync: all 37 sessions already exist -> counted as updated
    const secondReport = await syncFromExdelegate(exDir, meshDir);
    assert.equal(secondReport.synced, 0);
    assert.equal(secondReport.updated, 37);
    assert.equal(secondReport.activeSessions.length, 37);
  });

  test('syncs object-map sessions-index.json when sessions/ directory is absent', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-map-');
    const exDir = path.join(root, 'exdelegate-map');
    fs.mkdirSync(exDir, { recursive: true });

    const mapIndex = {
      map_sess_a: {
        id: 'map_sess_a',
        status: 'active',
        updatedAt: '2026-11-03T10:00:00Z'
      },
      map_sess_b: {
        sessionId: 'map_sess_b',
        harness: 'cursor',
        status: 'idle',
        updatedAt: '2026-11-03T12:00:00Z'
      }
    };
    fs.writeFileSync(path.join(exDir, 'sessions-index.json'), JSON.stringify(mapIndex), 'utf8');

    const report = await syncFromExdelegate(exDir, meshDir);
    assert.equal(report.synced, 2);
    assert.equal(report.updated, 0);

    const sessions = listSynchronizedSessions(meshDir);
    assert.equal(sessions.length, 2);
    assert.equal(sessions[0].sessionId, 'map_sess_b');
    assert.equal(sessions[1].sessionId, 'map_sess_a');
    assert.equal(sessions[1].harness, 'auto');
  });

  test('rejects symlinked exdelegateDir, sessions-index.json, sessions/ directory, and sessions/*.json files with SecurityError and imports zero records', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-symlink-');
    const outsideDir = path.join(root, 'outside-exdelegate');
    const outsideSessionsDir = path.join(outsideDir, 'sessions');
    fs.mkdirSync(outsideSessionsDir, { recursive: true });

    const outsideIndex = path.join(outsideDir, 'leaked-index.json');
    fs.writeFileSync(
      outsideIndex,
      JSON.stringify([{ sessionId: 'leaked_from_index', harness: 'evil', status: 'active' }]),
      'utf8'
    );
    const outsideSessionFile = path.join(outsideSessionsDir, 'leaked_session.json');
    fs.writeFileSync(
      outsideSessionFile,
      JSON.stringify({ sessionId: 'leaked_from_file', harness: 'evil', status: 'active' }),
      'utf8'
    );

    // 1. Symlinked exdelegateDir itself
    const symlinkedExDir = path.join(root, 'exdelegate-link');
    fs.symlinkSync(outsideDir, symlinkedExDir, 'dir');
    await assert.rejects(
      () => syncFromExdelegate(symlinkedExDir, meshDir),
      (err) => err instanceof SecurityError
    );
    assert.deepEqual(listSynchronizedSessions(meshDir), []);

    // 2. Symlinked sessions-index.json
    const exDirIndexLink = path.join(root, 'exdelegate-index-link');
    fs.mkdirSync(exDirIndexLink, { recursive: true });
    fs.symlinkSync(outsideIndex, path.join(exDirIndexLink, 'sessions-index.json'), 'file');
    await assert.rejects(
      () => syncFromExdelegate(exDirIndexLink, meshDir),
      (err) => err instanceof SecurityError
    );
    assert.deepEqual(listSynchronizedSessions(meshDir), []);

    // 3. Symlinked sessions/ directory (even alongside a valid sessions-index.json)
    const exDirSessionsLink = path.join(root, 'exdelegate-sessions-dir-link');
    fs.mkdirSync(exDirSessionsLink, { recursive: true });
    fs.writeFileSync(
      path.join(exDirSessionsLink, 'sessions-index.json'),
      JSON.stringify([{ sessionId: 'legit_index_entry', status: 'active' }]),
      'utf8'
    );
    fs.symlinkSync(outsideSessionsDir, path.join(exDirSessionsLink, 'sessions'), 'dir');
    await assert.rejects(
      () => syncFromExdelegate(exDirSessionsLink, meshDir),
      (err) => err instanceof SecurityError
    );
    assert.deepEqual(listSynchronizedSessions(meshDir), []);

    // 4. Symlinked sessions/*.json file (even alongside valid session files)
    const exDirFileLink = path.join(root, 'exdelegate-session-file-link');
    const exDirFileLinkSessions = path.join(exDirFileLink, 'sessions');
    fs.mkdirSync(exDirFileLinkSessions, { recursive: true });
    fs.writeFileSync(
      path.join(exDirFileLinkSessions, 'legit_sess.json'),
      JSON.stringify({ sessionId: 'legit_sess', status: 'active' }),
      'utf8'
    );
    fs.symlinkSync(outsideSessionFile, path.join(exDirFileLinkSessions, 'leaked_session.json'), 'file');
    await assert.rejects(
      () => syncFromExdelegate(exDirFileLink, meshDir),
      (err) => err instanceof SecurityError
    );
    assert.deepEqual(listSynchronizedSessions(meshDir), []);
  });

  test('preserves existing completed session state when syncing a minimal untimestamped external record', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-no-clobber-');
    const ledger = new SessionLedgerSync(meshDir);
    const existing = ledger.recordSession({
      sessionId: 'sess_completed_01',
      harness: 'claude',
      model: 'claude-opus-4',
      agent: 'architect',
      status: 'completed',
      taskIds: ['task-1', 'task-2'],
      metadata: { pr: 42, summary: 'done' },
      createdAt: '2026-11-02T10:00:00Z',
      updatedAt: '2026-11-02T12:00:00Z'
    });

    const exDir = path.join(root, 'exdelegate-minimal');
    fs.mkdirSync(path.join(exDir, 'sessions'), { recursive: true });
    fs.writeFileSync(
      path.join(exDir, 'sessions', 'sess_completed_01.json'),
      JSON.stringify({ sessionId: 'sess_completed_01' }),
      'utf8'
    );

    const report = await syncFromExdelegate(exDir, meshDir);
    assert.equal(report.synced, 0);
    assert.equal(report.updated, 0);
    assert.equal(report.unchanged, 1);
    assert.equal(report.skipped, 0);
    assert.deepEqual(report.errors, []);

    const persisted = ledger.getSession('sess_completed_01');
    assert.equal(persisted.status, 'completed');
    assert.equal(persisted.model, 'claude-opus-4');
    assert.deepEqual(persisted.taskIds, ['task-1', 'task-2']);
    assert.deepEqual(persisted.metadata, { pr: 42, summary: 'done' });
    assert.equal(persisted.updatedAt, existing.updatedAt);

    // A newer partial external update merges non-destructively without replacing omitted fields with defaults
    fs.writeFileSync(
      path.join(exDir, 'sessions', 'sess_completed_01.json'),
      JSON.stringify({
        sessionId: 'sess_completed_01',
        status: 'archived',
        updatedAt: '2026-11-02T13:00:00Z'
      }),
      'utf8'
    );

    const updateReport = await syncFromExdelegate(exDir, meshDir);
    assert.equal(updateReport.synced, 0);
    assert.equal(updateReport.updated, 1);
    assert.equal(updateReport.unchanged, 0);

    const merged = ledger.getSession('sess_completed_01');
    assert.equal(merged.status, 'archived');
    assert.equal(merged.updatedAt, '2026-11-02T13:00:00Z');
    assert.equal(merged.model, 'claude-opus-4');
    assert.deepEqual(merged.taskIds, ['task-1', 'task-2']);
    assert.deepEqual(merged.metadata, { pr: 42, summary: 'done' });
  });

  test('prefers fresher or timestamped source across sessions-index.json and sessions/<id>.json', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-fresher-');
    const exDir = path.join(root, 'exdelegate-fresher');
    const exSessionsDir = path.join(exDir, 'sessions');
    fs.mkdirSync(exSessionsDir, { recursive: true });

    fs.writeFileSync(
      path.join(exDir, 'sessions-index.json'),
      JSON.stringify([
        {
          sessionId: 'sess_fresher_file',
          status: 'active',
          model: 'old-model',
          updatedAt: '2026-11-02T10:00:00Z'
        },
        {
          sessionId: 'sess_timestamped_file',
          status: 'active',
          name: 'Untimestamped Index Entry'
        },
        {
          sessionId: 'sess_timestamped_index',
          status: 'completed',
          name: 'Timestamped Index Entry',
          updatedAt: '2026-11-02T10:30:00Z'
        }
      ]),
      'utf8'
    );

    fs.writeFileSync(
      path.join(exSessionsDir, 'sess_fresher_file.json'),
      JSON.stringify({
        sessionId: 'sess_fresher_file',
        status: 'completed',
        model: 'new-model',
        updatedAt: '2026-11-02T11:00:00Z'
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(exSessionsDir, 'sess_timestamped_file.json'),
      JSON.stringify({
        sessionId: 'sess_timestamped_file',
        status: 'completed',
        name: 'Timestamped File Entry',
        updatedAt: '2026-11-02T10:45:00Z'
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(exSessionsDir, 'sess_timestamped_index.json'),
      JSON.stringify({
        sessionId: 'sess_timestamped_index',
        status: 'active',
        name: 'Untimestamped File Entry'
      }),
      'utf8'
    );

    const report = await syncFromExdelegate(exDir, meshDir);
    assert.equal(report.synced, 3);
    assert.equal(report.skipped, 0);

    const ledger = new SessionLedgerSync(meshDir);
    const fresherFile = ledger.getSession('sess_fresher_file');
    assert.equal(fresherFile.status, 'completed');
    assert.equal(fresherFile.model, 'new-model');
    assert.equal(fresherFile.updatedAt, '2026-11-02T11:00:00Z');

    const timestampedFile = ledger.getSession('sess_timestamped_file');
    assert.equal(timestampedFile.status, 'completed');
    assert.equal(timestampedFile.name, 'Timestamped File Entry');

    const timestampedIndex = ledger.getSession('sess_timestamped_index');
    assert.equal(timestampedIndex.status, 'completed');
    assert.equal(timestampedIndex.name, 'Timestamped Index Entry');
  });

  test('isolates invalid session IDs in batch write loop and persists valid sessions', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-sync-batch-iso-');
    const exDir = path.join(root, 'exdelegate-batch');
    fs.mkdirSync(exDir, { recursive: true });

    fs.writeFileSync(
      path.join(exDir, 'sessions-index.json'),
      JSON.stringify([
        { sessionId: 'valid_before', status: 'active', updatedAt: '2026-11-02T10:00:00Z' },
        { sessionId: '../bad-id', status: 'active', updatedAt: '2026-11-02T10:01:00Z' },
        { sessionId: 'CON', status: 'active', updatedAt: '2026-11-02T10:02:00Z' },
        { sessionId: 'valid_after', status: 'completed', updatedAt: '2026-11-02T10:03:00Z' }
      ]),
      'utf8'
    );

    const report = await syncFromExdelegate(exDir, meshDir);
    assert.equal(report.synced, 2);
    assert.equal(report.updated, 0);
    assert.equal(report.skipped, 2);
    assert.equal(report.errors.length, 2);
    assert.deepEqual(
      report.errors.map((e) => e.sessionId),
      ['../bad-id', 'CON']
    );
    assert.equal(report.activeSessions.length, 2);

    const sessions = listSynchronizedSessions(meshDir);
    assert.equal(sessions.length, 2);
    assert.deepEqual(
      sessions.map((s) => s.sessionId).sort(),
      ['valid_after', 'valid_before']
    );
  });
});
