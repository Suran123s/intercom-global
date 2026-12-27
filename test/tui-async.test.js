/**
 * test/tui-async.test.js
 *
 * Improvement #18: Blessed TUI async crash bugfix verification against real bin/intercom-tui.js.
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { listActiveMailboxes, writeMessage } = require('../src/core/mesh');
const tui = require('../bin/intercom-tui.js');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('Improvement #18: listActiveMailboxes returns a valid awaitable promise of array and TUI loadLists/refresh handles it cleanly', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-tui-async-');
  t.after(() => tui.destroyScreen());

  await writeMessage('async_peer_alpha', {
    sender: 'tester',
    recipient: 'async_peer_alpha',
    type: 'task_dispatch',
    payload: { message: 'hello async tui' }
  });

  const result = listActiveMailboxes();
  assert.ok(result instanceof Promise || typeof result.then === 'function', 'Must return a Promise');

  const mailboxes = await result;
  assert.ok(Array.isArray(mailboxes), 'Resolved value must be an array');
  assert.doesNotThrow(() => {
    mailboxes.map(m => m.name);
  }, 'Must support .map without throwing');

  await tui.loadLists();
  const state = tui.getState();
  assert.ok(Array.isArray(state.agentList));
  assert.ok(state.agentList.includes('async_peer_alpha'));

  tui.setState({ activeNav: 3 }); // Peers view
  await tui.refresh();
  const frame = tui.renderFrame(100, 30);
  assert.strictEqual(frame.length, 30);
});

test('TUI safe-fs confinement blocks symlinked inbox dirs, envelopes, legacy mailboxes, and channel files with non-fatal status notice', async (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-tui-symlink-');
  t.after(() => tui.destroyScreen());

  // External secret files outside meshDir
  const outsideDir = path.join(root, 'outside-tui-secrets');
  fs.mkdirSync(outsideDir, { recursive: true, mode: 0o700 });
  const outsideEnvelope = path.join(outsideDir, '1700000000000_secret-env.json');
  fs.writeFileSync(
    outsideEnvelope,
    JSON.stringify({ id: 'secret-env', from: 'attacker', message: 'LEAKED_ENVELOPE_SECRET' }),
    'utf8'
  );
  const outsideArray = path.join(outsideDir, 'secret-list.json');
  fs.writeFileSync(
    outsideArray,
    JSON.stringify([{ id: 'secret-arr', from: 'attacker', message: 'LEAKED_ARRAY_SECRET' }]),
    'utf8'
  );

  fs.mkdirSync(path.join(meshDir, 'inbox'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(meshDir, 'channels'), { recursive: true, mode: 0o700 });

  // 1. Symlinked inbox directory: meshDir/inbox/<agent>
  fs.symlinkSync(outsideDir, path.join(meshDir, 'inbox', 'sym_dir_peer'), 'dir');
  tui.setState({ lastStatusNotice: 'clean' });
  const resDir = await tui.readAgentInboxEnvelopes(meshDir, 'sym_dir_peer', 50);
  assert.deepStrictEqual(resDir.messages, []);
  assert.strictEqual(resDir.blocked, true);
  assert.match(tui.getState().lastStatusNotice, /Security/i);

  tui.setState({ lastStatusNotice: 'clean' });
  const threadDir = await tui.loadThreadMessages(false, 'sym_dir_peer', { force: true });
  assert.deepStrictEqual(threadDir, []);
  assert.match(tui.getState().lastStatusNotice, /Security/i);

  // 2. Symlinked envelope file: meshDir/inbox/<agent>/<envelope>.json
  const envPeerDir = path.join(meshDir, 'inbox', 'sym_env_peer');
  fs.mkdirSync(envPeerDir, { recursive: true, mode: 0o700 });
  fs.symlinkSync(outsideEnvelope, path.join(envPeerDir, '1700000000000_secret-env.json'), 'file');

  tui.setState({ lastStatusNotice: 'clean' });
  const resEnv = await tui.readAgentInboxEnvelopes(meshDir, 'sym_env_peer', 50);
  assert.deepStrictEqual(resEnv.messages, []);
  assert.strictEqual(resEnv.blocked, true);
  assert.match(tui.getState().lastStatusNotice, /Security/i);

  tui.setState({ lastStatusNotice: 'clean' });
  const threadEnv = await tui.loadThreadMessages(false, 'sym_env_peer', { force: true });
  assert.deepStrictEqual(threadEnv, []);
  assert.match(tui.getState().lastStatusNotice, /Security/i);

  // 3. Symlinked legacy mailbox file: meshDir/<agent>.json
  fs.symlinkSync(outsideArray, path.join(meshDir, 'sym_legacy_peer.json'), 'file');

  tui.setState({ lastStatusNotice: 'clean' });
  const resLeg = await tui.readAgentInboxEnvelopes(meshDir, 'sym_legacy_peer', 50);
  assert.deepStrictEqual(resLeg.messages, []);
  assert.strictEqual(resLeg.blocked, true);
  assert.match(tui.getState().lastStatusNotice, /Security/i);

  tui.setState({ lastStatusNotice: 'clean' });
  const threadLeg = await tui.loadThreadMessages(false, 'sym_legacy_peer', { force: true });
  assert.deepStrictEqual(threadLeg, []);
  assert.match(tui.getState().lastStatusNotice, /Security/i);

  // 4. Symlinked channel file: meshDir/channels/<channel>.json
  fs.symlinkSync(outsideArray, path.join(meshDir, 'channels', 'sym_channel.json'), 'file');

  tui.setState({ lastStatusNotice: 'clean', activeNav: 2, selectedChannel: 'sym_channel' });
  const threadCh = await tui.loadThreadMessages(true, 'sym_channel', { force: true });
  assert.deepStrictEqual(threadCh, []);
  assert.match(tui.getState().lastStatusNotice, /Security/i);

  // TUI still renders cleanly without crashing or leaking external secrets
  const frame = tui.renderFrame(100, 30);
  assert.strictEqual(frame.length, 30);
  const joined = frame.join('\n');
  assert.ok(!joined.includes('LEAKED_ENVELOPE_SECRET'));
  assert.ok(!joined.includes('LEAKED_ARRAY_SECRET'));

  // 5. Valid peer thread still loads and preserves read-only mtime caching
  await writeMessage('legit_cached_peer', {
    sender: 'tester',
    recipient: 'legit_cached_peer',
    type: 'task_dispatch',
    payload: { message: 'legit cached message' }
  });
  const firstLoad = await tui.loadThreadMessages(false, 'legit_cached_peer', { force: true });
  assert.strictEqual(firstLoad.length, 1);
  const secondLoad = await tui.loadThreadMessages(false, 'legit_cached_peer');
  assert.strictEqual(secondLoad, firstLoad, 'Unmodified thread must hit mtime cache');
  assert.strictEqual(fs.existsSync(path.join(meshDir, 'locks')), false, 'TUI read must remain read-only without creating locks');
});
