const { describe, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  JSON_RPC_ERRORS,
  extractA2AText,
  processA2AMessage,
  cancelA2ATask,
  cancelA2ATaskAsync,
  handleA2AJsonRpc,
  isJsonRpcRequest,
  persistTaskRecord,
  getA2ATask,
  getA2ATasksDir,
  getA2AMeshIndexDir,
  pruneExpiredTaskFiles,
  pruneExpiredTaskFilesAsync,
  clearA2ATaskCache
} = require('../../src/bridges/a2a');
const { withIsolatedMeshEnv } = require('../helpers/isolated-env');

function makeTask(taskId, meshId, offsetMs) {
  const ts = new Date(Date.now() + offsetMs).toISOString();
  return {
    taskId,
    status: 'SUBMITTED',
    createdTime: ts,
    updatedTime: ts,
    recipient: 'worker',
    sender: 'a2a-client',
    message: { role: 'agent', content: { text: `task ${taskId}` } },
    metadata: { meshId, timestamp: ts }
  };
}

describe('src/bridges/a2a.js maxTasks disk eviction and extractA2AText fallback branches', () => {
  test('pruneExpiredTaskFiles (sync) enforces maxTasks oldest-first eviction, excludeTaskId protection, cache/index removal, and ENOENT handling', (t) => {
    withIsolatedMeshEnv(t, 'intercom-a2a-prune-sync-');
    const prevMax = process.env.INTERCOM_A2A_MAX_TASKS;
    process.env.INTERCOM_A2A_MAX_TASKS = '2';
    t.after(() => {
      if (prevMax === undefined) delete process.env.INTERCOM_A2A_MAX_TASKS;
      else process.env.INTERCOM_A2A_MAX_TASKS = prevMax;
      clearA2ATaskCache();
    });
    clearA2ATaskCache();

    const tasksDir = getA2ATasksDir();
    const indexDir = getA2AMeshIndexDir(tasksDir);

    const t1 = makeTask('task-sync-1', 'mesh-sync-1', -4000);
    const t2 = makeTask('task-sync-2', 'mesh-sync-2', -3000);
    const t3 = makeTask('task-sync-3', 'mesh-sync-3', -2000);
    const t4 = makeTask('task-sync-4', 'mesh-sync-4', -1000);

    for (const rec of [t1, t2, t3, t4]) {
      persistTaskRecord(rec);
      assert.ok(getA2ATask(rec.taskId), `Task ${rec.taskId} should be cached`);
    }

    // Protect oldest task (t1); expect t2 and t3 to be evicted, leaving t1 and t4
    const removed = pruneExpiredTaskFiles(tasksDir, true, { excludeTaskId: t1.taskId });
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(path.join(tasksDir, `${t1.taskId}.json`)), true, 'Protected oldest task must remain');
    assert.equal(fs.existsSync(path.join(tasksDir, `${t2.taskId}.json`)), false, 'Second oldest task must be evicted');
    assert.equal(fs.existsSync(path.join(tasksDir, `${t3.taskId}.json`)), false, 'Third oldest task must be evicted');
    assert.equal(fs.existsSync(path.join(tasksDir, `${t4.taskId}.json`)), true, 'Newest task must remain');

    // Verify in-memory cache and by-mesh index cleaned for evicted tasks
    assert.equal(getA2ATask(t2.taskId), null);
    assert.equal(getA2ATask(t3.taskId), null);
    assert.equal(fs.existsSync(path.join(indexDir, 'mesh-sync-2.json')), false);
    assert.equal(fs.existsSync(path.join(indexDir, 'mesh-sync-3.json')), false);
    assert.equal(fs.existsSync(path.join(indexDir, 'mesh-sync-1.json')), true);

    // Now test ENOENT tolerance during sync maxTasks eviction
    const t5 = makeTask('task-sync-5', 'mesh-sync-5', 0);
    persistTaskRecord(t5);
    const victimPath = path.join(tasksDir, `${t1.taskId}.json`);
    const origUnlinkSync = fs.unlinkSync;
    t.after(() => { fs.unlinkSync = origUnlinkSync; });

    let injectedEnoent = false;
    fs.unlinkSync = (p) => {
      if (String(p) === victimPath && !injectedEnoent) {
        injectedEnoent = true;
        origUnlinkSync(p);
        const err = new Error('Simulated concurrent deletion');
        err.code = 'ENOENT';
        throw err;
      }
      return origUnlinkSync(p);
    };

    const removedEnoent = pruneExpiredTaskFiles(tasksDir, true);
    assert.equal(injectedEnoent, true);
    assert.equal(removedEnoent, 1);
    assert.equal(getA2ATask(t1.taskId), null);
  });

  test('pruneExpiredTaskFilesAsync enforces maxTasks oldest-first eviction, excludeTaskId protection, cache/index removal, and ENOENT handling', async (t) => {
    withIsolatedMeshEnv(t, 'intercom-a2a-prune-async-');
    const prevMax = process.env.INTERCOM_A2A_MAX_TASKS;
    process.env.INTERCOM_A2A_MAX_TASKS = '2';
    t.after(() => {
      if (prevMax === undefined) delete process.env.INTERCOM_A2A_MAX_TASKS;
      else process.env.INTERCOM_A2A_MAX_TASKS = prevMax;
      clearA2ATaskCache();
    });
    clearA2ATaskCache();

    const tasksDir = getA2ATasksDir();
    const indexDir = getA2AMeshIndexDir(tasksDir);

    const t1 = makeTask('task-async-1', 'mesh-async-1', -4000);
    const t2 = makeTask('task-async-2', 'mesh-async-2', -3000);
    const t3 = makeTask('task-async-3', 'mesh-async-3', -2000);
    const t4 = makeTask('task-async-4', 'mesh-async-4', -1000);

    for (const rec of [t1, t2, t3, t4]) {
      persistTaskRecord(rec);
      assert.ok(getA2ATask(rec.taskId));
    }

    // Protect oldest task (t1); expect t2 and t3 evicted
    const removed = await pruneExpiredTaskFilesAsync(tasksDir, true, { excludeTaskId: t1.taskId });
    assert.equal(removed, 2);
    assert.equal(fs.existsSync(path.join(tasksDir, `${t1.taskId}.json`)), true);
    assert.equal(fs.existsSync(path.join(tasksDir, `${t2.taskId}.json`)), false);
    assert.equal(fs.existsSync(path.join(tasksDir, `${t3.taskId}.json`)), false);
    assert.equal(fs.existsSync(path.join(tasksDir, `${t4.taskId}.json`)), true);
    assert.equal(getA2ATask(t2.taskId), null);
    assert.equal(getA2ATask(t3.taskId), null);
    assert.equal(fs.existsSync(path.join(indexDir, 'mesh-async-2.json')), false);
    assert.equal(fs.existsSync(path.join(indexDir, 'mesh-async-3.json')), false);

    // Test ENOENT tolerance during async maxTasks eviction
    const t5 = makeTask('task-async-5', 'mesh-async-5', 0);
    persistTaskRecord(t5);
    const victimPath = path.join(tasksDir, `${t1.taskId}.json`);
    const origPromisesUnlink = fs.promises.unlink;
    t.after(() => { fs.promises.unlink = origPromisesUnlink; });

    let injectedEnoent = false;
    fs.promises.unlink = async (p) => {
      if (String(p) === victimPath && !injectedEnoent) {
        injectedEnoent = true;
        await origPromisesUnlink(p);
        const err = new Error('Simulated async concurrent deletion');
        err.code = 'ENOENT';
        throw err;
      }
      return origPromisesUnlink(p);
    };

    const removedEnoent = await pruneExpiredTaskFilesAsync(tasksDir, true);
    assert.equal(injectedEnoent, true);
    assert.equal(removedEnoent, 1);
    assert.equal(getA2ATask(t1.taskId), null);
  });

  test('extractA2AText covers all primary and fallback extraction branches', () => {
    // 1. body.text
    assert.equal(extractA2AText({ text: 'direct text', prompt: 'ignored' }), 'direct text');

    // 2. body.prompt (when body.text is blank/missing)
    assert.equal(extractA2AText({ text: '   ', prompt: 'from prompt' }), 'from prompt');

    // 3. string body.message
    assert.equal(extractA2AText({ prompt: '  ', message: 'string message' }), 'string message');

    // 4. msg.content.text
    assert.equal(
      extractA2AText({ message: { content: { text: 'nested content text' } } }),
      'nested content text'
    );

    // 5. string msg.content
    assert.equal(
      extractA2AText({ message: { content: 'string msg content' } }),
      'string msg content'
    );

    // 6. msg.text
    assert.equal(
      extractA2AText({ message: { content: '   ', text: 'msg text field' } }),
      'msg text field'
    );

    // 7. msg.parts variants (string, { text }, { content }, ignored entries)
    assert.equal(
      extractA2AText({
        message: {
          parts: [
            'raw part',
            { text: 'part text' },
            { content: 'part content' },
            { other: 42 },
            null,
            ''
          ]
        }
      }),
      'raw part\npart text\npart content'
    );

    // 8. JSON.stringify(msg.content) fallback when content is non-string/non-text object or number
    assert.equal(
      extractA2AText({ message: { parts: [{ other: 1 }], content: { structured: true, count: 3 } } }),
      JSON.stringify({ structured: true, count: 3 })
    );

    // 9. JSON.stringify(msg) fallback when msg has keys but no recognized text/content/parts
    assert.equal(
      extractA2AText({ message: { action: 'ping', seq: 7 } }),
      JSON.stringify({ action: 'ping', seq: 7 })
    );

    // 10. Empty/unrecognized inputs return empty string
    assert.equal(extractA2AText({}), '');
    assert.equal(extractA2AText({ message: {} }), '');
    assert.equal(extractA2AText({ message: ['array-not-object'] }), '');
  });

  test('prune throttling, missing dir, cancel idempotency, and JSON-RPC validation edge cases', async (t) => {
    const { root } = withIsolatedMeshEnv(t, 'intercom-a2a-edge-');
    const prevTasksDir = process.env.INTERCOM_A2A_TASKS_DIR;
    t.after(() => {
      if (prevTasksDir === undefined) delete process.env.INTERCOM_A2A_TASKS_DIR;
      else process.env.INTERCOM_A2A_TASKS_DIR = prevTasksDir;
      clearA2ATaskCache();
    });
    clearA2ATaskCache();

    // INTERCOM_A2A_TASKS_DIR override (absolute and relative)
    const customDir = path.join(root, 'custom-a2a-tasks');
    process.env.INTERCOM_A2A_TASKS_DIR = customDir;
    assert.equal(getA2ATasksDir(), customDir);
    process.env.INTERCOM_A2A_TASKS_DIR = 'rel-a2a-tasks';
    assert.equal(getA2ATasksDir(), path.resolve(process.cwd(), 'rel-a2a-tasks'));
    delete process.env.INTERCOM_A2A_TASKS_DIR;

    // Missing tasksDir returns 0 cleanly
    const nonexistentDir = path.join(root, 'does-not-exist-tasks');
    assert.equal(pruneExpiredTaskFiles(nonexistentDir, true), 0);
    assert.equal(await pruneExpiredTaskFilesAsync(nonexistentDir, true), 0);

    // Non-forced prune within minInterval is throttled and returns 0
    assert.equal(pruneExpiredTaskFiles(nonexistentDir, false), 0);
    assert.equal(await pruneExpiredTaskFilesAsync(nonexistentDir, false), 0);

    // processA2AMessage validation errors: non-object payload & invalid dispatchFn
    assert.throws(() => processA2AMessage(null, () => {}), (err) => err.statusCode === 400);
    assert.throws(() => processA2AMessage([], () => {}), (err) => err.statusCode === 400);
    assert.throws(() => processA2AMessage({ recipient: 'a', text: 'hi' }, 'not-a-fn'), (err) => err.statusCode === 500);

    // cancelA2ATask & cancelA2ATaskAsync: missing task -> null, already CANCELED -> idempotent return
    assert.equal(cancelA2ATask('task-missing-sync'), null);
    assert.equal(await cancelA2ATaskAsync('task-missing-async'), null);

    const rec = makeTask('task-cancel-idem', 'mesh-cancel-idem', 0);
    persistTaskRecord(rec);
    const canceled1 = cancelA2ATask(rec.taskId);
    assert.equal(canceled1.status, 'CANCELED');
    const canceled2 = cancelA2ATask(rec.taskId);
    assert.equal(canceled2.status, 'CANCELED');
    const canceled3 = await cancelA2ATaskAsync(rec.taskId);
    assert.equal(canceled3.status, 'CANCELED');

    // isJsonRpcRequest on non-object/array
    assert.equal(isJsonRpcRequest(null), false);
    assert.equal(isJsonRpcRequest([]), false);

    // handleA2AJsonRpc edge cases
    const dispatchStub = async (from, to, text) => ({ id: 'm1', from, to, message: text, timestamp: new Date().toISOString() });
    assert.equal((await handleA2AJsonRpc(null, dispatchStub)).error.code, JSON_RPC_ERRORS.INVALID_REQUEST);
    assert.equal((await handleA2AJsonRpc([], dispatchStub)).error.code, JSON_RPC_ERRORS.INVALID_REQUEST);
    assert.equal(
      (await handleA2AJsonRpc({ jsonrpc: '2.0', id: { bad: true }, method: 'message/send' }, dispatchStub)).error.code,
      JSON_RPC_ERRORS.INVALID_REQUEST
    );
    assert.equal(
      (await handleA2AJsonRpc({ jsonrpc: '2.0', id: 1, method: 'message/send' }, dispatchStub)).error.code,
      JSON_RPC_ERRORS.INVALID_PARAMS
    );
    assert.equal(
      (await handleA2AJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tasks/get', params: {} }, dispatchStub)).error.code,
      JSON_RPC_ERRORS.INVALID_PARAMS
    );
    assert.equal(
      (await handleA2AJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tasks/cancel', params: {} }, dispatchStub)).error.code,
      JSON_RPC_ERRORS.INVALID_PARAMS
    );
    assert.equal(
      (await handleA2AJsonRpc({ jsonrpc: '2.0', id: 4, method: 'tasks/cancel', params: { taskId: 'task-not-here' } }, dispatchStub)).error.code,
      JSON_RPC_ERRORS.TASK_NOT_FOUND
    );
  });
});
