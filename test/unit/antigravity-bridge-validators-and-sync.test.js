const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  validateMessageId,
  resolveContainedPath,
  startAutoSyncDaemon,
  routeMessageToAntigravity,
  syncDualMailboxesSync,
  getDualMailboxDirs
} = require('../../src/bridges/antigravity-bridge');
const { recordAckTombstone, SecurityError } = require('../../src/core/mesh');
const { withIsolatedMeshEnv, waitForCondition } = require('../helpers/isolated-env');

describe('src/bridges/antigravity-bridge.js validators, auto-sync daemon, legacy dual-write, and sync error paths', () => {
  test('validateMessageId accepts valid IDs and rejects adversarial inputs with SecurityError', () => {
    assert.equal(validateMessageId('msg_123-abc'), 'msg_123-abc');
    assert.equal(validateMessageId('A1'), 'A1');

    const invalidInputs = [
      null,
      undefined,
      123,
      {},
      '',
      '   ',
      'msg\0null',
      'dir/file',
      'dir\\file',
      '../escape',
      'a..b',
      '-leading-dash',
      'bad space',
      'CON',
      'NUL',
      'COM1',
      'a'.repeat(129)
    ];

    for (const bad of invalidInputs) {
      assert.throws(
        () => validateMessageId(bad),
        (err) => err instanceof SecurityError && err instanceof Error,
        `Expected SecurityError for validateMessageId(${JSON.stringify(bad)})`
      );
    }
  });

  test('resolveContainedPath resolves contained files and rejects traversal, null bytes, and escapes with SecurityError', (t) => {
    const { root } = withIsolatedMeshEnv(t, 'intercom-ag-path-');
    const jailDir = path.join(root, 'jail');
    fs.mkdirSync(jailDir, { recursive: true });

    const okPath = resolveContainedPath(jailDir, '1700000000000_valid_msg.json');
    assert.equal(okPath, path.join(path.resolve(jailDir), '1700000000000_valid_msg.json'));

    const badFiles = [
      null,
      undefined,
      123,
      '',
      'file\0name.json',
      '../outside.json',
      '../../etc/passwd',
      path.resolve(root, 'outside.json'),
      'sub/../../escape.json'
    ];
    for (const bad of badFiles) {
      assert.throws(
        () => resolveContainedPath(jailDir, bad),
        (err) => err instanceof SecurityError && err instanceof Error,
        `Expected SecurityError for resolveContainedPath(jailDir, ${JSON.stringify(bad)})`
      );
    }
  });

  test('startAutoSyncDaemon executes real-timer ticks, enforces isSyncing overlap guard, and recovers from errors', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-daemon-');
    const workspaceRoot = path.join(root, 'workspace');
    fs.mkdirSync(workspaceRoot, { recursive: true });

    const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
    fs.mkdirSync(globalDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    // 1. Real-timer tick syncs an asymmetric envelope between dual mailboxes
    const envFile = `${Date.now()}_autosync_tick.json`;
    fs.writeFileSync(
      path.join(globalDir, envFile),
      JSON.stringify({ id: 'autosync_tick', payload: { message: 'hello' } }),
      'utf8'
    );

    const realDaemon = startAutoSyncDaemon(20, { meshDir, workspaceRoot });
    t.after(() => realDaemon.stop());
    await waitForCondition(() => fs.existsSync(path.join(workspaceDir, envFile)), 800, 15);
    realDaemon.stop();
    assert.ok(fs.existsSync(path.join(workspaceDir, envFile)));

    // 2. Overlap guard: while first syncFn call is pending across multiple ticks, second call must not start
    let callCount = 0;
    let releaseFirst = null;
    const overlapDaemon = startAutoSyncDaemon(15, {
      syncFn: () => {
        callCount += 1;
        if (callCount === 1) {
          return new Promise((resolve) => {
            releaseFirst = resolve;
          });
        }
        return Promise.resolve();
      }
    });
    t.after(() => overlapDaemon.stop());

    await waitForCondition(() => callCount === 1, 500, 10);
    // Wait ~60ms (~4 ticks) while first promise is still pending
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(callCount, 1, 'isSyncing guard must prevent overlapping sync invocations');

    releaseFirst();
    await waitForCondition(() => callCount >= 2, 500, 10);
    overlapDaemon.stop();
    assert.ok(callCount >= 2, 'Sync should resume after previous run completes');

    // 3. Error recovery: thrown error is caught and isSyncing resets in finally
    let errorAttempts = 0;
    const errDaemon = startAutoSyncDaemon(15, {
      syncFn: async () => {
        errorAttempts += 1;
        throw new Error('simulated auto-sync failure');
      }
    });
    t.after(() => errDaemon.stop());

    await waitForCondition(() => errorAttempts >= 2, 500, 10);
    errDaemon.stop();
    assert.ok(errorAttempts >= 2, 'isSyncing must reset after error so subsequent ticks run');
  });

  test('routeMessageToAntigravity dual-writes to legacy antigravity.json and handles corrupt legacy JSON gracefully', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-legacy-');
    const workspaceRoot = path.join(root, 'workspace');
    fs.mkdirSync(workspaceRoot, { recursive: true });

    const legacyPath = path.join(meshDir, 'antigravity.json');
    fs.writeFileSync(legacyPath, JSON.stringify([{ id: 'seed_1', from: 'init', message: 'seed', read: false }]), 'utf8');

    const receipt = await routeMessageToAntigravity(
      { id: 'legacy_msg_1', sender: 'tester', message: 'Dual-write payload' },
      { meshDir, workspaceRoot }
    );
    assert.equal(receipt.success, true);
    assert.equal(receipt.messageId, 'legacy_msg_1');

    const legacyList = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
    assert.equal(legacyList.length, 2);
    assert.equal(legacyList[1].id, 'legacy_msg_1');
    assert.equal(legacyList[1].from, 'tester');
    assert.equal(legacyList[1].message, 'Dual-write payload');
    assert.equal(legacyList[1].read, false);

    // Corrupt legacy file triggers legacy_write_error catch path without failing dual-mailbox delivery
    fs.writeFileSync(legacyPath, '{corrupt-json', 'utf8');
    const receipt2 = await routeMessageToAntigravity(
      { id: 'legacy_msg_2', sender: 'tester', message: 'Still delivers to discrete mailboxes' },
      { meshDir, workspaceRoot }
    );
    assert.equal(receipt2.success, true);
    assert.ok(receipt2.dualMailboxes.length >= 1);
  });

  test('syncDualMailboxesSync handles unlink and write error paths without crashing', async (t) => {
    const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-ag-sync-err-');
    const workspaceRoot = path.join(root, 'workspace');
    fs.mkdirSync(workspaceRoot, { recursive: true });

    const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir, workspaceRoot });
    fs.mkdirSync(globalDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const now = Date.now();
    // 1. Expired workspace-only envelope -> plan.unlinkWorkspace (reason === 'expired')
    const expiredWsFile = `${now - 60000}_expired_ws.json`;
    const expiredWsPath = path.join(workspaceDir, expiredWsFile);
    fs.writeFileSync(
      expiredWsPath,
      JSON.stringify({
        id: 'expired_ws',
        timestamp: new Date(now - 60000).toISOString(),
        ttl: 1,
        payload: { message: 'expired' }
      }),
      'utf8'
    );

    // 2. Envelope with tombstoned body ID (different from filename ID so it bypasses filename-level fast path)
    // Present in both global & workspace -> plan.unlinkGlobal + plan.unlinkWorkspace (reason === 'tombstoned')
    await recordAckTombstone('antigravity', 'tomb_body_id', { meshDir });
    const tombBodyFile = `${now}_outer_alias.json`;
    const tombGlobalPath = path.join(globalDir, tombBodyFile);
    const tombWsPath = path.join(workspaceDir, tombBodyFile);
    const tombBody = JSON.stringify({ id: 'tomb_body_id', payload: { message: 'already acked' } });
    fs.writeFileSync(tombGlobalPath, tombBody, 'utf8');
    fs.writeFileSync(tombWsPath, tombBody, 'utf8');

    // 3. Asymmetric global-only -> plan.copyToWorkspace
    const copyToWsFile = `${now + 1}_copy_to_ws.json`;
    const copyToWsDest = path.join(workspaceDir, copyToWsFile);
    fs.writeFileSync(
      path.join(globalDir, copyToWsFile),
      JSON.stringify({ id: 'copy_to_ws', payload: { message: 'g->w' } }),
      'utf8'
    );

    // 4. Asymmetric workspace-only -> plan.copyToGlobal
    const copyToGlobalFile = `${now + 2}_copy_to_global.json`;
    const copyToGlobalDest = path.join(globalDir, copyToGlobalFile);
    fs.writeFileSync(
      path.join(workspaceDir, copyToGlobalFile),
      JSON.stringify({ id: 'copy_to_global', payload: { message: 'w->g' } }),
      'utf8'
    );

    // First pass: inject non-SecurityError I/O failures on unlinkSync and renameSync
    const origUnlinkSync = fs.unlinkSync;
    const origRenameSync = fs.renameSync;
    t.after(() => {
      fs.unlinkSync = origUnlinkSync;
      fs.renameSync = origRenameSync;
    });

    const failTargets = new Set([tombGlobalPath, tombWsPath, expiredWsPath]);
    const writeFailTargets = new Set([copyToWsDest, copyToGlobalDest]);

    fs.unlinkSync = (targetPath) => {
      if (failTargets.has(String(targetPath))) {
        const err = new Error('Simulated unlink I/O failure');
        err.code = 'EIO';
        throw err;
      }
      return origUnlinkSync(targetPath);
    };
    fs.renameSync = (src, dest) => {
      if (writeFailTargets.has(String(dest))) {
        const err = new Error('Simulated write rename I/O failure');
        err.code = 'EIO';
        throw err;
      }
      return origRenameSync(src, dest);
    };

    const errReport = syncDualMailboxesSync({ meshDir, workspaceRoot });
    assert.equal(errReport.syncedCount, 0);
    assert.equal(errReport.prunedTombstoned, 0);
    assert.equal(errReport.prunedExpired, 0);

    // Restore fs methods and verify second pass succeeds cleanly on all 4 plan actions
    fs.unlinkSync = origUnlinkSync;
    fs.renameSync = origRenameSync;

    const okReport = syncDualMailboxesSync({ meshDir, workspaceRoot });
    assert.equal(okReport.prunedExpired, 1);
    assert.equal(okReport.prunedTombstoned, 2);
    assert.equal(okReport.copiedToWorkspace, 1);
    assert.equal(okReport.copiedToGlobal, 1);
    assert.equal(okReport.syncedCount, 2);
    assert.equal(fs.existsSync(expiredWsPath), false);
    assert.equal(fs.existsSync(tombGlobalPath), false);
    assert.equal(fs.existsSync(tombWsPath), false);
    assert.equal(fs.existsSync(copyToWsDest), true);
    assert.equal(fs.existsSync(copyToGlobalDest), true);
  });
});
