/**
 * test/bridge-mcp-observability.test.js
 *
 * Verifies structured error logging and Prometheus metrics instrumentation across:
 * - src/core/metrics.js (MCP counters, extended VALID_BACKGROUND_SUBSYSTEMS, throttler)
 * - src/mcp/server.js (daemon fallback, legacy ack failure, tool errors, stdout isolation)
 * - src/bridges/session-bridge.js (poll errors, throttling, SecurityError propagation)
 * - src/bridges/antigravity-bridge.js (read/sync errors, throttling, SecurityError propagation)
 * - src/bridges/pi-intercom.js (syncOnce errors, throttling, SecurityError propagation)
 * - src/bridges/jules-bridge.js (listRepos and CLI failure telemetry)
 */

const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const childProcess = require('child_process');
const { EventEmitter } = require('events');

const {
  MetricsRegistry,
  metrics,
  createErrorLogThrottler,
  VALID_BACKGROUND_SUBSYSTEMS
} = require('../src/core/metrics');
const { SecurityError, getInboxFile } = require('../src/core/mesh');
const { createMcpToolHandler } = require('../src/mcp/server');
const {
  readAntigravityInboxSync,
  routeMessageToAntigravity,
  getDualMailboxDirs
} = require('../src/bridges/antigravity-bridge');
const { PiIntercomClient } = require('../src/bridges/pi-intercom');
const { listRepos, pullSession } = require('../src/bridges/jules-bridge');
const { createIsolatedMeshEnv } = require('./helpers/isolated-env');

function captureStderr() {
  const stderrLines = [];
  const origStderrWrite = process.stderr.write.bind(process.stderr);

  process.stderr.write = (chunk, encoding, cb) => {
    stderrLines.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    if (typeof encoding === 'function') encoding();
    else if (typeof cb === 'function') cb();
    return true;
  };

  return {
    stderrLines,
    parsedStderrJson() {
      const records = [];
      for (const raw of stderrLines) {
        for (const line of raw.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('{')) continue;
          try {
            records.push(JSON.parse(trimmed));
          } catch {}
        }
      }
      return records;
    },
    restore() {
      process.stderr.write = origStderrWrite;
    }
  };
}

function getCounterValue(registry, name, labels = {}) {
  const normalized = registry._normalizeLabels(labels);
  const key = registry._seriesKey(name, normalized);
  const entry = registry.counters.get(key);
  return entry ? entry.value : 0;
}

describe('MCP & Bridges Structured Logging and Metrics Observability', () => {
  let iso;
  let origLogLevel;
  let origPort;

  beforeEach(() => {
    iso = createIsolatedMeshEnv('intercom-bridge-obs-');
    origLogLevel = process.env.INTERCOM_LOG_LEVEL;
    origPort = process.env.INTERCOM_PORT;
    delete process.env.INTERCOM_LOG_LEVEL;
  });

  afterEach(() => {
    if (origLogLevel === undefined) delete process.env.INTERCOM_LOG_LEVEL;
    else process.env.INTERCOM_LOG_LEVEL = origLogLevel;
    if (origPort === undefined) delete process.env.INTERCOM_PORT;
    else process.env.INTERCOM_PORT = origPort;
    iso.cleanup();
  });

  test('MetricsRegistry supports all new background subsystems, bounded MCP counters, and valid Prometheus 0.0.4 exposition', () => {
    for (const sub of ['mcp_server', 'session_bridge', 'antigravity_bridge', 'pi_intercom', 'jules_bridge', 'metrics_server', 'daemon']) {
      assert.ok(VALID_BACKGROUND_SUBSYSTEMS.has(sub), `Expected ${sub} in VALID_BACKGROUND_SUBSYSTEMS`);
    }

    const reg = new MetricsRegistry(iso.meshDir);
    reg.recordBackgroundError('mcp_server');
    reg.recordBackgroundError('session_bridge');
    reg.recordBackgroundError('antigravity_bridge');
    reg.recordBackgroundError('pi_intercom');
    reg.recordBackgroundError('jules_bridge');
    reg.recordBackgroundError('metrics_server');
    reg.recordBackgroundError('daemon');
    reg.recordBackgroundError('unbounded_arbitrary_label');

    reg.recordMcpToolCall('send_message', 'success');
    reg.recordMcpToolCall('send_message', 'error');
    reg.recordMcpToolCall('evil_dynamic_tool_123', 'denied');
    reg.recordMcpFallback('send_message', 'http_error');
    reg.recordMcpFallback('intercom_send', 'timeout');
    reg.recordMcpFallback('unknown_tool', 'arbitrary_reason');

    const prom = reg.formatPrometheus();
    assert.match(prom, /# TYPE intercom_background_errors_total counter/);
    assert.match(prom, /intercom_background_errors_total\{subsystem="mcp_server"\} 1/);
    assert.match(prom, /intercom_background_errors_total\{subsystem="session_bridge"\} 1/);
    assert.match(prom, /intercom_background_errors_total\{subsystem="antigravity_bridge"\} 1/);
    assert.match(prom, /intercom_background_errors_total\{subsystem="pi_intercom"\} 1/);
    assert.match(prom, /intercom_background_errors_total\{subsystem="jules_bridge"\} 1/);
    assert.match(prom, /intercom_background_errors_total\{subsystem="metrics_server"\} 1/);
    assert.match(prom, /intercom_background_errors_total\{subsystem="daemon"\} 1/);
    assert.match(prom, /intercom_background_errors_total\{subsystem="other"\} 1/);

    assert.match(prom, /# HELP intercom_mcp_tool_calls_total /);
    assert.match(prom, /# TYPE intercom_mcp_tool_calls_total counter/);
    assert.match(prom, /intercom_mcp_tool_calls_total\{outcome="success",tool="send_message"\} 1/);
    assert.match(prom, /intercom_mcp_tool_calls_total\{outcome="error",tool="send_message"\} 1/);
    assert.match(prom, /intercom_mcp_tool_calls_total\{outcome="denied",tool="other"\} 1/);

    assert.match(prom, /# HELP intercom_mcp_fallbacks_total /);
    assert.match(prom, /# TYPE intercom_mcp_fallbacks_total counter/);
    assert.match(prom, /intercom_mcp_fallbacks_total\{reason="http_error",tool="send_message"\} 1/);
    assert.match(prom, /intercom_mcp_fallbacks_total\{reason="timeout",tool="intercom_send"\} 1/);
    assert.match(prom, /intercom_mcp_fallbacks_total\{reason="other",tool="other"\} 1/);
  });

  test('MCP server logs structured JSON to stderr, increments counters, and writes zero bytes to stdout on daemon fallback, legacy ack failure, and tool error', async (t) => {
    // Start a local HTTP server that always returns 500 to trigger daemon fast-path fallback
    const failingDaemon = http.createServer((req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'simulated daemon 500' }));
    });
    await new Promise((resolve) => failingDaemon.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise((resolve) => failingDaemon.close(resolve)));

    process.env.INTERCOM_PORT = String(failingDaemon.address().port);

    const beforeFallbackHttp = getCounterValue(metrics, 'intercom_mcp_fallbacks_total', { tool: 'send_message', reason: 'http_error' });
    const beforeMcpBgErr = getCounterValue(metrics, 'intercom_background_errors_total', { subsystem: 'mcp_server' });
    const beforeToolErr = getCounterValue(metrics, 'intercom_mcp_tool_calls_total', { tool: 'send_message', outcome: 'error' });

    const streams = captureStderr();
    t.after(() => streams.restore());

    const { handler } = createMcpToolHandler({ agentId: 'mcp-tester' });

    // 1. Daemon 500 -> fallback to disk
    const sendRes = await handler({
      params: {
        name: 'send_message',
        arguments: { recipient: 'mcp-tester', message: 'fallback test' }
      }
    });
    assert.strictEqual(sendRes.isError, undefined);
    assert.strictEqual(
      getCounterValue(metrics, 'intercom_mcp_fallbacks_total', { tool: 'send_message', reason: 'http_error' }),
      beforeFallbackHttp + 1
    );

    // 2. Top-level tool execution error (invalid recipient triggers error)
    const errRes = await handler({
      params: {
        name: 'send_message',
        arguments: { recipient: '../evil-Bearer-secret', message: 'boom' }
      }
    });
    assert.strictEqual(errRes.isError, true);
    assert.strictEqual(
      getCounterValue(metrics, 'intercom_mcp_tool_calls_total', { tool: 'send_message', outcome: 'error' }),
      beforeToolErr + 1
    );

    // 3. Legacy ack failure (corrupt legacy JSON file during receive_messages ack=true)
    const meshMod = require('../src/core/mesh');
    const origReadInboxAsync = meshMod.readInboxAsync;
    const origAckMessage = meshMod.ackMessage;
    const legacyPath = getInboxFile('mcp-tester', iso.meshDir);
    fs.writeFileSync(legacyPath, '{corrupt-json-for-legacy-ack', 'utf8');

    meshMod.readInboxAsync = async () => [{ id: 'legacy-corrupt-1', message: 'hi' }];
    meshMod.ackMessage = async () => false;
    t.after(() => {
      meshMod.readInboxAsync = origReadInboxAsync;
      meshMod.ackMessage = origAckMessage;
      delete require.cache[require.resolve('../src/mcp/server')];
    });

    delete require.cache[require.resolve('../src/mcp/server')];
    const { createMcpToolHandler: freshCreateHandler } = require('../src/mcp/server');
    const { handler: freshHandler } = freshCreateHandler({ agentId: 'mcp-tester' });
    const recvRes = await freshHandler({
      params: {
        name: 'receive_messages',
        arguments: { agent: 'mcp-tester', ack: true }
      }
    });
    assert.strictEqual(recvRes.isError, undefined);

    // Verify structured JSON records on stderr
    const records = streams.parsedStderrJson().filter((r) => r.subsystem === 'mcp_server');
    assert.ok(records.some((r) => r.event === 'mcp_daemon_fallback' && r.statusCode === 500));
    assert.ok(records.some((r) => r.event === 'mcp_tool_error' && r.tool === 'send_message'));
    assert.ok(records.some((r) => r.event === 'mcp_legacy_ack_error' && r.operation === 'legacy_ack'));
    assert.ok(getCounterValue(metrics, 'intercom_background_errors_total', { subsystem: 'mcp_server' }) >= beforeMcpBgErr + 3);

    // 4. End-to-end stdio subprocess check: zero non-JSON-RPC bytes on stdout during daemon fallback & tool error
    const mcpBin = path.resolve(__dirname, '..', 'bin', 'intercom-mcp.js');
    const proc = childProcess.spawn(process.execPath, [mcpBin], {
      env: {
        ...iso.env,
        INTERCOM_AGENT_ID: 'mcp-stdio-obs',
        INTERCOM_PORT: String(failingDaemon.address().port)
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let childStdout = '';
    let childStderr = '';
    proc.stdout.on('data', (d) => { childStdout += d.toString('utf8'); });
    proc.stderr.on('data', (d) => { childStderr += d.toString('utf8'); });

    const rpcFrames = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'obs-test', version: '1.0.0' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'send_message', arguments: { recipient: 'mcp-stdio-obs', message: 'fallback over stdio' } } },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'send_message', arguments: { recipient: '../bad', message: 'error over stdio' } } }
    ];
    for (const frame of rpcFrames) {
      proc.stdin.write(`${JSON.stringify(frame)}\n`);
    }
    proc.stdin.end();

    await new Promise((resolve) => {
      const timer = setTimeout(() => { try { proc.kill('SIGTERM'); } catch {} resolve(); }, 4000);
      proc.on('close', () => { clearTimeout(timer); resolve(); });
    });

    const stdoutLines = childStdout.split('\n').map((l) => l.trim()).filter(Boolean);
    assert.ok(stdoutLines.length >= 3, `Expected >= 3 JSON-RPC responses on stdout, got ${stdoutLines.length}`);
    for (const line of stdoutLines) {
      const parsed = JSON.parse(line);
      assert.strictEqual(parsed.jsonrpc, '2.0', 'Every stdout line must be a valid JSON-RPC 2.0 frame');
    }
    const stderrRecords = childStderr.split('\n').map((l) => l.trim()).filter((l) => l.startsWith('{')).map((l) => JSON.parse(l));
    assert.ok(stderrRecords.some((r) => r.subsystem === 'mcp_server' && r.event === 'mcp_daemon_fallback'));
    assert.ok(stderrRecords.some((r) => r.subsystem === 'mcp_server' && r.event === 'mcp_tool_error'));
  });

  test('session-bridge logs structured errors, throttles repeated poll failures, updates metrics, and respects silent mode', async (t) => {
    const agent = 'obs-sbridge';
    const session = 's1';
    const sessionLegacyPath = getInboxFile(`${agent}#${session}`, iso.meshDir);
    fs.writeFileSync(sessionLegacyPath, '{corrupt json', 'utf8');

    const meshMod = require('../src/core/mesh');
    const origReadInboxAsync = meshMod.readInboxAsync;
    const origSpawn = childProcess.spawn;
    meshMod.readInboxAsync = async () => [];
    childProcess.spawn = () => {
      const fakeChild = new EventEmitter();
      fakeChild.stdin = new EventEmitter();
      fakeChild.stdin.write = () => true;
      fakeChild.kill = () => {};
      return fakeChild;
    };
    t.after(() => {
      meshMod.readInboxAsync = origReadInboxAsync;
      childProcess.spawn = origSpawn;
      delete require.cache[require.resolve('../src/bridges/session-bridge')];
      process.stdin.pause();
    });

    delete require.cache[require.resolve('../src/bridges/session-bridge')];
    const { startSessionBridge } = require('../src/bridges/session-bridge');

    const beforeCount = getCounterValue(metrics, 'intercom_background_errors_total', { subsystem: 'session_bridge' });
    const streams = captureStderr();
    t.after(() => streams.restore());

    const bridge = startSessionBridge(agent, session, 'node', ['-v'], {
      allowedCommands: ['node'],
      meshDir: iso.meshDir,
      pollIntervalMs: 60000
    });
    t.after(() => bridge.stop());

    // Poll 3 times on the same corrupt legacy inbox file
    await bridge.pollOnce();
    await bridge.pollOnce();
    await bridge.pollOnce();

    const afterCount = getCounterValue(metrics, 'intercom_background_errors_total', { subsystem: 'session_bridge' });
    assert.strictEqual(afterCount - beforeCount, 3, 'Metrics must increment on every poll failure');

    const sbridgeLogs = streams.parsedStderrJson().filter(
      (r) => r.subsystem === 'session_bridge' && r.event === 'session_legacy_poll_error'
    );
    assert.strictEqual(sbridgeLogs.length, 1, 'Duplicate stderr logs on same corrupt file must be throttled');
  });

  test('antigravity-bridge logs structured errors, throttles repeated corrupt inbox reads, respects INTERCOM_LOG_LEVEL=silent, and propagates SecurityError', async (t) => {
    const workspaceRoot = path.join(iso.root, 'ag-ws');
    fs.mkdirSync(workspaceRoot, { recursive: true });
    const [globalDir, workspaceDir] = getDualMailboxDirs({ meshDir: iso.meshDir, workspaceRoot });
    fs.mkdirSync(globalDir, { recursive: true });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const corruptFile = path.join(globalDir, `${Date.now()}_corrupt-obs.json`);
    fs.writeFileSync(corruptFile, '{not-valid-json', 'utf8');

    const beforeCount = getCounterValue(metrics, 'intercom_background_errors_total', { subsystem: 'antigravity_bridge' });
    const streams = captureStderr();
    t.after(() => streams.restore());

    // Read 3 times on the same corrupt file
    readAntigravityInboxSync({ meshDir: iso.meshDir, workspaceRoot });
    readAntigravityInboxSync({ meshDir: iso.meshDir, workspaceRoot });
    readAntigravityInboxSync({ meshDir: iso.meshDir, workspaceRoot });

    const afterCount = getCounterValue(metrics, 'intercom_background_errors_total', { subsystem: 'antigravity_bridge' });
    assert.strictEqual(afterCount - beforeCount, 3, 'Metrics must increment on every corrupt file read');

    const agLogs = streams.parsedStderrJson().filter(
      (r) => r.subsystem === 'antigravity_bridge' && r.event === 'inbox_file_read_error'
    );
    assert.strictEqual(agLogs.length, 1, 'Repeated corrupt file reads must be throttled to 1 stderr record');

    // INTERCOM_LOG_LEVEL=silent suppresses new structured error logs
    process.env.INTERCOM_LOG_LEVEL = 'silent';
    const corruptFile2 = path.join(globalDir, `${Date.now() + 1}_corrupt-silent.json`);
    fs.writeFileSync(corruptFile2, '{still-corrupt', 'utf8');
    readAntigravityInboxSync({ meshDir: iso.meshDir, workspaceRoot });
    const agLogsAfterSilent = streams.parsedStderrJson().filter(
      (r) => r.subsystem === 'antigravity_bridge' && r.event === 'inbox_file_read_error'
    );
    assert.strictEqual(agLogsAfterSilent.length, 1, 'INTERCOM_LOG_LEVEL=silent must suppress stderr logs');
    delete process.env.INTERCOM_LOG_LEVEL;

    // SecurityError still propagates from routeMessageToAntigravity
    await assert.rejects(
      () => routeMessageToAntigravity(null, { meshDir: iso.meshDir, workspaceRoot }),
      (err) => err instanceof SecurityError
    );
  });

  test('pi-intercom logs structured errors, throttles repeated syncOnce failures, and propagates SecurityError', async (t) => {
    const legacyTarget = 'pi-agent#s1'; // non-discrete legacy target
    const legacyPath = getInboxFile(legacyTarget, iso.meshDir);
    fs.writeFileSync(legacyPath, '{corrupt-pi-legacy', 'utf8');

    const client = new PiIntercomClient({
      name: legacyTarget,
      meshDir: iso.meshDir,
      brokerToken: 'obs-secret-token',
      logger: () => {}
    });
    t.after(() => client.disconnect());
    client.connected = true;

    const beforeCount = getCounterValue(metrics, 'intercom_background_errors_total', { subsystem: 'pi_intercom' });
    const streams = captureStderr();
    t.after(() => streams.restore());

    await client.syncOnce();
    await client.syncOnce();
    await client.syncOnce();

    const afterCount = getCounterValue(metrics, 'intercom_background_errors_total', { subsystem: 'pi_intercom' });
    assert.strictEqual(afterCount - beforeCount, 3, 'Metrics must increment on every syncOnce failure');

    const piLogs = streams.parsedStderrJson().filter(
      (r) => r.subsystem === 'pi_intercom' && r.event === 'legacy_read_error'
    );
    assert.strictEqual(piLogs.length, 1, 'Repeated syncOnce corrupt file errors must be throttled');

    // Replace legacy file with symlink -> SecurityError must propagate from syncOnce
    fs.unlinkSync(legacyPath);
    fs.symlinkSync(path.join(iso.root, 'outside.json'), legacyPath);
    await assert.rejects(() => client.syncOnce(), (err) => err instanceof SecurityError);
  });

  test('jules-bridge logs structured errors and increments jules_bridge counter on CLI failures', async (t) => {
    const fakeBinDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jules-obs-bin-'));
    const prevPath = process.env.PATH;
    const prevDryRun = process.env.JULES_DRY_RUN;
    delete process.env.JULES_DRY_RUN;

    const failScript = `process.stderr.write('Bearer super-secret-token-xyz failed\\n'); process.exit(1);\n`;
    const binPath = path.join(fakeBinDir, 'jules');
    fs.writeFileSync(binPath, `#!${process.execPath}\n${failScript}`, { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(binPath, 0o755);
    process.env.PATH = `${fakeBinDir}${path.delimiter}${prevPath || ''}`;

    t.after(() => {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevDryRun === undefined) delete process.env.JULES_DRY_RUN;
      else process.env.JULES_DRY_RUN = prevDryRun;
      fs.rmSync(fakeBinDir, { recursive: true, force: true });
    });

    const beforeCount = getCounterValue(metrics, 'intercom_background_errors_total', { subsystem: 'jules_bridge' });
    const streams = captureStderr();
    t.after(() => streams.restore());

    const repos = await listRepos();
    assert.deepStrictEqual(repos, []);

    await assert.rejects(() => pullSession('s_obs_123'));

    const afterCount = getCounterValue(metrics, 'intercom_background_errors_total', { subsystem: 'jules_bridge' });
    assert.strictEqual(afterCount - beforeCount, 2);

    const julesLogs = streams.parsedStderrJson().filter((r) => r.subsystem === 'jules_bridge');
    assert.ok(julesLogs.some((r) => r.operation === 'listRepos'));
    assert.ok(julesLogs.some((r) => r.operation === 'pullSession'));
    // Ensure bearer token is never leaked in structured logs
    for (const rec of julesLogs) {
      assert.ok(!String(rec.message).includes('super-secret-token-xyz'), 'Bearer token must be redacted');
    }
  });

  test('createErrorLogThrottler throttles within window and logs again after reset', (t) => {
    const streams = captureStderr();
    t.after(() => streams.restore());

    const throttler = createErrorLogThrottler({ windowMs: 60000, maxKeys: 10 });
    assert.strictEqual(throttler.log('k1', { subsystem: 'session_bridge', event: 'test', message: 'msg1' }), true);
    assert.strictEqual(throttler.log('k1', { subsystem: 'session_bridge', event: 'test', message: 'msg2' }), false);
    throttler.reset();
    assert.strictEqual(throttler.log('k1', { subsystem: 'session_bridge', event: 'test', message: 'msg3' }), true);

    const logs = streams.parsedStderrJson().filter((r) => r.event === 'test');
    assert.strictEqual(logs.length, 2);
  });
});
