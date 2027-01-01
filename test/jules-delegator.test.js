// test/jules-delegator.test.js - Google Jules Delegation Routing, Limits & Fallback Test Suite
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const os = require('os');
const fs = require('fs');

const {
  classifyTask,
  partitionFiles,
  validateFileBoundary,
  generatePillars,
  validateJulesPrompt,
  checkQuota,
  releaseSession,
  syncSessionStatus,
  pruneStaleSessions,
  pruneLedger,
  handleFallback,
  dispatchTask,
  readLedger,
  writeLedger,
  getJulesLimits,
  getLedgerPath,
  FileBoundaryExceededError,
  PartialDispatchError,
  JULES_LIMITS
} = require('../src/core/jules-delegator');
const pkgExports = require('../src/index');
const { run: runCli } = require('../src/cli');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');
const julesBridge = require('../src/bridges/jules-bridge');

// --- Group 1: Single-File Heavy Edit Classifier ---
test('jules-delegator: classifies tasks accurately based on LOC, AST, and scope', () => {
  // Heavy LOC (>100 LOC) on bounded files
  const c1 = classifyTask({
    targetFiles: ['src/core/mesh.js'],
    locModifications: 150
  });
  assert.strictEqual(c1.route, 'JULES');
  assert.strictEqual(c1.isHeavy, true);
  assert.strictEqual(c1.needsPartitioning, false);

  // AST rewrite task
  const c2 = classifyTask({
    targetFiles: ['src/compiler/parser.js'],
    isAstRewrite: true
  });
  assert.strictEqual(c2.route, 'JULES');
  assert.strictEqual(c2.isHeavy, true);

  // Extensive test suite generation (50+ tests)
  const c3 = classifyTask({
    targetFiles: ['test/mesh-stress.test.js'],
    testCount: 65
  });
  assert.strictEqual(c3.route, 'JULES');
  assert.strictEqual(c3.isHeavy, true);

  // Small contained edit (<25 LOC, 1 file)
  const c4 = classifyTask({
    targetFiles: ['src/config.js'],
    locModifications: 10
  });
  assert.strictEqual(c4.route, 'IN_SITU_ANTIGRAVITY');
  assert.strictEqual(c4.isHeavy, false);

  // Standard task (40 LOC, 2 files)
  const c5 = classifyTask({
    targetFiles: ['src/utils.js', 'src/logger.js'],
    locModifications: 40
  });
  assert.strictEqual(c5.route, 'LOCAL_WORKER');
  assert.strictEqual(c5.isHeavy, false);

  // Multi-file task exceeding 3 files
  const c6 = classifyTask({
    targetFiles: ['file1.js', 'file2.js', 'file3.js', 'file4.js', 'file5.js'],
    locModifications: 200
  });
  assert.strictEqual(c6.route, 'LOCAL_WORKER');
  assert.strictEqual(c6.needsPartitioning, true);
  assert.ok(c6.reason.includes('exceeding Jules 1-3 files boundary'));
});

// --- Group 2: Strict 1-3 Files Boundary Enforcement & Partitioning ---
test('jules-delegator: enforces 1-3 files boundary and partitions multi-file manifests', () => {
  // 1-3 files pass directly
  const valid1 = validateFileBoundary(['file1.js']);
  assert.deepStrictEqual(valid1, [['file1.js']]);

  const valid3 = validateFileBoundary(['file1.js', 'file2.js', 'file3.js']);
  assert.deepStrictEqual(valid3, [['file1.js', 'file2.js', 'file3.js']]);

  // >3 files without autoPartition throws FileBoundaryExceededError
  const fiveFiles = ['f1.js', 'f2.js', 'f3.js', 'f4.js', 'f5.js'];
  assert.throws(
    () => validateFileBoundary(fiveFiles, false),
    (err) => {
      assert.ok(err instanceof FileBoundaryExceededError);
      assert.strictEqual(err.name, 'FileBoundaryExceededError');
      assert.strictEqual(err.fileCount, 5);
      assert.deepStrictEqual(err.files, fiveFiles);
      return true;
    }
  );

  // >3 files with autoPartition partitions into chunks of 3
  const partitioned = validateFileBoundary(fiveFiles, true);
  assert.strictEqual(partitioned.length, 2);
  assert.deepStrictEqual(partitioned[0], ['f1.js', 'f2.js', 'f3.js']);
  assert.deepStrictEqual(partitioned[1], ['f4.js', 'f5.js']);

  // partitionFiles standalone
  const chunks = partitionFiles(['a', 'b', 'c', 'd', 'e', 'f', 'g'], 3);
  assert.strictEqual(chunks.length, 3);
  assert.deepStrictEqual(chunks[0], ['a', 'b', 'c']);
  assert.deepStrictEqual(chunks[1], ['d', 'e', 'f']);
  assert.deepStrictEqual(chunks[2], ['g']);
});

// --- Group 3: 5-Pillar High-Precision Prompt Generator & Validator ---
test('jules-delegator: generates and validates unambiguous 5-pillar Markdown prompt', () => {
  const spec = {
    targetFiles: ['src/core/mesh.js'],
    targetLines: 'Lines 200-350',
    summary: 'Refactor CAS locking retry loops to eliminate NTFS race condition',
    symptomContext: 'Windows EBUSY thrown when two parallel workers acquire lock concurrently',
    acceptanceCriteria: [
      'Dual-sided exponential backoff retry loop with randomized jitter',
      'Mutual exclusion verified across 10 concurrent processes',
      'Zero unhandled LockTimeoutErrors'
    ],
    testCommand: 'node --test test/mesh.test.js',
    lintCommand: 'npm run lint',
    boundaries: [
      'Do not modify message serialization schema in message.js',
      'Do not change public API signature of acquireLock / releaseLock'
    ]
  };

  // Generate pillars
  const prompt = generatePillars(spec);
  assert.ok(prompt.includes('## Pillar 1: Exact Target Files & Scope'));
  assert.ok(prompt.includes('## Pillar 2: Observed Symptom & Reproduction Context'));
  assert.ok(prompt.includes('## Pillar 3: Concrete Acceptance Criteria'));
  assert.ok(prompt.includes('## Pillar 4: Mandatory Verification & Test Commands'));
  assert.ok(prompt.includes('## Pillar 5: Strict Guardrails & Non-Goals'));
  assert.ok(prompt.includes('src/core/mesh.js'));
  assert.ok(prompt.includes('Windows EBUSY thrown'));
  assert.ok(prompt.includes('node --test test/mesh.test.js'));

  // Validate prompt
  assert.strictEqual(validateJulesPrompt(prompt), true);
  assert.strictEqual(validateJulesPrompt(spec), true);

  // Incomplete prompt should throw
  assert.throws(() => validateJulesPrompt({
    targetFiles: ['file.js'],
    symptomContext: 'Error'
    // missing criteria, testCommand, boundaries
  }), /Missing mandatory 5-pillar fixing value/);

  // Missing targetFiles should throw
  assert.throws(() => validateJulesPrompt({
    targetFiles: [],
    symptomContext: 'Error',
    acceptanceCriteria: ['pass'],
    testCommand: 'test',
    boundaries: ['guard']
  }), /File Boundary Exceeded/);
});

// --- Group 4: Quota & Concurrency Gating ---
test('jules-delegator: detects and enforces concurrency (15) and daily (100) session caps', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-quota-');
  const ledgerPath = getLedgerPath();
  const backup = fs.existsSync(ledgerPath) ? fs.readFileSync(ledgerPath, 'utf8') : null;

  try {
    // 1. Available quota under normal conditions
    const nowIso = new Date().toISOString();
    const ledgerHealthy = {
      dailyDate: new Date().toISOString().slice(0, 10),
      dailyCount: 5,
      activeSessions: [
        { id: 's_1', startedAt: nowIso },
        { id: 's_2', startedAt: nowIso }
      ]
    };
    writeLedger(ledgerHealthy);

    const q1 = await checkQuota();
    assert.strictEqual(q1.available, true);
    assert.strictEqual(q1.quotaExceeded, false);
    assert.strictEqual(q1.activeSessions, 2);
    assert.strictEqual(q1.dailySessions, 5);

    // 2. Active Concurrency Limit Reached (15)
    const active15 = [];
    for (let i = 0; i < 15; i++) active15.push({ id: `s_${i}`, startedAt: nowIso });
    writeLedger({
      dailyDate: new Date().toISOString().slice(0, 10),
      dailyCount: 15,
      activeSessions: active15
    });

    const q2 = await checkQuota();
    assert.strictEqual(q2.available, false);
    assert.strictEqual(q2.quotaExceeded, true);
    assert.ok(q2.reason.includes('concurrency cap reached'));

    // 3. Daily Limit Reached (100)
    writeLedger({
      dailyDate: new Date().toISOString().slice(0, 10),
      dailyCount: 100,
      activeSessions: []
    });

    const q3 = await checkQuota();
    assert.strictEqual(q3.available, false);
    assert.strictEqual(q3.quotaExceeded, true);
    assert.ok(q3.reason.includes('daily session cap reached'));
  } finally {
    if (backup) {
      fs.writeFileSync(ledgerPath, backup, 'utf8');
    } else {
      try { fs.unlinkSync(ledgerPath); } catch {}
    }
  }
});

// --- Group 5: Automatic Fallback Routing ---
test('jules-delegator: triggers automatic fallback with disallowJulesReDelegation protection', () => {
  const task = {
    targetFiles: ['src/core/mesh.js', 'src/core/daemon.js'],
    locModifications: 200,
    summary: 'Refactor network transport'
  };

  const fallback = handleFallback(task, 'Concurrency quota reached (15/15 active sessions)');
  assert.strictEqual(fallback.fallbackActivated, true);
  assert.strictEqual(fallback.type, 'TEAMWORK_WORKER');
  assert.strictEqual(fallback.disallowJulesReDelegation, true);
  assert.strictEqual(fallback.taskSpec.disallowJulesReDelegation, true);
  assert.ok(fallback.reason.includes('Concurrency quota reached'));

  // Small task fallback routes to IN_SITU
  const smallTask = {
    targetFiles: ['src/config.js'],
    locModifications: 15
  };
  const fallbackSmall = handleFallback(smallTask, 'Jules CLI unauthenticated');
  assert.strictEqual(fallbackSmall.type, 'IN_SITU');
  assert.strictEqual(fallbackSmall.disallowJulesReDelegation, true);
});

// --- Group 6: Full Dispatch Orchestration (Dry-Run) ---
test('jules-delegator: end-to-end task dispatch in dry-run mode', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-dispatch-');
  const ledgerPath = getLedgerPath();
  try { fs.unlinkSync(ledgerPath); } catch {}

  const taskSpec = {
    targetFiles: ['src/core/mesh.js'],
    summary: 'Overhaul discrete atomic write-rename protocol',
    symptomContext: 'Contending writers under heavy load',
    acceptanceCriteria: ['Pass all 10 writer concurrency tests'],
    testCommand: 'node --test test/mesh.test.js',
    boundaries: ['Zero data drop guarantee'],
    locModifications: 120
  };

  const dispatchRes = await dispatchTask(taskSpec, { dryRun: true });
  assert.strictEqual(dispatchRes.status, 'DISPATCHED');
  assert.strictEqual(dispatchRes.route, 'JULES');
  assert.ok(dispatchRes.sessionId.startsWith('s_mock_'));
  assert.strictEqual(dispatchRes.pillars, 5);
  assert.deepStrictEqual(dispatchRes.files, ['src/core/mesh.js']);

  try { fs.unlinkSync(ledgerPath); } catch {}
});

// --- Group 7: Explicit & Pull-Time Session Release + Idempotency + Exports ---
test('jules-delegator: releases sessions on pull and via releaseSession without decrementing dailyCount', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-release-');
  const prevMaxConcurrent = process.env.JULES_MAX_CONCURRENT_SESSIONS;
  process.env.JULES_MAX_CONCURRENT_SESSIONS = '3';
  t.after(() => {
    if (prevMaxConcurrent === undefined) delete process.env.JULES_MAX_CONCURRENT_SESSIONS;
    else process.env.JULES_MAX_CONCURRENT_SESSIONS = prevMaxConcurrent;
  });

  // Verify src/index.js re-exports lifecycle functions
  assert.strictEqual(typeof pkgExports.releaseSession, 'function');
  assert.strictEqual(typeof pkgExports.pruneStaleSessions, 'function');
  assert.strictEqual(typeof pkgExports.pruneLedger, 'function');
  assert.strictEqual(typeof pkgExports.syncSessionStatus, 'function');

  const baseSpec = {
    targetFiles: ['src/core/mesh.js'],
    summary: 'Heavy concurrency refactor',
    symptomContext: 'Quota exhaustion on completed tasks',
    acceptanceCriteria: ['Slots released immediately on pull'],
    testCommand: 'node --test test/jules-delegator.test.js',
    boundaries: ['Only modify target file'],
    locModifications: 150
  };

  // Dispatch 3 sessions under concurrency cap of 3
  const dispatchedIds = [];
  for (let i = 0; i < 3; i++) {
    const res = await dispatchTask(baseSpec, { dryRun: true });
    assert.strictEqual(res.status, 'DISPATCHED');
    dispatchedIds.push(res.sessionId);
  }

  // 4th dispatch should fall back while all 3 are active
  const blocked = await dispatchTask(baseSpec, { dryRun: true });
  assert.strictEqual(blocked.fallbackActivated, true);
  assert.ok(blocked.reason.includes('concurrency cap reached'));

  // Pull all 3 via CLI `intercom jules pull <id> --dry-run`
  const origLog = console.log;
  console.log = () => {};
  try {
    for (const id of dispatchedIds) {
      await runCli(['jules', 'pull', id, '--dry-run']);
    }
  } finally {
    console.log = origLog;
  }

  const afterPullQuota = await checkQuota();
  assert.strictEqual(afterPullQuota.activeSessions, 0);
  assert.strictEqual(afterPullQuota.dailySessions, 3); // dailyCount must NOT be decremented
  assert.strictEqual(afterPullQuota.available, true);

  // 4th dispatch now succeeds without fallback
  const fourth = await dispatchTask(baseSpec, { dryRun: true });
  assert.strictEqual(fourth.status, 'DISPATCHED');
  assert.strictEqual(fourth.ledger.activeSessions, 1);
  assert.strictEqual(fourth.ledger.dailyCount, 4);

  // Idempotent releaseSession: first call releases, second call is a safe no-op
  const rel1 = await releaseSession(fourth.sessionId);
  assert.strictEqual(rel1.released, true);
  assert.strictEqual(rel1.removedCount, 1);
  assert.strictEqual(rel1.activeSessions, 0);
  assert.strictEqual(rel1.dailySessions, 4);

  const rel2 = await releaseSession(fourth.sessionId);
  assert.strictEqual(rel2.released, false);
  assert.strictEqual(rel2.removedCount, 0);
  assert.strictEqual(rel2.activeSessions, 0);
  assert.strictEqual(rel2.dailySessions, 4);
});

// --- Group 8: Two-Phase Slot Reservation Under Concurrency ---
test('jules-delegator: 3 concurrent dispatches with 1 slot left spawn exactly 1 remote session and 0 orphans', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-race-');
  const prevMaxConcurrent = process.env.JULES_MAX_CONCURRENT_SESSIONS;
  process.env.JULES_MAX_CONCURRENT_SESSIONS = '3';

  const origCheckEnv = julesBridge.checkJulesEnvironment;
  const origNewSession = julesBridge.newSession;

  let newSessionCalls = 0;
  julesBridge.checkJulesEnvironment = async () => ({
    installed: true,
    authenticated: true,
    inGitRepo: true,
    version: '1.0.0-test'
  });
  julesBridge.newSession = async (prompt, opts) => {
    newSessionCalls += 1;
    // Simulate slow remote CLI creation to widen the race window
    await new Promise((r) => setTimeout(r, 80));
    return {
      sessionId: `s_race_${newSessionCalls}`,
      status: 'QUEUED',
      prompt,
      repo: opts.repo || 'current'
    };
  };

  t.after(() => {
    julesBridge.checkJulesEnvironment = origCheckEnv;
    julesBridge.newSession = origNewSession;
    if (prevMaxConcurrent === undefined) delete process.env.JULES_MAX_CONCURRENT_SESSIONS;
    else process.env.JULES_MAX_CONCURRENT_SESSIONS = prevMaxConcurrent;
  });

  // Pre-fill 2 of 3 slots so exactly 1 slot remains
  const nowIso = new Date().toISOString();
  writeLedger({
    dailyDate: nowIso.slice(0, 10),
    dailyCount: 2,
    activeSessions: [
      { id: 's_existing_1', startedAt: nowIso },
      { id: 's_existing_2', startedAt: nowIso }
    ]
  });

  const taskSpec = {
    targetFiles: ['src/core/mesh.js'],
    summary: 'Concurrent slot contention test',
    symptomContext: 'Race for final concurrency slot',
    acceptanceCriteria: ['Only one remote session spawned'],
    testCommand: 'npm test',
    boundaries: ['Do not leak sessions'],
    locModifications: 120
  };

  const results = await Promise.all([
    dispatchTask(taskSpec),
    dispatchTask(taskSpec),
    dispatchTask(taskSpec)
  ]);

  const dispatched = results.filter((r) => r.status === 'DISPATCHED');
  const fallbacks = results.filter((r) => r.fallbackActivated === true);

  assert.strictEqual(newSessionCalls, 1, 'julesBridge.newSession must be called exactly once');
  assert.strictEqual(dispatched.length, 1, 'Exactly one caller must receive DISPATCHED');
  assert.strictEqual(fallbacks.length, 2, 'Two callers must receive fallback');

  const ledger = readLedger();
  assert.strictEqual(ledger.activeSessions.length, 3);
  assert.strictEqual(ledger.dailyCount, 3);
  assert.ok(ledger.activeSessions.some((s) => s.id === 's_race_1'));
  assert.ok(!ledger.activeSessions.some((s) => s.pending === true));
});

// --- Group 9: Two-Phase Rollback on Error / Timeout ---
test('jules-delegator: rolls back pending reservation and dailyCount on newSession error or timeout', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-rollback-');
  const prevMaxConcurrent = process.env.JULES_MAX_CONCURRENT_SESSIONS;
  process.env.JULES_MAX_CONCURRENT_SESSIONS = '2';

  const origCheckEnv = julesBridge.checkJulesEnvironment;
  const origNewSession = julesBridge.newSession;

  julesBridge.checkJulesEnvironment = async () => ({
    installed: true,
    authenticated: true,
    inGitRepo: true,
    version: '1.0.0-test'
  });
  julesBridge.newSession = async () => {
    throw new Error('jules new timed out after 30000ms');
  };

  t.after(() => {
    julesBridge.checkJulesEnvironment = origCheckEnv;
    julesBridge.newSession = origNewSession;
    if (prevMaxConcurrent === undefined) delete process.env.JULES_MAX_CONCURRENT_SESSIONS;
    else process.env.JULES_MAX_CONCURRENT_SESSIONS = prevMaxConcurrent;
  });

  const nowIso = new Date().toISOString();
  writeLedger({
    dailyDate: nowIso.slice(0, 10),
    dailyCount: 1,
    activeSessions: [{ id: 's_existing', startedAt: nowIso }]
  });

  const taskSpec = {
    targetFiles: ['src/core/mesh.js'],
    summary: 'Failing dispatch rollback test',
    symptomContext: 'Simulated timeout',
    acceptanceCriteria: ['Pending slot rolled back'],
    testCommand: 'npm test',
    boundaries: ['No slot leak'],
    locModifications: 150
  };

  await assert.rejects(
    () => dispatchTask(taskSpec),
    /timed out after 30000ms/
  );

  const quota = await checkQuota();
  assert.strictEqual(quota.activeSessions, 1, 'Pending reservation must be removed on failure');
  assert.strictEqual(quota.dailySessions, 1, 'Incremented dailyCount must be rolled back on failure');
  assert.strictEqual(quota.available, true);

  const ledger = readLedger();
  assert.strictEqual(ledger.activeSessions.length, 1);
  assert.strictEqual(ledger.activeSessions[0].id, 's_existing');
});

// --- Group 10: Merge-Safe Remote Sync with TESTING & Terminal Statuses ---
test('jules-delegator: syncRemote retains TESTING & active states, drops terminal states, and preserves pending/concurrent reservations', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-sync-');
  const origListSessions = julesBridge.listSessions;

  const pastIso = new Date(Date.now() - 10000).toISOString();
  const pendingIso = new Date().toISOString();
  const pendingExpiresIso = new Date(Date.now() + 60000).toISOString();

  // Seed ledger with an older completed session, an active testing session, and an in-flight pending reservation
  writeLedger({
    dailyDate: new Date().toISOString().slice(0, 10),
    dailyCount: 5,
    activeSessions: [
      { id: 's_completed', startedAt: pastIso, status: 'EXECUTING' },
      { id: 's_testing', startedAt: pastIso, status: 'EXECUTING', files: ['src/a.js'] },
      { id: 'pending_inflight', reservationId: 'pending_inflight', startedAt: pendingIso, expiresAt: pendingExpiresIso, status: 'PENDING', pending: true }
    ]
  });

  julesBridge.listSessions = async () => {
    // Simulate a concurrent dispatch committing a brand-new session while listSessions is in flight
    await new Promise((r) => setTimeout(r, 20));
    const current = readLedger();
    current.activeSessions.push({
      id: 's_concurrent_new',
      startedAt: new Date().toISOString(),
      status: 'QUEUED'
    });
    writeLedger(current);

    return [
      { id: 's_exec', status: 'EXECUTING', repo: 'owner/repo' },
      { id: 's_testing', status: 'TESTING', repo: 'owner/repo' },
      { id: 's_completed', status: 'COMPLETED', repo: 'owner/repo' },
      { id: 's_failed', status: 'FAILED', repo: 'owner/repo' },
      { id: 's_cancelled', status: 'CANCELLED', repo: 'owner/repo' }
    ];
  };

  t.after(() => {
    julesBridge.listSessions = origListSessions;
  });

  const quota = await checkQuota({ syncRemote: true });
  const ledger = readLedger();
  const ids = ledger.activeSessions.map((s) => s.id).sort();

  assert.deepStrictEqual(ids, ['pending_inflight', 's_concurrent_new', 's_exec', 's_testing']);
  assert.strictEqual(quota.activeSessions, 4);

  const testingEntry = ledger.activeSessions.find((s) => s.id === 's_testing');
  assert.strictEqual(testingEntry.status, 'TESTING');
  assert.deepStrictEqual(testingEntry.files, ['src/a.js']);

  // syncSessionStatus automatically releases terminal statuses (COMPLETED/FAILED/CANCELLED)
  const termRes = await syncSessionStatus('s_testing', 'COMPLETED');
  assert.strictEqual(termRes.released, true);
  assert.strictEqual(termRes.activeSessions, 3);

  const failRes = await syncSessionStatus('s_exec', 'CANCELLED');
  assert.strictEqual(failRes.released, true);
  assert.strictEqual(failRes.activeSessions, 2);

  // Verify bridge parses CANCELLED status
  const parsed = julesBridge.parseSessionListOutput('s_abc123   CANCELLED   owner/repo\ns_def456   TESTING   owner/repo');
  assert.strictEqual(parsed.length, 2);
  assert.strictEqual(parsed[0].status, 'CANCELLED');
  assert.strictEqual(parsed[1].status, 'TESTING');
});

// --- Group 11: Strict Stale-Entry & Malformed startedAt Pruning + CLI Subcommands ---
test('jules-delegator: pruneStaleSessions removes missing/unparseable startedAt and expired pending reservations', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-prune-');

  const ledger = {
    dailyDate: new Date().toISOString().slice(0, 10),
    dailyCount: 4,
    activeSessions: [
      { id: 's_missing_startedAt' },
      { id: 's_invalid_startedAt', startedAt: 'not-a-valid-timestamp' },
      { id: 's_null_startedAt', startedAt: null },
      { id: 's_stale', startedAt: new Date(Date.now() - 50).toISOString() },
      {
        id: 'pending_expired',
        reservationId: 'pending_expired',
        startedAt: new Date(Date.now() - 120000).toISOString(),
        expiresAt: new Date(Date.now() - 60000).toISOString(),
        status: 'PENDING',
        pending: true
      }
    ]
  };

  const changed = pruneStaleSessions(ledger, 1);
  assert.strictEqual(changed, true);
  assert.strictEqual(ledger.activeSessions.length, 0);

  // Verify CLI release, prune, and check --sync subcommands
  const nowIso = new Date().toISOString();
  writeLedger({
    dailyDate: nowIso.slice(0, 10),
    dailyCount: 2,
    activeSessions: [
      { id: 's_cli_keep', startedAt: nowIso },
      { id: 's_cli_bad' }
    ]
  });

  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    await runCli(['jules', 'prune', '--json']);
    const pruneOut = JSON.parse(logs.pop());
    assert.strictEqual(pruneOut.prunedCount, 1);
    assert.strictEqual(pruneOut.activeSessions, 1);

    await runCli(['jules', 'release', 's_cli_keep', '--json']);
    const relOut = JSON.parse(logs.pop());
    assert.strictEqual(relOut.released, true);
    assert.strictEqual(relOut.activeSessions, 0);

    await runCli(['jules', 'check', '--sync', '--dry-run', '--json']);
    const checkOut = JSON.parse(logs.pop());
    assert.strictEqual(checkOut.syncRemote, true);
    assert.strictEqual(checkOut.quota.activeSessions, 0);
  } finally {
    console.log = origLog;
  }
});

// --- Group 12: Multi-Chunk Auto-Partitioned Dispatch & Single-Chunk Shape Preservation ---
test('jules-delegator: autoPartition dispatches one bounded session per chunk and preserves single-chunk return shape', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-partition-');
  const origCheckEnv = julesBridge.checkJulesEnvironment;
  const origNewSession = julesBridge.newSession;

  const seenCalls = [];
  julesBridge.checkJulesEnvironment = async () => ({
    installed: true,
    authenticated: true,
    inGitRepo: true,
    version: '1.0.0-test'
  });
  julesBridge.newSession = async (prompt, opts) => {
    const idx = seenCalls.length + 1;
    seenCalls.push({ prompt, opts });
    return {
      sessionId: `s_part_${idx}`,
      status: 'QUEUED',
      prompt,
      repo: opts.repo || 'owner/repo'
    };
  };

  t.after(() => {
    julesBridge.checkJulesEnvironment = origCheckEnv;
    julesBridge.newSession = origNewSession;
  });

  // 1. Multi-chunk dispatch (5 files -> 2 chunks of [3, 2])
  const fiveFileSpec = {
    targetFiles: ['src/f1.js', 'src/f2.js', 'src/f3.js', 'src/f4.js', 'src/f5.js'],
    summary: 'Partitioned heavy refactor',
    symptomContext: 'Multi-file refactor exceeding 3 files',
    acceptanceCriteria: ['Each chunk stays within MAX_FILES'],
    testCommand: 'npm test',
    boundaries: ['Only edit files assigned to this chunk'],
    locModifications: 180,
    repo: 'owner/repo'
  };

  const res = await dispatchTask(fiveFileSpec, { forceJules: true, autoPartition: true });
  assert.strictEqual(res.status, 'DISPATCHED');
  assert.strictEqual(res.route, 'JULES');
  assert.strictEqual(res.partitioned, true);
  assert.strictEqual(res.sessionId, 's_part_1');
  assert.strictEqual(res.sessions.length, 2);
  assert.deepStrictEqual(res.sessions[0].files, ['src/f1.js', 'src/f2.js', 'src/f3.js']);
  assert.deepStrictEqual(res.sessions[1].files, ['src/f4.js', 'src/f5.js']);
  assert.strictEqual(res.sessions[0].sessionId, 's_part_1');
  assert.strictEqual(res.sessions[1].sessionId, 's_part_2');
  assert.deepStrictEqual(res.files, fiveFileSpec.targetFiles);
  assert.strictEqual(res.ledger.activeSessions, 2);
  assert.strictEqual(res.ledger.dailyCount, 2);

  // Each chunk prompt must include only its own chunk files
  assert.strictEqual(seenCalls.length, 2);
  assert.ok(seenCalls[0].prompt.includes('src/f1.js'));
  assert.ok(seenCalls[0].prompt.includes('src/f3.js'));
  assert.ok(!seenCalls[0].prompt.includes('src/f4.js'));
  assert.ok(seenCalls[1].prompt.includes('src/f4.js'));
  assert.ok(seenCalls[1].prompt.includes('src/f5.js'));
  assert.ok(!seenCalls[1].prompt.includes('src/f1.js'));

  // Ledger must contain one bounded entry per chunk
  const ledger = readLedger();
  assert.strictEqual(ledger.activeSessions.length, 2);
  assert.deepStrictEqual(ledger.activeSessions[0].files, ['src/f1.js', 'src/f2.js', 'src/f3.js']);
  assert.deepStrictEqual(ledger.activeSessions[1].files, ['src/f4.js', 'src/f5.js']);

  // 2. Single-chunk dispatch with autoPartition preserves original single-session shape
  const singleRes = await dispatchTask({
    ...fiveFileSpec,
    targetFiles: ['src/single1.js', 'src/single2.js']
  }, { autoPartition: true });
  assert.strictEqual(singleRes.status, 'DISPATCHED');
  assert.strictEqual(singleRes.sessionId, 's_part_3');
  assert.strictEqual(singleRes.partitioned, undefined);
  assert.strictEqual(singleRes.sessions, undefined);
  assert.deepStrictEqual(singleRes.files, ['src/single1.js', 'src/single2.js']);
});

// --- Group 13: Mid-Batch Spawn Failure & Mid-Batch Quota Exhaustion ---
test('jules-delegator: mid-batch spawn error rolls back only failing chunk while preserving earlier committed chunks', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-midbatch-err-');
  const origCheckEnv = julesBridge.checkJulesEnvironment;
  const origNewSession = julesBridge.newSession;

  let callCount = 0;
  julesBridge.checkJulesEnvironment = async () => ({
    installed: true,
    authenticated: true,
    inGitRepo: true,
    version: '1.0.0-test'
  });
  julesBridge.newSession = async (prompt, opts) => {
    callCount += 1;
    if (callCount === 2) {
      throw new Error('jules new failed on chunk 2');
    }
    return {
      sessionId: `s_ok_${callCount}`,
      status: 'QUEUED',
      prompt,
      repo: opts.repo || 'owner/repo'
    };
  };

  t.after(() => {
    julesBridge.checkJulesEnvironment = origCheckEnv;
    julesBridge.newSession = origNewSession;
  });

  const fiveFileSpec = {
    targetFiles: ['f1.js', 'f2.js', 'f3.js', 'f4.js', 'f5.js'],
    summary: 'Mid-batch spawn failure test',
    symptomContext: 'Second chunk fails to spawn',
    acceptanceCriteria: ['First chunk stays committed, second chunk rolled back'],
    testCommand: 'npm test',
    boundaries: ['No slot leaks'],
    locModifications: 150
  };

  await assert.rejects(
    () => dispatchTask(fiveFileSpec, { forceJules: true, autoPartition: true }),
    /jules new failed on chunk 2/
  );

  const ledger = readLedger();
  assert.strictEqual(ledger.activeSessions.length, 1);
  assert.strictEqual(ledger.activeSessions[0].id, 's_ok_1');
  assert.deepStrictEqual(ledger.activeSessions[0].files, ['f1.js', 'f2.js', 'f3.js']);
  assert.strictEqual(ledger.dailyCount, 1);
  assert.ok(!ledger.activeSessions.some((s) => s.pending === true));
});

test('jules-delegator: mid-batch concurrency quota exhaustion preserves earlier chunks and falls back for remaining files', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-midbatch-quota-');
  const prevMaxConcurrent = process.env.JULES_MAX_CONCURRENT_SESSIONS;
  process.env.JULES_MAX_CONCURRENT_SESSIONS = '1';

  const origCheckEnv = julesBridge.checkJulesEnvironment;
  const origNewSession = julesBridge.newSession;

  let callCount = 0;
  julesBridge.checkJulesEnvironment = async () => ({
    installed: true,
    authenticated: true,
    inGitRepo: true,
    version: '1.0.0-test'
  });
  julesBridge.newSession = async (prompt, opts) => {
    callCount += 1;
    return {
      sessionId: `s_cap_${callCount}`,
      status: 'QUEUED',
      prompt,
      repo: opts.repo || 'owner/repo'
    };
  };

  t.after(() => {
    julesBridge.checkJulesEnvironment = origCheckEnv;
    julesBridge.newSession = origNewSession;
    if (prevMaxConcurrent === undefined) delete process.env.JULES_MAX_CONCURRENT_SESSIONS;
    else process.env.JULES_MAX_CONCURRENT_SESSIONS = prevMaxConcurrent;
  });

  const fiveFileSpec = {
    targetFiles: ['f1.js', 'f2.js', 'f3.js', 'f4.js', 'f5.js'],
    summary: 'Mid-batch quota exhaustion test',
    symptomContext: 'Only 1 concurrent slot available',
    acceptanceCriteria: ['Chunk 1 committed, chunk 2 falls back cleanly'],
    testCommand: 'npm test',
    boundaries: ['Do not lose committed chunk 1'],
    locModifications: 150
  };

  const res = await dispatchTask(fiveFileSpec, { forceJules: true, autoPartition: true });
  assert.strictEqual(callCount, 1);
  assert.strictEqual(res.fallbackActivated, true);
  assert.strictEqual(res.partialDispatch, true);
  assert.strictEqual(res.partitioned, true);
  assert.strictEqual(res.disallowJulesReDelegation, true);
  assert.strictEqual(res.sessions.length, 1);
  assert.strictEqual(res.sessions[0].sessionId, 's_cap_1');
  assert.deepStrictEqual(res.remainingFiles, ['f4.js', 'f5.js']);
  assert.deepStrictEqual(res.taskSpec.targetFiles, ['f4.js', 'f5.js']);
  assert.ok(res.reason.includes('concurrency cap reached'));

  const ledger = readLedger();
  assert.strictEqual(ledger.activeSessions.length, 1);
  assert.strictEqual(ledger.activeSessions[0].id, 's_cap_1');
  assert.strictEqual(ledger.dailyCount, 1);
});

// --- Group 14: Retain UNKNOWN Remote Sessions Until Terminal or TTL-Pruned ---
test('jules-delegator: syncRemote retains tracked UNKNOWN remote sessions until terminal or TTL-pruned', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-unknown-sync-');
  const prevTtl = process.env.JULES_SESSION_TTL_MS;
  process.env.JULES_SESSION_TTL_MS = '60000';
  const origListSessions = julesBridge.listSessions;

  t.after(() => {
    julesBridge.listSessions = origListSessions;
    if (prevTtl === undefined) delete process.env.JULES_SESSION_TTL_MS;
    else process.env.JULES_SESSION_TTL_MS = prevTtl;
  });

  const freshIso = new Date(Date.now() - 5000).toISOString();
  const staleIso = new Date(Date.now() - 120000).toISOString();

  writeLedger({
    dailyDate: new Date().toISOString().slice(0, 10),
    dailyCount: 3,
    activeSessions: [
      { id: 's_unknown_fresh', startedAt: freshIso, status: 'QUEUED', files: ['src/a.js'] },
      { id: 's_unknown_stale', startedAt: staleIso, status: 'QUEUED', files: ['src/b.js'] },
      { id: 's_done_now', startedAt: freshIso, status: 'EXECUTING', files: ['src/c.js'] }
    ]
  });

  julesBridge.listSessions = async () => [
    { id: 's_unknown_fresh', status: 'UNKNOWN', repo: 'owner/repo' },
    { id: 's_unknown_stale', status: 'UNKNOWN', repo: 'owner/repo' },
    { id: 's_untracked_unknown', status: 'UNKNOWN', repo: 'owner/repo' },
    { id: 's_done_now', status: 'COMPLETED', repo: 'owner/repo' }
  ];

  const quota = await checkQuota({ syncRemote: true });
  const ledger = readLedger();
  const ids = ledger.activeSessions.map((s) => s.id);

  assert.deepStrictEqual(ids, ['s_unknown_fresh']);
  assert.strictEqual(quota.activeSessions, 1);
  assert.deepStrictEqual(ledger.activeSessions[0].files, ['src/a.js']);

  // Once the previously UNKNOWN session reaches a terminal state, it is evicted
  julesBridge.listSessions = async () => [
    { id: 's_unknown_fresh', status: 'COMPLETED', repo: 'owner/repo' }
  ];
  const afterTerminal = await checkQuota({ syncRemote: true });
  assert.strictEqual(afterTerminal.activeSessions, 0);
});

// --- Group 15: CLI Partitioned Dispatch Output ---
test('jules-delegator: CLI jules dispatch displays all session IDs for partitioned dispatches', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-cli-part-');
  const delegatorModule = require('../src/core/jules-delegator');
  const origDispatchTask = delegatorModule.dispatchTask;

  delegatorModule.dispatchTask = async () => ({
    status: 'DISPATCHED',
    sessionId: 's_cli_part_1',
    route: 'JULES',
    partitioned: true,
    sessions: [
      { sessionId: 's_cli_part_1', status: 'QUEUED', files: ['a.js', 'b.js', 'c.js'] },
      { sessionId: 's_cli_part_2', status: 'QUEUED', files: ['d.js', 'e.js'] }
    ],
    files: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js']
  });

  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));

  t.after(() => {
    delegatorModule.dispatchTask = origDispatchTask;
    console.log = origLog;
  });

  await runCli(['jules', 'dispatch', JSON.stringify({ targetFiles: ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'] }), '--auto-partition', '--dry-run']);
  const output = logs.join('\n');
  assert.ok(output.includes('s_cli_part_1'), `Expected s_cli_part_1 in CLI output: ${output}`);
  assert.ok(output.includes('s_cli_part_2'), `Expected s_cli_part_2 in CLI output: ${output}`);
});

// --- Group 16: Partition-Aware Classification & Auto-Partition Without forceJules ---
test('jules-delegator: classifyTask and dispatchTask support autoPartition for heavy multi-file tasks without forceJules', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-autopart-classify-');
  assert.strictEqual(pkgExports.PartialDispatchError, PartialDispatchError);

  const fiveFileHeavy = {
    targetFiles: ['src/f1.js', 'src/f2.js', 'src/f3.js', 'src/f4.js', 'src/f5.js'],
    summary: 'Heavy multi-file overhaul',
    symptomContext: 'Complex multi-file refactor',
    acceptanceCriteria: ['All chunks pass tests'],
    testCommand: 'npm test',
    boundaries: ['Only edit chunk files'],
    locModifications: 180
  };

  const fiveFileLight = {
    targetFiles: ['src/f1.js', 'src/f2.js', 'src/f3.js', 'src/f4.js', 'src/f5.js'],
    summary: 'Minor multi-file rename',
    locModifications: 20
  };

  // Without autoPartition, heavy multi-file still routes to LOCAL_WORKER
  const cNoAuto = classifyTask(fiveFileHeavy);
  assert.strictEqual(cNoAuto.route, 'LOCAL_WORKER');
  assert.strictEqual(cNoAuto.needsPartitioning, true);
  assert.strictEqual(cNoAuto.isHeavy, true);

  // With autoPartition: true, heavy multi-file routes to JULES with needsPartitioning: true
  const cHeavyAuto = classifyTask(fiveFileHeavy, { autoPartition: true });
  assert.strictEqual(cHeavyAuto.route, 'JULES');
  assert.strictEqual(cHeavyAuto.needsPartitioning, true);
  assert.strictEqual(cHeavyAuto.isHeavy, true);

  // With autoPartition: true, non-heavy multi-file still routes to LOCAL_WORKER
  const cLightAuto = classifyTask(fiveFileLight, { autoPartition: true });
  assert.strictEqual(cLightAuto.route, 'LOCAL_WORKER');
  assert.strictEqual(cLightAuto.needsPartitioning, true);
  assert.strictEqual(cLightAuto.isHeavy, false);

  // dispatchTask on 5-file heavy task with { autoPartition: true, dryRun: true } and NO forceJules
  const heavyRes = await dispatchTask(fiveFileHeavy, { autoPartition: true, dryRun: true });
  assert.strictEqual(heavyRes.status, 'DISPATCHED');
  assert.strictEqual(heavyRes.partitioned, true);
  assert.strictEqual(heavyRes.sessions.length, 2);
  assert.deepStrictEqual(heavyRes.sessions[0].files, ['src/f1.js', 'src/f2.js', 'src/f3.js']);
  assert.deepStrictEqual(heavyRes.sessions[1].files, ['src/f4.js', 'src/f5.js']);

  // dispatchTask on 5-file non-heavy task with { autoPartition: true } and NO forceJules -> LOCAL_WORKER fallback
  const lightRes = await dispatchTask(fiveFileLight, { autoPartition: true, dryRun: true });
  assert.strictEqual(lightRes.fallbackActivated, true);
  assert.strictEqual(lightRes.type, 'TEAMWORK_WORKER');
  assert.ok(lightRes.reason.includes('LOCAL_WORKER'));

  // End-to-end CLI `intercom jules dispatch <spec> --auto-partition --dry-run` on 5-file heavy task
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  t.after(() => { console.log = origLog; });

  await runCli(['jules', 'dispatch', JSON.stringify(fiveFileHeavy), '--auto-partition', '--dry-run']);
  const cliOut = logs.join('\n');
  assert.ok(cliOut.includes('[JULES DISPATCH SUCCESS] Partitioned into 2 sessions:'), `Unexpected CLI output:\n${cliOut}`);
  assert.ok(cliOut.includes('src/f1.js, src/f2.js, src/f3.js'));
  assert.ok(cliOut.includes('src/f4.js, src/f5.js'));
});

// --- Group 17: PartialDispatchError Metadata & CLI Error Formatting ---
test('jules-delegator: mid-batch newSession failure throws PartialDispatchError and CLI reports committed sessions and remaining files', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-partial-err-');
  const origCheckEnv = julesBridge.checkJulesEnvironment;
  const origNewSession = julesBridge.newSession;
  const origError = console.error;
  const origExitCode = process.exitCode;

  const rootCause = new Error('jules new timed out on chunk 2');
  let callCount = 0;

  julesBridge.checkJulesEnvironment = async () => ({
    installed: true,
    authenticated: true,
    inGitRepo: true,
    version: '1.0.0-test'
  });
  julesBridge.newSession = async (prompt, opts) => {
    callCount += 1;
    if (callCount === 2) {
      throw rootCause;
    }
    return {
      sessionId: `s_live_chunk_${callCount}`,
      status: 'QUEUED',
      prompt,
      repo: opts.repo || 'owner/repo'
    };
  };

  t.after(() => {
    julesBridge.checkJulesEnvironment = origCheckEnv;
    julesBridge.newSession = origNewSession;
    console.error = origError;
    process.exitCode = origExitCode;
  });

  const fiveFileHeavy = {
    targetFiles: ['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js', 'src/e.js'],
    summary: 'Heavy partitioned refactor',
    symptomContext: 'Second chunk fails remotely',
    acceptanceCriteria: ['Report committed sessions on failure'],
    testCommand: 'npm test',
    boundaries: ['No stranded unknown sessions'],
    locModifications: 200
  };

  let caughtErr;
  try {
    await dispatchTask(fiveFileHeavy, { autoPartition: true });
    assert.fail('Expected dispatchTask to reject with PartialDispatchError');
  } catch (err) {
    caughtErr = err;
  }

  assert.ok(caughtErr instanceof PartialDispatchError);
  assert.strictEqual(caughtErr.name, 'PartialDispatchError');
  assert.strictEqual(caughtErr.sessions.length, 1);
  assert.strictEqual(caughtErr.sessions[0].sessionId, 's_live_chunk_1');
  assert.deepStrictEqual(caughtErr.dispatchedFiles, ['src/a.js', 'src/b.js', 'src/c.js']);
  assert.deepStrictEqual(caughtErr.remainingFiles, ['src/d.js', 'src/e.js']);
  assert.deepStrictEqual(caughtErr.failedChunkFiles, ['src/d.js', 'src/e.js']);
  assert.strictEqual(caughtErr.failedChunkIndex, 1);
  assert.deepStrictEqual(caughtErr.ledger, { activeSessions: 1, dailyCount: 1 });
  assert.strictEqual(caughtErr.cause, rootCause);

  // Verify chunk 0 failure rethrows the raw error (not PartialDispatchError)
  const chunk0Err = new Error('chunk 0 failed immediately');
  julesBridge.newSession = async () => { throw chunk0Err; };
  await assert.rejects(
    () => dispatchTask(fiveFileHeavy, { autoPartition: true }),
    (err) => {
      assert.strictEqual(err, chunk0Err);
      assert.ok(!(err instanceof PartialDispatchError));
      return true;
    }
  );

  // Verify CLI catches PartialDispatchError, prints committed sessions + remaining files, and sets exitCode = 1
  callCount = 0;
  julesBridge.newSession = async (prompt, opts) => {
    callCount += 1;
    if (callCount === 2) {
      throw new Error('bridge timeout on chunk 2');
    }
    return {
      sessionId: `s_cli_committed_${callCount}`,
      status: 'QUEUED',
      prompt,
      repo: opts.repo || 'owner/repo'
    };
  };

  const errLogs = [];
  console.error = (...args) => errLogs.push(args.join(' '));
  process.exitCode = 0;

  await runCli(['jules', 'dispatch', JSON.stringify(fiveFileHeavy), '--auto-partition']);
  const errOut = errLogs.join('\n');
  assert.strictEqual(process.exitCode, 1);
  assert.ok(errOut.includes('bridge timeout on chunk 2'), `Expected failure reason in stderr:\n${errOut}`);
  assert.ok(errOut.includes('s_cli_committed_1'), `Expected committed session ID in stderr:\n${errOut}`);
  assert.ok(errOut.includes('src/a.js, src/b.js, src/c.js'), `Expected committed files in stderr:\n${errOut}`);
  assert.ok(errOut.includes('src/d.js, src/e.js'), `Expected remaining files in stderr:\n${errOut}`);
});

// --- Group 18: syncRemote Retains Active Sessions Whose Titles/Repos Contain Terminal Words ---
test('jules-delegator: checkQuota syncRemote retains active sessions when titles or repos contain done/completed/failed/cancelled', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-jules-sync-status-col-');
  const origListSessions = julesBridge.listSessions;
  t.after(() => { julesBridge.listSessions = origListSessions; });

  const nowIso = new Date().toISOString();
  writeLedger({
    dailyDate: nowIso.slice(0, 10),
    dailyCount: 2,
    activeSessions: [
      { id: 's_live_done_title', startedAt: nowIso, status: 'EXECUTING', files: ['src/a.js'] },
      { id: 's_live_cancel_repo', startedAt: nowIso, status: 'PLANNING', files: ['src/b.js'] }
    ]
  });

  const rawCliOutput = [
    'ID                   REPO                     STATUS      TITLE',
    '----------------------------------------------------------------------------',
    's_live_done_title    owner/done-service       RUNNING     Fix completed cache',
    's_live_cancel_repo   owner/cancelled-jobs     PLANNING    Handle failed task'
  ].join('\n');

  julesBridge.listSessions = async () => julesBridge.parseSessionListOutput(rawCliOutput);

  const quota = await checkQuota({ syncRemote: true });
  const ledger = readLedger();
  const ids = ledger.activeSessions.map((s) => s.id).sort();

  assert.strictEqual(quota.activeSessions, 2);
  assert.deepStrictEqual(ids, ['s_live_cancel_repo', 's_live_done_title']);
  assert.strictEqual(ledger.activeSessions.find((s) => s.id === 's_live_done_title').status, 'EXECUTING');
  assert.strictEqual(ledger.activeSessions.find((s) => s.id === 's_live_cancel_repo').status, 'PLANNING');
});

// --- Group 19: Strictly Positive MAX_FILES Guard, Config Validation & partitionFiles Safety ---
test('jules-delegator: enforces positive MAX_FILES from env and jules.config.json, guards partitionFiles, and preserves zero TTLs', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-jules-max-files-guard-');
  const baseDir = path.dirname(meshDir);
  const cfgPath = path.join(baseDir, 'jules.config.json');

  const envKeys = [
    'JULES_MAX_FILES',
    'JULES_MAX_CONCURRENT_SESSIONS',
    'JULES_MAX_DAILY_SESSIONS',
    'JULES_HEAVY_LOC_THRESHOLD',
    'JULES_EXTENSIVE_TEST_THRESHOLD',
    'JULES_SESSION_TTL_MS',
    'JULES_RESERVATION_TTL_MS'
  ];
  const prevEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));
  for (const k of envKeys) delete process.env[k];

  t.after(() => {
    for (const k of envKeys) {
      if (prevEnv[k] === undefined) delete process.env[k];
      else process.env[k] = prevEnv[k];
    }
  });

  const writeConfig = (obj) => {
    fs.writeFileSync(cfgPath, JSON.stringify(obj), { encoding: 'utf8', mode: 0o600 });
    if (process.platform !== 'win32') fs.chmodSync(cfgPath, 0o600);
  };

  // 1. Invalid JULES_MAX_FILES env values fall back to JULES_LIMITS.MAX_FILES
  for (const badEnv of ['0', '-1', '-5', '1.5', 'NaN', 'Infinity', 'abc', '   ']) {
    process.env.JULES_MAX_FILES = badEnv;
    assert.strictEqual(
      getJulesLimits().MAX_FILES,
      JULES_LIMITS.MAX_FILES,
      `Expected JULES_MAX_FILES=${JSON.stringify(badEnv)} to fall back to default`
    );
  }

  // validateFileBoundary with autoPartition=true does not hang or OOM under JULES_MAX_FILES=0
  process.env.JULES_MAX_FILES = '0';
  assert.deepStrictEqual(validateFileBoundary(['src/a.js'], true), [['src/a.js']]);
  assert.deepStrictEqual(
    validateFileBoundary(['src/a.js', 'src/b.js', 'src/c.js', 'src/d.js'], true),
    [['src/a.js', 'src/b.js', 'src/c.js'], ['src/d.js']]
  );

  // Valid positive JULES_MAX_FILES still works
  process.env.JULES_MAX_FILES = '2';
  assert.strictEqual(getJulesLimits().MAX_FILES, 2);
  assert.deepStrictEqual(
    validateFileBoundary(['src/a.js', 'src/b.js', 'src/c.js'], true),
    [['src/a.js', 'src/b.js'], ['src/c.js']]
  );
  delete process.env.JULES_MAX_FILES;

  // 2. Invalid jules.config.json MAX_FILES values fall back safely to JULES_LIMITS.MAX_FILES
  for (const badCfgVal of [0, -1, 1.5, '0', '1.5', 'NaN', 'Infinity', true, null]) {
    writeConfig({ MAX_FILES: badCfgVal });
    assert.strictEqual(
      getJulesLimits().MAX_FILES,
      JULES_LIMITS.MAX_FILES,
      `Expected config MAX_FILES=${JSON.stringify(badCfgVal)} to fall back to default`
    );
  }

  // Invalid env falls back to valid jules.config.json MAX_FILES
  writeConfig({ MAX_FILES: 4 });
  process.env.JULES_MAX_FILES = '0';
  assert.strictEqual(getJulesLimits().MAX_FILES, 4);
  delete process.env.JULES_MAX_FILES;

  // Remaining numeric fields in jules.config.json accept 0 and reject invalid values
  writeConfig({
    MAX_FILES: 0,
    MAX_CONCURRENT_SESSIONS: 0,
    MAX_DAILY_SESSIONS: -5,
    HEAVY_LOC_THRESHOLD: 1.5,
    EXTENSIVE_TEST_THRESHOLD: 'not-a-number'
  });
  const cfgLimits = getJulesLimits();
  assert.strictEqual(cfgLimits.MAX_FILES, JULES_LIMITS.MAX_FILES);
  assert.strictEqual(cfgLimits.MAX_CONCURRENT_SESSIONS, 0);
  assert.strictEqual(cfgLimits.MAX_DAILY_SESSIONS, JULES_LIMITS.MAX_DAILY_SESSIONS);
  assert.strictEqual(cfgLimits.HEAVY_LOC_THRESHOLD, JULES_LIMITS.HEAVY_LOC_THRESHOLD);
  assert.strictEqual(cfgLimits.EXTENSIVE_TEST_THRESHOLD, JULES_LIMITS.EXTENSIVE_TEST_THRESHOLD);
  fs.unlinkSync(cfgPath);

  // 3. Direct partitionFiles calls with non-positive or non-integer maxPerChunk throw RangeError
  for (const badChunk of [0, -1, 1.5, NaN, Infinity, -Infinity, '2', null]) {
    assert.throws(
      () => partitionFiles(['src/a.js', 'src/b.js'], badChunk),
      (err) => err instanceof RangeError,
      `Expected partitionFiles with maxPerChunk=${String(badChunk)} to throw RangeError`
    );
  }

  // Valid empty-array and non-array calls still return []
  assert.deepStrictEqual(partitionFiles([]), []);
  assert.deepStrictEqual(partitionFiles(null), []);
  assert.deepStrictEqual(partitionFiles(undefined, 2), []);

  // 4. JULES_SESSION_TTL_MS=0 preservation (disables stale session pruning)
  process.env.JULES_SESSION_TTL_MS = '0';
  const staleLedger = {
    dailyDate: new Date().toISOString().slice(0, 10),
    dailyCount: 1,
    activeSessions: [
      { id: 's_very_old', startedAt: new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString() }
    ]
  };
  assert.strictEqual(pruneStaleSessions(staleLedger), false);
  assert.strictEqual(staleLedger.activeSessions.length, 1);
  assert.strictEqual(staleLedger.activeSessions[0].id, 's_very_old');
});
