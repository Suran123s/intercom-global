const test = require('node:test');
const assert = require('node:assert/strict');
const { IntercomDaemon } = require('../src/core/daemon');
const { createServer } = require('../src/core/server');
const { readInbox, clearInbox } = require('../src/core/mesh');
const { Interrupter, interruptAgent, hasInterruptFlag, consumeInterruptFlag } = require('../src/core/interrupter');
const { metrics } = require('../src/core/metrics');
const { withIsolatedMeshEnv, getFreePort, listenEphemeral, closeServer } = require('./helpers/isolated-env');

function getInterruptCounter(tier, status) {
  const normalized = metrics._normalizeLabels({ tier, status });
  const key = metrics._seriesKey('intercom_controller_interrupt_total', normalized);
  const entry = metrics.counters.get(key);
  return entry ? entry.value : 0;
}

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

for (const mode of ['auto', 'jsonrpc']) {
  test(`Interrupter.interruptAgent with mode=${mode} does not resurrect consumed flag after HTTP daemon success`, async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, `intercom-int-no-resurrect-${mode}-`);
    const daemon = new IntercomDaemon({ port: 0 });
    await daemon.start();
    t.after(() => daemon.stop());

    const clientInterrupter = new Interrupter({ port: daemon.port, meshDir });
    const originalHandleInterrupt = daemon.handleInterrupt.bind(daemon);
    let consumedDuringHttp = null;

    daemon.handleInterrupt = async (body) => {
      const result = await originalHandleInterrupt(body);
      // Simulate the target agent consuming <target>.flag after the daemon writes it,
      // before the HTTP 200 response returns to the client.
      consumedDuringHttp = await clientInterrupter.consumeInterruptFlag('alice');
      return result;
    };

    const beforeMeshAttempted = getInterruptCounter('mesh', 'attempted');
    const beforeMeshSucceeded = getInterruptCounter('mesh', 'succeeded');

    const reason = `Online ${mode} interrupt without flag resurrection`;
    const result = await clientInterrupter.interruptAgent('alice', reason, { mode });

    assert.equal(result.interrupted, true);
    assert.ok(result.details.tiersAttempted.includes('out_of_band_http_daemon'));
    assert.ok(
      !result.details.tiersAttempted.includes('mesh'),
      `Expected tiersAttempted to omit 'mesh' on HTTP success for mode=${mode}, got ${JSON.stringify(result.details.tiersAttempted)}`
    );
    assert.ok(result.details.tiersExecuted.includes('out_of_band_http_daemon'));
    assert.ok(result.details.tiersExecuted.includes('mesh'));
    assert.ok(result.details.tiersExecuted.includes('safe_path_envelope'));
    assert.ok(result.details.tiersExecuted.includes('safe_path_flag_file'));

    // Daemon executed Tier 3 mesh once; client must not add an unmatched mesh attempt
    const meshAttemptedDelta = getInterruptCounter('mesh', 'attempted') - beforeMeshAttempted;
    const meshSucceededDelta = getInterruptCounter('mesh', 'succeeded') - beforeMeshSucceeded;
    assert.equal(meshAttemptedDelta, 1, `Expected +1 mesh attempted (daemon only) for mode=${mode}`);
    assert.equal(meshSucceededDelta, 1, `Expected +1 mesh succeeded (daemon only) for mode=${mode}`);
    assert.equal(meshAttemptedDelta, meshSucceededDelta);

    // Target consumed the single flag written by the daemon before HTTP returned
    assert.ok(consumedDuringHttp, 'Expected target to consume flag written by daemon before HTTP returned');
    assert.equal(consumedDuringHttp.target, 'alice');
    assert.equal(consumedDuringHttp.reason, reason);

    // Client must NOT resurrect the consumed flag after HTTP success
    assert.equal(clientInterrupter.hasInterruptFlag('alice'), false);
    assert.equal(await clientInterrupter.consumeInterruptFlag('alice'), null);

    // Exactly 1 interrupt envelope persisted to alice's inbox
    const inbox = await readInbox('alice');
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].type, 'interrupt');
    assert.equal(inbox[0].priority, 'CRITICAL');
    assert.equal(inbox[0].payload.reason, reason);

    await clearInbox('alice');
  });

  test(`Interrupter.interruptAgent with mode=${mode} preserves offline Safe-Path fallback when daemon is unreachable`, async (t) => {
    const { meshDir } = withIsolatedMeshEnv(t, `intercom-int-offline-${mode}-`);
    const unreachablePort = await getFreePort();
    const clientInterrupter = new Interrupter({ port: unreachablePort, meshDir });

    const beforeMeshAttempted = getInterruptCounter('mesh', 'attempted');
    const beforeMeshSucceeded = getInterruptCounter('mesh', 'succeeded');

    const reason = `Offline ${mode} fallback interrupt`;
    const result = await clientInterrupter.interruptAgent('alice', reason, { mode });

    assert.equal(result.interrupted, true);
    assert.ok(result.details.tiersAttempted.includes('out_of_band_http_daemon'));
    assert.ok(result.details.tiersAttempted.includes('mesh'));
    assert.ok(!result.details.tiersExecuted.includes('out_of_band_http_daemon'));
    assert.ok(result.details.tiersExecuted.includes('mesh'));
    assert.ok(result.details.tiersExecuted.includes('safe_path_envelope'));
    assert.ok(result.details.tiersExecuted.includes('safe_path_flag_file'));
    assert.ok(result.details.httpDaemonNotice);

    const meshAttemptedDelta = getInterruptCounter('mesh', 'attempted') - beforeMeshAttempted;
    const meshSucceededDelta = getInterruptCounter('mesh', 'succeeded') - beforeMeshSucceeded;
    assert.equal(meshAttemptedDelta, 1, `Expected +1 mesh attempted on offline fallback for mode=${mode}`);
    assert.equal(meshSucceededDelta, 1, `Expected +1 mesh succeeded on offline fallback for mode=${mode}`);
    assert.equal(meshAttemptedDelta, meshSucceededDelta);

    // Local Tier 3 fallback wrote both envelope and flag
    const inbox = await readInbox('alice');
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].type, 'interrupt');
    assert.equal(inbox[0].payload.reason, reason);

    assert.equal(clientInterrupter.hasInterruptFlag('alice'), true);
    const consumed = await clientInterrupter.consumeInterruptFlag('alice');
    assert.ok(consumed);
    assert.equal(consumed.target, 'alice');
    assert.equal(consumed.reason, reason);
    assert.equal(clientInterrupter.hasInterruptFlag('alice'), false);

    await clearInbox('alice');
  });
}
