const test = require("node:test");
const assert = require("node:assert");
const { createServer } = require("../src/core/server");
const { withIsolatedMeshEnv, listenEphemeral, closeServer } = require("./helpers/isolated-env");

test("CORS headers reject Origin: null and unconfigured origins by default", async (t) => {
  withIsolatedMeshEnv(t, "intercom-cors-");
  const origEnv = process.env.ALLOWED_ORIGINS;
  const origIntercom = process.env.INTERCOM_ALLOWED_ORIGINS;
  delete process.env.ALLOWED_ORIGINS;
  delete process.env.INTERCOM_ALLOWED_ORIGINS;
  t.after(() => {
    if (origEnv !== undefined) process.env.ALLOWED_ORIGINS = origEnv;
    else delete process.env.ALLOWED_ORIGINS;
    if (origIntercom !== undefined) process.env.INTERCOM_ALLOWED_ORIGINS = origIntercom;
    else delete process.env.INTERCOM_ALLOWED_ORIGINS;
  });

  const server = createServer();
  const testPort = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const auth = { Authorization: `Bearer ${server.authToken}` };

  // 1. Unconfigured local origin is rejected
  const localRes = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...auth, Origin: "http://localhost:3000" }
  });
  assert.strictEqual(localRes.status, 403);
  assert.strictEqual(localRes.headers.get("access-control-allow-origin"), null);

  // 2. Request with file:// origin ("null") is rejected
  const nullRes = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...auth, Origin: "null" }
  });
  assert.strictEqual(nullRes.status, 403);
  assert.strictEqual(nullRes.headers.get("access-control-allow-origin"), null);

  // 3. Request with untrusted origin (http://evil.com) is rejected
  const untrustedRes = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...auth, Origin: "http://evil.com" }
  });
  assert.strictEqual(untrustedRes.status, 403);
  assert.strictEqual(untrustedRes.headers.get("access-control-allow-origin"), null);
});

test("CORS headers configurable via ALLOWED_ORIGINS env var", async (t) => {
  withIsolatedMeshEnv(t, "intercom-cors-env-");
  const origEnv = process.env.ALLOWED_ORIGINS;
  process.env.ALLOWED_ORIGINS = "https://app.example.com, https://trusted.org";
  t.after(() => {
    if (origEnv !== undefined) process.env.ALLOWED_ORIGINS = origEnv;
    else delete process.env.ALLOWED_ORIGINS;
  });

  const server = createServer();
  const testPort = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const auth = { Authorization: `Bearer ${server.authToken}` };

  // Allowed origin 1
  const res1 = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...auth, Origin: "https://app.example.com" }
  });
  assert.strictEqual(res1.status, 200);
  assert.strictEqual(res1.headers.get("access-control-allow-origin"), "https://app.example.com");

  // Allowed origin 2
  const res2 = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...auth, Origin: "https://trusted.org" }
  });
  assert.strictEqual(res2.status, 200);
  assert.strictEqual(res2.headers.get("access-control-allow-origin"), "https://trusted.org");

  // Disallowed origin when ALLOWED_ORIGINS is set
  const res3 = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...auth, Origin: "http://localhost:3000" }
  });
  assert.strictEqual(res3.status, 403);
  assert.strictEqual(res3.headers.get("access-control-allow-origin"), null);
});

test("CORS headers ignore wildcard ALLOWED_ORIGINS=* and require exact configured origins", async (t) => {
  withIsolatedMeshEnv(t, "intercom-cors-star-");
  const origEnv = process.env.ALLOWED_ORIGINS;
  process.env.ALLOWED_ORIGINS = "*";
  t.after(() => {
    if (origEnv !== undefined) process.env.ALLOWED_ORIGINS = origEnv;
    else delete process.env.ALLOWED_ORIGINS;
  });

  const server = createServer();
  const testPort = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const res = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { Authorization: `Bearer ${server.authToken}`, Origin: "https://anywhere.com" }
  });
  assert.strictEqual(res.status, 403);
  assert.strictEqual(res.headers.get("access-control-allow-origin"), null);
});
