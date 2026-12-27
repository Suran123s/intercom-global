/**
 * test/channel-listing-cache-and-nonblocking.test.js
 *
 * Regression tests for channel listing performance, metadata caching, and event-loop responsiveness:
 * - Bounded channelMetadataCache hits, stats exposure in getMeshCacheStats, and reset in clearMeshCache
 * - Zero file body re-reads on cache hits for both listChannelsAsync and listChannels
 * - Fast .jsonl metadata summary avoiding per-line JSON.parse on cold scans
 * - Cache invalidation on append, retention trim, clearChannel, clearMeshCache, and external file edits
 * - Corrupt trailing lines (truncated JSON, malformed braces, multiple corrupt lines, all-corrupt file)
 * - Legacy .json channels, mixed .json + .jsonl channels, and includeMessages: true
 * - Concurrent GET /health staying <25ms during GET /api/intercom/channels with 40 channels x 1000 messages
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const fs = require('fs');
const path = require('path');

const { IntercomDaemon } = require('../src/core/daemon');
const {
  sendChannelMessage,
  sendChannelMessageAsync,
  listChannels,
  listChannelsAsync,
  clearChannel,
  getChannelFile,
  getLegacyChannelFile,
  clearMeshCache,
  getMeshCacheStats
} = require('../src/core/mesh');
const { withIsolatedMeshEnv, createIsolatedMeshEnv } = require('./helpers/isolated-env');

function httpRequest(port, method, urlPath, token = null) {
  return new Promise((resolve, reject) => {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const start = performance.now();
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers
    }, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({
        statusCode: res.statusCode,
        body: data,
        durationMs: performance.now() - start
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('channelMetadataCache hits avoid re-reading unchanged files and expose stats in getMeshCacheStats', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-chan-cache-hit-');
  clearMeshCache();

  const statsInit = getMeshCacheStats();
  assert.ok(statsInit.channelMetadataCache, 'getMeshCacheStats must expose channelMetadataCache');
  assert.equal(statsInit.channelMetadataCache.size, 0);
  assert.ok(statsInit.channelMetadataCache.maxEntries > 0);

  const chan = 'cached-room';
  const msg1 = await sendChannelMessageAsync(chan, 'alice', 'hello 1');
  const msg2 = await sendChannelMessageAsync(chan, 'bob', 'hello 2');
  const chanFile = path.resolve(getChannelFile(chan, meshDir));

  // Cold async scan populates cache
  const firstAsync = await listChannelsAsync({ meshDir });
  const entry1 = firstAsync.find((c) => c.name === `#${chan}`);
  assert.ok(entry1);
  assert.equal(entry1.total, 2);
  assert.equal(entry1.lastTimestamp, msg2.timestamp);
  assert.equal(entry1.messages, undefined);
  assert.ok(entry1.bytes > 0);

  const statsAfterCold = getMeshCacheStats().channelMetadataCache;
  assert.ok(statsAfterCold.size >= 1);
  const hitsBeforeWarm = statsAfterCold.hits;

  // Spy on fs.promises.open, fs.promises.readFile, fs.openSync, fs.readFileSync
  let asyncFileReads = 0;
  let syncFileReads = 0;
  const origOpenAsync = fs.promises.open;
  const origReadFileAsync = fs.promises.readFile;
  const origOpenSync = fs.openSync;
  const origReadFileSync = fs.readFileSync;

  fs.promises.open = function patchedOpen(targetPath, ...args) {
    if (path.resolve(String(targetPath)) === chanFile) asyncFileReads++;
    return origOpenAsync.call(this, targetPath, ...args);
  };
  fs.promises.readFile = function patchedReadFile(targetPath, ...args) {
    if (typeof targetPath === 'string' && path.resolve(targetPath) === chanFile) asyncFileReads++;
    return origReadFileAsync.call(this, targetPath, ...args);
  };
  fs.openSync = function patchedOpenSync(targetPath, ...args) {
    if (path.resolve(String(targetPath)) === chanFile) syncFileReads++;
    return origOpenSync.call(this, targetPath, ...args);
  };
  fs.readFileSync = function patchedReadFileSync(targetPath, ...args) {
    if (typeof targetPath === 'string' && path.resolve(targetPath) === chanFile) syncFileReads++;
    return origReadFileSync.call(this, targetPath, ...args);
  };

  try {
    const secondAsync = await listChannelsAsync({ meshDir });
    const entry2 = secondAsync.find((c) => c.name === `#${chan}`);
    assert.deepEqual(entry2, entry1);
    assert.equal(asyncFileReads, 0, 'Warm listChannelsAsync must not re-read unchanged channel file');

    const warmSync = listChannels({ meshDir });
    const entrySync = warmSync.find((c) => c.name === `#${chan}`);
    assert.deepEqual(entrySync, entry1);
    assert.equal(syncFileReads, 0, 'Warm listChannels must not re-read unchanged channel file');
  } finally {
    fs.promises.open = origOpenAsync;
    fs.promises.readFile = origReadFileAsync;
    fs.openSync = origOpenSync;
    fs.readFileSync = origReadFileSync;
  }

  const statsAfterWarm = getMeshCacheStats().channelMetadataCache;
  assert.ok(statsAfterWarm.hits >= hitsBeforeWarm + 2, 'Expected cache hits to increment on warm async and sync calls');

  clearMeshCache();
  assert.equal(getMeshCacheStats().channelMetadataCache.size, 0, 'clearMeshCache must reset channelMetadataCache');
});

test('cold metadata-only scan of large .jsonl channel avoids running JSON.parse on every line', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-chan-fast-jsonl-');
  clearMeshCache();

  const chanFile = getChannelFile('bulk-jsonl', meshDir);
  fs.mkdirSync(path.dirname(chanFile), { recursive: true, mode: 0o700 });

  const lines = [];
  let expectedLastTs = null;
  for (let i = 0; i < 500; i++) {
    expectedLastTs = new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + i * 1000).toISOString();
    lines.push(JSON.stringify({
      id: `m-${i}`,
      from: 'agent',
      channel: '#bulk-jsonl',
      message: `payload-${i}`,
      timestamp: expectedLastTs
    }));
  }
  fs.writeFileSync(chanFile, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });

  let parseCalls = 0;
  const origJsonParse = JSON.parse;
  JSON.parse = function countedParse(...args) {
    parseCalls++;
    return origJsonParse.apply(this, args);
  };

  try {
    const res = await listChannelsAsync({ meshDir });
    const entry = res.find((c) => c.name === '#bulk-jsonl');
    assert.ok(entry);
    assert.equal(entry.total, 500);
    assert.equal(entry.lastTimestamp, expectedLastTs);
    assert.equal(parseCalls, 1, `Expected only 1 JSON.parse call (tail line) on cold 500-line .jsonl scan, got ${parseCalls}`);
  } finally {
    JSON.parse = origJsonParse;
  }
});

test('channelMetadataCache invalidates on append, retention trim, clearChannel, and external file edits', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-chan-inval-');
  clearMeshCache();

  const chan = 'invalidation-room';
  const m1 = sendChannelMessage(chan, 'alice', 'msg-1');
  const first = listChannels({ meshDir }).find((c) => c.name === `#${chan}`);
  assert.equal(first.total, 1);
  assert.equal(first.lastTimestamp, m1.timestamp);

  // 1. Append via sendChannelMessageAsync
  const m2 = await sendChannelMessageAsync(chan, 'bob', 'msg-2');
  const afterAppend = (await listChannelsAsync({ meshDir })).find((c) => c.name === `#${chan}`);
  assert.equal(afterAppend.total, 2);
  assert.equal(afterAppend.lastTimestamp, m2.timestamp);

  // 2. Retention trim via maxMessages
  let lastSent = m2;
  for (let i = 0; i < 8; i++) {
    lastSent = sendChannelMessage(chan, 'bot', `trim-msg-${i}`, { maxMessages: 4, meshDir });
  }
  const afterTrim = listChannels({ meshDir }).find((c) => c.name === `#${chan}`);
  assert.ok(afterTrim.total <= 4, `Expected trimmed total <= 4, got ${afterTrim.total}`);
  assert.equal(afterTrim.lastTimestamp, lastSent.timestamp);

  // 3. Direct external edit (fs.appendFileSync)
  const chanFile = getChannelFile(chan, meshDir);
  const externalTs = '2026-12-22T23:59:59.000Z';
  const externalLine = JSON.stringify({
    id: 'ext-1',
    from: 'external-proc',
    channel: `#${chan}`,
    message: 'written externally',
    timestamp: externalTs
  }) + '\n';
  fs.appendFileSync(chanFile, externalLine, 'utf8');

  const afterExternalAppend = (await listChannelsAsync({ meshDir })).find((c) => c.name === `#${chan}`);
  assert.equal(afterExternalAppend.total, afterTrim.total + 1);
  assert.equal(afterExternalAppend.lastTimestamp, externalTs);

  // 4. Direct external overwrite with replacement file (different size/mtime/ino)
  const overwriteTs = '2026-12-23T00:00:01.000Z';
  const tmpFile = chanFile + '.ext-replace';
  fs.writeFileSync(
    tmpFile,
    JSON.stringify({ id: 'ov-1', from: 'ext', channel: `#${chan}`, message: 'overwritten', timestamp: overwriteTs }) + '\n',
    'utf8'
  );
  fs.renameSync(tmpFile, chanFile);

  const afterExternalReplace = listChannels({ meshDir }).find((c) => c.name === `#${chan}`);
  assert.equal(afterExternalReplace.total, 1);
  assert.equal(afterExternalReplace.lastTimestamp, overwriteTs);

  // 5. clearChannel invalidates and removes channel
  assert.equal(clearChannel(chan, { meshDir }), true);
  const afterClear = (await listChannelsAsync({ meshDir })).find((c) => c.name === `#${chan}`);
  assert.equal(afterClear, undefined);
});

test('corrupt trailing lines fall back cleanly and match parseChannelLogContent', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-chan-corrupt-');
  clearMeshCache();

  const channelsDir = path.join(meshDir, 'channels');
  fs.mkdirSync(channelsDir, { recursive: true, mode: 0o700 });

  const ts1 = '2026-05-01T10:00:00.000Z';
  const ts2 = '2026-05-01T10:05:00.000Z';
  const line1 = JSON.stringify({ id: '1', from: 'a', channel: '#c', message: 'ok1', timestamp: ts1 });
  const line2 = JSON.stringify({ id: '2', from: 'b', channel: '#c', message: 'ok2', timestamp: ts2 });

  // Case 1: trailing truncated JSON
  fs.writeFileSync(
    path.join(channelsDir, 'trunc-tail.jsonl'),
    `${line1}\n${line2}\n{"id":"3","message":"cut off`,
    'utf8'
  );

  // Case 2: trailing malformed JSON that still starts with '{' and ends with '}'
  fs.writeFileSync(
    path.join(channelsDir, 'braced-corrupt.jsonl'),
    `${line1}\n${line2}\n{not: valid json}\n{also broken}\n\n`,
    'utf8'
  );

  // Case 3: entirely corrupt file
  fs.writeFileSync(
    path.join(channelsDir, 'all-corrupt.jsonl'),
    '{truncated-only',
    'utf8'
  );

  const fullList = await listChannelsAsync({ meshDir, includeMessages: true });
  clearMeshCache();
  const metaAsync = await listChannelsAsync({ meshDir, includeMessages: false });
  clearMeshCache();
  const metaSync = listChannels({ meshDir, includeMessages: false });

  for (const name of ['#trunc-tail', '#braced-corrupt', '#all-corrupt']) {
    const expected = fullList.find((c) => c.name === name);
    const gotAsync = metaAsync.find((c) => c.name === name);
    const gotSync = metaSync.find((c) => c.name === name);

    assert.ok(expected && gotAsync && gotSync, `Expected ${name} in all channel listings`);
    assert.equal(gotAsync.total, expected.total, `async total mismatch for ${name}`);
    assert.equal(gotAsync.bytes, expected.bytes, `async bytes mismatch for ${name}`);
    assert.equal(gotAsync.lastTimestamp, expected.lastTimestamp, `async lastTimestamp mismatch for ${name}`);

    assert.equal(gotSync.total, expected.total, `sync total mismatch for ${name}`);
    assert.equal(gotSync.bytes, expected.bytes, `sync bytes mismatch for ${name}`);
    assert.equal(gotSync.lastTimestamp, expected.lastTimestamp, `sync lastTimestamp mismatch for ${name}`);
  }

  assert.equal(metaAsync.find((c) => c.name === '#trunc-tail').total, 2);
  assert.equal(metaAsync.find((c) => c.name === '#trunc-tail').lastTimestamp, ts2);
  assert.equal(metaAsync.find((c) => c.name === '#braced-corrupt').total, 2);
  assert.equal(metaAsync.find((c) => c.name === '#braced-corrupt').lastTimestamp, ts2);
  assert.equal(metaAsync.find((c) => c.name === '#all-corrupt').total, 0);
  assert.equal(metaAsync.find((c) => c.name === '#all-corrupt').lastTimestamp, null);
});

test('legacy .json channels and mixed .json + .jsonl channels return exact summaries and messages', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-chan-legacy-');
  clearMeshCache();

  const channelsDir = path.join(meshDir, 'channels');
  fs.mkdirSync(channelsDir, { recursive: true, mode: 0o700 });

  // Pure legacy .json channel
  const legacyOnlyPath = getLegacyChannelFile('legacy-only', meshDir);
  const legacyOnlyMsgs = [
    { id: 'l1', from: 'alice', channel: '#legacy-only', message: 'old-1', timestamp: '2026-01-01T00:00:00.000Z' },
    { id: 'l2', from: 'bob', channel: '#legacy-only', message: 'old-2', timestamp: '2026-01-01T00:01:00.000Z' }
  ];
  fs.writeFileSync(legacyOnlyPath, JSON.stringify(legacyOnlyMsgs, null, 2), 'utf8');

  // Mixed .json + .jsonl channel
  const mixedLegacyPath = getLegacyChannelFile('mixed-room', meshDir);
  const mixedJsonlPath = getChannelFile('mixed-room', meshDir);
  const mixedLegacyMsgs = [
    { id: 'ml1', from: 'alice', channel: '#mixed-room', message: 'm-old', timestamp: '2026-01-02T00:00:00.000Z' }
  ];
  const mixedJsonlMsg = { id: 'mj1', from: 'carol', channel: '#mixed-room', message: 'm-new', timestamp: '2026-01-02T00:05:00.000Z' };
  fs.writeFileSync(mixedLegacyPath, JSON.stringify(mixedLegacyMsgs), 'utf8');
  fs.writeFileSync(mixedJsonlPath, JSON.stringify(mixedJsonlMsg) + '\n', 'utf8');

  const fullAsync = await listChannelsAsync({ meshDir, includeMessages: true });
  clearMeshCache();
  const metaAsync = await listChannelsAsync({ meshDir });
  const metaSync = listChannels({ meshDir });

  for (const name of ['#legacy-only', '#mixed-room']) {
    const exp = fullAsync.find((c) => c.name === name);
    const gotA = metaAsync.find((c) => c.name === name);
    const gotS = metaSync.find((c) => c.name === name);
    assert.equal(gotA.total, exp.total);
    assert.equal(gotA.bytes, exp.bytes);
    assert.equal(gotA.lastTimestamp, exp.lastTimestamp);
    assert.equal(gotS.total, exp.total);
    assert.equal(gotS.bytes, exp.bytes);
    assert.equal(gotS.lastTimestamp, exp.lastTimestamp);
  }

  assert.equal(fullAsync.find((c) => c.name === '#legacy-only').messages.length, 2);
  assert.equal(fullAsync.find((c) => c.name === '#mixed-room').messages.length, 2);
  assert.equal(metaAsync.find((c) => c.name === '#mixed-room').lastTimestamp, '2026-01-02T00:05:00.000Z');
});

describe('Daemon GET /api/intercom/channels Event-Loop Non-Blocking Regression', () => {
  let iso;
  let daemon;

  beforeEach(async () => {
    iso = createIsolatedMeshEnv('intercom-chan-nonblocking-');
    clearMeshCache();
    daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
  });

  afterEach(async () => {
    if (daemon) {
      await daemon.stop();
      daemon = null;
    }
    iso.cleanup();
  });

  test('concurrent GET /health stays under 25ms during GET /api/intercom/channels across 40 channels of 1000 messages', async () => {
    const channelsDir = path.join(iso.meshDir, 'channels');
    fs.mkdirSync(channelsDir, { recursive: true, mode: 0o700 });

    const NUM_CHANNELS = 40;
    const MSGS_PER_CHANNEL = 1000;
    const baseMs = Date.UTC(2026, 5, 1, 0, 0, 0);

    for (let c = 0; c < NUM_CHANNELS; c++) {
      const lines = new Array(MSGS_PER_CHANNEL);
      for (let m = 0; m < MSGS_PER_CHANNEL; m++) {
        lines[m] = JSON.stringify({
          id: `${c}_${m}`,
          from: `agent-${m % 5}`,
          channel: `#load-chan-${c}`,
          message: `Channel ${c} message ${m} with representative payload content for realistic sizing`,
          timestamp: new Date(baseMs + c * 1000 + m).toISOString()
        });
      }
      fs.writeFileSync(
        path.join(channelsDir, `load-chan-${c}.jsonl`),
        lines.join('\n') + '\n',
        { encoding: 'utf8', mode: 0o600 }
      );
    }

    // Warm up HTTP server
    const warmup = await httpRequest(daemon.port, 'GET', '/health');
    assert.equal(warmup.statusCode, 200);

    // 1. Cold cache: GET /api/intercom/channels with concurrent /health probes
    clearMeshCache();
    const coldListPromise = httpRequest(daemon.port, 'GET', '/api/intercom/channels', daemon.authToken);

    const coldHealthProbes = [];
    for (let i = 0; i < 8; i++) {
      const res = await httpRequest(daemon.port, 'GET', '/health');
      assert.equal(res.statusCode, 200);
      coldHealthProbes.push(res.durationMs);
      await new Promise((r) => setTimeout(r, 2));
    }

    const coldListRes = await coldListPromise;
    assert.equal(coldListRes.statusCode, 200);
    const coldChannels = JSON.parse(coldListRes.body);
    assert.equal(coldChannels.length, NUM_CHANNELS);
    for (const ch of coldChannels) {
      assert.equal(ch.total, MSGS_PER_CHANNEL);
      assert.ok(ch.bytes > 0);
      assert.ok(typeof ch.lastTimestamp === 'string');
      assert.equal(ch.messages, undefined);
    }

    const healthLimitMs = (process.env.CI || process.env.NODE_V8_COVERAGE) ? 100 : 25;
    for (const ms of coldHealthProbes) {
      assert.ok(ms < healthLimitMs, `Expected cold-scan /health to stay <${healthLimitMs}ms during 40x1000 channel listing, took ${ms.toFixed(2)}ms`);
    }

    // 2. Warm cache: GET /api/intercom/channels with concurrent /health probes
    const hitsBefore = getMeshCacheStats().channelMetadataCache.hits;
    const warmListPromise = httpRequest(daemon.port, 'GET', '/api/intercom/channels', daemon.authToken);

    const warmHealthProbes = [];
    for (let i = 0; i < 5; i++) {
      const res = await httpRequest(daemon.port, 'GET', '/health');
      assert.equal(res.statusCode, 200);
      warmHealthProbes.push(res.durationMs);
    }

    const warmListRes = await warmListPromise;
    assert.equal(warmListRes.statusCode, 200);
    assert.equal(JSON.parse(warmListRes.body).length, NUM_CHANNELS);
    assert.ok(
      getMeshCacheStats().channelMetadataCache.hits >= hitsBefore + NUM_CHANNELS,
      'Expected warm GET /api/intercom/channels to hit channelMetadataCache for all 40 channels'
    );

    for (const ms of warmHealthProbes) {
      assert.ok(ms < healthLimitMs, `Expected warm-scan /health to stay <${healthLimitMs}ms during 40x1000 channel listing, took ${ms.toFixed(2)}ms`);
    }
  });

  test('summarizeJsonlBuffer ignores mid-file corrupt {...} lines when counting total', (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, 'ig-ch-corrupt-mid-');
    const channelsDir = path.join(meshDir, 'channels');
    fs.mkdirSync(channelsDir, { recursive: true });
    const chPath = path.join(channelsDir, 'midcorrupt.jsonl');
    const lines = [
      JSON.stringify({ id: '1', timestamp: '2026-01-01T00:00:01.000Z', message: 'a' }),
      '{corrupt}',
      JSON.stringify({ id: '2', timestamp: '2026-01-01T00:00:02.000Z', message: 'b' })
    ];
    fs.writeFileSync(chPath, lines.join('\n') + '\n', 'utf8');
    clearMeshCache();
    const syncList = listChannels({ meshDir });
    const entry = syncList.find((c) => c.name === '#midcorrupt');
    assert.ok(entry, 'Expected #midcorrupt in listChannels');
    assert.equal(entry.total, 2);
    assert.equal(entry.lastTimestamp, '2026-01-01T00:00:02.000Z');
  });
});
