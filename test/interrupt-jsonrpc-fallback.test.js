const test = require('node:test');
const assert = require('node:assert/strict');
const { IntercomDaemon } = require('../src/core/daemon');
const { createServer } = require('../src/core/server');
const { readInbox, clearInbox } = require('../src/core/mesh');
const { interruptAgent, hasInterruptFlag, consumeInterruptFlag } = require('../src/core/interrupter');
const { withIsolatedMeshEnv, listenEphemeral, closeServer } = require('./helpers/isolated-env');

test('HTTP POST /api/intercom/interrupt with mode=jsonrpc (no stream) falls back to Safe-Path mesh on IntercomDaemon', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-int-jsonrpc-daemon-');
  const daemon = new IntercomDaemon({ port: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const res = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/interrupt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.authToken}`
    },
    body: JSON.stringify({
      target: 'alice',
      reason: 'Stop current run and switch branch',
      options: { mode: 'jsonrpc' }
    })
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'INTERRUPTED');
  assert.equal(body.details.interrupted, true);
  assert.ok(Array.isArray(body.details.details.tiersExecuted));
  assert.ok(
    body.details.details.tiersExecuted.includes('mesh'),
    `Expected tiersExecuted to include 'mesh', got ${JSON.stringify(body.details.details.tiersExecuted)}`
  );
  assert.ok(body.details.details.tiersExecuted.includes('safe_path_envelope'));
  assert.ok(body.details.details.tiersExecuted.includes('safe_path_flag_file'));

  // Verify interrupt envelope persisted to alice's inbox
  const inbox = await readInbox('alice');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].type, 'interrupt');
  assert.equal(inbox[0].priority, 'CRITICAL');
  assert.equal(inbox[0].payload.reason, 'Stop current run and switch branch');

  // Verify atomic interrupt flag exists
  assert.equal(hasInterruptFlag('alice'), true);
  await consumeInterruptFlag('alice');
  await clearInbox('alice');
});

test('HTTP POST /api/intercom/interrupt with mode=jsonrpc (no stream) falls back to Safe-Path mesh on router createServer', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-int-jsonrpc-router-');
  const server = createServer();
  const port = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const res = await fetch(`http://127.0.0.1:${port}/api/intercom/interrupt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${server.authToken}`
    },
    body: JSON.stringify({
      target: 'alice',
      reason: 'Router fallback interrupt',
      options: { mode: 'jsonrpc' }
    })
  });

  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, 'INTERRUPTED');
  assert.equal(body.details.interrupted, true);
  assert.ok(body.details.details.tiersExecuted.includes('mesh'));
  assert.ok(body.details.details.tiersExecuted.includes('safe_path_envelope'));

  const inbox = await readInbox('alice');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].type, 'interrupt');
  assert.equal(hasInterruptFlag('alice'), true);
  await consumeInterruptFlag('alice');
  await clearInbox('alice');
});

test('Direct interrupter.interruptAgent with mode=jsonrpc and no stream records attempted and executed mesh fallback tiers', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-int-jsonrpc-direct-');

  const result = await interruptAgent('alice', 'Direct streamless jsonrpc interrupt', {
    mode: 'jsonrpc',
    skipHttp: true
  });

  assert.equal(result.interrupted, true);
  assert.ok(result.details.tiersAttempted.includes('jsonrpc_in_band_cancellation'));
  assert.ok(result.details.tiersAttempted.includes('mesh'));
  assert.ok(result.details.tiersExecuted.includes('mesh'));
  assert.ok(result.details.tiersExecuted.includes('safe_path_envelope'));
  assert.ok(result.details.tiersExecuted.includes('safe_path_flag_file'));

  const inbox = await readInbox('alice');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].type, 'interrupt');
  assert.equal(hasInterruptFlag('alice'), true);
  await consumeInterruptFlag('alice');
  await clearInbox('alice');
});
