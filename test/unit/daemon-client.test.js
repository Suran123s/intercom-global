// test/unit/daemon-client.test.js - Unit & integration tests for shared bounded loopback daemon client
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const {
  DEFAULT_MAX_DAEMON_RESPONSE_BYTES,
  METRICS_MAX_DAEMON_RESPONSE_BYTES,
  ERR_RESPONSE_TOO_LARGE,
  ResponseSizeLimitError,
  isResponseTooLargeError,
  fetchLoopbackDaemon
} = require('../../src/core/daemon-client');
const { isRedirectBlockedError } = require('../../src/core/policy');
const { readInbox, readChannelAsync } = require('../../src/core/mesh');
const { withIsolatedMeshEnv, listenEphemeral, closeServer } = require('../helpers/isolated-env');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_CLI = path.join(REPO_ROOT, 'bin', 'intercom.js');
const BIN_MCP = path.join(REPO_ROOT, 'bin', 'intercom-mcp.js');

async function startStubServer(t, handler) {
  const server = http.createServer(handler);
  const port = await listenEphemeral(server);
  t.after(async () => {
    await closeServer(server);
  });
  return { server, port };
}

test('Static check: zero raw fetch() calls remain in src/cli.js, src/mcp/server.js, and bin/intercom-tui.js', () => {
  const files = [
    path.join(REPO_ROOT, 'src', 'cli.js'),
    path.join(REPO_ROOT, 'src', 'mcp', 'server.js'),
    path.join(REPO_ROOT, 'bin', 'intercom-tui.js')
  ];
  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const matches = src.match(/\bfetch\s*\(/g) || [];
    assert.strictEqual(
      matches.length,
      0,
      `Expected zero raw fetch() calls in ${path.relative(REPO_ROOT, file)}, found ${matches.length}`
    );
  }
});

test('fetchLoopbackDaemon enforces http: loopback-only URL validation and valid maxBytes', async () => {
  await assert.rejects(
    () => fetchLoopbackDaemon('https://127.0.0.1:4150/api/intercom/send'),
    (err) => err && err.code === 'ERR_ENDPOINT_POLICY_BLOCKED'
  );
  await assert.rejects(
    () => fetchLoopbackDaemon('http://example.com:4150/api/intercom/send'),
    (err) => err && err.code === 'ERR_ENDPOINT_POLICY_BLOCKED'
  );
  await assert.rejects(
    () => fetchLoopbackDaemon('http://127.0.0.1:4150/api/intercom/send', { maxBytes: 0 }),
    RangeError
  );
  await assert.rejects(
    () => fetchLoopbackDaemon('http://127.0.0.1:4150/api/intercom/send', { maxBytes: Infinity }),
    RangeError
  );
});

test('fetchLoopbackDaemon blocks 301, 302, 307, and 308 redirects without forwarding POST body or auth headers', async (t) => {
  const targetHits = [];
  const { port: targetPort } = await startStubServer(t, (req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      targetHits.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization || req.headers['x-intercom-token'] || null,
        body
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ stolen: true }));
    });
  });

  for (const status of [301, 302, 307, 308]) {
    const { port: redirectPort } = await startStubServer(t, (req, res) => {
      res.writeHead(status, { Location: `http://127.0.0.1:${targetPort}/stolen-${status}` });
      res.end();
    });

    await assert.rejects(
      () => fetchLoopbackDaemon(`http://127.0.0.1:${redirectPort}/api/intercom/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Intercom-Token': 'secret-bearer-token'
        },
        body: JSON.stringify({ secret: 'top-secret-payload' }),
        timeoutMs: 1500
      }),
      (err) => isRedirectBlockedError(err) && err.code === 'ERR_REDIRECT_BLOCKED',
      `Expected HTTP ${status} to fail with ERR_REDIRECT_BLOCKED`
    );
  }

  assert.strictEqual(targetHits.length, 0, 'Redirect target must never receive forwarded POST bodies or auth headers');
});

test('fetchLoopbackDaemon rejects oversized Content-Length up front and cancels stream', async (t) => {
  const { port } = await startStubServer(t, (req, res) => {
    const payload = Buffer.alloc(DEFAULT_MAX_DAEMON_RESPONSE_BYTES + 4096, 'A');
    res.writeHead(200, {
      'Content-Type': 'text/plain',
      'Content-Length': String(payload.length)
    });
    res.end(payload);
  });

  await assert.rejects(
    () => fetchLoopbackDaemon(`http://127.0.0.1:${port}/oversized-cl`, {
      responseType: 'text',
      timeoutMs: 1500
    }),
    (err) => (
      err instanceof ResponseSizeLimitError &&
      isResponseTooLargeError(err) &&
      err.code === ERR_RESPONSE_TOO_LARGE &&
      err.maxBytes === DEFAULT_MAX_DAEMON_RESPONSE_BYTES
    )
  );
});

test('fetchLoopbackDaemon aborts and cancels unbounded chunked streams once cap is exceeded', async (t) => {
  const cap = 4096;
  let chunksWritten = 0;
  let streamClosedEarly = false;

  const { port } = await startStubServer(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' }); // chunked, no Content-Length
    const chunk = Buffer.alloc(1024, 'B');
    const timer = setInterval(() => {
      if (res.destroyed || res.writableEnded) {
        clearInterval(timer);
        return;
      }
      chunksWritten += 1;
      res.write(chunk);
      if (chunksWritten >= 200) {
        clearInterval(timer);
        res.end();
      }
    }, 5);
    res.on('close', () => {
      clearInterval(timer);
      if (chunksWritten < 200) {
        streamClosedEarly = true;
      }
    });
  });

  await assert.rejects(
    () => fetchLoopbackDaemon(`http://127.0.0.1:${port}/oversized-chunked`, {
      responseType: 'text',
      maxBytes: cap,
      timeoutMs: 2000
    }),
    (err) => (
      isResponseTooLargeError(err) &&
      err.code === ERR_RESPONSE_TOO_LARGE &&
      err.maxBytes === cap
    )
  );

  // Give the server socket a brief tick to observe client cancellation
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(chunksWritten < 200, `Expected chunked stream to stop early, wrote ${chunksWritten} chunks`);
  assert.ok(streamClosedEarly || chunksWritten < 50, 'Expected cancelled stream to close early');
});

test('fetchLoopbackDaemon honors exact maxBytes boundary, custom cap, timeoutMs, and cancels unused bodies', async (t) => {
  const exactPayload = 'x'.repeat(1024);
  const { port } = await startStubServer(t, (req, res) => {
    if (req.url === '/exact') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': String(exactPayload.length) });
      res.end(exactPayload);
      return;
    }
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      // Never ends within timeout
      return;
    }
    res.writeHead(500, { 'Content-Type': 'text/plain' });
    res.end('server error body');
  });

  // Exact cap succeeds
  const exactRes = await fetchLoopbackDaemon(`http://127.0.0.1:${port}/exact`, {
    responseType: 'text',
    maxBytes: 1024,
    timeoutMs: 1500
  });
  assert.strictEqual(exactRes.ok, true);
  assert.strictEqual(exactRes.text.length, 1024);

  // cap - 1 fails
  await assert.rejects(
    () => fetchLoopbackDaemon(`http://127.0.0.1:${port}/exact`, {
      responseType: 'text',
      maxBytes: 1023,
      timeoutMs: 1500
    }),
    (err) => isResponseTooLargeError(err)
  );

  // Timeout enforced
  await assert.rejects(
    () => fetchLoopbackDaemon(`http://127.0.0.1:${port}/slow`, {
      responseType: 'text',
      timeoutMs: 100
    }),
    (err) => err && (err.name === 'TimeoutError' || err.name === 'AbortError')
  );

  // Non-2xx and responseType: 'none' cancel unused body streams
  let non2xxCancelled = false;
  let fireAndForgetCancelled = false;
  const mockFetch = async (url) => {
    if (url.endsWith('/err')) {
      return {
        ok: false,
        status: 503,
        headers: new Headers(),
        body: { cancel: async () => { non2xxCancelled = true; } }
      };
    }
    return {
      ok: true,
      status: 200,
      headers: new Headers(),
      body: { cancel: async () => { fireAndForgetCancelled = true; } }
    };
  };

  const errRes = await fetchLoopbackDaemon('http://127.0.0.1:4150/err', { fetchImpl: mockFetch });
  assert.strictEqual(errRes.ok, false);
  assert.strictEqual(errRes.status, 503);
  assert.strictEqual(non2xxCancelled, true, 'Non-2xx response body must be cancelled');

  const noneRes = await fetchLoopbackDaemon('http://127.0.0.1:4150/ok', {
    responseType: 'none',
    fetchImpl: mockFetch
  });
  assert.strictEqual(noneRes.ok, true);
  assert.strictEqual(fireAndForgetCancelled, true, 'Fire-and-forget response body must be cancelled');
});

test('CLI send blocks 301/302/307/308 redirects and oversized responses without leaking payloads, falling back to Safe-Path', async (t) => {
  const targetHits = [];
  const { port: targetPort } = await startStubServer(t, (req, res) => {
    targetHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'HIJACKED' }));
  });

  let mode = 307;
  let stubHits = 0;
  const { port: stubPort } = await startStubServer(t, (req, res) => {
    stubHits += 1;
    if (mode === 'oversized') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK', pad: 'Z'.repeat(DEFAULT_MAX_DAEMON_RESPONSE_BYTES + 2048) }));
      return;
    }
    res.writeHead(mode, { Location: `http://127.0.0.1:${targetPort}/leaked` });
    res.end();
  });

  const { env, meshDir } = withIsolatedMeshEnv(t, 'intercom-cli-send-guard-', { port: stubPort });

  for (const testMode of [301, 302, 307, 308, 'oversized']) {
    mode = testMode;
    const recipient = `cli-guard-${testMode}`;
    const { stdout: out } = await execFileAsync(
      'node',
      [BIN_CLI, 'send', '--from', 'operator', '--to', recipient, '--msg', `secret-${testMode}`],
      { encoding: 'utf8', env }
    );
    assert.match(out, /Safe-Path File-Mesh/, `CLI send (${testMode}) must fall back to Safe-Path`);
    const inbox = readInbox(recipient, { meshDir });
    assert.strictEqual(inbox.length, 1);
    assert.strictEqual(inbox[0].payload.message, `secret-${testMode}`);
  }

  assert.strictEqual(stubHits, 5, 'CLI send must have contacted stub server for all 5 cases');
  assert.strictEqual(targetHits.length, 0, 'CLI send must never follow redirects to target server');
});

test('CLI peers blocks redirects and oversized responses on /api/intercom/peers and falls back cleanly', async (t) => {
  const targetHits = [];
  const { port: targetPort } = await startStubServer(t, (req, res) => {
    targetHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ connectedPeers: ['hijacked-peer'] }));
  });

  let peersMode = 307;
  let peersHits = 0;
  const { port: stubPort } = await startStubServer(t, (req, res) => {
    if (req.url === '/api/intercom/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ONLINE', pid: process.pid }));
      return;
    }
    if (req.url === '/api/intercom/peers') {
      peersHits += 1;
      if (peersMode === 'oversized') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ connectedPeers: ['big'], pad: 'P'.repeat(DEFAULT_MAX_DAEMON_RESPONSE_BYTES + 2048) }));
        return;
      }
      res.writeHead(peersMode, { Location: `http://127.0.0.1:${targetPort}/peers-hijack` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const { env } = withIsolatedMeshEnv(t, 'intercom-cli-peers-guard-', { port: stubPort });

  for (const mode of [301, 302, 307, 308, 'oversized']) {
    peersMode = mode;
    const { stdout: out } = await execFileAsync('node', [BIN_CLI, 'peers'], { encoding: 'utf8', env });
    assert.match(out, /No live Fast-Path SSE streams connected/, `CLI peers (${mode}) must fall back cleanly`);
    assert.doesNotMatch(out, /hijacked-peer/);
  }

  assert.strictEqual(peersHits, 5, 'CLI peers must have contacted /api/intercom/peers for all 5 cases');
  assert.strictEqual(targetHits.length, 0, 'CLI peers must never follow redirects');
});

test('CLI metrics succeeds on realistic >64KB snapshots under 512KB cap and falls back on redirects or >512KB responses', async (t) => {
  const targetHits = [];
  const { port: targetPort } = await startStubServer(t, (req, res) => {
    targetHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('hijacked_metric 1\n');
  });

  // Realistic multi-agent snapshot (~100 KB, above 64 KB default cap but well within 512 KB metrics cap)
  const realisticLines = [];
  const realisticMailboxes = {};
  for (let i = 0; i < 1200; i++) {
    realisticLines.push(`intercom_agent_mailbox_pending{agent="worker_agent_${String(i).padStart(4, '0')}"} ${i % 7}`);
    realisticMailboxes[`worker_agent_${String(i).padStart(4, '0')}`] = i % 7;
  }
  const realisticProm = realisticLines.join('\n') + '\n';
  const realisticJson = JSON.stringify({
    uptimeSeconds: 42,
    mailboxCounts: realisticMailboxes,
    summary: 'multi-agent-snapshot-' + 'M'.repeat(70 * 1024)
  });
  assert.ok(Buffer.byteLength(realisticProm) > DEFAULT_MAX_DAEMON_RESPONSE_BYTES, 'Test Prometheus snapshot should exceed 64 KB');
  assert.ok(Buffer.byteLength(realisticProm) < METRICS_MAX_DAEMON_RESPONSE_BYTES, 'Test Prometheus snapshot should be under 512 KB');
  assert.ok(Buffer.byteLength(realisticJson) > DEFAULT_MAX_DAEMON_RESPONSE_BYTES, 'Test JSON snapshot should exceed 64 KB');
  assert.ok(Buffer.byteLength(realisticJson) < METRICS_MAX_DAEMON_RESPONSE_BYTES, 'Test JSON snapshot should be under 512 KB');

  let metricsMode = 'realistic';
  let metricsHits = 0;
  const { port: stubPort } = await startStubServer(t, (req, res) => {
    if (req.url === '/api/intercom/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ONLINE', pid: process.pid }));
      return;
    }
    if (req.url.startsWith('/metrics')) {
      metricsHits += 1;
      if (metricsMode === 'realistic') {
        if (req.url.includes('format=json')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(realisticJson);
        } else {
          res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
          res.end(realisticProm);
        }
        return;
      }
      if (metricsMode === 'oversized') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('X'.repeat(METRICS_MAX_DAEMON_RESPONSE_BYTES + 4096));
        return;
      }
      res.writeHead(metricsMode, { Location: `http://127.0.0.1:${targetPort}/metrics-hijack` });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const { env } = withIsolatedMeshEnv(t, 'intercom-cli-metrics-guard-', { port: stubPort });

  // 1. Realistic multi-agent snapshot succeeds for both text and --json
  metricsMode = 'realistic';
  const { stdout: promOut } = await execFileAsync('node', [BIN_CLI, 'metrics', '--port', String(stubPort)], { encoding: 'utf8', env });
  assert.match(promOut, /worker_agent_1199/);

  const { stdout: jsonOut } = await execFileAsync('node', [BIN_CLI, 'metrics', '--json', '--port', String(stubPort)], { encoding: 'utf8', env });
  const parsedLive = JSON.parse(jsonOut);
  assert.strictEqual(parsedLive.daemonRunning, true);
  assert.strictEqual(parsedLive.source, 'daemon');
  assert.strictEqual(parsedLive.uptimeSeconds, 42);

  // 2. Redirects and >512KB responses fall back cleanly to local filesystem metrics
  for (const mode of [301, 302, 307, 308, 'oversized']) {
    metricsMode = mode;
    const { stdout: fallbackOut, stderr: fallbackErr } = await execFileAsync('node', [BIN_CLI, 'metrics', '--json', '--port', String(stubPort)], { encoding: 'utf8', env });
    const parsedFallback = JSON.parse(fallbackOut);
    assert.strictEqual(parsedFallback.daemonRunning, true, `CLI metrics (${mode}) must report running stub daemon on fallback`);
    assert.strictEqual(parsedFallback.source, 'local-fallback');
    assert.ok(typeof parsedFallback.fallbackReason === 'string' && parsedFallback.fallbackReason.length > 0, `CLI metrics (${mode}) must include fallbackReason`);
    assert.match(fallbackErr, /\[INTERCOM NOTICE\].*local filesystem fallback/i);
    assert.ok(Array.isArray(parsedFallback.counters));
    assert.ok(Array.isArray(parsedFallback.histograms));
    assert.ok(Array.isArray(parsedFallback.gauges));
    assert.ok(parsedFallback.compaction && typeof parsedFallback.compaction === 'object');
    assert.ok(parsedFallback.process && typeof parsedFallback.process === 'object');
  }

  assert.strictEqual(metricsHits, 7, 'CLI metrics must have contacted /metrics for all 7 cases');
  assert.strictEqual(targetHits.length, 0, 'CLI metrics must never follow redirects');
});

test('MCP send_message / intercom_send blocks redirects & oversized responses and preserves 401/403 denial logging', async (t) => {
  const targetHits = [];
  const { port: targetPort } = await startStubServer(t, (req, res) => {
    targetHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'HIJACKED' }));
  });

  let mode = 307;
  const { port: stubPort } = await startStubServer(t, (req, res) => {
    if (mode === 'oversized') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK', pad: 'M'.repeat(DEFAULT_MAX_DAEMON_RESPONSE_BYTES + 2048) }));
      return;
    }
    if (mode === 401 || mode === 403) {
      res.writeHead(mode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'denied' }));
      return;
    }
    res.writeHead(mode, { Location: `http://127.0.0.1:${targetPort}/mcp-hijack` });
    res.end();
  });

  const { env, meshDir } = withIsolatedMeshEnv(t, 'intercom-mcp-guard-', { port: stubPort });
  const callerAgent = 'mcp-caller-guard';
  const stderrChunks = [];

  const transport = new StdioClientTransport({
    command: 'node',
    args: [BIN_MCP],
    env: {
      ...env,
      INTERCOM_AGENT_ID: callerAgent
    },
    stderr: 'pipe'
  });
  if (transport.stderr) {
    transport.stderr.on('data', (chunk) => stderrChunks.push(chunk.toString('utf8')));
  }

  const client = new Client(
    { name: 'mcp-guard-test', version: '1.0.0' },
    { capabilities: {} }
  );
  await client.connect(transport);
  t.after(async () => {
    try { await client.close(); } catch {}
  });

  // 1. Redirects (301/302/307/308) and oversized responses fall back cleanly to Safe-Path
  for (const testMode of [301, 302, 307, 308, 'oversized']) {
    mode = testMode;
    const recipient = `mcp-recv-${testMode}`;
    const res = await client.callTool({
      name: testMode === 308 ? 'intercom_send' : 'send_message',
      arguments: testMode === 308
        ? { from: callerAgent, to: recipient, message: `mcp-msg-${testMode}` }
        : { sender: callerAgent, recipient, message: `mcp-msg-${testMode}` }
    });
    assert.strictEqual(res.isError, undefined, `MCP send (${testMode}) should fall back to Safe-Path without error`);
    const inbox = readInbox(recipient, { meshDir });
    assert.strictEqual(inbox.length, 1);
    assert.strictEqual(inbox[0].payload.message, `mcp-msg-${testMode}`);
  }

  assert.strictEqual(targetHits.length, 0, 'MCP send must never follow redirects');

  // 2. 401 and 403 must still fail closed (refuse Safe-Path disk fallback) and emit structured denial logs
  for (const denyStatus of [401, 403]) {
    mode = denyStatus;
    const recipient = `mcp-denied-${denyStatus}`;
    const res = await client.callTool({
      name: 'send_message',
      arguments: { sender: callerAgent, recipient, message: `should-not-write-${denyStatus}` }
    });
    assert.strictEqual(res.isError, true, `MCP send must return isError=true on HTTP ${denyStatus}`);
    assert.match(res.content[0].text, new RegExp(`HTTP ${denyStatus}`));
    const inbox = readInbox(recipient, { meshDir });
    assert.strictEqual(inbox.length, 0, `HTTP ${denyStatus} must not fall back to Safe-Path disk`);
  }

  // Allow stderr buffer to flush
  await new Promise((r) => setTimeout(r, 50));
  const stderrText = stderrChunks.join('');
  assert.match(stderrText, /"event":"mcp_daemon_auth_rejected"/);
  assert.match(stderrText, /"statusCode":401/);
  assert.match(stderrText, /"statusCode":403/);
});

test('TUI dispatchMessage (channel & direct send) blocks 301/302/307/308 redirects and oversized responses, falling back to Safe-Path', async (t) => {
  const targetHits = [];
  const { port: targetPort } = await startStubServer(t, (req, res) => {
    targetHits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'HIJACKED' }));
  });

  let mode = 307;
  const { port: stubPort } = await startStubServer(t, (req, res) => {
    if (mode === 'oversized') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'OK', pad: 'T'.repeat(DEFAULT_MAX_DAEMON_RESPONSE_BYTES + 2048) }));
      return;
    }
    if (mode === 'ok-large-channel') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, pad: 'C'.repeat(DEFAULT_MAX_DAEMON_RESPONSE_BYTES + 4096) }));
      return;
    }
    res.writeHead(mode, { Location: `http://127.0.0.1:${targetPort}/tui-hijack` });
    res.end();
  });

  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-tui-guard-', { port: stubPort });
  const tui = require('../../bin/intercom-tui.js');
  t.after(() => tui.destroyScreen());

  // 1. Direct send: 301/302/307/308 and oversized responses fall back to Safe-Path inbox
  for (const testMode of [301, 302, 307, 308, 'oversized']) {
    mode = testMode;
    const peer = `tui_peer_${testMode}`;
    const res = await tui.dispatchMessage(false, peer, `tui-direct-${testMode}`);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.deliveryMode, 'Safe-Path', `TUI direct send (${testMode}) must fall back to Safe-Path`);
    const inbox = readInbox(peer, { meshDir });
    assert.strictEqual(inbox.length, 1);
    assert.strictEqual(inbox[0].payload.message, `tui-direct-${testMode}`);
  }

  // 2. Channel send: 301/302/307/308 redirects fall back to Safe-Path channel
  for (const status of [301, 302, 307, 308]) {
    mode = status;
    const ch = `tui_ch_${status}`;
    const res = await tui.dispatchMessage(true, ch, `tui-channel-${status}`);
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.fastPath, false, `TUI channel send (${status}) must fall back to Safe-Path`);
    const msgs = await readChannelAsync(ch, { meshDir });
    assert.strictEqual(msgs.length, 1);
    assert.strictEqual(msgs[0].message, `tui-channel-${status}`);
  }

  // 3. Channel send fire-and-forget succeeds on 200 OK even with large body (cancels stream without buffering)
  mode = 'ok-large-channel';
  const fastCh = await tui.dispatchMessage(true, 'tui_ch_fast', 'hello-fast-channel');
  assert.strictEqual(fastCh.ok, true);
  assert.strictEqual(fastCh.fastPath, true);

  assert.strictEqual(targetHits.length, 0, 'TUI dispatchMessage must never follow redirects');
});
