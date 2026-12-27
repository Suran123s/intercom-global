// test/mcp-identity-acl.test.js - Unit & Integration tests for MCP caller identity binding and cross-agent ACLs
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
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
const { writeMessage, readInbox, getInboxFile } = require('../src/core/mesh');
const { registerAgent } = require('../src/core/registry');
const { MessageEnvelope } = require('../src/core/message');
const { consumeInterruptFlag } = require('../src/core/interrupter');
const { withIsolatedMeshEnv, listenEphemeral, closeServer } = require('./helpers/isolated-env');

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

test('loadMcpAcl normalizes non-object, array, shorthand-map, and INTERCOM_MCP_ACL env inputs', (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mcp-acl-norm-');
  const prevEnv = process.env.INTERCOM_MCP_ACL;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.INTERCOM_MCP_ACL;
    else process.env.INTERCOM_MCP_ACL = prevEnv;
  });
  delete process.env.INTERCOM_MCP_ACL;

  // Non-object options.acl
  assert.deepStrictEqual(loadMcpAcl({ acl: 'invalid' }), { rules: [] });
  assert.deepStrictEqual(loadMcpAcl({ acl: 123 }), { rules: [] });

  // Array format with valid and invalid entries
  const fromArray = loadMcpAcl({
    acl: [
      { caller: 'sup', action: 'READ', target: 'worker-1' },
      { caller: '', action: 'read', target: 'worker-1' },
      null
    ]
  });
  assert.deepStrictEqual(fromArray, {
    rules: [{ caller: 'sup', actions: ['read'], targets: ['worker-1'] }]
  });

  // Shorthand map format
  const fromShorthand = loadMcpAcl({
    acl: {
      supervisor: {
        read: ['worker-1', 'worker-2'],
        interrupt: '*'
      },
      ignoredScalar: 'not-a-map',
      ignoredArray: ['x']
    }
  });
  assert.strictEqual(fromShorthand.rules.length, 2);
  assert.strictEqual(isAclAuthorized(fromShorthand, 'supervisor', 'read', 'worker-2'), true);
  assert.strictEqual(isAclAuthorized(fromShorthand, 'supervisor', 'interrupt', 'any-agent'), true);
  assert.strictEqual(isAclAuthorized(fromShorthand, 'supervisor', 'clear', 'worker-1'), false);

  // Valid INTERCOM_MCP_ACL JSON env var
  process.env.INTERCOM_MCP_ACL = JSON.stringify([
    { caller: 'env-sup', actions: ['watch'], targets: ['worker-9'] }
  ]);
  const fromEnv = loadMcpAcl({ meshDir, auditLogger: () => {} });
  assert.strictEqual(isAclAuthorized(fromEnv, 'env-sup', 'watch', 'worker-9'), true);

  // Invalid INTERCOM_MCP_ACL JSON env var fails closed and logs audit error
  const logs = [];
  process.env.INTERCOM_MCP_ACL = '{invalid-json';
  const fromBadEnv = loadMcpAcl({ meshDir, auditLogger: (m) => logs.push(m) });
  assert.deepStrictEqual(fromBadEnv, { rules: [] });
  assert.ok(logs.some((l) => l.includes('[MCP AUDIT ERROR]') && /INTERCOM_MCP_ACL/.test(l)));
});

test('send_message and intercom_send deliver via Fast-Path HTTP when daemon responds 200', async (t) => {
  const receivedBodies = [];
  const mockDaemon = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString(); });
    req.on('end', () => {
      if (req.url === '/api/intercom/send' && req.method === 'POST') {
        receivedBodies.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
        return res.end(JSON.stringify({ status: 'DELIVERED_FAST_PATH' }));
      }
      res.writeHead(404, { 'Connection': 'close' });
      res.end();
    });
  });

  const port = await listenEphemeral(mockDaemon);
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mcp-fastpath-', { port });
  t.after(async () => {
    await closeServer(mockDaemon);
  });

  const { handler } = createMcpToolHandler({
    agentId: 'fast-sender',
    meshDir,
    auditLogger: () => {}
  });

  const sendRes = await handler({
    params: {
      name: 'send_message',
      arguments: { recipient: 'fast-target', message: 'via fast path', priority: 'HIGH' }
    }
  });
  assert.strictEqual(sendRes.isError, undefined);
  const parsed = JSON.parse(sendRes.content[0].text);
  assert.strictEqual(parsed.status, 'DELIVERED_FAST_PATH');
  assert.strictEqual(parsed.envelope.sender, 'fast-sender');
  assert.strictEqual(parsed.envelope.recipient, 'fast-target');

  const legacyRes = await handler({
    params: {
      name: 'intercom_send',
      arguments: { to: 'fast-target', message: 'legacy fast path' }
    }
  });
  assert.strictEqual(legacyRes.isError, undefined);
  assert.match(legacyRes.content[0].text, /Delivered message to fast-target/);
  assert.strictEqual(receivedBodies.length, 2);
});

test('receive_messages with ack=true rewrites legacy inbox file to mark messages read', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mcp-legacy-ack-');
  const agent = 'legacy-worker';
  const legacyFile = getInboxFile(agent, meshDir);
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(
    legacyFile,
    JSON.stringify([
      {
        id: 'legacy-msg-1',
        from: 'coordinator',
        to: agent,
        message: 'legacy unread task',
        read: false,
        timestamp: new Date().toISOString()
      }
    ], null, 2),
    'utf8'
  );

  const { handler } = createMcpToolHandler({
    agentId: agent,
    meshDir,
    auditLogger: () => {}
  });

  const recvRes = await handler({
    params: {
      name: 'receive_messages',
      arguments: { ack: true }
    }
  });
  assert.strictEqual(recvRes.isError, undefined);
  const parsed = JSON.parse(recvRes.content[0].text);
  assert.strictEqual(parsed.count, 1);
  assert.strictEqual(parsed.messages[0].id, 'legacy-msg-1');

  // Legacy mailbox is migrated on access and acknowledged/archived via discrete ackMessage
  assert.strictEqual(fs.existsSync(legacyFile), false);
  const { readInboxAsync } = require('../src/core/mesh');
  const remaining = await readInboxAsync(agent, { meshDir });
  assert.strictEqual(remaining.length, 0);
});

test('get_agent_status, list_agents filters, unknown tool, and top-level error boundary', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mcp-status-list-');

  await registerAgent({ name: 'alpha-worker', role: 'worker', ide: 'vscode', meshDir });
  await registerAgent({ name: 'beta-reviewer', role: 'reviewer', ide: 'cursor', meshDir });
  // Create an ephemeral mailbox alongside a regular mailbox
  await writeMessage('test_ephemeral_box', MessageEnvelope.create({
    sender: 'sys',
    recipient: 'test_ephemeral_box',
    type: 'task_dispatch',
    payload: { message: 'temp' }
  }), { meshDir });
  await writeMessage('steady-box', MessageEnvelope.create({
    sender: 'sys',
    recipient: 'steady-box',
    type: 'task_dispatch',
    payload: { message: 'steady' }
  }), { meshDir });

  const { handler } = createMcpToolHandler({
    agentId: 'alpha-worker',
    meshDir,
    auditLogger: () => {}
  });

  // get_agent_status: registered agent
  const foundStatus = await handler({
    params: { name: 'get_agent_status', arguments: { agent: 'alpha-worker' } }
  });
  assert.strictEqual(foundStatus.isError, undefined);
  const card = JSON.parse(foundStatus.content[0].text);
  assert.strictEqual(card.name, 'alpha-worker');
  assert.strictEqual(card.role, 'worker');
  assert.strictEqual(card.ide, 'vscode');

  // get_agent_status: missing agent
  const missingStatus = await handler({
    params: { name: 'get_agent_status', arguments: { agent: 'missing-agent' } }
  });
  assert.strictEqual(missingStatus.isError, undefined);
  const missingPayload = JSON.parse(missingStatus.content[0].text);
  assert.match(missingPayload.error, /not registered/i);

  // list_agents: role & ide filters + include_ephemeral=false
  const byRole = await handler({
    params: { name: 'list_agents', arguments: { role: 'reviewer' } }
  });
  const byRoleData = JSON.parse(byRole.content[0].text);
  assert.strictEqual(byRoleData.activeAgents.length, 1);
  assert.strictEqual(byRoleData.activeAgents[0].name, 'beta-reviewer');
  assert.ok(!byRoleData.mailboxes.some((m) => m.name === 'test_ephemeral_box'));

  const byIde = await handler({
    params: { name: 'list_agents', arguments: { ide: 'vscode', include_ephemeral: true } }
  });
  const byIdeData = JSON.parse(byIde.content[0].text);
  assert.strictEqual(byIdeData.activeAgents.length, 1);
  assert.strictEqual(byIdeData.activeAgents[0].name, 'alpha-worker');
  assert.ok(byIdeData.mailboxes.some((m) => m.name === 'test_ephemeral_box'));

  // Unknown tool
  const unknownRes = await handler({
    params: { name: 'no_such_tool', arguments: {} }
  });
  assert.strictEqual(unknownRes.isError, true);
  assert.strictEqual(unknownRes.content[0].text, 'Unknown tool: no_such_tool');

  // Top-level catch boundary (invalid recipient throws SecurityError)
  const catchRes = await handler({
    params: {
      name: 'send_message',
      arguments: { recipient: '../escape-attempt', message: 'boom' }
    }
  });
  assert.strictEqual(catchRes.isError, true);
  assert.match(catchRes.content[0].text, /Error executing send_message:/);
});

test('send_message and intercom_send enforce interrupt ACL for cross-agent interrupts while preserving self-interrupts and normal messages', async (t) => {
  const receivedFastPath = [];
  const mockDaemon = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk.toString(); });
    req.on('end', () => {
      if (req.url === '/api/intercom/send' && req.method === 'POST') {
        receivedFastPath.push(JSON.parse(body));
        res.writeHead(200, { 'Content-Type': 'application/json', 'Connection': 'close' });
        return res.end(JSON.stringify({ status: 'DELIVERED_FAST_PATH' }));
      }
      res.writeHead(404, { 'Connection': 'close' });
      res.end();
    });
  });

  const port = await listenEphemeral(mockDaemon);
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-mcp-send-interrupt-acl-', { port });
  t.after(async () => {
    await closeServer(mockDaemon);
  });

  const auditLogs = [];
  const { handler: unauthorizedHandler } = createMcpToolHandler({
    agentId: 'worker-1',
    meshDir,
    acl: { rules: [] },
    auditLogger: (line) => auditLogs.push(line)
  });

  // 1. Unauthorized cross-agent send_message with type: "interrupt" is denied before Fast-Path and Safe-Path
  const deniedSend = await unauthorizedHandler({
    params: {
      name: 'send_message',
      arguments: {
        recipient: 'supervisor',
        message: 'unauthorized interrupt',
        type: 'interrupt',
        priority: 'CRITICAL'
      }
    }
  });
  assert.strictEqual(deniedSend.isError, true);
  assert.match(deniedSend.content[0].text, /Authorization denied:.*not authorized to interrupt "supervisor"/i);

  // 2. Unauthorized cross-agent send_message with non-canonical casing/whitespace is also denied
  const deniedMixedCase = await unauthorizedHandler({
    params: {
      name: 'send_message',
      arguments: {
        recipient: 'supervisor',
        message: 'uppercase interrupt',
        type: ' InTeRrUpT ',
        priority: 'CRITICAL'
      }
    }
  });
  assert.strictEqual(deniedMixedCase.isError, true);
  assert.match(deniedMixedCase.content[0].text, /Authorization denied:.*not authorized to interrupt "supervisor"/i);

  // 3. Unauthorized cross-agent intercom_send with type: "interrupt" (canonical and non-canonical) is denied
  const deniedLegacy = await unauthorizedHandler({
    params: {
      name: 'intercom_send',
      arguments: {
        to: 'supervisor',
        message: 'legacy unauthorized interrupt',
        type: 'interrupt'
      }
    }
  });
  assert.strictEqual(deniedLegacy.isError, true);
  assert.match(deniedLegacy.content[0].text, /Authorization denied:.*not authorized to interrupt "supervisor"/i);

  const deniedLegacyMixed = await unauthorizedHandler({
    params: {
      name: 'intercom_send',
      arguments: {
        to: 'supervisor',
        message: 'legacy mixed case interrupt',
        type: 'INTERRUPT'
      }
    }
  });
  assert.strictEqual(deniedLegacyMixed.isError, true);
  assert.match(deniedLegacyMixed.content[0].text, /Authorization denied:.*not authorized to interrupt "supervisor"/i);

  // Verify no Fast-Path HTTP request was sent and supervisor inbox remains empty
  assert.strictEqual(receivedFastPath.length, 0);
  const supervisorInboxBefore = await readInbox('supervisor', { meshDir });
  assert.strictEqual(supervisorInboxBefore.length, 0);

  // Verify audit logs captured all 4 denials with action=interrupt
  assert.strictEqual(auditLogs.length, 4);
  assert.ok(auditLogs.every((l) =>
    l.includes('[MCP AUDIT DENY]') &&
    l.includes('caller=worker-1') &&
    l.includes('action=interrupt') &&
    l.includes('target=supervisor')
  ));

  // 4. Normal non-interrupt cross-agent message remains allowed without interrupt ACL
  const normalSend = await unauthorizedHandler({
    params: {
      name: 'send_message',
      arguments: {
        recipient: 'supervisor',
        message: 'regular status update',
        type: 'task_dispatch'
      }
    }
  });
  assert.strictEqual(normalSend.isError, undefined);
  assert.strictEqual(receivedFastPath.length, 1);
  assert.strictEqual(receivedFastPath[0].type, 'task_dispatch');
  assert.strictEqual(receivedFastPath[0].sender, 'worker-1');
  assert.strictEqual(receivedFastPath[0].recipient, 'supervisor');

  // Stop mock daemon to verify Safe-Path inbox writes for self-interrupts and authorized interrupts
  await closeServer(mockDaemon);

  // 5. Self-addressed interrupt succeeds without an ACL rule
  const selfInterrupt = await unauthorizedHandler({
    params: {
      name: 'send_message',
      arguments: {
        recipient: 'worker-1',
        message: 'self interrupt',
        type: 'interrupt',
        priority: 'CRITICAL'
      }
    }
  });
  assert.strictEqual(selfInterrupt.isError, undefined);
  const selfParsed = JSON.parse(selfInterrupt.content[0].text);
  assert.strictEqual(selfParsed.status, 'DELIVERED_SAFE_PATH');
  assert.strictEqual(selfParsed.envelope.type, 'interrupt');
  assert.strictEqual(selfParsed.envelope.sender, 'worker-1');
  assert.strictEqual(selfParsed.envelope.recipient, 'worker-1');

  const selfInbox = await readInbox('worker-1', { meshDir });
  assert.strictEqual(selfInbox.length, 1);
  assert.strictEqual(selfInbox[0].type, 'interrupt');

  // 6. Authorized cross-agent send_message and intercom_send with type: "interrupt" succeed
  const { handler: authorizedHandler } = createMcpToolHandler({
    agentId: 'supervisor',
    meshDir,
    acl: {
      rules: [
        { caller: 'supervisor', actions: ['interrupt'], targets: ['worker-2'] }
      ]
    },
    auditLogger: () => {}
  });

  const authSend = await authorizedHandler({
    params: {
      name: 'send_message',
      arguments: {
        recipient: 'worker-2',
        message: 'authorized interrupt via send_message',
        type: 'interrupt',
        priority: 'CRITICAL'
      }
    }
  });
  assert.strictEqual(authSend.isError, undefined);
  const authParsed = JSON.parse(authSend.content[0].text);
  assert.strictEqual(authParsed.status, 'DELIVERED_SAFE_PATH');
  assert.strictEqual(authParsed.envelope.type, 'interrupt');
  assert.strictEqual(authParsed.envelope.sender, 'supervisor');

  const authLegacy = await authorizedHandler({
    params: {
      name: 'intercom_send',
      arguments: {
        to: 'worker-2',
        message: 'authorized interrupt via intercom_send',
        type: 'interrupt'
      }
    }
  });
  assert.strictEqual(authLegacy.isError, undefined);
  assert.match(authLegacy.content[0].text, /Delivered message to worker-2/);

  const worker2Inbox = await readInbox('worker-2', { meshDir });
  assert.strictEqual(worker2Inbox.length, 2);
  assert.ok(worker2Inbox.every((m) => m.sender === 'supervisor' && m.type === 'interrupt'));
});
