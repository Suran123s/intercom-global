// test/mcp.test.js
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { withIsolatedMeshEnv } = require('./helpers/isolated-env');

test('MCP server lists tools and handles bound-identity tool calls', async (t) => {
  const { env } = withIsolatedMeshEnv(t, 'intercom-mcp-');
  const testAgent = 'mcp-agent-' + Date.now();
  const serverPath = path.resolve(__dirname, '..', 'bin', 'intercom-mcp.js');
  const transport = new StdioClientTransport({
    command: 'node',
    args: [serverPath],
    env: {
      ...env,
      INTERCOM_AGENT_ID: testAgent
    }
  });

  const client = new Client(
    { name: 'mcp-test-client', version: '1.0.0' },
    { capabilities: {} }
  );

  await client.connect(transport);
  t.after(async () => {
    try { await client.close(); } catch {}
  });

  // 1. List tools
  const toolsResult = await client.listTools();
  const toolNames = toolsResult.tools.map(t => t.name);
  assert.ok(toolNames.includes('intercom_send'));
  assert.ok(toolNames.includes('intercom_wake'));
  assert.ok(toolNames.includes('intercom_watch'));
  assert.ok(toolNames.includes('intercom_read'));
  assert.ok(toolNames.includes('intercom_clear'));
  assert.ok(toolNames.includes('intercom_list_peers'));

  // 2. Call intercom_send with matching bound identity
  const sendRes = await client.callTool({
    name: 'intercom_send',
    arguments: {
      from: testAgent,
      to: testAgent,
      message: 'Hello via MCP!'
    }
  });
  assert.strictEqual(sendRes.isError, undefined);
  assert.match(sendRes.content[0].text, /Delivered message/);

  // 2b. Call intercom_send with spoofed sender -> rejected
  const spoofRes = await client.callTool({
    name: 'intercom_send',
    arguments: {
      from: 'spoofed-peer',
      to: testAgent,
      message: 'Should fail'
    }
  });
  assert.strictEqual(spoofRes.isError, true);
  assert.match(spoofRes.content[0].text, /Authorization denied/i);

  // 3. Call intercom_read on bound mailbox
  const readRes = await client.callTool({
    name: 'intercom_read',
    arguments: {
      forAgent: testAgent
    }
  });
  assert.strictEqual(readRes.isError, undefined);
  assert.match(readRes.content[0].text, /Hello via MCP!/);

  // 4. Call intercom_clear on bound mailbox
  const clearRes = await client.callTool({
    name: 'intercom_clear',
    arguments: {
      agent: testAgent
    }
  });
  assert.strictEqual(clearRes.isError, undefined);
  assert.match(clearRes.content[0].text, /Cleared inbox/);

  // 5. Call intercom_list_peers
  const peersRes = await client.callTool({
    name: 'intercom_list_peers',
    arguments: {}
  });
  assert.ok(Array.isArray(JSON.parse(peersRes.content[0].text)));
});
