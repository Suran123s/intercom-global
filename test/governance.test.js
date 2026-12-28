// test/governance.test.js - Teamwork Governance Invariants Test Suite
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const {
  verifyZeroKill,
  validateAgentAction,
  resolveSafeAction,
  recordSubagentUse,
  shouldRotateWorker,
  getWorkerUsage,
  resetWorkerUsage,
  GovernanceViolationError,
  REUSE_LIMITS
} = require('../src/core/governance');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

// --- Group 1: Zero-Kill Protocol Invariant (INVIOLABLE) ---
test('governance: Zero-Kill invariant strictly forbids kill/terminate on active or stopped agents', () => {
  const runningAgent = { name: 'worker_alpha', status: 'RUNNING' };
  const stoppedAgent = { name: 'worker_beta', status: 'STOPPED' };
  const pausedAgent = { name: 'worker_gamma', status: 'PAUSED' };
  const idleAgent = { name: 'worker_delta', status: 'IDLE' };

  // Attempting to kill/terminate active or stopped agents must throw GovernanceViolationError
  assert.throws(
    () => verifyZeroKill('kill', runningAgent),
    (err) => {
      assert.ok(err instanceof GovernanceViolationError);
      assert.strictEqual(err.name, 'GovernanceViolationError');
      assert.ok(err.message.includes('Zero-Kill Protocol Invariant Violated'));
      return true;
    }
  );

  assert.throws(
    () => verifyZeroKill('terminate', stoppedAgent),
    GovernanceViolationError
  );

  assert.throws(
    () => verifyZeroKill('destroy', pausedAgent),
    GovernanceViolationError
  );

  assert.throws(
    () => validateAgentAction('kill', idleAgent),
    GovernanceViolationError
  );

  // Non-destructive actions (resume, message, status) pass cleanly
  assert.strictEqual(verifyZeroKill('resume', stoppedAgent), true);
  assert.strictEqual(verifyZeroKill('message', runningAgent), true);
  assert.strictEqual(validateAgentAction('status', runningAgent), true);
});

test('governance: resolveSafeAction converts kill/terminate into resume or message', () => {
  const stopped = { name: 'worker_1', status: 'STOPPED' };
  const paused = { name: 'worker_2', status: 'PAUSED' };
  const running = { name: 'worker_3', status: 'RUNNING' };

  // Stopped/paused converts to 'resume'
  const r1 = resolveSafeAction('kill', stopped);
  assert.strictEqual(r1.safe, true);
  assert.strictEqual(r1.resolvedAction, 'resume');
  assert.ok(r1.reason.includes('Converted illegal termination into RESUME'));

  const r2 = resolveSafeAction('terminate', paused);
  assert.strictEqual(r2.resolvedAction, 'resume');

  // Running converts to 'message'
  const r3 = resolveSafeAction('kill', running);
  assert.strictEqual(r3.resolvedAction, 'message');
  assert.ok(r3.reason.includes('Converted illegal termination into steering MESSAGE'));

  // Compliant action passes through
  const r4 = resolveSafeAction('resume', stopped);
  assert.strictEqual(r4.resolvedAction, 'resume');
});

// --- Group 2: Bounded Subagent Reuse Protocol ---
test('governance: tracks subagent turn counts and enforces bounded reuse (3x big / 10x small)', (t) => {
  withIsolatedMeshEnv(t, 'intercom-gov-reuse-');
  const smallWorkerId = 'worker_test_small_' + Date.now();
  resetWorkerUsage(smallWorkerId);

  // 1. Small task reuse: up to 10 turns
  assert.strictEqual(REUSE_LIMITS.SMALL_TASK, 10);
  assert.strictEqual(REUSE_LIMITS.BIG_TASK, 3);

  for (let i = 1; i <= 9; i++) {
    const res = recordSubagentUse(smallWorkerId, 'SMALL');
    assert.strictEqual(res.turnCount, i);
    assert.strictEqual(res.shouldRotate, false);
    assert.strictEqual(shouldRotateWorker(smallWorkerId), false);
  }

  // 10th turn reaches bound
  const turn10 = recordSubagentUse(smallWorkerId, 'SMALL');
  assert.strictEqual(turn10.turnCount, 10);
  assert.strictEqual(turn10.shouldRotate, true);
  assert.strictEqual(shouldRotateWorker(smallWorkerId), true);

  // Stats retrieval
  const stats = getWorkerUsage(smallWorkerId);
  assert.strictEqual(stats.turnCount, 10);
  assert.strictEqual(stats.limit, 10);
  assert.strictEqual(stats.shouldRotate, true);

  // Reset upon rotation
  resetWorkerUsage(smallWorkerId);
  const resetStats = getWorkerUsage(smallWorkerId);
  assert.strictEqual(resetStats.turnCount, 0);
  assert.strictEqual(resetStats.shouldRotate, false);

  // 2. Big task reuse: up to 3 turns
  const bigWorkerId = 'worker_test_big_' + Date.now();
  resetWorkerUsage(bigWorkerId);

  const b1 = recordSubagentUse(bigWorkerId, 'BIG');
  assert.strictEqual(b1.turnCount, 1);
  assert.strictEqual(b1.shouldRotate, false);

  const b2 = recordSubagentUse(bigWorkerId, 'BIG');
  assert.strictEqual(b2.turnCount, 2);
  assert.strictEqual(b2.shouldRotate, false);

  const b3 = recordSubagentUse(bigWorkerId, 'BIG');
  assert.strictEqual(b3.turnCount, 3);
  assert.strictEqual(b3.shouldRotate, true);
  assert.strictEqual(shouldRotateWorker(bigWorkerId), true);

  resetWorkerUsage(bigWorkerId);
});

test('governance: mixed BIG then SMALL turns stay monotonically rotated and persist per-type counts', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-gov-mixed-');
  const workerId = 'worker_mixed_3big_1small';

  assert.strictEqual(recordSubagentUse(workerId, 'BIG').shouldRotate, false);
  assert.strictEqual(recordSubagentUse(workerId, 'BIG').shouldRotate, false);
  const turn3 = recordSubagentUse(workerId, 'BIG');
  assert.strictEqual(turn3.shouldRotate, true);
  assert.strictEqual(turn3.bigTurns, 3);
  assert.strictEqual(turn3.smallTurns, 0);
  assert.strictEqual(turn3.budgetUsedPercent, 100);

  // Follow-up SMALL turn must never flip shouldRotate back to false
  const turn4 = recordSubagentUse(workerId, 'SMALL');
  assert.strictEqual(turn4.turnCount, 4);
  assert.strictEqual(turn4.bigTurns, 3);
  assert.strictEqual(turn4.smallTurns, 1);
  assert.strictEqual(turn4.taskType, 'SMALL');
  assert.strictEqual(turn4.limit, 10);
  assert.strictEqual(turn4.budgetUsedPercent, 110);
  assert.strictEqual(turn4.shouldRotate, true);

  assert.strictEqual(shouldRotateWorker(workerId), true);

  const usage = getWorkerUsage(workerId);
  assert.strictEqual(usage.agentId, workerId);
  assert.strictEqual(usage.turnCount, 4);
  assert.strictEqual(usage.bigTurns, 3);
  assert.strictEqual(usage.smallTurns, 1);
  assert.strictEqual(usage.taskType, 'SMALL');
  assert.strictEqual(usage.limit, 10);
  assert.strictEqual(usage.budgetUsedPercent, 110);
  assert.strictEqual(usage.shouldRotate, true);

  // Verify persisted schema in registry/reuse-tracker.json
  const trackerPath = path.join(meshDir, 'registry', 'reuse-tracker.json');
  const persisted = JSON.parse(fs.readFileSync(trackerPath, 'utf8'));
  assert.strictEqual(persisted[workerId].turnCount, 4);
  assert.strictEqual(persisted[workerId].bigTurns, 3);
  assert.strictEqual(persisted[workerId].smallTurns, 1);
  assert.strictEqual(persisted[workerId].taskType, 'SMALL');
  assert.strictEqual(persisted[workerId].history.length, 4);
});

test('governance: weighted budget allows 1 BIG + 6 SMALL (93%) and rotates on 7th SMALL (103%)', (t) => {
  withIsolatedMeshEnv(t, 'intercom-gov-weighted-');
  const workerId = 'worker_1big_7small';

  const t1 = recordSubagentUse(workerId, 'BIG');
  assert.strictEqual(t1.bigTurns, 1);
  assert.strictEqual(t1.smallTurns, 0);
  assert.strictEqual(t1.budgetUsedPercent, 33);
  assert.strictEqual(t1.shouldRotate, false);

  for (let i = 1; i <= 6; i++) {
    const res = recordSubagentUse(workerId, 'SMALL');
    assert.strictEqual(res.bigTurns, 1);
    assert.strictEqual(res.smallTurns, i);
    assert.strictEqual(res.shouldRotate, false);
    assert.strictEqual(shouldRotateWorker(workerId), false);
  }

  const atSixSmall = getWorkerUsage(workerId);
  assert.strictEqual(atSixSmall.turnCount, 7);
  assert.strictEqual(atSixSmall.bigTurns, 1);
  assert.strictEqual(atSixSmall.smallTurns, 6);
  assert.strictEqual(atSixSmall.budgetUsedPercent, 93);
  assert.strictEqual(atSixSmall.shouldRotate, false);

  // 7th SMALL turn pushes weighted budget to 31/30 (103%)
  const atSevenSmall = recordSubagentUse(workerId, 'SMALL');
  assert.strictEqual(atSevenSmall.turnCount, 8);
  assert.strictEqual(atSevenSmall.bigTurns, 1);
  assert.strictEqual(atSevenSmall.smallTurns, 7);
  assert.strictEqual(atSevenSmall.budgetUsedPercent, 103);
  assert.strictEqual(atSevenSmall.shouldRotate, true);
  assert.strictEqual(shouldRotateWorker(workerId), true);
  assert.strictEqual(getWorkerUsage(workerId).shouldRotate, true);
});

test('governance: alternating 5 BIG and 4 SMALL turns remain monotonically rotated once cap is reached', (t) => {
  withIsolatedMeshEnv(t, 'intercom-gov-alternating-');

  // Sequence starting with 3 BIG turns then alternating (5 BIG, 4 SMALL total)
  const frontLoaded = ['BIG', 'BIG', 'BIG', 'SMALL', 'BIG', 'SMALL', 'BIG', 'SMALL', 'SMALL'];
  const w1 = 'worker_alt_front';
  let rotatedSeen = false;
  frontLoaded.forEach((taskType, idx) => {
    const res = recordSubagentUse(w1, taskType);
    if (idx >= 2) {
      assert.strictEqual(res.shouldRotate, true, `front-loaded turn ${idx + 1} (${taskType}) must rotate`);
      assert.strictEqual(shouldRotateWorker(w1), true);
      assert.strictEqual(getWorkerUsage(w1).shouldRotate, true);
    }
    if (rotatedSeen) {
      assert.strictEqual(res.shouldRotate, true, 'shouldRotate must never flip back to false');
    }
    if (res.shouldRotate) rotatedSeen = true;
  });

  // Strict alternating 5 BIG and 4 SMALL (B, S, B, S, B, S, B, S, B)
  const alternating = ['BIG', 'SMALL', 'BIG', 'SMALL', 'BIG', 'SMALL', 'BIG', 'SMALL', 'BIG'];
  const w2 = 'worker_alt_strict';
  let w2Rotated = false;
  alternating.forEach((taskType, idx) => {
    const res = recordSubagentUse(w2, taskType);
    if (idx < 4) {
      assert.strictEqual(res.shouldRotate, false, `strict alternating turn ${idx + 1} should not rotate yet`);
    } else {
      assert.strictEqual(res.shouldRotate, true, `strict alternating turn ${idx + 1} (${taskType}) must rotate`);
      assert.strictEqual(shouldRotateWorker(w2), true);
      assert.strictEqual(getWorkerUsage(w2).shouldRotate, true);
    }
    if (w2Rotated) {
      assert.strictEqual(res.shouldRotate, true, 'shouldRotate must remain monotonically true');
    }
    if (res.shouldRotate) w2Rotated = true;
  });

  const finalUsage = getWorkerUsage(w2);
  assert.strictEqual(finalUsage.bigTurns, 5);
  assert.strictEqual(finalUsage.smallTurns, 4);
  assert.strictEqual(finalUsage.turnCount, 9);
  assert.strictEqual(finalUsage.shouldRotate, true);
});

test('governance: honors dynamic INTERCOM_REUSE_LIMIT_SMALL and INTERCOM_REUSE_LIMIT_BIG on read and write', (t) => {
  withIsolatedMeshEnv(t, 'intercom-gov-dynamic-');
  const prevSmall = process.env.INTERCOM_REUSE_LIMIT_SMALL;
  const prevBig = process.env.INTERCOM_REUSE_LIMIT_BIG;
  t.after(() => {
    if (prevSmall === undefined) delete process.env.INTERCOM_REUSE_LIMIT_SMALL;
    else process.env.INTERCOM_REUSE_LIMIT_SMALL = prevSmall;
    if (prevBig === undefined) delete process.env.INTERCOM_REUSE_LIMIT_BIG;
    else process.env.INTERCOM_REUSE_LIMIT_BIG = prevBig;
  });

  process.env.INTERCOM_REUSE_LIMIT_BIG = '2';
  process.env.INTERCOM_REUSE_LIMIT_SMALL = '5';

  const workerId = 'worker_dynamic_limits';
  recordSubagentUse(workerId, 'BIG'); // 1/2 = 50%
  recordSubagentUse(workerId, 'SMALL'); // 1/2 + 1/5 = 70%
  const t3 = recordSubagentUse(workerId, 'SMALL'); // 1/2 + 2/5 = 90%
  assert.strictEqual(t3.budgetUsedPercent, 90);
  assert.strictEqual(t3.shouldRotate, false);
  assert.strictEqual(shouldRotateWorker(workerId), false);

  // Dynamically tightening SMALL limit to 4 pushes 1/2 + 2/4 = 100% on read without writing
  process.env.INTERCOM_REUSE_LIMIT_SMALL = '4';
  assert.strictEqual(shouldRotateWorker(workerId), true);
  const readAfterTighten = getWorkerUsage(workerId);
  assert.strictEqual(readAfterTighten.budgetUsedPercent, 100);
  assert.strictEqual(readAfterTighten.shouldRotate, true);

  // Relaxing limits back to 4 BIG / 10 SMALL lowers budget to 45% on read
  process.env.INTERCOM_REUSE_LIMIT_BIG = '4';
  process.env.INTERCOM_REUSE_LIMIT_SMALL = '10';
  assert.strictEqual(shouldRotateWorker(workerId), false);
  const readAfterRelax = getWorkerUsage(workerId);
  assert.strictEqual(readAfterRelax.budgetUsedPercent, 45);
  assert.strictEqual(readAfterRelax.shouldRotate, false);
});

test('governance: backfills legacy reuse-tracker.json records from history or taskType fallback', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-gov-legacy-');
  const regDir = path.join(meshDir, 'registry');
  fs.mkdirSync(regDir, { recursive: true });
  const trackerPath = path.join(regDir, 'reuse-tracker.json');

  // Legacy records without bigTurns / smallTurns
  const legacyData = {
    legacy_with_history: {
      turnCount: 4,
      taskType: 'SMALL',
      history: [
        { timestamp: '2026-01-01T00:00:01.000Z', taskType: 'BIG', turn: 1 },
        { timestamp: '2026-01-01T00:00:02.000Z', taskType: 'BIG', turn: 2 },
        { timestamp: '2026-01-01T00:00:03.000Z', taskType: 'BIG', turn: 3 },
        { timestamp: '2026-01-01T00:00:04.000Z', taskType: 'SMALL', turn: 4 }
      ]
    },
    legacy_no_history_big: {
      turnCount: 3,
      taskType: 'BIG'
    },
    legacy_no_history_small: {
      turnCount: 5,
      taskType: 'SMALL'
    }
  };
  fs.writeFileSync(trackerPath, JSON.stringify(legacyData, null, 2));

  // Record with mixed history (3 BIG + 1 SMALL) must evaluate as rotated
  assert.strictEqual(shouldRotateWorker('legacy_with_history'), true);
  const histUsage = getWorkerUsage('legacy_with_history');
  assert.strictEqual(histUsage.bigTurns, 3);
  assert.strictEqual(histUsage.smallTurns, 1);
  assert.strictEqual(histUsage.budgetUsedPercent, 110);
  assert.strictEqual(histUsage.shouldRotate, true);

  // Recording a new SMALL turn backfills and persists bigTurns/smallTurns
  const nextTurn = recordSubagentUse('legacy_with_history', 'SMALL');
  assert.strictEqual(nextTurn.turnCount, 5);
  assert.strictEqual(nextTurn.bigTurns, 3);
  assert.strictEqual(nextTurn.smallTurns, 2);
  assert.strictEqual(nextTurn.budgetUsedPercent, 120);
  assert.strictEqual(nextTurn.shouldRotate, true);

  const persisted = JSON.parse(fs.readFileSync(trackerPath, 'utf8'));
  assert.strictEqual(persisted.legacy_with_history.bigTurns, 3);
  assert.strictEqual(persisted.legacy_with_history.smallTurns, 2);

  // Records without history fall back to turnCount under taskType
  assert.strictEqual(shouldRotateWorker('legacy_no_history_big'), true);
  const bigFallback = getWorkerUsage('legacy_no_history_big');
  assert.strictEqual(bigFallback.bigTurns, 3);
  assert.strictEqual(bigFallback.smallTurns, 0);
  assert.strictEqual(bigFallback.shouldRotate, true);

  assert.strictEqual(shouldRotateWorker('legacy_no_history_small'), false);
  const smallFallback = getWorkerUsage('legacy_no_history_small');
  assert.strictEqual(smallFallback.bigTurns, 0);
  assert.strictEqual(smallFallback.smallTurns, 5);
  assert.strictEqual(smallFallback.budgetUsedPercent, 50);
  assert.strictEqual(smallFallback.shouldRotate, false);
});

test('governance: shouldRotateWorker supports metadata objects with bigTurns/smallTurns and legacy turnCount/taskType', (t) => {
  withIsolatedMeshEnv(t, 'intercom-gov-meta-');

  // Optional bigTurns / smallTurns metadata
  assert.strictEqual(shouldRotateWorker({ bigTurns: 1, smallTurns: 6 }), false);
  assert.strictEqual(shouldRotateWorker({ bigTurns: 1, smallTurns: 7 }), true);
  assert.strictEqual(shouldRotateWorker({ bigTurns: 3, smallTurns: 1, turnCount: 4, taskType: 'SMALL' }), true);
  assert.strictEqual(shouldRotateWorker({ bigTurns: 3 }), true);
  assert.strictEqual(shouldRotateWorker({ smallTurns: 9 }), false);
  assert.strictEqual(shouldRotateWorker({ smallTurns: 10 }), true);

  // Legacy turnCount / taskType fallback
  assert.strictEqual(shouldRotateWorker({ turnCount: 2, taskType: 'BIG' }), false);
  assert.strictEqual(shouldRotateWorker({ turnCount: 3, taskType: 'BIG' }), true);
  assert.strictEqual(shouldRotateWorker({ turnCount: 9, taskType: 'SMALL' }), false);
  assert.strictEqual(shouldRotateWorker({ turnCount: 10, taskType: 'SMALL' }), true);
  assert.strictEqual(shouldRotateWorker({}), false);
});

test('governance: CLI intercom governance check displays per-type turns and weighted budget usage', (t) => {
  const { env } = withIsolatedMeshEnv(t, 'intercom-gov-cli-');
  const workerId = 'worker_cli_mixed';

  recordSubagentUse(workerId, 'BIG');
  recordSubagentUse(workerId, 'BIG');
  recordSubagentUse(workerId, 'BIG');
  recordSubagentUse(workerId, 'SMALL');

  const cliBin = path.resolve(__dirname, '..', 'bin', 'intercom.js');
  const stdout = execFileSync(process.execPath, [cliBin, 'governance', 'check', workerId], {
    env,
    encoding: 'utf8'
  });

  assert.ok(stdout.includes(`GOVERNANCE USAGE CARD: ${workerId}`));
  assert.ok(stdout.includes('BIG: 3/3'));
  assert.ok(stdout.includes('SMALL: 1/10'));
  assert.ok(stdout.includes('Budget Used   : 110%'));
  assert.ok(stdout.includes('Should Rotate : YES (Cap Reached)'));
});
