const test = require('node:test');
const assert = require('node:assert');
const { IntercomDaemon } = require('../src/core/daemon');
const { MessageEnvelope } = require('../src/core/message');
const { writeMessage, writeInbox } = require('../src/core/mesh');
const { withIsolatedMeshEnv, getFreePort } = require('./helpers/isolated-env');

test('HTTP GET /api/intercom/inbox reads discrete v2 envelopes written via writeMessage', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-http-inbox-v2-');
  const port = await getFreePort();
  const daemon = new IntercomDaemon({ port });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const env = MessageEnvelope.create({
    sender: 'orchestrator',
    recipient: 'alice',
    type: 'task_dispatch',
    priority: 'HIGH',
    payload: { message: 'Discrete v2 envelope payload' }
  });
  await writeMessage('alice', env);

  const res = await fetch(`http://127.0.0.1:${port}/api/intercom/inbox?agent=alice`);
  assert.strictEqual(res.status, 200);
  const messages = await res.json();
  assert.strictEqual(messages.length, 1);
  assert.strictEqual(messages[0].id, env.id);
  assert.strictEqual(messages[0].from, 'orchestrator');
  assert.strictEqual(messages[0].to, 'alice');
  assert.strictEqual(messages[0].message, 'Discrete v2 envelope payload');
});

test('HTTP GET /api/intercom/inbox merges discrete v2 and legacy mailboxes, deduplicates by id, and respects ?markRead=true', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-http-inbox-merge-');
  const port = await getFreePort();
  const daemon = new IntercomDaemon({ port });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const sharedEnv = MessageEnvelope.create({
    sender: 'bob',
    recipient: 'alice',
    payload: { message: 'Shared ID message (v2 wins)' }
  });
  await writeMessage('alice', sharedEnv);

  // Seed legacy mesh/alice.json with one duplicate ID and one legacy-only unread message + one already-read message
  writeInbox('alice', [
    {
      id: sharedEnv.id,
      from: 'bob',
      to: 'alice',
      message: 'Legacy duplicate',
      timestamp: new Date(Date.now() - 5000).toISOString(),
      read: false
    },
    {
      id: 'legacy-only-1',
      from: 'charlie',
      to: 'alice',
      message: 'Legacy unread message',
      timestamp: new Date(Date.now() - 2000).toISOString(),
      read: false
    },
    {
      id: 'legacy-read-2',
      from: 'charlie',
      to: 'alice',
      message: 'Already read legacy message',
      timestamp: new Date(Date.now() - 10000).toISOString(),
      read: true
    }
  ]);

  // Non-destructive read (without markRead=true) returns both unread messages deduplicated
  const res1 = await fetch(`http://127.0.0.1:${port}/api/intercom/inbox?agent=alice`);
  assert.strictEqual(res1.status, 200);
  const msgs1 = await res1.json();
  assert.strictEqual(msgs1.length, 2);
  const byId = new Map(msgs1.map(m => [m.id, m]));
  assert.strictEqual(byId.get(sharedEnv.id).message, 'Shared ID message (v2 wins)');
  assert.strictEqual(byId.get('legacy-only-1').message, 'Legacy unread message');
  assert.strictEqual(byId.has('legacy-read-2'), false);

  // Read with ?markRead=true acknowledges discrete v2 envelopes and marks legacy entries read
  const res2 = await fetch(`http://127.0.0.1:${port}/api/intercom/inbox?agent=alice&markRead=true`);
  assert.strictEqual(res2.status, 200);
  const msgs2 = await res2.json();
  assert.strictEqual(msgs2.length, 2);

  // Subsequent read should now return empty array
  const res3 = await fetch(`http://127.0.0.1:${port}/api/intercom/inbox?agent=alice`);
  assert.strictEqual(res3.status, 200);
  const msgs3 = await res3.json();
  assert.deepStrictEqual(msgs3, []);
});

test('HTTP GET /api/intercom/inbox rejects invalid or path-traversal agent names with 400', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-http-inbox-sec-');
  const port = await getFreePort();
  const daemon = new IntercomDaemon({ port });
  await daemon.start();
  t.after(async () => {
    await daemon.stop();
  });

  const res = await fetch(`http://127.0.0.1:${port}/api/intercom/inbox?agent=${encodeURIComponent('../etc/passwd')}`);
  assert.strictEqual(res.status, 400);
});
