// test/antigravity-bridge-path-traversal.test.js - Adversarial ID & Path Containment Tests
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  routeMessageToAntigravity,
  validateMessageId,
  resolveContainedPath,
  getDualMailboxDirs
} = require('../src/bridges/antigravity-bridge');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

function listAllFilesRecursive(dir) {
  const results = [];
  if (!fs.existsSync(dir)) return results;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listAllFilesRecursive(fullPath));
    } else {
      results.push(fullPath);
    }
  }
  return results;
}

test('antigravity-bridge: rejects adversarial path traversal and null-byte message IDs without writing outside inbox', async (t) => {
  const { root } = withIsolatedMeshEnv(t, 'intercom-ag-traversal-');
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const adversarialIds = [
    '../../evil',
    '..\\evil',
    '..\\..\\evil',
    'valid\0evil',
    'foo/bar',
    'foo\\bar',
    'msg..dotdot',
    '',
    'a'.repeat(129),
    'bad id with spaces',
    '../outside/payload'
  ];

  for (const badId of adversarialIds) {
    assert.throws(
      () => validateMessageId(badId),
      /Invalid message ID/i,
      `validateMessageId should reject "${badId.replace(/\0/g, '\\0')}"`
    );

    await assert.rejects(
      () => routeMessageToAntigravity({
        id: badId,
        sender: 'attacker',
        message: 'attempt escape'
      }),
      /Invalid message ID/i,
      `routeMessageToAntigravity should reject "${badId.replace(/\0/g, '\\0')}"`
    );
  }

  // Verify zero files were created anywhere in the isolated root directory
  const createdFiles = listAllFilesRecursive(root);
  assert.strictEqual(createdFiles.length, 0, `Expected zero files created, found: ${createdFiles.join(', ')}`);
});

test('antigravity-bridge: resolveContainedPath enforces canonical directory jail', (t) => {
  const { root } = withIsolatedMeshEnv(t, 'intercom-ag-contain-');
  const inboxDir = path.join(root, 'inbox', 'antigravity');
  fs.mkdirSync(inboxDir, { recursive: true });

  const valid = resolveContainedPath(inboxDir, '1700000000000_valid-id_1.json');
  assert.ok(valid.startsWith(path.resolve(inboxDir) + path.sep));

  assert.throws(
    () => resolveContainedPath(inboxDir, '../../evil.json'),
    /Path containment violation/i
  );
  assert.throws(
    () => resolveContainedPath(inboxDir, '../antigravity-evil/file.json'),
    /Path containment violation/i
  );
  assert.throws(
    () => resolveContainedPath(inboxDir, 'foo\0bar.json'),
    /Invalid envelope filename/i
  );
});

test('antigravity-bridge: accepts valid message IDs and writes strictly inside dual inbox directories', async (t) => {
  const { root } = withIsolatedMeshEnv(t, 'intercom-ag-valid-id-');
  const prevCwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(prevCwd));

  const validId = 'msg-01_valid.test-ID';
  const receipt = await routeMessageToAntigravity({
    id: validId,
    sender: 'tester',
    message: 'safe payload'
  });

  assert.strictEqual(receipt.success, true);
  assert.strictEqual(receipt.messageId, validId);
  assert.ok(receipt.dualMailboxes.length >= 1);

  const dirs = getDualMailboxDirs().map((d) => path.resolve(d));
  for (const writtenPath of receipt.dualMailboxes) {
    const resolved = path.resolve(writtenPath);
    assert.ok(
      dirs.some((d) => resolved.startsWith(d + path.sep)),
      `Written file ${resolved} must be contained inside an inbox directory`
    );
  }
});
