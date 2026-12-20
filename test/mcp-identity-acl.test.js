// test/mcp-identity-acl.test.js - Unit & Integration tests for MCP caller identity binding and cross-agent ACLs
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const {
  createMcpToolHandler,
  resolveBoundPrincipal,
  loadMcpAcl,
  isAclAuthorized,
  writeMcpAclFile
} = require('../src/mcp/server');
const { writeMessage, readInbox } = require('../src/core/mesh');
const { MessageEnvelope } = require('../src/core/message');
const { consumeInterruptFlag } = require('../src/core/interrupter');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('resolveBoundPrincipal binds INTERCOM_AGENT_ID, INTERCOM_AGENT_NAME, and rejects missing or unsafe identities', (t) => {
  const prevId = process.env.INTERCOM_AGENT_ID;
  const prevName = process.env.INTERCOM_AGENT_NAME;
  t.after(() => {
    if (prevId === undefined) delete process.env.INTERCOM_AGENT_ID;
    else process.env.INTERCOM_AGENT_ID = prevId;
    if (prevName === undefined) delete process.env.INTERCOM_AGENT_NAME;
    else process.env.INTERCOM_AGENT_NAME = prevName;
  });

  delete process.env.INTERCOM_AGENT_ID;
  delete process.env.INTERCOM_AGENT_NAME;

  const missing = resolveBoundPrincipal();
  assert.strictEqual(missing.principal, null);
  assert.match(missing.error, /not bound/i);

  process.env.INTERCOM_AGENT_NAME = 'worker-alpha';
  const fromName = resolveBoundPrincipal();
  assert.strictEqual(fromName.principal, 'worker-alpha');
  assert.strictEqual(fromName.error, null);

  process.env.INTERCOM_AGENT_ID = 'agent-beta';
  const fromId = resolveBoundPrincipal();
  assert.strictEqual(fromId.principal, 'agent-beta');
  assert.strictEqual(fromId.error, null);

  const traversal = resolveBoundPrincipal({ agentId: '../evil' });
  assert.strictEqual(traversal.principal, null);
  assert.match(traversal.error, /Invalid bound MCP caller identity/i);

  const dosDevice = resolveBoundPrincipal({ agentId: 'CON' });
  assert.strictEqual(dosDevice.principal, null);
  assert.match(dosDevice.error, /Invalid bound MCP caller identity/i);
});

test('MCP bound agent A cannot spoof sender, read/clear/watch B inbox, or interrupt B without ACL', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mcp-deny-');
  const auditLogs = [];

  // Seed unread message in agent B's inbox
  const envForB = MessageEnvelope.create({
    sender: 'system',
    recipient: 'agent-b',
    type: 'task_dispatch',
    payload: { message: 'secret for B' }
  });
  await writeMessage('agent-b', envForB, { meshDir });

  const { handler, boundPrincipal } = createMcpToolHandler({
    agentId: 'agent-a',
    meshDir,
    auditLogger: (line) => auditLogs.push(line)
  });
  assert.strictEqual(boundPrincipal, 'agent-a');

  // 1. Spoofed send_message
  const spoofSend = await handler({
    params: {
      name: 'send_message',
      arguments: { sender: 'agent-b', recipient: 'agent-c', message: 'forged' }
    }
  });
  assert.strictEqual(spoofSend.isError, true);
  assert.match(spoofSend.content[0].text, /cannot spoof sender/i);

  // 2. Spoofed intercom_send
  const spoofLegacySend = await handler({
    params: {
      name: 'intercom_send',
      arguments: { from: 'agent-b', to: 'agent-c', message: 'forged' }
    }
  });
  assert.strictEqual(spoofLegacySend.isError, true);
  assert.match(spoofLegacySend.content[0].text, /cannot spoof sender/i);

  // 3. Cross-agent receive_messages
  const crossRecv = await handler({
    params: {
      name: 'receive_messages',
      arguments: { agent: 'agent-b', ack: true }
    }
  });
  assert.strictEqual(crossRecv.isError, true);
  assert.match(crossRecv.content[0].text, /not authorized to read/i);

  // 4. Cross-agent intercom_read
  const crossRead = await handler({
    params: {
      name: 'intercom_read',
      arguments: { forAgent: 'agent-b' }
    }
  });
  assert.strictEqual(crossRead.isError, true);
  assert.match(crossRead.content[0].text, /not authorized to read/i);

  // 5. Cross-agent intercom_watch
  const crossWatch = await handler({
    params: {
      name: 'intercom_watch',
      arguments: { forAgent: 'agent-b', timeoutSeconds: 1 }
    }
  });
  assert.strictEqual(crossWatch.isError, true);
  assert.match(crossWatch.content[0].text, /not authorized to watch/i);

  // 6. Cross-agent intercom_clear
  const crossClear = await handler({
    params: {
      name: 'intercom_clear',
      arguments: { agent: 'agent-b' }
    }
  });
  assert.strictEqual(crossClear.isError, true);
  assert.match(crossClear.content[0].text, /not authorized to clear/i);

  // 7. Cross-agent interrupt_agent & intercom_wake
  const crossInterrupt = await handler({
    params: {
      name: 'interrupt_agent',
      arguments: { target: 'agent-b', reason: 'hijack', mode: 'mesh' }
    }
  });
  assert.strictEqual(crossInterrupt.isError, true);
  assert.match(crossInterrupt.content[0].text, /not authorized to interrupt/i);

  const crossWake = await handler({
    params: {
      name: 'intercom_wake',
      arguments: { targetAgent: 'agent-b', reason: 'unauthorized wake' }
    }
  });
  assert.strictEqual(crossWake.isError, true);
  assert.match(crossWake.content[0].text, /not authorized to wake\/interrupt/i);

  // Verify agent-b's inbox is completely untouched
  const bInbox = await readInbox('agent-b', { meshDir });
  assert.strictEqual(bInbox.length, 1);
  assert.strictEqual(bInbox[0].id, envForB.id);

  // Verify audit logs captured all 8 denials
  assert.strictEqual(auditLogs.length, 8);
  assert.ok(auditLogs.every(l => l.includes('[MCP AUDIT DENY]') && l.includes('caller=agent-a')));
});

test('MCP ACL grants supervisor S permission to interrupt and read worker W with sender=S and 0600 ACL file', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mcp-acl-');
  const aclPath = path.join(meshDir, 'mcp-acl.json');

  writeMcpAclFile(aclPath, {
    rules: [
      {
        caller: 'supervisor-s',
        actions: ['read', 'interrupt'],
        targets: ['worker-w']
      }
    ]
  });

  if (process.platform !== 'win32') {
    const mode = fs.statSync(aclPath).mode & 0o777;
    assert.strictEqual(mode, 0o600, `Expected ACL file mode 0600, got ${mode.toString(8)}`);
  }

  const loaded = loadMcpAcl({ meshDir });
  assert.strictEqual(isAclAuthorized(loaded, 'supervisor-s', 'interrupt', 'worker-w'), true);
  assert.strictEqual(isAclAuthorized(loaded, 'supervisor-s', 'read', 'worker-w'), true);
  assert.strictEqual(isAclAuthorized(loaded, 'supervisor-s', 'clear', 'worker-w'), false);
  assert.strictEqual(isAclAuthorized(loaded, 'supervisor-s', 'interrupt', 'worker-other'), false);

  const { handler } = createMcpToolHandler({
    agentId: 'supervisor-s',
    meshDir,
    auditLogger: () => {}
  });

  // 1. Authorized interrupt_agent succeeds and writes envelope with sender === 'supervisor-s'
  const intRes = await handler({
    params: {
      name: 'interrupt_agent',
      arguments: { target: 'worker-w', reason: 'triage halt', mode: 'mesh' }
    }
  });
  assert.strictEqual(intRes.isError, undefined);
  const intData = JSON.parse(intRes.content[0].text);
  assert.strictEqual(intData.interrupted, true);
  assert.strictEqual(intData.details.sender, 'supervisor-s');

  const wInbox = await readInbox('worker-w', { meshDir });
  assert.strictEqual(wInbox.length, 1);
  assert.strictEqual(wInbox[0].sender, 'supervisor-s');
  assert.strictEqual(wInbox[0].type, 'interrupt');

  const flag = await consumeInterruptFlag('worker-w');
  assert.ok(flag);
  assert.strictEqual(flag.sender, 'supervisor-s');

  // 2. Authorized cross-agent read succeeds (ack: false)
  const readRes = await handler({
    params: {
      name: 'receive_messages',
      arguments: { agent: 'worker-w', ack: false }
    }
  });
  assert.strictEqual(readRes.isError, undefined);
  const parsedRead = JSON.parse(readRes.content[0].text);
  assert.strictEqual(parsedRead.count, 1);

  // 3. Unauthorized ack=true (requires ack/clear) and intercom_clear are denied
  const ackRes = await handler({
    params: {
      name: 'receive_messages',
      arguments: { agent: 'worker-w', ack: true }
    }
  });
  assert.strictEqual(ackRes.isError, true);
  assert.match(ackRes.content[0].text, /not authorized to acknowledge/i);

  const clearRes = await handler({
    params: {
      name: 'intercom_clear',
      arguments: { agent: 'worker-w' }
    }
  });
  assert.strictEqual(clearRes.isError, true);
  assert.match(clearRes.content[0].text, /not authorized to clear/i);
});

test('MCP stdio server rejects tool calls when unbound and keeps stdout strictly JSON-RPC (audit logs to stderr only)', async (t) => {
  const { env } = withIsolatedMeshEnv(t, 'intercom-mcp-unbound-');
  const serverPath = path.resolve(__dirname, '..', 'bin', 'intercom-mcp.js');
  const cleanEnv = { ...env };
  delete cleanEnv.INTERCOM_AGENT_ID;
  delete cleanEnv.INTERCOM_AGENT_NAME;

  const child = spawn(process.execPath, [serverPath], {
    env: cleanEnv,
    stdio: ['pipe', 'pipe', 'pipe']
  });
  t.after(() => { try { child.kill(); } catch {} });

  let stdoutBuf = '';
  let stderrBuf = '';
  child.stdout.on('data', chunk => { stdoutBuf += chunk.toString(); });
  child.stderr.on('data', chunk => { stderrBuf += chunk.toString(); });

  const initReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } }
  }) + '\n';
  const callReq = JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'send_message', arguments: { recipient: 'agent-b', message: 'hi' } }
  }) + '\n';

  child.stdin.write(initReq);
  child.stdin.write(callReq);

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for MCP responses. stdout=${stdoutBuf} stderr=${stderrBuf}`)), 5000);
    child.stdout.on('data', () => {
      const lines = stdoutBuf.trim().split('\n').filter(Boolean);
      if (lines.length >= 2) {
        clearTimeout(timer);
        resolve();
      }
    });
  });

  const lines = stdoutBuf.trim().split('\n').filter(Boolean);
  assert.strictEqual(lines.length, 2, 'Expected strictly 2 JSON-RPC lines on stdout');
  const initRes = JSON.parse(lines[0]);
  const callRes = JSON.parse(lines[1]);
  assert.strictEqual(initRes.id, 1);
  assert.strictEqual(callRes.id, 2);
  assert.strictEqual(callRes.result.isError, true);
  assert.match(callRes.result.content[0].text, /not bound/i);
  assert.match(stderrBuf, /\[MCP AUDIT DENY\]/);
});

test('MCP stdio client defaults omitted sender/agent to bound principal end-to-end', async (t) => {
  const { env } = withIsolatedMeshEnv(t, 'intercom-mcp-default-');
  const serverPath = path.resolve(__dirname, '..', 'bin', 'intercom-mcp.js');
  const transport = new StdioClientTransport({
    command: 'node',
    args: [serverPath],
    env: { ...env, INTERCOM_AGENT_ID: 'agent-self' }
  });
  const client = new Client({ name: 'default-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  t.after(async () => { try { await client.close(); } catch {} });

  // Omit sender -> defaults to agent-self
  const sendRes = await client.callTool({
    name: 'send_message',
    arguments: { recipient: 'agent-self', message: 'self-loop test' }
  });
  assert.strictEqual(sendRes.isError, undefined);
  const parsedSend = JSON.parse(sendRes.content[0].text);
  assert.strictEqual(parsedSend.envelope.sender, 'agent-self');

  // Omit agent -> defaults to agent-self
  const recvRes = await client.callTool({
    name: 'receive_messages',
    arguments: { ack: true }
  });
  assert.strictEqual(recvRes.isError, undefined);
  const parsedRecv = JSON.parse(recvRes.content[0].text);
  assert.strictEqual(parsedRecv.count, 1);
  assert.strictEqual(parsedRecv.messages[0].sender, 'agent-self');
});

test('MCP ACL: loadMcpAcl rejects symlinked, group-writable, and world-writable ACL files and writeMcpAclFile rejects symlinks', (t) => {
  const { root, meshDir } = withIsolatedMeshEnv(t, 'intercom-mcp-acl-hardening-');
  const outsideAcl = path.join(root, 'outside-acl.json');
  fs.writeFileSync(outsideAcl, JSON.stringify({
    rules: [{ caller: '*', actions: ['*'], targets: ['*'] }]
  }), { encoding: 'utf8', mode: 0o600 });

  // 1. Symlinked ACL file is rejected and fails closed to { rules: [] }
  const symlinkAcl = path.join(meshDir, 'mcp-acl.json');
  fs.symlinkSync(outsideAcl, symlinkAcl, 'file');
  const symlinkLogs = [];
  const loadedFromSymlink = loadMcpAcl({ meshDir, auditLogger: (msg) => symlinkLogs.push(msg) });
  assert.deepStrictEqual(loadedFromSymlink, { rules: [] });
  assert.ok(symlinkLogs.some(l => l.includes('[MCP AUDIT ERROR]') && /symlink/i.test(l)));

  // writeMcpAclFile refuses to overwrite symlink target
  assert.throws(() => writeMcpAclFile(symlinkAcl, { rules: [] }), /symlink/i);
  fs.unlinkSync(symlinkAcl);

  if (process.platform !== 'win32') {
    // 2. Group-writable ACL file (0o620) is rejected
    const groupWritablePath = path.join(root, 'acl-group.json');
    fs.writeFileSync(groupWritablePath, JSON.stringify({
      rules: [{ caller: 'a', actions: ['read'], targets: ['b'] }]
    }), 'utf8');
    fs.chmodSync(groupWritablePath, 0o620);
    const groupLogs = [];
    assert.deepStrictEqual(loadMcpAcl({ aclFile: groupWritablePath, auditLogger: (m) => groupLogs.push(m) }), { rules: [] });
    assert.ok(groupLogs.some(l => l.includes('[MCP AUDIT ERROR]') && /group-writable/i.test(l)));

    // 3. World-writable ACL file (0o666) is rejected
    const worldWritablePath = path.join(root, 'acl-world.json');
    fs.writeFileSync(worldWritablePath, JSON.stringify({
      rules: [{ caller: 'a', actions: ['read'], targets: ['b'] }]
    }), 'utf8');
    fs.chmodSync(worldWritablePath, 0o666);
    const worldLogs = [];
    assert.deepStrictEqual(loadMcpAcl({ aclFile: worldWritablePath, auditLogger: (m) => worldLogs.push(m) }), { rules: [] });
    assert.ok(worldLogs.some(l => l.includes('[MCP AUDIT ERROR]') && /world-writable/i.test(l)));

    // 4. writeMcpAclFile creates 0o700 dir and 0o600 file on external path
    const extAclPath = path.join(root, 'ext-acl-dir', 'custom-acl.json');
    writeMcpAclFile(extAclPath, { rules: [{ caller: 'sup', actions: ['read'], targets: ['w'] }] });
    assert.strictEqual(fs.statSync(path.dirname(extAclPath)).mode & 0o777, 0o700);
    assert.strictEqual(fs.statSync(extAclPath).mode & 0o777, 0o600);
    const loadedExt = loadMcpAcl({ aclFile: extAclPath, auditLogger: () => {} });
    assert.strictEqual(loadedExt.rules.length, 1);
  }
});
