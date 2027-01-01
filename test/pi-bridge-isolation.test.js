// test/pi-bridge-isolation.test.js - Unit & Integration tests for PiIntercomClient mailbox scoping and broker authentication
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const {
  PiIntercomClient,
  computeFrameHmac,
  verifyFrameAuth
} = require('../src/bridges/pi-intercom');
const { writeMessage, readInbox } = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

function decodeFrames(buffers) {
  const frames = [];
  for (const buf of buffers) {
    const len = buf.readUInt32BE(0);
    const json = buf.subarray(4, 4 + len).toString('utf8');
    frames.push(JSON.parse(json));
  }
  return frames;
}

test('PiIntercomClient creates owner-only broker secret (0600) and never logs secret values', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-pi-secret-');
  const secretFile = path.join(meshDir, 'broker.secret');
  const logs = [];

  const client = new PiIntercomClient({
    name: 'pi-owner',
    meshDir,
    secretFile,
    logger: (...args) => logs.push(args.join(' '))
  });
  t.after(() => client.disconnect());

  assert.ok(fs.existsSync(secretFile), 'Broker secret file should be created');
  assert.strictEqual(client.brokerToken.length, 64, 'Expected 256-bit hex secret');

  if (process.platform !== 'win32') {
    const mode = fs.statSync(secretFile).mode & 0o777;
    assert.strictEqual(mode, 0o600, `Expected 0600 permissions on broker secret, got ${mode.toString(8)}`);
  }

  // Trigger denied frame log and verify secret is never leaked
  client.handleMessage({ type: 'message', from: { name: 'evil' }, message: { content: { text: 'x' } } });
  const joinedLogs = logs.join('\n');
  assert.ok(!joinedLogs.includes(client.brokerToken), 'Broker secret must never appear in logs');
  assert.match(joinedLogs, /\[PI BRIDGE AUDIT DENY\]/);
});

test('PiIntercomClient attaches Bearer token, HMAC, and bound caller identity on register, listSessions, and sendMessage', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-pi-auth-out-');
  const writtenBuffers = [];

  const client = new PiIntercomClient({
    name: 'bridge-alpha',
    meshDir,
    brokerToken: 'shared-local-secret-12345',
    logger: () => {}
  });
  t.after(() => client.disconnect());

  client.socket = {
    destroyed: false,
    writable: true,
    write: (buf) => { writtenBuffers.push(buf); return true; },
    removeAllListeners: () => {},
    destroy: () => {}
  };

  client.register();
  client.listSessions();
  client.sendMessage('pi-peer', 'hello authenticated peer');

  const frames = decodeFrames(writtenBuffers);
  assert.strictEqual(frames.length, 3);

  for (const frame of frames) {
    assert.ok(frame.auth, `Expected auth envelope on ${frame.type}`);
    assert.strictEqual(frame.auth.scheme, 'Bearer');
    assert.strictEqual(frame.auth.token, 'shared-local-secret-12345');
    assert.strictEqual(frame.auth.caller, 'bridge-alpha');
    assert.strictEqual(frame.auth.sessionId, client.sessionId);
    assert.strictEqual(frame.auth.hmac, computeFrameHmac('shared-local-secret-12345', frame));
    assert.strictEqual(verifyFrameAuth('shared-local-secret-12345', frame), true);
  }

  assert.strictEqual(frames[0].type, 'register');
  assert.strictEqual(frames[0].session.name, 'bridge-alpha');
  assert.strictEqual(frames[2].type, 'send');
  assert.deepStrictEqual(frames[2].from, { id: client.sessionId, name: 'bridge-alpha' });
});

test('PiIntercomClient.startMeshSyncLoop syncs only this.name and explicitly allowlisted peers, leaving mailboxes A and B unread', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-pi-sync-scope-');
  const writtenBuffers = [];

  const client = new PiIntercomClient({
    name: 'pi-self',
    allowedPeers: ['pi-owned'],
    meshDir,
    brokerToken: 'test-token-sync',
    logger: () => {}
  });
  t.after(() => client.disconnect());

  // Seed unread messages in mailboxes A, B, this.name (pi-self), and allowlisted pi-owned
  const msgA = MessageEnvelope.create({ sender: 'user', recipient: 'agent-a', type: 'task_dispatch', payload: { message: 'for A only' } });
  const msgB = MessageEnvelope.create({ sender: 'user', recipient: 'agent-b', type: 'task_dispatch', payload: { message: 'for B only' } });
  const msgSelf = MessageEnvelope.create({ sender: 'user', recipient: 'pi-self', type: 'task_dispatch', payload: { message: 'for pi-self' } });
  const msgOwned = MessageEnvelope.create({ sender: 'user', recipient: 'pi-owned', type: 'task_dispatch', payload: { message: 'for pi-owned' } });

  await writeMessage('agent-a', msgA, { meshDir });
  await writeMessage('agent-b', msgB, { meshDir });
  await writeMessage('pi-self', msgSelf, { meshDir });
  await writeMessage('pi-owned', msgOwned, { meshDir });

  // Even if broker reports agent-a in activeSessions, it is NOT in allowedPeers so must NOT be drained
  client.handleMessage(client._signFrame({
    type: 'sessions',
    sessions: [
      { id: 'sess-a', name: 'agent-a', model: 'other' },
      { id: 'sess-owned', name: 'pi-owned', model: 'pi' }
    ]
  }));

  client.connected = true;
  client.socket = {
    destroyed: false,
    writable: true,
    write: (buf) => { writtenBuffers.push(buf); return true; },
    removeAllListeners: () => {},
    destroy: () => {}
  };

  client.startMeshSyncLoop(20);
  const pollDeadline = Date.now() + 5000;
  while (Date.now() < pollDeadline) {
    const currentTargets = decodeFrames(writtenBuffers)
      .filter(f => f.type === 'send')
      .map(f => f.to);
    if (
      currentTargets.includes('pi-self') &&
      currentTargets.includes('pi-owned') &&
      !client.isSyncing
    ) {
      const [selfInbox, ownedInbox] = await Promise.all([
        readInbox('pi-self', { meshDir }),
        readInbox('pi-owned', { meshDir })
      ]);
      if (selfInbox.length === 0 && ownedInbox.length === 0) {
        break;
      }
    }
    await new Promise(r => setTimeout(r, 20));
  }
  client.disconnect();

  const frames = decodeFrames(writtenBuffers);
  const forwardedTargets = frames.filter(f => f.type === 'send').map(f => f.to);
  assert.ok(forwardedTargets.includes('pi-self'), 'Expected message for this.name to be forwarded');
  assert.ok(forwardedTargets.includes('pi-owned'), 'Expected message for allowlisted peer to be forwarded');
  assert.ok(!forwardedTargets.includes('agent-a'), 'Mailbox A must NOT be forwarded');
  assert.ok(!forwardedTargets.includes('agent-b'), 'Mailbox B must NOT be forwarded');

  // Verify mailboxes A and B remain completely unread, while pi-self and pi-owned were acked
  assert.strictEqual((await readInbox('pi-self', { meshDir })).length, 0);
  assert.strictEqual((await readInbox('pi-owned', { meshDir })).length, 0);

  const inboxA = await readInbox('agent-a', { meshDir });
  const inboxB = await readInbox('agent-b', { meshDir });
  assert.strictEqual(inboxA.length, 1);
  assert.strictEqual(inboxA[0].id, msgA.id);
  assert.strictEqual(inboxB.length, 1);
  assert.strictEqual(inboxB[0].id, msgB.id);
});

test('PiIntercomClient.handleMessage drops frames with missing/bad token, tampered HMAC, or unauthenticated sender', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-pi-handle-auth-');
  const auditLogs = [];
  const token = 'broker-shared-secret-xyz';

  const client = new PiIntercomClient({
    name: 'pi-target',
    meshDir,
    brokerToken: token,
    logger: (...args) => auditLogs.push(args.join(' '))
  });
  t.after(() => client.disconnect());
  client.sendMessage = () => 'mock-ack-id';

  // Seed one authenticated peer session: pi-legit (id: sess-legit)
  const sessionsFrame = {
    type: 'sessions',
    sessions: [
      { id: 'sess-legit', name: 'pi-legit', model: 'pi' }
    ]
  };
  sessionsFrame.auth = { token, hmac: computeFrameHmac(token, sessionsFrame) };
  assert.strictEqual(client.handleMessage(sessionsFrame), true);

  // 1. Missing auth -> dropped
  assert.strictEqual(client.handleMessage({
    type: 'message',
    from: { id: 'sess-legit', name: 'pi-legit' },
    message: { content: { text: 'unauthenticated' } }
  }), false);

  // 2. Wrong token -> dropped
  assert.strictEqual(client.handleMessage({
    type: 'message',
    from: { id: 'sess-legit', name: 'pi-legit' },
    message: { content: { text: 'bad token' } },
    auth: { token: 'wrong-token' }
  }), false);

  // 3. Valid token but tampered payload (HMAC mismatch) -> dropped
  const tampered = {
    type: 'message',
    from: { id: 'sess-legit', name: 'pi-legit' },
    message: { content: { text: 'original text' } }
  };
  const validHmac = computeFrameHmac(token, tampered);
  tampered.message.content.text = 'tampered text';
  tampered.auth = { token, hmac: validHmac };
  assert.strictEqual(client.handleMessage(tampered), false);

  // 4. Valid token + HMAC, but sender is NOT in activeSessions -> dropped
  const unauthSender = {
    type: 'message',
    from: { id: 'sess-ghost', name: 'ghost-agent' },
    message: { content: { text: 'spoofed sender' } }
  };
  unauthSender.auth = { token, hmac: computeFrameHmac(token, unauthSender) };
  assert.strictEqual(client.handleMessage(unauthSender), false);

  // 5. Valid token + HMAC, but session ID does not match claimed name -> dropped
  const mismatchedSender = {
    type: 'message',
    from: { id: 'sess-legit', name: 'other-name' },
    message: { content: { text: 'mismatched name' } }
  };
  mismatchedSender.auth = { token, hmac: computeFrameHmac(token, mismatchedSender) };
  assert.strictEqual(client.handleMessage(mismatchedSender), false);

  // Inbox must still be empty after all 5 rejected frames
  assert.strictEqual((await readInbox('pi-target', { meshDir })).length, 0);
  assert.strictEqual(auditLogs.filter(l => l.includes('[PI BRIDGE AUDIT DENY]')).length, 5);

  // 6. Valid token + HMAC + authenticated session -> accepted and persisted
  const validMsg = {
    type: 'message',
    from: { id: 'sess-legit', name: 'pi-legit' },
    message: { id: 'm-ok-1', content: { text: 'legit payload' } }
  };
  validMsg.auth = { token, hmac: computeFrameHmac(token, validMsg) };
  assert.strictEqual(client.handleMessage(validMsg), true);
  await client.flushInboundQueue();

  const inboxAfter = await readInbox('pi-target', { meshDir });
  assert.strictEqual(inboxAfter.length, 1);
  assert.strictEqual(inboxAfter[0].sender, 'pi:pi-legit');
  assert.strictEqual(inboxAfter[0].payload.message, 'legit payload');
});
