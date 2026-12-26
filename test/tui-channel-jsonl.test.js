/**
 * test/tui-channel-jsonl.test.js
 *
 * Regression tests for TUI channel loading via readChannelAsync:
 *   - Active .jsonl channels written by sendChannelMessage / sendChannelMessageAsync
 *   - Legacy .json channels
 *   - Post-migration .json -> .jsonl transitions
 *   - Cache invalidation on rapid appends
 *   - 50-message trailing cap
 *   - Missing channels without creating channels/ directory
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sendChannelMessage, sendChannelMessageAsync, listChannels } = require('../src/core/mesh');
const tui = require('../bin/intercom-tui.js');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('loadThreadMessages reads .jsonl channel messages and renders them in TUI frame', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-tui-ch-jsonl-');
  t.after(() => tui.destroyScreen());

  sendChannelMessage('general', 'alice', 'First JSONL broadcast');
  await sendChannelMessageAsync('general', 'bob', 'Second JSONL broadcast');

  const channels = listChannels();
  const generalMeta = channels.find((c) => c.name === '#general');
  assert.ok(generalMeta, 'listChannels should include #general');
  assert.equal(generalMeta.total, 2);

  const msgs = await tui.loadThreadMessages(true, 'general', { force: true });
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].message, 'First JSONL broadcast');
  assert.equal(msgs[1].message, 'Second JSONL broadcast');

  tui.setState({
    activeNav: 2,
    selectedType: 'channel',
    selectedChannel: 'general',
    channelList: ['general']
  });
  const frame = tui.stripAnsi(tui.renderFrame(100, 30).join('\n'));
  assert.ok(frame.includes('First JSONL broadcast'), 'Frame should render first JSONL message');
  assert.ok(frame.includes('Second JSONL broadcast'), 'Frame should render second JSONL message');
  assert.ok(!frame.includes('No messages yet'), 'Frame must not show empty placeholder');
});

test('loadThreadMessages reads legacy .json channel and handles post-migration .json -> .jsonl transition', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-tui-ch-legacy-');
  t.after(() => tui.destroyScreen());

  const channelsDir = path.join(meshDir, 'channels');
  fs.mkdirSync(channelsDir, { recursive: true });
  const legacyFile = path.join(channelsDir, 'legacy_room.json');
  fs.writeFileSync(legacyFile, JSON.stringify([
    { id: 'leg-1', from: 'alice', message: 'Legacy message one', timestamp: '2026-01-01T00:00:00.000Z' }
  ], null, 2));

  const beforeMigration = await tui.loadThreadMessages(true, 'legacy_room');
  assert.equal(beforeMigration.length, 1);
  assert.equal(beforeMigration[0].message, 'Legacy message one');

  // Appending via sendChannelMessage migrates .json -> .jsonl and unlinks .json
  sendChannelMessage('legacy_room', 'bob', 'Migrated JSONL message two');
  assert.equal(fs.existsSync(legacyFile), false, 'Legacy .json file should be unlinked after migration');
  assert.equal(fs.existsSync(path.join(channelsDir, 'legacy_room.jsonl')), true, '.jsonl file should exist after migration');

  // Without force:true, composite stamp must detect the migration and reload both messages
  const afterMigration = await tui.loadThreadMessages(true, 'legacy_room');
  assert.equal(afterMigration.length, 2);
  assert.equal(afterMigration[0].message, 'Legacy message one');
  assert.equal(afterMigration[1].message, 'Migrated JSONL message two');
});

test('loadThreadMessages invalidates cache on rapid appends to .jsonl', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-tui-ch-cache-');
  t.after(() => tui.destroyScreen());

  sendChannelMessage('updates', 'alice', 'Update 1');
  const first = await tui.loadThreadMessages(true, 'updates');
  assert.equal(first.length, 1);

  // Cache hit when unchanged
  const cachedHit = await tui.loadThreadMessages(true, 'updates');
  assert.strictEqual(cachedHit, first, 'Unchanged channel should return cached array');

  // Rapid append (potentially same millisecond) changes file size and must invalidate cache
  sendChannelMessage('updates', 'bob', 'Update 2');
  const second = await tui.loadThreadMessages(true, 'updates');
  assert.equal(second.length, 2);
  assert.equal(second[1].message, 'Update 2');
});

test('loadThreadMessages caps channel history to trailing 50 messages', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-tui-ch-cap-');
  t.after(() => tui.destroyScreen());

  for (let i = 1; i <= 65; i++) {
    sendChannelMessage('highvol', 'bot', `msg-${i}`);
  }

  const msgs = await tui.loadThreadMessages(true, 'highvol', { force: true });
  assert.equal(msgs.length, 50);
  assert.equal(msgs[0].message, 'msg-16');
  assert.equal(msgs[49].message, 'msg-65');
});

test('loadThreadMessages returns empty array for missing channel without creating channels dir', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-tui-ch-missing-');
  t.after(() => tui.destroyScreen());

  const channelsDir = path.join(meshDir, 'channels');
  assert.equal(fs.existsSync(channelsDir), false, 'channels dir should not exist initially');

  const msgs = await tui.loadThreadMessages(true, 'nonexistent_room');
  assert.deepEqual(msgs, []);
  assert.equal(fs.existsSync(channelsDir), false, 'loadThreadMessages must not create channels dir on miss');
});
