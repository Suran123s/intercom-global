const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const { IntercomDaemon } = require('../src/core/daemon');
const { createServer } = require('../src/core/server');
const { issueScopedToken } = require('../src/core/auth');
const { readInbox, clearInbox } = require('../src/core/mesh');
const { Interrupter, hasInterruptFlag, consumeInterruptFlag } = require('../src/core/interrupter');
const { run } = require('../src/cli');
const { withIsolatedMeshEnv, getFreePort, listenEphemeral, closeServer } = require('./helpers/isolated-env');

function captureConsole(t) {
  const origLog = console.log;
  const origErr = console.error;
  const out = [];
  const err = [];
  console.log = (...args) => out.push(args.join(' '));
  console.error = (...args) => err.push(args.join(' '));
  const prevExitCode = process.exitCode;
  t.after(() => {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExitCode;
  });
  return {
    out: () => out.join('\n'),
    err: () => err.join('\n'),
    reset: () => {
      out.length = 0;
      err.length = 0;
      process.exitCode = undefined;
    }
  };
}

function connectSse(port, token, agentName) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buffer = '';
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: `/api/intercom/events?agent=${encodeURIComponent(agentName)}`,
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` }
    }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buffer += chunk;
        const frames = buffer.split('\n\n');
        buffer = frames.pop();
        for (const frame of frames) {
          if (!frame.trim() || frame.startsWith(':')) continue;
          let eventName = 'message';
          let dataLine = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) eventName = line.slice(6).trim();
            if (line.startsWith('data:')) dataLine += line.slice(5).trim();
          }
          let data = dataLine;
          try { data = JSON.parse(dataLine); } catch {}
          events.push({ event: eventName, data });
        }
      });
      resolve({
        events,
        close: () => {
          try { req.destroy(); } catch {}
          try { res.destroy(); } catch {}
        }
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('POST /api/intercom/interrupt returns HTTP 400 on symlink SecurityError and suppresses SSE fanout', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-int-symlink-daemon-');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-outside-'));
  t.after(() => { try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {} });

  // Plant symlinks at mesh/inbox and mesh/interrupts (PoC reproduction)
  fs.rmSync(path.join(meshDir, 'inbox'), { recursive: true, force: true });
  fs.rmSync(path.join(meshDir, 'interrupts'), { recursive: true, force: true });
  fs.symlinkSync(outsideDir, path.join(meshDir, 'inbox'));
  fs.symlinkSync(outsideDir, path.join(meshDir, 'interrupts'));

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const sse = await connectSse(daemon.port, daemon.authToken, 'target_agent');
  t.after(() => sse.close());
  await new Promise((r) => setTimeout(r, 80));

  const res = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/interrupt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.authToken}`
    },
    body: JSON.stringify({
      agent: 'target_agent',
      reason: 'Stop runaway task'
    })
  });

  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.status, 'FAILED');
  assert.equal(body.fastPathSseNotified, false);
  assert.ok(body.error);
  assert.equal(body.details.interrupted, false);
  assert.equal(body.details.details.meshErrorName, 'SecurityError');
  assert.ok(body.details.details.meshError);

  // Give event loop a brief tick to confirm no SSE interrupt frame was sent
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(
    sse.events.some((e) => e.event === 'interrupt'),
    false,
    'SSE interrupt must NOT be emitted when Safe-Path persistence fails'
  );
  assert.equal(fs.readdirSync(outsideDir).length, 0, 'Zero files should be written through symlinks');
});

test('Standalone router POST /api/intercom/interrupt returns HTTP 400 on symlink SecurityError', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-int-symlink-router-');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-outside-router-'));
  t.after(() => { try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {} });

  fs.rmSync(path.join(meshDir, 'inbox'), { recursive: true, force: true });
  fs.rmSync(path.join(meshDir, 'interrupts'), { recursive: true, force: true });
  fs.symlinkSync(outsideDir, path.join(meshDir, 'inbox'));
  fs.symlinkSync(outsideDir, path.join(meshDir, 'interrupts'));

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
      target: 'target_router',
      reason: 'Router symlink test'
    })
  });

  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.status, 'FAILED');
  assert.equal(body.details.interrupted, false);
  assert.equal(body.details.details.meshErrorName, 'SecurityError');
});

test('POST /api/intercom/interrupt returns HTTP 500 on partial Safe-Path failure (envelope written, flag write fails)', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-int-partial-');

  // Make mesh/interrupts a regular file so writeMessage succeeds but safeMkdir/atomicWriteFile for .flag fails
  const interruptsPath = path.join(meshDir, 'interrupts');
  fs.rmSync(interruptsPath, { recursive: true, force: true });
  fs.writeFileSync(interruptsPath, 'not-a-directory', 'utf8');

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const sse = await connectSse(daemon.port, daemon.authToken, 'partial_agent');
  t.after(() => sse.close());
  await new Promise((r) => setTimeout(r, 80));

  const res = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/interrupt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.authToken}`
    },
    body: JSON.stringify({
      agent: 'partial_agent',
      reason: 'Partial persistence failure test'
    })
  });

  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.status, 'FAILED');
  assert.equal(body.fastPathSseNotified, false);
  assert.ok(body.details.details.tiersExecuted.includes('safe_path_envelope'));
  assert.ok(!body.details.details.tiersExecuted.includes('safe_path_flag_file'));
  assert.ok(body.details.details.meshError);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(sse.events.some((e) => e.event === 'interrupt'), false);
});

test('POST /api/intercom/interrupt returns HTTP 500 on disk write failure when inbox path is blocked by a file', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-int-diskerr-');

  const inboxPath = path.join(meshDir, 'inbox');
  fs.rmSync(inboxPath, { recursive: true, force: true });
  fs.writeFileSync(inboxPath, 'not-a-directory', 'utf8');

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const res = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/interrupt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.authToken}`
    },
    body: JSON.stringify({
      agent: 'blocked_agent',
      reason: 'Disk failure test'
    })
  });

  assert.equal(res.status, 500);
  const body = await res.json();
  assert.equal(body.status, 'FAILED');
  assert.equal(body.details.interrupted, false);
  assert.ok(body.details.details.meshError);
});

test('Interrupter.interruptAgent with mode=auto returns interrupted: false, method: none, httpError and meshError when both fail', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-int-client-fail-');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-outside-client-'));
  t.after(() => { try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {} });

  fs.rmSync(path.join(meshDir, 'inbox'), { recursive: true, force: true });
  fs.rmSync(path.join(meshDir, 'interrupts'), { recursive: true, force: true });
  fs.symlinkSync(outsideDir, path.join(meshDir, 'inbox'));
  fs.symlinkSync(outsideDir, path.join(meshDir, 'interrupts'));

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const client = new Interrupter({ port: daemon.port, meshDir });
  const result = await client.interruptAgent('target_fail', 'Abort immediately', { mode: 'auto' });

  assert.equal(result.interrupted, false);
  assert.equal(result.method, 'none');
  assert.deepEqual(result.details.tiersExecuted, []);
  assert.ok(result.details.httpError, 'Expected details.httpError to be populated');
  assert.equal(result.details.httpStatusCode, 400);
  assert.ok(result.details.meshError, 'Expected details.meshError to be populated');
});

test('Interrupter.sendHttpInterrupt rejects malformed, oversized, and unverified HTTP 200 responses and falls back locally', async (t) => {
  const cases = [
    {
      name: 'malformed JSON body on HTTP 200',
      handler: (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{not valid json');
      }
    },
    {
      name: 'oversized body (>64KB) on HTTP 200',
      handler: (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"pad":"' + 'x'.repeat(70 * 1024) + '"}');
      }
    },
    {
      name: 'unverified HTTP 200 missing Safe-Path tiers',
      handler: (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'INTERRUPTED',
          details: { interrupted: true, details: { tiersExecuted: ['mesh'] } }
        }));
      }
    },
    {
      name: 'HTTP 500 error JSON',
      handler: (req, res) => {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Disk full', status: 'FAILED' }));
      }
    }
  ];

  for (const tc of cases) {
    await t.test(tc.name, async (st) => {
      const { meshDir } = withIsolatedMeshEnv(st, 'intercom-int-badresp-');
      const stub = http.createServer(tc.handler);
      const port = await listenEphemeral(stub);
      st.after(() => closeServer(stub));

      const client = new Interrupter({ port, meshDir });
      const result = await client.interruptAgent('fallback_agent', `Case: ${tc.name}`, { mode: 'auto' });

      assert.equal(result.interrupted, true);
      assert.ok(result.details.httpError, `Expected httpError for ${tc.name}`);
      assert.ok(!result.details.tiersExecuted.includes('out_of_band_http_daemon'));
      assert.ok(result.details.tiersExecuted.includes('safe_path_envelope'));
      assert.ok(result.details.tiersExecuted.includes('safe_path_flag_file'));

      const inbox = await readInbox('fallback_agent');
      assert.equal(inbox.length, 1);
      assert.equal(hasInterruptFlag('fallback_agent'), true);
      await consumeInterruptFlag('fallback_agent');
      await clearInbox('fallback_agent');
    });
  }
});

test('Healthy daemon interrupt writes envelope & flag once, delivers SSE, and client records verified tiers', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-int-healthy-');
  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const sse = await connectSse(daemon.port, daemon.authToken, 'healthy_agent');
  t.after(() => sse.close());
  await new Promise((r) => setTimeout(r, 80));

  const client = new Interrupter({ port: daemon.port, meshDir });
  const result = await client.interruptAgent('healthy_agent', 'Pivot to task B', { mode: 'auto' });

  assert.equal(result.interrupted, true);
  assert.ok(result.details.tiersExecuted.includes('out_of_band_http_daemon'));
  assert.ok(result.details.tiersExecuted.includes('mesh'));
  assert.ok(result.details.tiersExecuted.includes('safe_path_envelope'));
  assert.ok(result.details.tiersExecuted.includes('safe_path_flag_file'));
  assert.equal(result.details.httpError, undefined);

  // Envelope and flag written exactly once
  const inbox = await readInbox('healthy_agent');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].type, 'interrupt');
  assert.equal(inbox[0].payload.reason, 'Pivot to task B');
  assert.equal(hasInterruptFlag('healthy_agent'), true);

  // SSE interrupt received
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && !sse.events.some((e) => e.event === 'interrupt')) {
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(sse.events.some((e) => e.event === 'interrupt' && e.data?.reason === 'Pivot to task B'), true);

  await consumeInterruptFlag('healthy_agent');
  await clearInbox('healthy_agent');
});

test('CLI interrupt command sets process.exitCode = 1 when result.interrupted is false', async (t) => {
  const cap = captureConsole(t);
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-cli-int-fail-');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'intercom-outside-cli-'));
  t.after(() => { try { fs.rmSync(outsideDir, { recursive: true, force: true }); } catch {} });

  fs.rmSync(path.join(meshDir, 'inbox'), { recursive: true, force: true });
  fs.rmSync(path.join(meshDir, 'interrupts'), { recursive: true, force: true });
  fs.symlinkSync(outsideDir, path.join(meshDir, 'inbox'));
  fs.symlinkSync(outsideDir, path.join(meshDir, 'interrupts'));

  cap.reset();
  await run(['interrupt', 'cli_fail_agent', '--reason', 'Stop now', '--mode', 'mesh']);
  assert.equal(process.exitCode, 1);
  assert.match(cap.out(), /Interrupted:\s*false/);
  assert.match(cap.err(), /\[INTERRUPT ERROR\]/);
});

function withEnvRestore(t, keys) {
  const prev = {};
  for (const key of keys) {
    prev[key] = process.env[key];
  }
  t.after(() => {
    for (const key of keys) {
      if (prev[key] !== undefined) process.env[key] = prev[key];
      else delete process.env[key];
    }
  });
}

test('Interrupter.interruptAgent uses INTERCOM_AGENT_TOKEN under strictAgentAuth and delivers interrupt via HTTP 200', async (t) => {
  const { meshDir } = withIsolatedMeshEnv(t, 'intercom-int-scoped-ok-');
  withEnvRestore(t, ['INTERCOM_AGENT_TOKEN', 'INTERCOM_API_TOKEN']);
  delete process.env.INTERCOM_API_TOKEN;

  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0, strictAgentAuth: true });
  await daemon.start();
  t.after(() => daemon.stop());

  const agentToken = issueScopedToken(daemon.authToken, {
    scope: 'agent',
    agent: 'scoped_target'
  }).token;
  process.env.INTERCOM_AGENT_TOKEN = agentToken;

  const client = new Interrupter({ port: daemon.port, meshDir });
  const result = await client.interruptAgent('scoped_target', 'Scoped interrupt under strict auth', {
    mode: 'auto'
  });

  assert.equal(result.interrupted, true);
  assert.ok(result.details.tiersExecuted.includes('out_of_band_http_daemon'));
  assert.ok(result.details.tiersExecuted.includes('mesh'));
  assert.ok(result.details.tiersExecuted.includes('safe_path_envelope'));
  assert.ok(result.details.tiersExecuted.includes('safe_path_flag_file'));
  assert.equal(result.details.httpError, undefined);

  const inbox = await readInbox('scoped_target');
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].type, 'interrupt');
  assert.equal(inbox[0].sender, 'scoped_target');
  assert.equal(inbox[0].payload.reason, 'Scoped interrupt under strict auth');
  assert.equal(hasInterruptFlag('scoped_target'), true);

  await consumeInterruptFlag('scoped_target');
  await clearInbox('scoped_target');
});

test('Interrupter.interruptAgent fails closed on HTTP 401 and 403 across auto, jsonrpc, and fallbackToMesh with zero disk writes', async (t) => {
  const statusCases = [
    { statusCode: 401, error: 'Unauthorized: invalid bearer token' },
    { statusCode: 403, error: 'Forbidden: strict agent auth requires a scoped agent token' }
  ];
  const optionCases = [
    { name: 'mode=auto', options: { mode: 'auto' } },
    { name: 'mode=jsonrpc without live stream', options: { mode: 'jsonrpc' } },
    { name: 'mode=auto with fallbackToMesh=true', options: { mode: 'auto', fallbackToMesh: true } }
  ];

  for (const sc of statusCases) {
    for (const oc of optionCases) {
      await t.test(`HTTP ${sc.statusCode} with ${oc.name}`, async (st) => {
        const { meshDir } = withIsolatedMeshEnv(st, `intercom-int-fc-${sc.statusCode}-`);
        const stub = http.createServer((req, res) => {
          res.writeHead(sc.statusCode, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: sc.error }));
        });
        const port = await listenEphemeral(stub);
        st.after(() => closeServer(stub));

        const client = new Interrupter({ port, meshDir });
        const result = await client.interruptAgent('denied_agent', 'Should fail closed', oc.options);

        assert.equal(result.interrupted, false);
        assert.equal(result.method, 'none');
        assert.deepEqual(result.details.tiersExecuted, []);
        assert.ok(!result.details.tiersAttempted.includes('mesh'), 'Tier 3 mesh should not be attempted on HTTP 401/403');
        assert.equal(result.details.httpStatusCode, sc.statusCode);
        assert.equal(result.details.httpError, sc.error);
        assert.match(result.details.httpDaemonNotice, /refusing Safe-Path file-mesh fallback/i);

        const inbox = await readInbox('denied_agent');
        assert.equal(inbox.length, 0, 'No interrupt envelope should be written on auth denial');
        assert.equal(hasInterruptFlag('denied_agent'), false, 'No .flag file should be written on auth denial');
      });
    }
  }
});

test('Interrupter.interruptAgent fails closed against live IntercomDaemon on strictAgentAuth 403, observer 403, and invalid token 401', async (t) => {
  await t.test('strictAgentAuth master token rejected with 403 and no disk writes', async (st) => {
    const { meshDir } = withIsolatedMeshEnv(st, 'intercom-int-strict-403-');
    withEnvRestore(st, ['INTERCOM_AGENT_TOKEN', 'INTERCOM_API_TOKEN']);
    delete process.env.INTERCOM_AGENT_TOKEN;
    delete process.env.INTERCOM_API_TOKEN;

    const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0, strictAgentAuth: true });
    await daemon.start();
    st.after(() => daemon.stop());

    const client = new Interrupter({ port: daemon.port, meshDir });
    const result = await client.interruptAgent('strict_denied', 'Master token denied', { mode: 'auto' });

    assert.equal(result.interrupted, false);
    assert.equal(result.method, 'none');
    assert.equal(result.details.httpStatusCode, 403);
    assert.match(result.details.httpError, /strict agent auth/i);
    assert.match(result.details.httpDaemonNotice, /refusing Safe-Path file-mesh fallback/i);
    assert.equal((await readInbox('strict_denied')).length, 0);
    assert.equal(hasInterruptFlag('strict_denied'), false);
  });

  await t.test('observer scoped token rejected with 403 and no disk writes', async (st) => {
    const { meshDir } = withIsolatedMeshEnv(st, 'intercom-int-observer-403-');
    withEnvRestore(st, ['INTERCOM_AGENT_TOKEN', 'INTERCOM_API_TOKEN']);
    delete process.env.INTERCOM_API_TOKEN;

    const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
    await daemon.start();
    st.after(() => daemon.stop());

    process.env.INTERCOM_AGENT_TOKEN = issueScopedToken(daemon.authToken, { scope: 'observer' }).token;

    const client = new Interrupter({ port: daemon.port, meshDir });
    const result = await client.interruptAgent('observer_denied', 'Observer denied', { mode: 'auto' });

    assert.equal(result.interrupted, false);
    assert.equal(result.method, 'none');
    assert.equal(result.details.httpStatusCode, 403);
    assert.match(result.details.httpError, /observer/i);
    assert.equal((await readInbox('observer_denied')).length, 0);
    assert.equal(hasInterruptFlag('observer_denied'), false);
  });

  await t.test('invalid INTERCOM_AGENT_TOKEN rejected with 401 and no disk writes', async (st) => {
    const { meshDir } = withIsolatedMeshEnv(st, 'intercom-int-invalid-401-');
    withEnvRestore(st, ['INTERCOM_AGENT_TOKEN', 'INTERCOM_API_TOKEN']);
    delete process.env.INTERCOM_API_TOKEN;

    const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
    await daemon.start();
    st.after(() => daemon.stop());

    process.env.INTERCOM_AGENT_TOKEN = 'ic1.invalid.token';

    const client = new Interrupter({ port: daemon.port, meshDir });
    const result = await client.interruptAgent('invalid_token_denied', 'Invalid token denied', { mode: 'auto' });

    assert.equal(result.interrupted, false);
    assert.equal(result.method, 'none');
    assert.equal(result.details.httpStatusCode, 401);
    assert.ok(result.details.httpError);
    assert.equal((await readInbox('invalid_token_denied')).length, 0);
    assert.equal(hasInterruptFlag('invalid_token_denied'), false);
  });
});

test('Interrupter.interruptAgent preserves Safe-Path fallback when daemon is unreachable or returns HTTP 500', async (t) => {
  await t.test('offline / unreachable daemon falls back to Safe-Path disk writes', async (st) => {
    const { meshDir } = withIsolatedMeshEnv(st, 'intercom-int-offline-fb-');
    const unreachablePort = await getFreePort();
    const client = new Interrupter({ port: unreachablePort, meshDir });

    const result = await client.interruptAgent('offline_target', 'Offline fallback preserved', { mode: 'auto' });

    assert.equal(result.interrupted, true);
    assert.ok(!result.details.tiersExecuted.includes('out_of_band_http_daemon'));
    assert.ok(result.details.tiersExecuted.includes('safe_path_envelope'));
    assert.ok(result.details.tiersExecuted.includes('safe_path_flag_file'));
    assert.equal((await readInbox('offline_target')).length, 1);
    assert.equal(hasInterruptFlag('offline_target'), true);
    await consumeInterruptFlag('offline_target');
    await clearInbox('offline_target');
  });

  await t.test('HTTP 500 falls back to Safe-Path disk writes', async (st) => {
    const { meshDir } = withIsolatedMeshEnv(st, 'intercom-int-500-fb-');
    const stub = http.createServer((req, res) => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal daemon error' }));
    });
    const port = await listenEphemeral(stub);
    st.after(() => closeServer(stub));

    const client = new Interrupter({ port, meshDir });
    const result = await client.interruptAgent('http500_target', 'HTTP 500 fallback preserved', { mode: 'auto' });

    assert.equal(result.interrupted, true);
    assert.equal(result.details.httpStatusCode, 500);
    assert.ok(result.details.tiersExecuted.includes('safe_path_envelope'));
    assert.ok(result.details.tiersExecuted.includes('safe_path_flag_file'));
    assert.equal((await readInbox('http500_target')).length, 1);
    assert.equal(hasInterruptFlag('http500_target'), true);
    await consumeInterruptFlag('http500_target');
    await clearInbox('http500_target');
  });
});

test('IntercomDaemon forwards authenticated principal to daemon.handleInterrupt', async (t) => {
  withIsolatedMeshEnv(t, 'intercom-int-principal-fwd-');
  const daemon = new IntercomDaemon({ port: 0, compactIntervalMs: 0 });
  await daemon.start();
  t.after(() => daemon.stop());

  const capturedCalls = [];
  const origHandleInterrupt = daemon.handleInterrupt.bind(daemon);
  daemon.handleInterrupt = async (body, principal) => {
    capturedCalls.push({ body, principal });
    return origHandleInterrupt(body, principal);
  };

  // 1. Scoped agent token forwards agent principal
  const agentToken = issueScopedToken(daemon.authToken, { scope: 'agent', agent: 'fwd_agent' }).token;
  const agentRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/interrupt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${agentToken}`
    },
    body: JSON.stringify({ agent: 'fwd_agent', reason: 'Agent principal check' })
  });
  assert.equal(agentRes.status, 200);
  assert.equal(capturedCalls.length, 1);
  assert.ok(capturedCalls[0].principal, 'Expected principal to be forwarded to daemon.handleInterrupt');
  assert.equal(capturedCalls[0].principal.role, 'agent');
  assert.equal(capturedCalls[0].principal.agent, 'fwd_agent');
  assert.equal(capturedCalls[0].principal.isMaster, false);

  // 2. Master token forwards admin principal
  const masterRes = await fetch(`http://127.0.0.1:${daemon.port}/api/intercom/interrupt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${daemon.authToken}`
    },
    body: JSON.stringify({ agent: 'fwd_agent', reason: 'Master principal check' })
  });
  assert.equal(masterRes.status, 200);
  assert.equal(capturedCalls.length, 2);
  assert.ok(capturedCalls[1].principal, 'Expected master principal to be forwarded to daemon.handleInterrupt');
  assert.equal(capturedCalls[1].principal.role, 'admin');
  assert.equal(capturedCalls[1].principal.isMaster, true);

  await consumeInterruptFlag('fwd_agent');
  await clearInbox('fwd_agent');
});
