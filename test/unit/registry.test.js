// test/unit/registry.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  validateAgentCard,
  registerAgent,
  unregisterAgent,
  getAgentState,
  listActiveAgents,
  touchHeartbeat
} = require('../../src/core/registry');
const { withIsolatedMeshEnv } = require('../helpers/isolated-env');

test('validateAgentCard rejects non-objects, blank names, invalid ide/role/status, non-integer pid, and non-array capabilities', () => {
  for (const invalidCard of [null, undefined, 'string', 42, []]) {
    const res = validateAgentCard(invalidCard);
    assert.equal(res.valid, false);
    assert.match(res.errors[0], /non-null object/i);
  }

  const allBad = validateAgentCard({
    name: '   ',
    ide: 'not-a-real-ide',
    role: 'not-a-real-role',
    status: 'PAUSED',
    pid: 12.34,
    capabilities: 'not-an-array'
  });

  assert.equal(allBad.valid, false);
  assert.ok(allBad.errors.some((e) => /Field "name"/i.test(e)));
  assert.ok(allBad.errors.some((e) => /Field "ide"/i.test(e)));
  assert.ok(allBad.errors.some((e) => /Field "role"/i.test(e)));
  assert.ok(allBad.errors.some((e) => /Field "status"/i.test(e)));
  assert.ok(allBad.errors.some((e) => /Field "pid"/i.test(e)));
  assert.ok(allBad.errors.some((e) => /Field "capabilities"/i.test(e)));

  const valid = validateAgentCard({
    name: 'worker-1',
    ide: 'cursor',
    role: 'worker',
    status: 'IDLE',
    pid: process.pid,
    capabilities: ['code']
  });
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.errors, []);
});

test('unregisterAgent marks card OFFLINE on soft unregister, handles corrupt file gracefully, and handles purge + ENOENT', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-reg-unreg-');

  // Unregistering non-existent agent returns false
  assert.equal(await unregisterAgent('ghost-agent'), false);

  // Register and soft-unregister -> status becomes OFFLINE
  await registerAgent({ name: 'soft-agent', ide: 'vscode', role: 'worker', status: 'IDLE' });
  const softOk = await unregisterAgent('soft-agent', false);
  assert.equal(softOk, true);
  const afterSoft = await getAgentState('soft-agent');
  assert.equal(afterSoft.status, 'OFFLINE');

  // Corrupt JSON during soft unregister does not throw
  const corruptPath = path.join(meshDir, 'registry', 'corrupt-agent.json');
  fs.writeFileSync(corruptPath, '{ bad json', 'utf8');
  assert.equal(await unregisterAgent('corrupt-agent', false), true);
  assert.equal(await getAgentState('corrupt-agent'), null);

  // Purge removes file; second purge returns false
  await registerAgent({ name: 'purge-agent', ide: 'cursor', role: 'worker' });
  assert.equal(await unregisterAgent('purge-agent', true), true);
  assert.equal(await getAgentState('purge-agent'), null);
  assert.equal(await unregisterAgent('purge-agent', true), false);

  // Simulate ENOENT race inside safeUnlink during purge
  await registerAgent({ name: 'race-agent', ide: 'cursor', role: 'worker' });
  const origUnlink = fs.promises.unlink;
  fs.promises.unlink = async () => {
    const err = new Error('ENOENT race');
    err.code = 'ENOENT';
    throw err;
  };
  t.after(() => { fs.promises.unlink = origUnlink; });
  assert.equal(await unregisterAgent('race-agent', true), false);
});

test('listActiveAgents detects dead PIDs via ESRCH, filters OFFLINE/corrupt cards, and supports includeStale', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-reg-list-');

  // Empty registry dir returns []
  assert.deepEqual(await listActiveAgents(), []);

  await registerAgent({ name: 'live-agent', ide: 'vscode', role: 'worker', pid: process.pid });
  await registerAgent({ name: 'dead-pid-agent', ide: 'vscode', role: 'worker', pid: 999999 });
  await registerAgent({ name: 'offline-agent', ide: 'vscode', role: 'worker', status: 'OFFLINE', pid: process.pid });

  // Write a stale agent card (heartbeat 10 minutes old) and a corrupt JSON card
  const regDir = path.join(meshDir, 'registry');
  fs.writeFileSync(
    path.join(regDir, 'stale-agent.json'),
    JSON.stringify({
      name: 'stale-agent',
      ide: 'vscode',
      role: 'worker',
      status: 'IDLE',
      pid: process.pid,
      lastHeartbeat: new Date(Date.now() - 10 * 60 * 1000).toISOString()
    }),
    'utf8'
  );
  fs.writeFileSync(path.join(regDir, 'broken.json'), '{not-json', 'utf8');

  const origKill = process.kill;
  process.kill = (pid, sig) => {
    if (pid === 999999 && sig === 0) {
      const err = new Error('No such process');
      err.code = 'ESRCH';
      throw err;
    }
    return origKill.call(process, pid, sig);
  };
  t.after(() => { process.kill = origKill; });

  const activeOnly = await listActiveAgents({ staleThresholdMs: 60000, checkPid: true });
  assert.deepEqual(activeOnly.map((a) => a.name), ['live-agent']);

  const withStale = await listActiveAgents({ staleThresholdMs: 60000, checkPid: true, includeStale: true });
  const byName = new Map(withStale.map((a) => [a.name, a]));
  assert.ok(byName.has('live-agent'));
  assert.equal(byName.has('offline-agent'), false);
  assert.equal(byName.get('dead-pid-agent').isStale, true);
  assert.equal(byName.get('dead-pid-agent').isAlive, false);
  assert.equal(byName.get('stale-agent').isStale, true);
  assert.equal(byName.get('stale-agent').isAlive, true);
});

test('touchHeartbeat auto-creates missing cards, updates existing cards, and recovers from corrupt files', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-reg-hb-');

  // 1. Auto-create when registry file does not exist
  const created = await touchHeartbeat('hb-new');
  assert.equal(created.name, 'hb-new');
  assert.ok(created.lastHeartbeat);

  // 2. Updates existing card timestamp
  const prevTs = created.lastHeartbeat;
  await new Promise((r) => setTimeout(r, 15));
  const updated = await touchHeartbeat('hb-new');
  assert.equal(updated.name, 'hb-new');
  assert.ok(Date.parse(updated.lastHeartbeat) >= Date.parse(prevTs));

  // 3. Recovers from corrupt JSON file
  const corruptPath = path.join(meshDir, 'registry', 'hb-corrupt.json');
  fs.writeFileSync(corruptPath, '{ corrupted', 'utf8');
  const recovered = await touchHeartbeat('hb-corrupt');
  assert.equal(recovered.name, 'hb-corrupt');
  assert.equal(recovered.status, 'IDLE');
  const persisted = await getAgentState('hb-corrupt');
  assert.equal(persisted.name, 'hb-corrupt');
});
