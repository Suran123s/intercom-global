const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  readInbox,
  readInboxSync,
  readInboxAsync,
  waitForUnread,
  writeMessage,
  writeInbox,
  getInboxFile,
  clearMeshCache,
  getMeshCacheStats,
  safeReadFile,
  SecurityError
} = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const { createIsolatedMeshEnv } = require('./helpers/isolated-env');

function seedDiscreteInbox(meshDir, agentName, count, baseTs = 1700000000000) {
  const inboxDir = path.join(meshDir, 'inbox', agentName);
  fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
  const expectedIds = [];
  for (let i = 0; i < count; i++) {
    const ts = baseTs + i * 10;
    const id = `msg-${String(i).padStart(4, '0')}`;
    expectedIds.push(id);
    const filePath = path.join(inboxDir, `${ts}_${id}.json`);
    const envelope = {
      id,
      sender: 'coordinator',
      recipient: agentName,
      type: 'task_dispatch',
      priority: 'NORMAL',
      timestamp: new Date(ts).toISOString(),
      payload: { message: `Payload #${i}`, seq: i }
    };
    fs.writeFileSync(filePath, JSON.stringify(envelope), { encoding: 'utf8', mode: 0o600 });
  }
  return { inboxDir, expectedIds };
}

async function measureEventLoopLag(fn) {
  let lastTick = performance.now();
  let maxGapMs = 0;
  let ticks = 0;
  const interval = setInterval(() => {
    const now = performance.now();
    const gap = now - lastTick;
    if (gap > maxGapMs) maxGapMs = gap;
    lastTick = now;
    ticks++;
  }, 1);

  const start = performance.now();
  try {
    const result = await fn();
    const durationMs = performance.now() - start;
    return { result, durationMs, maxGapMs, ticks };
  } finally {
    clearInterval(interval);
  }
}

describe('Async Inbox Reads Regression Suite', () => {
  test('readInboxAsync handles 300 cold messages with event-loop yielding, deterministic order, and cache population', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-async-cold-');
    t.after(() => iso.cleanup());

    const agent = 'cold_async_worker';
    const { expectedIds } = seedDiscreteInbox(iso.meshDir, agent, 300);

    // Warm up JIT/libuv on a 1-message read, then clear caches for a true cold 300-message read
    await readInboxAsync(agent, { meshDir: iso.meshDir, limit: 1 });
    clearMeshCache();
    await new Promise((r) => setTimeout(r, 5));

    const { result, ticks } = await measureEventLoopLag(() =>
      readInboxAsync(agent, { meshDir: iso.meshDir })
    );

    assert.equal(result.length, 300, 'Expected all 300 cold messages');
    assert.deepStrictEqual(
      result.map((m) => m.id),
      expectedIds,
      'Expected deterministic chronological ascending order'
    );
    assert.ok(
      ticks >= 5,
      `Expected event loop to yield repeatedly during 300-message cold readInboxAsync, got ${ticks} timer ticks`
    );

    const stats = getMeshCacheStats();
    assert.ok(stats.inboxDirCache.size >= 1, 'Expected inboxDirCache to be populated');
    assert.ok(stats.fileEnvelopeCache.size >= 300, 'Expected fileEnvelopeCache to be populated');

    // Verify descending order and limit against cached and cold reads
    const descLimited = await readInboxAsync(agent, { meshDir: iso.meshDir, order: 'desc', limit: 10 });
    assert.deepStrictEqual(
      descLimited.map((m) => m.id),
      expectedIds.slice(-10).reverse()
    );

    clearMeshCache();
    const coldDescLimited = await readInboxAsync(agent, { meshDir: iso.meshDir, order: 'desc', limit: 10 });
    assert.deepStrictEqual(
      coldDescLimited.map((m) => m.id),
      expectedIds.slice(-10).reverse()
    );

    // Verify sync readInbox and readInboxSync remain intact
    const syncMsgs = readInboxSync(agent, { meshDir: iso.meshDir });
    const dualMsgs = await readInbox(agent, { meshDir: iso.meshDir });
    assert.equal(syncMsgs.length, 300);
    assert.equal(dualMsgs.length, 300);
    assert.deepStrictEqual(syncMsgs.map((m) => m.id), expectedIds);
  });

  test('waitForUnread reads 300 cold messages asynchronously without blocking the event loop or calling sync FS', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-wait-cold-');
    t.after(() => iso.cleanup());

    const agent = 'cold_wait_worker';
    const { expectedIds } = seedDiscreteInbox(iso.meshDir, agent, 300);
    clearMeshCache();

    // Spy on fs.statSync and fs.readdirSync to prove waitForUnread performs zero sync FS calls
    const origStatSync = fs.statSync;
    const origReaddirSync = fs.readdirSync;
    let syncStatCalls = 0;
    let syncReaddirCalls = 0;
    fs.statSync = (...args) => {
      syncStatCalls++;
      return origStatSync.apply(fs, args);
    };
    fs.readdirSync = (...args) => {
      syncReaddirCalls++;
      return origReaddirSync.apply(fs, args);
    };
    t.after(() => {
      fs.statSync = origStatSync;
      fs.readdirSync = origReaddirSync;
    });

    await new Promise((r) => setTimeout(r, 5));

    const { result, ticks } = await measureEventLoopLag(() => waitForUnread(agent, 2000));

    assert.equal(result.length, 300);
    assert.deepStrictEqual(result.map((m) => m.id), expectedIds);
    assert.equal(syncStatCalls, 0, 'waitForUnread must not call fs.statSync');
    assert.equal(syncReaddirCalls, 0, 'waitForUnread must not call fs.readdirSync');
    assert.ok(
      ticks >= 5,
      `Expected event loop to yield repeatedly during 300-message cold waitForUnread, got ${ticks} timer ticks`
    );
  });

  test('waitForUnread waits on empty inbox without sync statSync and resolves asynchronously on arrival', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-wait-empty-');
    t.after(() => iso.cleanup());

    const agent = 'empty_wait_worker';
    clearMeshCache();

    const origStatSync = fs.statSync;
    const origReaddirSync = fs.readdirSync;
    let syncStatCalls = 0;
    let syncReaddirCalls = 0;
    fs.statSync = (...args) => {
      syncStatCalls++;
      return origStatSync.apply(fs, args);
    };
    fs.readdirSync = (...args) => {
      syncReaddirCalls++;
      return origReaddirSync.apply(fs, args);
    };
    t.after(() => {
      fs.statSync = origStatSync;
      fs.readdirSync = origReaddirSync;
    });

    const waitPromise = waitForUnread(agent, 3000);
    await new Promise((r) => setTimeout(r, 60));

    // Write a discrete message directly after watcher is armed
    const inboxDir = path.join(iso.meshDir, 'inbox', agent);
    const ts = Date.now();
    const id = 'arrived-async-1';
    fs.writeFileSync(
      path.join(inboxDir, `${ts}_${id}.json`),
      JSON.stringify({
        id,
        sender: 'coordinator',
        recipient: agent,
        type: 'task_dispatch',
        payload: { message: 'hello async watcher' }
      }),
      { encoding: 'utf8', mode: 0o600 }
    );

    const msgs = await waitPromise;
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].id, id);
    assert.equal(syncStatCalls, 0, 'waitForUnread waiting path must not call fs.statSync');
    assert.equal(syncReaddirCalls, 0, 'waitForUnread waiting path must not call fs.readdirSync');
  });

  test('readInboxAsync skips corrupt JSON files while preserving valid messages in order', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-async-corrupt-');
    t.after(() => iso.cleanup());

    const agent = 'corrupt_tolerant_worker';
    const { inboxDir, expectedIds } = seedDiscreteInbox(iso.meshDir, agent, 25);

    // Inject corrupt JSON files at beginning, middle, and end
    fs.writeFileSync(path.join(inboxDir, '1699999999999_corrupt-start.json'), '{not valid json', 'utf8');
    fs.writeFileSync(path.join(inboxDir, '1700000000105_corrupt-mid.json'), '', 'utf8');
    fs.writeFileSync(path.join(inboxDir, '1700000009999_corrupt-end.json'), '[{"unclosed":', 'utf8');

    clearMeshCache();
    const msgs = await readInboxAsync(agent, { meshDir: iso.meshDir });
    assert.equal(msgs.length, 25);
    assert.deepStrictEqual(msgs.map((m) => m.id), expectedIds);
  });

  test('readInboxAsync and safeReadFile(skipParentWalk) strictly reject symlinks with SecurityError', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-async-symlink-batch-');
    t.after(() => iso.cleanup());

    const outsideDir = path.join(iso.root, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const outsideFile = path.join(outsideDir, 'secret.json');
    fs.writeFileSync(
      outsideFile,
      JSON.stringify({ id: 'secret-1', sender: 'ext', recipient: 'victim', payload: { secret: 'nope' } }),
      'utf8'
    );

    // 1. Per-file symlink hidden inside a multi-message cold batch
    const agent = 'batch_symlink_victim';
    const { inboxDir } = seedDiscreteInbox(iso.meshDir, agent, 40);
    const symlinkEnvelope = path.join(inboxDir, '1700000000205_evil-symlink.json');
    fs.symlinkSync(outsideFile, symlinkEnvelope, 'file');

    clearMeshCache();
    await assert.rejects(
      () => readInboxAsync(agent, { meshDir: iso.meshDir }),
      (err) => err instanceof SecurityError,
      'readInboxAsync must reject symlinked envelope inside a concurrent batch with SecurityError'
    );

    // 2. Direct safeReadFile with skipParentWalk: true still rejects symlinked file with SecurityError
    await assert.rejects(
      () => safeReadFile(symlinkEnvelope, 'utf8', { baseDir: iso.meshDir, skipParentWalk: true }),
      (err) => err instanceof SecurityError,
      'safeReadFile with skipParentWalk must still reject symlinked files with SecurityError'
    );

    // 3. Directory symlink rejected
    const dirLink = path.join(iso.meshDir, 'inbox', 'dir_symlink_victim');
    fs.symlinkSync(outsideDir, dirLink, 'dir');
    await assert.rejects(
      () => readInboxAsync('dir_symlink_victim', { meshDir: iso.meshDir }),
      (err) => err instanceof SecurityError
    );

    // 4. Legacy inbox symlink rejected
    const legacyLink = path.join(iso.meshDir, 'legacy_symlink_victim.json');
    fs.symlinkSync(outsideFile, legacyLink, 'file');
    await assert.rejects(
      () => readInboxAsync('legacy_symlink_victim', { meshDir: iso.meshDir }),
      (err) => err instanceof SecurityError
    );
  });

  test('waitForUnread skips redundant readInboxAsync scans on idle backup polls while still waking on discrete, legacy, and stat-error paths', async (t) => {
    const iso = createIsolatedMeshEnv('intercom-wait-idle-mtime-');
    t.after(() => iso.cleanup());

    const agent = 'idle_mtime_worker';
    const inboxDir = path.join(iso.meshDir, 'inbox', agent);
    fs.mkdirSync(inboxDir, { recursive: true, mode: 0o700 });
    const baseTs = Date.now() - 60_000;
    for (let i = 0; i < 20; i++) {
      const ts = baseTs + i * 10;
      const id = `read-msg-${String(i).padStart(3, '0')}`;
      fs.writeFileSync(
        path.join(inboxDir, `${ts}_${id}.json`),
        JSON.stringify({
          id,
          sender: 'coordinator',
          recipient: agent,
          type: 'task_dispatch',
          read: true,
          timestamp: new Date(ts).toISOString(),
          payload: { message: `Already read #${i}` }
        }),
        { encoding: 'utf8', mode: 0o600 }
      );
    }
    clearMeshCache();

    const legacyFile = getInboxFile(agent, iso.meshDir);
    const origAccess = fs.promises.access;
    const origLstat = fs.promises.lstat;
    const origStat = fs.promises.stat;
    let legacyAccessCalls = 0;
    let inboxDirLstatCalls = 0;

    fs.promises.access = async (targetPath, ...rest) => {
      if (path.resolve(String(targetPath)) === path.resolve(legacyFile)) {
        legacyAccessCalls++;
      }
      return origAccess.call(fs.promises, targetPath, ...rest);
    };
    fs.promises.lstat = async (targetPath, ...rest) => {
      if (path.resolve(String(targetPath)) === path.resolve(inboxDir)) {
        inboxDirLstatCalls++;
      }
      return origLstat.call(fs.promises, targetPath, ...rest);
    };
    t.after(() => {
      fs.promises.access = origAccess;
      fs.promises.lstat = origLstat;
      fs.promises.stat = origStat;
    });

    // 1. Idle wait spanning multiple 250ms backup polls must not re-run readInboxAsync
    const timedOut = await waitForUnread(agent, 720);
    assert.deepStrictEqual(timedOut, []);
    assert.equal(
      legacyAccessCalls,
      1,
      `Expected exactly 1 initial readInboxAsync access check on idle waitForUnread, got ${legacyAccessCalls}`
    );
    assert.ok(
      inboxDirLstatCalls <= 3,
      `Expected no repeated inboxDir lstat scans during idle waitForUnread, got ${inboxDirLstatCalls}`
    );

    // 2. Discrete message arrival after an idle backup poll still wakes waitForUnread promptly
    const discreteEnv = MessageEnvelope.create({
      sender: 'coordinator',
      recipient: agent,
      payload: { message: 'discrete-arrival' }
    });
    const discretePromise = waitForUnread(agent, 3000);
    setTimeout(() => {
      writeMessage(agent, discreteEnv, { meshDir: iso.meshDir }).catch(() => {});
    }, 320);
    const discreteMsgs = await discretePromise;
    assert.equal(discreteMsgs.length, 1);
    assert.equal(discreteMsgs[0].id, discreteEnv.id);

    // 3. Delayed legacy writeInbox arrival after an idle backup poll still wakes waitForUnread
    const legacyAgent = 'idle_legacy_worker';
    const legacyPromise = waitForUnread(legacyAgent, 3000);
    setTimeout(() => {
      writeInbox(legacyAgent, [{
        id: 'wake-legacy-1',
        from: 'coordinator',
        to: legacyAgent,
        message: 'legacy-arrival',
        read: false
      }]);
    }, 320);
    const legacyMsgs = await legacyPromise;
    assert.equal(legacyMsgs.length, 1);
    assert.equal(legacyMsgs[0].id, 'wake-legacy-1');

    // 4. Transient stat error on inboxDir falls through to readInboxAsync rather than skipping
    const errorAgent = 'idle_stat_err_worker';
    const errorInboxDir = path.join(iso.meshDir, 'inbox', errorAgent);
    const errorLegacyFile = getInboxFile(errorAgent, iso.meshDir);
    fs.mkdirSync(errorInboxDir, { recursive: true, mode: 0o700 });
    let errorLegacyAccessCalls = 0;
    let statCallsForErrorDir = 0;

    fs.promises.access = async (targetPath, ...rest) => {
      if (path.resolve(String(targetPath)) === path.resolve(errorLegacyFile)) {
        errorLegacyAccessCalls++;
      }
      return origAccess.call(fs.promises, targetPath, ...rest);
    };
    fs.promises.stat = async (targetPath, ...rest) => {
      if (path.resolve(String(targetPath)) === path.resolve(errorInboxDir)) {
        statCallsForErrorDir++;
        if (statCallsForErrorDir >= 2) {
          const err = new Error('transient stat error');
          err.code = 'EIO';
          throw err;
        }
      }
      return origStat.call(fs.promises, targetPath, ...rest);
    };

    const errWait = await waitForUnread(errorAgent, 620);
    assert.deepStrictEqual(errWait, []);
    assert.ok(
      errorLegacyAccessCalls >= 2,
      `Expected transient stat error to fall through to readInboxAsync, got ${errorLegacyAccessCalls} access calls`
    );
  });
});
