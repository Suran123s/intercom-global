// test/channels.test.js
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { sendChannelMessage, sendChannelMessageAsync, readChannel, readChannelAsync, listChannels, broadcastToAgents, getChannelFile, getLegacyChannelFile, clearMeshCache, DEFAULT_CHANNEL_MAX_BYTES, SecurityError } = require('../src/core/mesh');
const { createServer } = require('../src/core/server');
const { withIsolatedMeshEnv, listenEphemeral, closeServer, waitForCondition } = require('./helpers/isolated-env');

test('sendChannelMessage and readChannel perform atomic pub-sub', (t) => {
  withIsolatedMeshEnv(t, 'intercom-channels-pubsub-');
  const channelName = 'test-room-' + Date.now();
  const file = getChannelFile(channelName);

  const msg1 = sendChannelMessage(channelName, 'agent-a', 'First announcement');
  const msg2 = sendChannelMessage(channelName, 'agent-b', 'Second update');

  assert.strictEqual(msg1.channel, `#${channelName}`);
  assert.strictEqual(msg1.message, 'First announcement');
  assert.strictEqual(msg2.message, 'Second update');

  const history = readChannel(channelName);
  assert.strictEqual(history.length, 2);
  assert.strictEqual(history[0].from, 'agent-a');
  assert.strictEqual(history[1].from, 'agent-b');

  const allChannels = listChannels();
  const found = allChannels.find(c => c.name === `#${channelName}`);
  assert.ok(found);
  assert.strictEqual(found.total, 2);

  assert.ok(fs.existsSync(file));
});

test('getChannelFile prevents directory traversal', (t) => {
  withIsolatedMeshEnv(t, 'intercom-channels-trav-');
  const file1 = getChannelFile('../../secret');
  assert.ok(!file1.includes('..'));

  const file2 = getChannelFile('foo/bar');
  assert.ok(!file2.includes('foo/bar'));
});

test('broadcastToAgents dispatches to multiple recipients simultaneously', async () => {
  const dispatched = [];
  const mockDispatch = (from, to, msg) => {
    dispatched.push({ from, to, msg, id: 'msg-' + Date.now() });
    return { id: 'msg-' + Date.now() };
  };

  const results = await broadcastToAgents('coordinator', 'agent1,agent2,agent3', 'Sync codebase', mockDispatch);
  assert.strictEqual(results.length, 3);
  assert.strictEqual(dispatched.length, 3);
  assert.strictEqual(dispatched[0].to, 'agent1');
  assert.strictEqual(dispatched[1].to, 'agent2');
  assert.strictEqual(dispatched[2].to, 'agent3');
});

test('HTTP server SSE streaming and broadcast endpoints', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-channels-http-');
  const server = createServer();
  const port = await listenEphemeral(server);
  const baseUrl = `http://127.0.0.1:${port}`;
  let sseReq = null;
  t.after(async () => {
    try { sseReq?.destroy(); } catch {}
    await closeServer(server);
  });

  const authHeaders = { Authorization: `Bearer ${server.authToken}` };

  // 1. Test SSE Stream
  let sseReceivedConnect = false;
  sseReq = http.get(`${baseUrl}/api/intercom/events`, { headers: authHeaders }, (res) => {
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.headers['content-type'], 'text/event-stream');
    res.on('data', (chunk) => {
      const text = chunk.toString();
      if (text.includes('"connected"')) {
        sseReceivedConnect = true;
      }
    });
  });

  await waitForCondition(() => sseReceivedConnect, { timeoutMs: 2000, intervalMs: 15, label: 'SSE connected' });
  assert.strictEqual(sseReceivedConnect, true);

  // 2. Test HTTP Broadcast
  const broadcastRes = await fetch(`${baseUrl}/api/intercom/broadcast`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify({ from: 'boss', to: 'worker1,worker2', message: 'Build project' })
  }).then(r => r.json());

  assert.strictEqual(broadcastRes.status, 'broadcast_dispatched');
  assert.strictEqual(broadcastRes.count, 2);

  // 3. Test HTTP Channel Publish & Read
  const chanPostRes = await fetch(`${baseUrl}/api/intercom/channels/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify({ channel: '#qa-room', from: 'tester', message: 'All tests green' })
  }).then(r => r.json());

  assert.strictEqual(chanPostRes.channel, '#qa-room');

  const chanReadRes = await fetch(`${baseUrl}/api/intercom/channels/qa-room`, {
    headers: authHeaders
  }).then(r => r.json());
  assert.ok(Array.isArray(chanReadRes));
  assert.strictEqual(chanReadRes.length, 1);
  assert.strictEqual(chanReadRes[0].message, 'All tests green');
});

test('sendChannelMessage and sendChannelMessageAsync reject symlinked .jsonl files and enforce 0o600 mode', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-channels-nofollow-');
  const outsideFile = path.join(root, 'outside-channel.jsonl');
  fs.writeFileSync(outsideFile, '{"safe":true}\n', 'utf8');

  const safeFile = getChannelFile('mode-check', meshDir);
  await sendChannelMessageAsync('mode-check', 'alice', 'hello');
  if (process.platform !== 'win32') {
    assert.strictEqual(fs.statSync(safeFile).mode & 0o777, 0o600);
  }

  const evilChanFile = getChannelFile('evil-link', meshDir);
  fs.symlinkSync(outsideFile, evilChanFile, 'file');

  assert.throws(
    () => sendChannelMessage('evil-link', 'alice', 'should-fail', { meshDir }),
    (err) => err instanceof SecurityError
  );
  await assert.rejects(
    () => sendChannelMessageAsync('evil-link', 'alice', 'should-fail', { meshDir }),
    (err) => err instanceof SecurityError
  );
  assert.strictEqual(fs.readFileSync(outsideFile, 'utf8'), '{"safe":true}\n');
});

test('Low-water hysteresis trims once at 1 MiB cap across 20 appends of 2 KB messages', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-chan-hysteresis-');
  clearMeshCache();
  const chan = 'hysteresis-room';
  const file = path.resolve(getChannelFile(chan, meshDir));
  const payload = 'a'.repeat(2000);

  // Pre-fill channel right near the 1 MiB default cap (~500 lines x ~2.1KB)
  const lines = [];
  let bytes = 0;
  let idx = 0;
  while (bytes < DEFAULT_CHANNEL_MAX_BYTES - 1500) {
    const line = JSON.stringify({
      id: `seed-${idx}`,
      from: 'seeder',
      channel: `#${chan}`,
      message: `${idx}:${payload}`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, 0) + idx * 1000).toISOString()
    }) + '\n';
    lines.push(line);
    bytes += Buffer.byteLength(line, 'utf8');
    idx++;
  }
  fs.writeFileSync(file, lines.join(''), { encoding: 'utf8', mode: 0o600 });

  let rewrites = 0;
  const origRename = fs.promises.rename;
  fs.promises.rename = async function wrappedRename(src, dest, ...args) {
    if (path.resolve(String(dest)) === file) {
      rewrites++;
    }
    return origRename.call(this, src, dest, ...args);
  };

  try {
    for (let i = 0; i < 20; i++) {
      await sendChannelMessageAsync(chan, 'writer', `append-${i}:${payload}`, { meshDir });
    }
  } finally {
    fs.promises.rename = origRename;
  }

  assert.ok(rewrites <= 1, `Expected at most 1 rewrite across 20 appends at 1 MiB cap, got ${rewrites}`);
  const finalSize = fs.statSync(file).size;
  assert.ok(finalSize <= DEFAULT_CHANNEL_MAX_BYTES, `Final size ${finalSize} must remain <= ${DEFAULT_CHANNEL_MAX_BYTES}`);
});

test('Explicit maxMessages cap below limit performs 0 full-log reads and 0 rewrites using cached counts', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-chan-cached-count-');
  clearMeshCache();
  const chan = 'cached-cap-room';
  const file = path.resolve(getChannelFile(chan, meshDir));

  // Populate 250 messages via sendChannelMessageAsync so metadata cache is warm
  for (let i = 0; i < 250; i++) {
    await sendChannelMessageAsync(chan, 'bot', `seed-${i}-${'x'.repeat(80)}`, { meshDir });
  }

  let readOpens = 0;
  let rewrites = 0;
  const origOpen = fs.promises.open;
  const origRename = fs.promises.rename;
  const origOpenSync = fs.openSync;
  const origRenameSync = fs.renameSync;

  fs.promises.open = async function wrappedOpen(targetPath, flags, ...args) {
    const isReadOnly = typeof flags === 'number' && ((flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0);
    if (path.resolve(String(targetPath)) === file && isReadOnly) {
      readOpens++;
    }
    return origOpen.call(this, targetPath, flags, ...args);
  };
  fs.promises.rename = async function wrappedRename(src, dest, ...args) {
    if (path.resolve(String(dest)) === file) rewrites++;
    return origRename.call(this, src, dest, ...args);
  };
  fs.openSync = function wrappedOpenSync(targetPath, flags, ...args) {
    const isReadOnly = typeof flags === 'number' && ((flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) === 0);
    if (path.resolve(String(targetPath)) === file && isReadOnly) {
      readOpens++;
    }
    return origOpenSync.call(this, targetPath, flags, ...args);
  };
  fs.renameSync = function wrappedRenameSync(src, dest, ...args) {
    if (path.resolve(String(dest)) === file) rewrites++;
    return origRenameSync.call(this, src, dest, ...args);
  };

  try {
    for (let i = 0; i < 10; i++) {
      await sendChannelMessageAsync(chan, 'bot', `async-below-${i}`, { meshDir, maxMessages: 1000 });
    }
    for (let i = 0; i < 10; i++) {
      sendChannelMessage(chan, 'bot', `sync-below-${i}`, { meshDir, maxMessages: 1000 });
    }
  } finally {
    fs.promises.open = origOpen;
    fs.promises.rename = origRename;
    fs.openSync = origOpenSync;
    fs.renameSync = origRenameSync;
  }

  assert.strictEqual(readOpens, 0, `Expected 0 full-log reads below explicit cap, got ${readOpens}`);
  assert.strictEqual(rewrites, 0, `Expected 0 rewrites below explicit cap, got ${rewrites}`);
});

test('readChannel and readChannelAsync reverse tail reads match full-log pagination and handle UTF-8 boundaries and legacy fallback', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-chan-reverse-tail-');
  const chan = 'reverse-tail-room';
  const file = path.resolve(getChannelFile(chan, meshDir));

  // Write ~200 KB of messages with multi-byte UTF-8 emojis & CJK + a malformed line in the middle
  const baseTs = Date.UTC(2026, 5, 1, 0, 0, 0);
  const lines = [];
  for (let i = 0; i < 300; i++) {
    const ts = new Date(baseTs + i * 1000).toISOString();
    lines.push(JSON.stringify({
      id: `m-${i}`,
      from: 'agent',
      channel: `#${chan}`,
      message: `msg-${i} 🚀你好世界-${'é'.repeat(250)}`,
      timestamp: ts
    }));
    if (i === 295) {
      lines.push('{corrupt-truncated-line');
    }
  }
  fs.writeFileSync(file, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 });
  const fileSize = fs.statSync(file).size;
  assert.ok(fileSize > 100_000);

  // Full parse reference
  const allFull = await readChannelAsync(chan, { meshDir });
  assert.strictEqual(allFull.length, 300);

  // Reverse tail read with small chunkSize=1024 to force multi-byte UTF-8 splits across chunks
  const tailAsync = await readChannelAsync(chan, { meshDir, limit: 10, chunkSize: 1024 });
  const tailSync = readChannel(chan, { meshDir, limit: 10, chunkSize: 1024 });
  assert.deepStrictEqual(tailAsync, allFull.slice(-10));
  assert.deepStrictEqual(tailSync, allFull.slice(-10));

  // Combined limit + before + since
  const sinceTs = new Date(baseTs + 250 * 1000).toISOString();
  const beforeTs = new Date(baseTs + 275 * 1000).toISOString();
  const filteredExpected = allFull.filter((m) => m.timestamp > sinceTs && m.timestamp < beforeTs).slice(-10);
  const filteredAsync = await readChannelAsync(chan, { meshDir, limit: 10, since: sinceTs, before: beforeTs, chunkSize: 2048 });
  const filteredSync = readChannel(chan, { meshDir, limit: 10, since: sinceTs, before: beforeTs, chunkSize: 2048 });
  assert.deepStrictEqual(filteredAsync, filteredExpected);
  assert.deepStrictEqual(filteredSync, filteredExpected);

  // Verify reverse tail read only reads a small tail fraction of the file (sync fs.readSync spy)
  let bytesReadSync = 0;
  const origReadSync = fs.readSync;
  fs.readSync = function wrappedReadSync(...args) {
    const n = origReadSync.apply(this, args);
    bytesReadSync += n;
    return n;
  };
  try {
    const quickTail = readChannel(chan, { meshDir, limit: 5, chunkSize: 4096 });
    assert.strictEqual(quickTail.length, 5);
    assert.strictEqual(quickTail[4].id, 'm-299');
  } finally {
    fs.readSync = origReadSync;
  }
  assert.ok(bytesReadSync < fileSize / 2, `Expected reverse tail read to read < half of ${fileSize} bytes, read ${bytesReadSync}`);

  // Legacy .json fallback when .jsonl has fewer than limit messages
  const legacyChan = 'legacy-tail-fallback';
  const legacyJsonl = getChannelFile(legacyChan, meshDir);
  const legacyJson = getLegacyChannelFile(legacyChan, meshDir);
  fs.writeFileSync(legacyJson, JSON.stringify([
    { id: 'leg-1', from: 'a', channel: `#${legacyChan}`, message: 'old-1', timestamp: '2026-01-01T00:00:00.000Z' },
    { id: 'leg-2', from: 'a', channel: `#${legacyChan}`, message: 'old-2', timestamp: '2026-01-01T00:01:00.000Z' }
  ]), 'utf8');
  fs.writeFileSync(legacyJsonl, JSON.stringify({
    id: 'new-1', from: 'b', channel: `#${legacyChan}`, message: 'new-1', timestamp: '2026-01-01T00:02:00.000Z'
  }) + '\n', 'utf8');

  const combinedTail = await readChannelAsync(legacyChan, { meshDir, limit: 3 });
  assert.deepStrictEqual(combinedTail.map((m) => m.id), ['leg-1', 'leg-2', 'new-1']);

  // Legacy JSON array stored inside a .jsonl file falls back safely
  const arrayInJsonlChan = 'array-in-jsonl';
  const arrayJsonlFile = getChannelFile(arrayInJsonlChan, meshDir);
  fs.writeFileSync(arrayJsonlFile, JSON.stringify([
    { id: 'arr-1', from: 'a', channel: `#${arrayInJsonlChan}`, message: 'a1', timestamp: '2026-01-01T00:00:00.000Z' },
    { id: 'arr-2', from: 'b', channel: `#${arrayInJsonlChan}`, message: 'a2', timestamp: '2026-01-01T00:01:00.000Z' }
  ], null, 2), 'utf8');
  const arrTail = await readChannelAsync(arrayInJsonlChan, { meshDir, limit: 1 });
  assert.strictEqual(arrTail.length, 1);
  assert.strictEqual(arrTail[0].id, 'arr-2');
});

