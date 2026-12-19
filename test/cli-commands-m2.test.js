// test/cli-commands-m2.test.js - Milestone 2 CLI Commands Test Suite
const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const { enqueueDlq, clearDlq, getDlq } = require('../src/core/dlq');
const { clearChannel, readChannel } = require('../src/core/mesh');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

function runIntercomCli(args, env) {
  return execFileSync(process.execPath, ['bin/intercom.js', ...args], { encoding: 'utf8', env });
}

test('#45: CLI dlq list, show, and clear commands', (t) => {
  const { env } = withIsolatedMeshEnv(t, 'intercom-cli-dlq-');
  clearDlq();

  // Populate DLQ with test failures
  enqueueDlq({
    id: 'cli-dlq-test-1',
    to: 'target-agent-a',
    from: 'dispatcher-1',
    message: 'Payload delivery failed'
  }, 'Simulated gateway timeout');

  enqueueDlq({
    id: 'cli-dlq-test-2',
    to: 'target-agent-b',
    from: 'dispatcher-2',
    message: 'Process crashed'
  }, 'Out of memory');

  // 1. dlq list
  const listOut = runIntercomCli(['dlq', 'list'], env);
  assert.match(listOut, /DEAD LETTER QUEUE/i);
  assert.match(listOut, /cli-dlq-test-1/);
  assert.match(listOut, /cli-dlq-test-2/);

  // 2. dlq list --json
  const listJsonOut = runIntercomCli(['dlq', 'list', '--json'], env);
  const parsedList = JSON.parse(listJsonOut);
  assert.strictEqual(parsedList.length, 2);
  assert.strictEqual(parsedList[0].id, 'cli-dlq-test-1');

  // 3. dlq show <id>
  const showOut = runIntercomCli(['dlq', 'show', 'cli-dlq-test-1'], env);
  assert.match(showOut, /cli-dlq-test-1/);
  assert.match(showOut, /Simulated gateway timeout/);

  // 4. dlq show <id> --json
  const showJsonOut = runIntercomCli(['dlq', 'show', 'cli-dlq-test-1', '--json'], env);
  const parsedItem = JSON.parse(showJsonOut);
  assert.strictEqual(parsedItem.id, 'cli-dlq-test-1');
  assert.strictEqual(parsedItem.to, 'target-agent-a');

  // 5. dlq clear
  const clearOut = runIntercomCli(['dlq', 'clear'], env);
  assert.match(clearOut, /Dead Letter Queue cleared/i);
  assert.strictEqual(getDlq().length, 0);

  // Verify dlq list shows clean
  const cleanListOut = runIntercomCli(['dlq', 'list'], env);
  assert.match(cleanListOut, /DLQ is clean/i);
});

test('#46: CLI channel send, list, and read commands', (t) => {
  const { env } = withIsolatedMeshEnv(t, 'intercom-cli-chan-');
  const testChannel = `test-chan-${Date.now()}`;
  clearChannel(testChannel);

  // 1. channel send (formatted)
  const sendOut1 = runIntercomCli(['channel', 'send', `#${testChannel}`, 'Broadcast message 1', '--from', 'agent-alpha'], env);
  assert.match(sendOut1, /CHANNEL PUBLISHED/i);
  assert.match(sendOut1, new RegExp(`#${testChannel}`));

  // 2. channel send (--json)
  const sendOut2 = runIntercomCli(['channel', 'send', `#${testChannel}`, 'Broadcast message 2', '--from', 'agent-beta', '--json'], env);
  const parsedRes = JSON.parse(sendOut2);
  assert.strictEqual(parsedRes.channel, `#${testChannel}`);
  assert.strictEqual(parsedRes.message, 'Broadcast message 2');
  assert.strictEqual(parsedRes.from, 'agent-beta');

  // 3. channel list
  const listOut = runIntercomCli(['channel', 'list'], env);
  assert.match(listOut, new RegExp(`#${testChannel}`));

  // 4. channel list --json
  const listJsonOut = runIntercomCli(['channel', 'list', '--json'], env);
  const parsedChans = JSON.parse(listJsonOut);
  const foundChan = parsedChans.find(c => c.name === `#${testChannel}`);
  assert.ok(foundChan);
  assert.strictEqual(foundChan.total, 2);

  // 5. channel read
  const readOut = runIntercomCli(['channel', 'read', `#${testChannel}`], env);
  assert.match(readOut, /Broadcast message 1/);
  assert.match(readOut, /Broadcast message 2/);

  // 6. channel read --json
  const readJsonOut = runIntercomCli(['channel', 'read', `#${testChannel}`, '--json'], env);
  const parsedMsgs = JSON.parse(readJsonOut);
  assert.strictEqual(parsedMsgs.length, 2);
  assert.strictEqual(parsedMsgs[0].message, 'Broadcast message 1');
  assert.strictEqual(parsedMsgs[1].message, 'Broadcast message 2');

  // Clean up
  clearChannel(testChannel);
  assert.strictEqual(readChannel(testChannel).length, 0);
});
