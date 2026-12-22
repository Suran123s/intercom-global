/**
 * test/mailbox-compact.test.js
 *
 * Milestone 1 Mailbox Compaction Command & Pruner Test Suite.
 * Covers Improvement #20:
 * Implement `intercom compact` CLI command to clean up dead/ephemeral
 * mailboxes in `mesh/inbox/`, archiving read messages and preserving active queues.
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const {
  writeMessage,
  readInbox,
  getInboxDir,
  compactMailboxes,
  acquireLock,
  releaseLock,
  SecurityError
} = require('../src/core/mesh');
const { metrics } = require('../src/core/metrics');
const { createIsolatedMeshEnv } = require('./helpers/isolated-env');

function canCreateSymlinks(dir) {
  const target = path.join(dir, `.sym-target-${Date.now()}`);
  const link = path.join(dir, `.sym-link-${Date.now()}`);
  try {
    fs.writeFileSync(target, 'ok', 'utf8');
    fs.symlinkSync(target, link);
    return true;
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(link); } catch {}
    try { fs.unlinkSync(target); } catch {}
  }
}

describe('Mailbox Compaction & Ephemeral Pruning Suite', () => {
  let iso;
  let testAgent;
  let ephemeralAgent;

  beforeEach(() => {
    iso = createIsolatedMeshEnv('intercom-compact-');
    testAgent = `test-compact-${Date.now()}`;
    ephemeralAgent = `ephemeral-subagent-${Date.now()}`;
  });

  afterEach(() => {
    iso.cleanup();
  });

  test('compactMailboxes prunes empty ephemeral inbox directories', async () => {
    const ephemDir = getInboxDir(ephemeralAgent);
    assert.ok(fs.existsSync(ephemDir), 'Ephemeral inbox dir must exist before compaction');

    const result = await compactMailboxes({ dryRun: false, removeEmpty: true });
    assert.ok(result.prunedDirs >= 1, 'Must report at least 1 pruned empty directory');
    assert.ok(!fs.existsSync(ephemDir), 'Empty ephemeral directory must be removed');
  });

  test('compactMailboxes preserves mailboxes containing unread messages', async () => {
    await writeMessage(testAgent, {
      sender: 'orchestrator',
      recipient: testAgent,
      body: 'Keep this message active'
    });

    const inboxBefore = await readInbox(testAgent);
    assert.equal(inboxBefore.length, 1);

    await compactMailboxes({ dryRun: false });
    const inboxAfter = await readInbox(testAgent);

    assert.equal(inboxAfter.length, 1, 'Active unread messages must not be pruned');
  });

  test('compactMailboxes dry-run reports pruned candidates without disk deletions', async () => {
    const dryAgent = `dry-agent-${Date.now()}`;
    const dryDir = getInboxDir(dryAgent);

    const result = await compactMailboxes({ dryRun: true, removeEmpty: true });
    assert.equal(result.dryRun, true);
    assert.ok(fs.existsSync(dryDir), 'Dry-run must not delete directory from disk');
  });

  test('CLI intercom compact runs cleanly and outputs structured summary', () => {
    const cliPath = path.join(__dirname, '../bin/intercom.js');
    const child = spawnSync(process.execPath, [cliPath, 'compact', '--dry-run'], {
      encoding: 'utf8',
      timeout: 15000,
      env: iso.env
    });

    assert.equal(child.status, 0, `CLI compact must exit with 0 (stderr: ${child.stderr})`);
    assert.match(child.stdout, /compact|pruned|mailboxes/i);
  });

  test('compactMailboxes fails fast with SecurityError when meshDir itself is a symlink', async (t) => {
    if (!canCreateSymlinks(iso.root)) {
      t.skip('Symlinks not supported in this environment');
      return;
    }
    const realTarget = path.join(iso.root, 'external-mesh-target');
    const symMeshDir = path.join(iso.root, 'symlinked-mesh');
    fs.mkdirSync(realTarget, { recursive: true });
    fs.symlinkSync(realTarget, symMeshDir, 'dir');

    await assert.rejects(
      () => compactMailboxes({ meshDir: symMeshDir, dryRun: false }),
      (err) => err instanceof SecurityError
    );
    assert.ok(fs.existsSync(realTarget), 'External meshDir target must remain intact');
  });

  test('compactMailboxes blocks symlinked stores, mailboxes, .tmp, and .json files while compacting legitimate siblings', async (t) => {
    if (!canCreateSymlinks(iso.root)) {
      t.skip('Symlinks not supported in this environment');
      return;
    }

    const meshDir = iso.meshDir;
    const externalDir = path.join(iso.root, 'external-victims');
    const externalEmptyDir = path.join(externalDir, 'empty-dir');
    const externalTmp = path.join(externalDir, 'victim.tmp');
    const externalJson = path.join(externalDir, 'victim.json');
    const externalStoreDir = path.join(externalDir, 'store-dir');
    const externalStoreTmp = path.join(externalStoreDir, 'store-victim.tmp');
    const externalStoreJson = path.join(externalStoreDir, 'store-victim.json');

    fs.mkdirSync(externalEmptyDir, { recursive: true });
    fs.mkdirSync(externalStoreDir, { recursive: true });
    fs.writeFileSync(externalTmp, 'do not delete tmp', 'utf8');
    fs.writeFileSync(externalJson, JSON.stringify({ id: 'victim', enqueuedAt: '2020-01-01T00:00:00.000Z' }), 'utf8');
    fs.writeFileSync(externalStoreTmp, 'do not delete store tmp', 'utf8');
    fs.writeFileSync(externalStoreJson, JSON.stringify({ id: 'store-victim', status: 'COMPLETED', completedAt: '2020-01-01T00:00:00.000Z' }), 'utf8');

    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    for (const p of [externalTmp, externalJson, externalStoreTmp, externalStoreJson]) {
      fs.utimesSync(p, oldDate, oldDate);
    }

    // 1. Inbox: symlinked mailbox dir + legitimate sibling mailbox with symlinked .tmp & real stale .tmp
    const inboxBase = path.join(meshDir, 'inbox');
    const legitMailbox = path.join(inboxBase, 'legit_agent');
    fs.mkdirSync(legitMailbox, { recursive: true });
    fs.symlinkSync(externalEmptyDir, path.join(inboxBase, 'symlink_agent'), 'dir');
    fs.symlinkSync(externalTmp, path.join(legitMailbox, 'planted.tmp'));
    const legitStaleTmp = path.join(legitMailbox, 'legit_stale.tmp');
    fs.writeFileSync(legitStaleTmp, 'stale temp', 'utf8');
    fs.utimesSync(legitStaleTmp, oldDate, oldDate);

    // 2. Channels: symlinked store dir -> skipped without aborting siblings
    fs.symlinkSync(externalStoreDir, path.join(meshDir, 'channels'), 'dir');

    // 3. Archive: symlinked date dir + legitimate expired date dir
    const archiveDir = path.join(meshDir, 'archive');
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.symlinkSync(externalEmptyDir, path.join(archiveDir, '2020-01-01'), 'dir');
    const legitArchiveDir = path.join(archiveDir, '2020-01-02');
    fs.mkdirSync(legitArchiveDir, { recursive: true });
    fs.writeFileSync(path.join(legitArchiveDir, 'old.json'), '{}', 'utf8');

    // 4. Handoffs: symlinked .tmp and .json files
    const handoffsDir = path.join(meshDir, 'handoffs');
    fs.mkdirSync(handoffsDir, { recursive: true });
    fs.symlinkSync(externalTmp, path.join(handoffsDir, 'planted.tmp'));
    fs.symlinkSync(externalStoreJson, path.join(handoffsDir, 'planted.json'));

    // 5. DLQ: symlinked .json and .tmp + legitimate corrupt non-symlink .json
    const dlqDir = path.join(meshDir, 'dlq');
    fs.mkdirSync(dlqDir, { recursive: true });
    fs.symlinkSync(externalJson, path.join(dlqDir, 'planted_dlq.json'));
    fs.symlinkSync(externalTmp, path.join(dlqDir, 'planted_dlq.tmp'));
    const corruptDlq = path.join(dlqDir, 'corrupt_real.json');
    fs.writeFileSync(corruptDlq, '{corrupt json', 'utf8');
    fs.utimesSync(corruptDlq, oldDate, oldDate);

    // 6. Poison DLQ: symlinked .json + legitimate expired .json
    const poisonDir = path.join(dlqDir, 'poison');
    fs.mkdirSync(poisonDir, { recursive: true });
    fs.symlinkSync(externalJson, path.join(poisonDir, 'planted_poison.json'));
    const realOldPoison = path.join(poisonDir, 'real_old_poison.json');
    fs.writeFileSync(realOldPoison, JSON.stringify({ id: 'real_old_poison', enqueuedAt: '2020-01-01T00:00:00.000Z' }), 'utf8');
    fs.utimesSync(realOldPoison, oldDate, oldDate);

    // Target a symlinked mailbox explicitly -> must not touch externalEmptyDir
    const targetReport = await compactMailboxes({
      meshDir,
      targetMailbox: 'symlink_agent',
      dryRun: false,
      tempTtlMs: 0
    });
    assert.equal(targetReport.examined, 0);
    assert.ok(fs.existsSync(externalEmptyDir), 'External empty dir must survive targetMailbox compaction');

    // Full compaction across all stores
    const report = await compactMailboxes({
      meshDir,
      dryRun: false,
      tempTtlMs: 0,
      dlqTtlMs: 1000,
      poisonDlqTtlMs: 1000,
      archiveRetentionMs: 1000
    });

    // All external targets must remain completely untouched
    assert.ok(fs.existsSync(externalEmptyDir), 'External empty directory must survive');
    assert.ok(fs.existsSync(externalTmp), 'External .tmp file must survive');
    assert.ok(fs.existsSync(externalJson), 'External .json file must survive (SecurityError not swallowed in DLQ)');
    assert.ok(fs.existsSync(externalStoreTmp), 'External store .tmp must survive');
    assert.ok(fs.existsSync(externalStoreJson), 'External store .json must survive');

    // Legitimate sibling items must still be compacted
    assert.equal(fs.existsSync(legitStaleTmp), false, 'Legitimate stale .tmp must be pruned');
    assert.equal(fs.existsSync(legitArchiveDir), false, 'Legitimate old archive dir must be pruned');
    assert.equal(fs.existsSync(corruptDlq), false, 'Legitimate corrupt non-symlink DLQ JSON must still age out');
    assert.equal(fs.existsSync(realOldPoison), false, 'Legitimate expired poison JSON must be pruned');
    assert.equal(report.prunedArchiveDirs, 1);
    assert.equal(report.prunedDlqFiles, 1);
    assert.equal(report.prunedPoisonDlqFiles, 1);
  });

  test('compactMailboxes records intercom_channel_trimmed_messages_total only on non-dry-run trims', async () => {
    const meshDir = iso.meshDir;
    const chanName = `metrics_trim_${Date.now()}`;
    const channelsDir = path.join(meshDir, 'channels');
    fs.mkdirSync(channelsDir, { recursive: true });
    const chanFile = path.join(channelsDir, `${chanName}.jsonl`);

    const lines = [];
    const baseMs = Date.now() - 250000;
    for (let i = 0; i < 250; i++) {
      lines.push(JSON.stringify({
        id: `m_${i}`,
        from: 'tester',
        channel: `#${chanName}`,
        message: `msg ${i}`,
        timestamp: new Date(baseMs + i * 1000).toISOString()
      }));
    }
    fs.writeFileSync(chanFile, lines.join('\n') + '\n', 'utf8');

    // Dry-run must NOT emit channel trim metric
    const dryReport = await compactMailboxes({
      meshDir,
      dryRun: true,
      channelMaxMessages: 100
    });
    assert.equal(dryReport.trimmedChannelMessages, 150);
    const promAfterDry = await metrics.formatPrometheusAsync({ meshDir, forceRefresh: true });
    assert.equal(
      promAfterDry.includes(`intercom_channel_trimmed_messages_total{channel="#${chanName}"}`),
      false,
      'dryRun must not record channel trim metrics'
    );

    // Live compaction MUST record channel trim metric with normalized #<channel> label
    const liveReport = await compactMailboxes({
      meshDir,
      dryRun: false,
      channelMaxMessages: 100
    });
    assert.equal(liveReport.trimmedChannelMessages, 150);
    const promAfterLive = await metrics.formatPrometheusAsync({ meshDir, forceRefresh: true });
    assert.ok(
      promAfterLive.includes(`intercom_channel_trimmed_messages_total{channel="#${chanName}"} 150`),
      `Expected Prometheus output to include trimmed metric for #${chanName}`
    );
  });

  test('compactMailboxes prunes expired and over-cap files in mesh/dlq/poison/ and updates poison gauge', async () => {
    const meshDir = iso.meshDir;
    const poisonDir = path.join(meshDir, 'dlq', 'poison');
    fs.mkdirSync(poisonDir, { recursive: true });

    const oldDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    // 3 expired poison files
    for (let i = 0; i < 3; i++) {
      const p = path.join(poisonDir, `expired_poison_${i}.json`);
      fs.writeFileSync(p, JSON.stringify({
        id: `expired_poison_${i}`,
        enqueuedAt: new Date(Date.now() - (10 + i) * 24 * 60 * 60 * 1000).toISOString()
      }), 'utf8');
      fs.utimesSync(p, oldDate, oldDate);
    }

    // 4 recent poison files (maxCount = 2 -> oldest 2 pruned)
    for (let i = 0; i < 4; i++) {
      const p = path.join(poisonDir, `recent_poison_${i}.json`);
      fs.writeFileSync(p, JSON.stringify({
        id: `recent_poison_${i}`,
        enqueuedAt: new Date(Date.now() - (4000 - i * 500)).toISOString()
      }), 'utf8');
    }

    // 1 stale .tmp file in poison/
    const staleTmp = path.join(poisonDir, 'orphan_poison.tmp');
    fs.writeFileSync(staleTmp, 'orphan', 'utf8');
    fs.utimesSync(staleTmp, oldDate, oldDate);

    // Dry run
    const dryReport = await compactMailboxes({
      meshDir,
      dryRun: true,
      tempTtlMs: 0,
      poisonDlqTtlMs: 24 * 60 * 60 * 1000,
      poisonDlqMaxCount: 2
    });
    assert.equal(dryReport.prunedPoisonDlqFiles, 5);
    assert.equal(dryReport.prunedTempFiles, 1);
    assert.ok(dryReport.reclaimedBytes > 0);
    assert.equal(fs.readdirSync(poisonDir).length, 8, 'dryRun must not unlink poison files');

    // Live run
    const liveReport = await compactMailboxes({
      meshDir,
      dryRun: false,
      tempTtlMs: 0,
      poisonDlqTtlMs: 24 * 60 * 60 * 1000,
      poisonDlqMaxCount: 2
    });
    assert.equal(liveReport.prunedPoisonDlqFiles, 5);
    assert.equal(liveReport.prunedTempFiles, 1);
    assert.ok(liveReport.reclaimedBytes > 0);

    const remaining = fs.readdirSync(poisonDir).sort();
    assert.deepEqual(remaining, ['recent_poison_2.json', 'recent_poison_3.json']);

    const gauges = await metrics.gatherFilesystemGauges(meshDir, { forceRefresh: true });
    assert.equal(gauges.dlqPoisonCount, 2);
  });

  test('compactMailboxes batches DLQ deletions with short lock holds and protects concurrently claimed entries', async () => {
    const meshDir = iso.meshDir;
    const dlqDir = path.join(meshDir, 'dlq');
    fs.mkdirSync(dlqDir, { recursive: true });

    const oldIso = '2020-01-01T00:00:00.000Z';
    const oldDate = new Date(oldIso);
    const totalFiles = 120;
    for (let i = 0; i < totalFiles; i++) {
      const p = path.join(dlqDir, `dlq_batch_${i}.json`);
      fs.writeFileSync(p, JSON.stringify({
        id: `dlq_batch_${i}`,
        enqueuedAt: oldIso,
        failureReason: 'EXPIRED_TTL'
      }), 'utf8');
      fs.utimesSync(p, oldDate, oldDate);
    }

    const startMs = Date.now();
    const report = await compactMailboxes({
      meshDir,
      dryRun: false,
      dlqTtlMs: 1000,
      dlqCompactBatchSize: 25
    });
    const elapsedMs = Date.now() - startMs;

    assert.equal(report.prunedDlqFiles, totalFiles);
    assert.equal(fs.readdirSync(dlqDir).filter((f) => f.endsWith('.json')).length, 0);
    assert.ok(elapsedMs < 5000, `Batched DLQ compaction should complete quickly (took ${elapsedMs}ms)`);

    // Verify LockTimeoutError on dlq_storage records 'dlq' in skippedLocked without crashing
    const extraPath = path.join(dlqDir, 'locked_candidate.json');
    fs.writeFileSync(extraPath, JSON.stringify({ id: 'locked_candidate', enqueuedAt: oldIso }), 'utf8');
    fs.utimesSync(extraPath, oldDate, oldDate);

    const handle = await acquireLock('dlq_storage', { ttlMs: 5000, timeoutMs: 2000, meshDir });
    try {
      const lockedReport = await compactMailboxes({
        meshDir,
        dryRun: false,
        dlqTtlMs: 1000
      });
      assert.ok(lockedReport.skippedLocked.includes('dlq'));
      assert.equal(lockedReport.prunedDlqFiles, 0);
      assert.equal(fs.existsSync(extraPath), true);
    } finally {
      await releaseLock(handle);
    }
  });
});
