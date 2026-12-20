const test = require("node:test");
const assert = require("node:assert");
const { createServer } = require("../src/core/server");
const { withIsolatedMeshEnv, listenEphemeral, closeServer } = require("./helpers/isolated-env");

test("CORS headers default behavior for local and external origins", async (t) => {
  withIsolatedMeshEnv(t, "intercom-cors-");
  const server = createServer();
  const testPort = await listenEphemeral(server);
  t.after(() => closeServer(server));

  const authHeader = { Authorization: `Bearer ${server.authToken}` };

  // 1. Request with local origin (http://localhost:3000)
  const localRes = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...authHeader, Origin: "http://localhost:3000" }
  });
  assert.strictEqual(localRes.status, 200);
  assert.strictEqual(localRes.headers.get("access-control-allow-origin"), "http://localhost:3000");

  // 2. Request with 127.0.0.1 origin
  const ipRes = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...authHeader, Origin: "http://127.0.0.1:8080" }
  });
  assert.strictEqual(ipRes.status, 200);
  assert.strictEqual(ipRes.headers.get("access-control-allow-origin"), "http://127.0.0.1:8080");

  // 3. Request with sandboxed/file:// origin ("null") - MUST NOT reflect Access-Control-Allow-Origin
  const nullRes = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...authHeader, Origin: "null" }
  });
  assert.strictEqual(nullRes.status, 200);
  assert.strictEqual(nullRes.headers.get("access-control-allow-origin"), null);

  // 4. Request with untrusted origin (http://evil.com) - should not set Access-Control-Allow-Origin
  const untrustedRes = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...authHeader, Origin: "http://evil.com" }
  });
  assert.strictEqual(untrustedRes.status, 200);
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
  const authHeader = { Authorization: `Bearer ${server.authToken}` };

  // Allowed origin 1
  const res1 = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...authHeader, Origin: "https://app.example.com" }
  });
  assert.strictEqual(res1.status, 200);
  assert.strictEqual(res1.headers.get("access-control-allow-origin"), "https://app.example.com");

  // Allowed origin 2
  const res2 = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...authHeader, Origin: "https://trusted.org" }
  });
  assert.strictEqual(res2.status, 200);
  assert.strictEqual(res2.headers.get("access-control-allow-origin"), "https://trusted.org");

  // Disallowed origin when ALLOWED_ORIGINS is set
  const res3 = await fetch(`http://127.0.0.1:${testPort}/.well-known/agent.json`, {
    headers: { ...authHeader, Origin: "http://localhost:3000" }
  });
  assert.strictEqual(res3.status, 200);
  assert.strictEqual(res3.headers.get("access-control-allow-origin"), null);
});

test("CORS headers reject wildcard ALLOWED_ORIGINS=* with 403", async (t) => {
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
