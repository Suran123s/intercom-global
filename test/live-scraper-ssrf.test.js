const test = require('node:test');
const assert = require('node:assert/strict');
const dns = require('dns');
const http = require('http');
const net = require('net');

const {
  DEFAULT_MAX_REDIRECTS,
  isBlockedIpAddress,
  resolveSafePublicUrl,
  assertSafePublicUrl,
  fetchWithTimeout
} = require('../src/live-scraper');

test('isBlockedIpAddress classifies loopback, private, link-local, metadata, ULA, and IPv4-mapped IPv6 accurately', () => {
  const blocked = [
    '0.0.0.0',
    '127.0.0.1',
    '127.255.255.254',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    '::ffff:10.0.0.1',
    '::ffff:192.168.1.5',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'fe80::1%eth0',
    'ff02::1',
    '2002:7f00:0001::1',
    '64:ff9b::127.0.0.1',
    '64:ff9b:1::127.0.0.1',
    '64:ff9b:1::169.254.169.254',
    '64:ff9b:1::8.8.8.8',
    '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
    '2001::1',
    '100::1',
    '2001:10::1',
    '2001:1f::1',
    '2001:20::1',
    '2001:2f::1',
    '192.88.99.1',
    '::ffff:192.88.99.1',
    '64:ff9b::192.88.99.1'
  ];

  for (const ip of blocked) {
    assert.equal(isBlockedIpAddress(ip), true, `Expected ${ip} to be blocked`);
  }

  const allowed = [
    '1.1.1.1',
    '8.8.8.8',
    '93.184.216.34',
    '172.15.255.255',
    '172.32.0.1',
    '192.88.98.1',
    '192.88.100.1',
    '192.169.0.1',
    '2001:4860:4860::8888',
    '2606:2800:220:1:248:1893:25c8:1946',
    '::ffff:93.184.216.34'
  ];

  for (const ip of allowed) {
    assert.equal(isBlockedIpAddress(ip), false, `Expected ${ip} to be allowed`);
  }
});

test('resolveSafePublicUrl and fetchWithTimeout reject RFC 8215 NAT64, Teredo, discard-only, ORCHID, and 6to4 relay anycast URLs', async () => {
  const specialBlockedUrls = [
    'http://[64:ff9b:1::127.0.0.1]/',
    'http://[64:ff9b:1::169.254.169.254]/latest/meta-data/',
    'http://[64:ff9b:1::8.8.8.8]/',
    'http://[2001:0000:4136:e378:8000:63bf:3fff:fdd2]/',
    'http://[100::1]/',
    'http://[2001:10::1]/',
    'http://[2001:20::1]/',
    'http://192.88.99.1/'
  ];

  let fetchCalls = 0;
  const spyFetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/plain' },
      text: async () => 'should-never-be-fetched'
    };
  };

  for (const url of specialBlockedUrls) {
    await assert.rejects(
      () => resolveSafePublicUrl(url),
      /SSRF blocked/i,
      `Expected resolveSafePublicUrl to reject ${url}`
    );
    const res = await fetchWithTimeout(url, { fetchImpl: spyFetch });
    assert.equal(res.ok, false, `Expected fetchWithTimeout to reject ${url}`);
    assert.equal(res.status, 0);
    assert.match(res.error, /SSRF blocked/i, `Unexpected error for ${url}: ${res.error}`);
  }

  assert.equal(fetchCalls, 0, 'fetchImpl must never be invoked for special-purpose blocked IP URLs');
});

test('fetchWithTimeout rejects loopback, cloud metadata, IPv4-mapped IPv6, RFC1918, ULA, link-local, and non-HTTP(S) URLs without calling fetch', async () => {
  const blockedUrls = [
    'http://127.0.0.1',
    'http://127.0.0.1:4150/metrics',
    'http://127.1/admin',
    'http://0.0.0.0/',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:127.0.0.1]',
    'http://[::ffff:127.0.0.1]:4150/status',
    'http://[::ffff:169.254.169.254]/latest/meta-data/',
    'http://[::1]/',
    'http://10.0.0.1/internal',
    'http://172.16.0.1/internal',
    'http://192.168.1.1/router',
    'http://[fc00::1]/',
    'http://[fd00::1]/',
    'http://[fe80::1]/',
    'http://localhost:4150/',
    'http://sub.localhost/secret',
    'http://metadata.google.internal/computeMetadata/v1/',
    'file:///etc/passwd',
    'ftp://example.com/data.json',
    'gopher://127.0.0.1:6379/'
  ];

  let fetchCalls = 0;
  const spyFetch = async () => {
    fetchCalls += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'text/plain' },
      text: async () => 'should-never-be-fetched'
    };
  };

  for (const url of blockedUrls) {
    const res = await fetchWithTimeout(url, { fetchImpl: spyFetch });
    assert.equal(res.ok, false, `Expected ${url} to be rejected`);
    assert.equal(res.status, 0);
    assert.match(res.error, /SSRF blocked|Unsupported protocol|Invalid URL/i, `Unexpected error for ${url}: ${res.error}`);
  }

  assert.equal(fetchCalls, 0, 'fetchImpl must never be invoked for blocked URLs');
});

test('fetchWithTimeout with default fetch and DNS lookup rejects 127.0.0.1, 169.254.169.254, and [::ffff:127.0.0.1]', async () => {
  for (const url of [
    'http://127.0.0.1',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:127.0.0.1]'
  ]) {
    const res = await fetchWithTimeout(url, { timeoutMs: 500 });
    assert.equal(res.ok, false, `Expected ${url} to be rejected with default fetch`);
    assert.equal(res.status, 0);
    assert.match(res.error, /SSRF blocked/i);
  }
});

test('assertSafePublicUrl and fetchWithTimeout reject hostnames resolving via DNS to private/loopback/metadata IPs', async () => {
  const cases = [
    { name: 'loopback A record', records: [{ address: '127.0.0.1', family: 4 }] },
    { name: 'AWS metadata A record', records: [{ address: '169.254.169.254', family: 4 }] },
    { name: 'IPv4-mapped IPv6 AAAA record', records: [{ address: '::ffff:127.0.0.1', family: 6 }] },
    { name: 'RFC1918 A record', records: [{ address: '10.1.2.3', family: 4 }] },
    { name: 'ULA AAAA record', records: [{ address: 'fd12::1', family: 6 }] },
    { name: 'link-local AAAA record', records: [{ address: 'fe80::1', family: 6 }] },
    {
      name: 'mixed public and loopback records',
      records: [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 }
      ]
    },
    { name: 'empty DNS response', records: [] }
  ];

  for (const tc of cases) {
    const dnsLookup = async () => tc.records;
    await assert.rejects(
      () => assertSafePublicUrl('https://rebind.example.com/api', { dnsLookup }),
      /SSRF blocked/i,
      `assertSafePublicUrl should reject ${tc.name}`
    );

    let called = false;
    const res = await fetchWithTimeout('https://rebind.example.com/api', {
      dnsLookup,
      fetchImpl: async () => {
        called = true;
        return { ok: true, status: 200, headers: { get: () => 'text/plain' }, text: async () => 'ok' };
      }
    });
    assert.equal(res.ok, false, `fetchWithTimeout should reject ${tc.name}`);
    assert.equal(called, false, `fetchImpl must not be called for ${tc.name}`);
  }

  // DNS failure must fail closed when dnsLookup rejects
  const failingDns = async () => {
    const err = new Error('getaddrinfo ENOTFOUND nope.invalid');
    err.code = 'ENOTFOUND';
    throw err;
  };
  await assert.rejects(
    () => assertSafePublicUrl('https://nope.invalid/api', { dnsLookup: failingDns }),
    /SSRF blocked: DNS lookup failed/i
  );
  const failRes = await fetchWithTimeout('https://nope.invalid/api', {
    dnsLookup: failingDns,
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => 'text/plain' }, text: async () => 'ok' })
  });
  assert.equal(failRes.ok, false);
  assert.match(failRes.error, /DNS lookup failed/i);
});

test('fetchWithTimeout uses redirect: manual and rejects 302 redirects to loopback, metadata, IPv4-mapped IPv6, bad schemes, and private DNS targets', async () => {
  const publicDns = async (host) => {
    if (host === 'evil-internal.example') {
      return [{ address: '127.0.0.1', family: 4 }];
    }
    return [{ address: '93.184.216.34', family: 4 }];
  };

  const redirectTargets = [
    'http://127.0.0.1/secret',
    'http://127.0.0.1:4150/api/intercom/events',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:127.0.0.1]/admin',
    'http://[::1]/',
    'http://10.0.0.5/internal',
    'file:///etc/passwd',
    'http://evil-internal.example/rebound'
  ];

  for (const target of redirectTargets) {
    const seenUrls = [];
    const seenRedirectModes = [];
    const mockFetch = async (url, init = {}) => {
      seenUrls.push(url);
      seenRedirectModes.push(init.redirect);
      return {
        ok: false,
        status: 302,
        headers: {
          get: (k) => (k.toLowerCase() === 'location' ? target : '')
        },
        text: async () => ''
      };
    };

    const res = await fetchWithTimeout('https://public.example.com/start', {
      dnsLookup: publicDns,
      fetchImpl: mockFetch
    });

    assert.equal(res.ok, false, `Expected 302 redirect to ${target} to be rejected`);
    assert.match(res.error, /SSRF blocked|Unsupported protocol/i, `Unexpected error for redirect to ${target}: ${res.error}`);
    assert.deepEqual(seenUrls, ['https://public.example.com/start'], `Second hop to ${target} must never be fetched`);
    assert.deepEqual(seenRedirectModes, ['manual'], 'fetchImpl must be called with redirect: manual');
  }
});

test('fetchWithTimeout follows valid public redirects (including relative Location) and enforces max redirect hop limit', async () => {
  const publicDns = async () => [{ address: '93.184.216.34', family: 4 }];

  // Valid 2-hop public redirect (absolute + relative)
  const hopUrls = [];
  const validRedirectFetch = async (url, init = {}) => {
    assert.equal(init.redirect, 'manual');
    hopUrls.push(url);
    if (url === 'https://public.example.com/old') {
      return {
        ok: false,
        status: 301,
        headers: { get: (k) => (k.toLowerCase() === 'location' ? 'https://cdn.example.com/v1' : '') },
        text: async () => ''
      };
    }
    if (url === 'https://cdn.example.com/v1') {
      return {
        ok: false,
        status: 302,
        headers: { get: (k) => (k.toLowerCase() === 'location' ? '/v2/models.json' : '') },
        text: async () => ''
      };
    }
    return {
      ok: true,
      status: 200,
      headers: { get: (k) => (k.toLowerCase() === 'content-type' ? 'application/json' : null) },
      text: async () => JSON.stringify({ ok: true, hopCount: hopUrls.length })
    };
  };

  const okRes = await fetchWithTimeout('https://public.example.com/old', {
    dnsLookup: publicDns,
    fetchImpl: validRedirectFetch
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 200);
  assert.deepEqual(okRes.json, { ok: true, hopCount: 3 });
  assert.deepEqual(hopUrls, [
    'https://public.example.com/old',
    'https://cdn.example.com/v1',
    'https://cdn.example.com/v2/models.json'
  ]);

  // Infinite redirect loop must stop at DEFAULT_MAX_REDIRECTS (5)
  let loopCalls = 0;
  const loopFetch = async (url) => {
    loopCalls += 1;
    return {
      ok: false,
      status: 302,
      headers: { get: (k) => (k.toLowerCase() === 'location' ? `https://public.example.com/hop/${loopCalls}` : null) },
      text: async () => ''
    };
  };

  const loopRes = await fetchWithTimeout('https://public.example.com/hop/0', {
    dnsLookup: publicDns,
    fetchImpl: loopFetch
  });
  assert.equal(loopRes.ok, false);
  assert.match(loopRes.error, /Too many redirects/i);
  assert.equal(loopCalls, DEFAULT_MAX_REDIRECTS + 1);
});

test('resolveSafePublicUrl returns normalized { url, addresses } records for DNS hostnames and IP literals while assertSafePublicUrl returns URL', async () => {
  const dnsLookup = async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    '1.1.1.1',
    { address: '93.184.216.34', family: 4 }
  ];

  const resolved = await resolveSafePublicUrl('https://public.example.com/models', { dnsLookup });
  assert.ok(resolved.url instanceof URL);
  assert.equal(resolved.url.href, 'https://public.example.com/models');
  assert.deepEqual(resolved.addresses, [
    { address: '93.184.216.34', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    { address: '1.1.1.1', family: 4 }
  ]);

  const v4Literal = await resolveSafePublicUrl('http://93.184.216.34:8080/api');
  assert.equal(v4Literal.url.href, 'http://93.184.216.34:8080/api');
  assert.deepEqual(v4Literal.addresses, [{ address: '93.184.216.34', family: 4 }]);

  const v6Literal = await resolveSafePublicUrl('http://[2606:2800:220:1:248:1893:25c8:1946]/api');
  assert.equal(v6Literal.url.href, 'http://[2606:2800:220:1:248:1893:25c8:1946]/api');
  assert.deepEqual(v6Literal.addresses, [{ address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 }]);

  const legacyUrl = await assertSafePublicUrl('https://public.example.com/models', { dnsLookup });
  assert.ok(legacyUrl instanceof URL);
  assert.equal(legacyUrl.href, 'https://public.example.com/models');
});

/**
 * Helper that intercepts `net.Socket.prototype.connect` to observe the real `lookup`
 * callback passed by `http.request` (verifying both `{ all: true }` and single-record
 * invocations) and routes the underlying TCP socket to a local test HTTP server.
 */
function installPinnedConnectInterceptor(t, targetPort) {
  const observedLookups = [];
  const origConnect = net.Socket.prototype.connect;
  const origDnsLookup = dns.lookup;
  let systemDnsLookupCalls = 0;

  dns.lookup = function (...args) {
    systemDnsLookupCalls += 1;
    return origDnsLookup.apply(this, args);
  };

  net.Socket.prototype.connect = function (...args) {
    const isNormalizedArray = Array.isArray(args[0]) && args[0][0] && typeof args[0][0] === 'object';
    const opts = isNormalizedArray
      ? args[0][0]
      : (args[0] && typeof args[0] === 'object' ? args[0] : null);

    if (opts && typeof opts.lookup === 'function') {
      const realLookup = opts.lookup;
      const interceptedOpts = {
        ...opts,
        port: targetPort,
        lookup(hostname, lookupOpts, cb) {
          realLookup(hostname, lookupOpts, (err, resultOrAddr, family) => {
            if (err) {
              cb(err);
              return;
            }
            const returnedAddresses = Array.isArray(resultOrAddr)
              ? resultOrAddr.map(r => ({ address: r.address, family: r.family }))
              : [{ address: resultOrAddr, family }];

            // Also verify single-record invocation compatibility on the same pinned lookup
            realLookup(hostname, { all: false }, (singleErr, singleAddr, singleFamily) => {
              observedLookups.push({
                hostname,
                allRequested: Boolean(lookupOpts && lookupOpts.all),
                returnedAddresses,
                singleRecord: singleErr ? null : { address: singleAddr, family: singleFamily }
              });
              // Route the test TCP socket to our ephemeral local HTTP server
              if (lookupOpts && lookupOpts.all) {
                cb(null, [{ address: '127.0.0.1', family: 4 }]);
              } else {
                cb(null, '127.0.0.1', 4);
              }
            });
          });
        }
      };

      if (isNormalizedArray) {
        const cb = args[0][1];
        return typeof cb === 'function'
          ? origConnect.call(this, interceptedOpts, cb)
          : origConnect.call(this, interceptedOpts);
      }
      return origConnect.apply(this, [interceptedOpts, ...args.slice(1)]);
    }

    return origConnect.apply(this, args);
  };

  t.after(() => {
    net.Socket.prototype.connect = origConnect;
    dns.lookup = origDnsLookup;
  });

  return {
    observedLookups,
    getSystemDnsLookupCalls: () => systemDnsLookupCalls
  };
}

test('fetchWithTimeout pins validated DNS IPs against DNS rebinding on initial and redirect hops (default http transport)', async (t) => {
  const seenRequests = [];
  const server = http.createServer((req, res) => {
    seenRequests.push({ host: req.headers.host, url: req.url });
    if (req.url === '/start') {
      const port = server.address().port;
      res.writeHead(302, { Location: `http://hop2.rebind.example:${port}/final` });
      res.end();
      return;
    }
    if (req.url === '/to-private') {
      const port = server.address().port;
      res.writeHead(302, { Location: `http://evil-rebind.example:${port}/secret` });
      res.end();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, host: req.headers.host, path: req.url }));
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const port = server.address().port;
  const interceptor = installPinnedConnectInterceptor(t, port);

  // Stateful DNS mock: 1st lookup returns a public IP, 2nd+ lookup rebinds to loopback/metadata
  const lookupCounts = new Map();
  const statefulDnsLookup = async (host) => {
    const count = (lookupCounts.get(host) || 0) + 1;
    lookupCounts.set(host, count);
    if (host === 'initial.rebind.example') {
      return count === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    }
    if (host === 'hop1.rebind.example') {
      return count === 1
        ? [{ address: '93.184.216.35', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    }
    if (host === 'hop2.rebind.example') {
      return count === 1
        ? [{ address: '1.1.1.1', family: 4 }]
        : [{ address: '169.254.169.254', family: 4 }];
    }
    if (host === 'evil-rebind.example') {
      return [{ address: '127.0.0.1', family: 4 }];
    }
    return [{ address: '8.8.8.8', family: 4 }];
  };

  // 1) Initial hop DNS rebinding: socket must connect ONLY to 93.184.216.34, never 127.0.0.1
  const initialRes = await fetchWithTimeout(`http://initial.rebind.example:${port}/data`, {
    dnsLookup: statefulDnsLookup,
    timeoutMs: 2000
  });
  assert.equal(initialRes.ok, true, `Expected initial pinned fetch to succeed, got: ${initialRes.error}`);
  assert.equal(initialRes.status, 200);
  assert.deepEqual(initialRes.json, {
    ok: true,
    host: `initial.rebind.example:${port}`,
    path: '/data'
  });
  assert.equal(lookupCounts.get('initial.rebind.example'), 1, 'DNS lookup must only run once per hop');
  assert.equal(interceptor.observedLookups.length, 1);
  assert.equal(interceptor.observedLookups[0].hostname, 'initial.rebind.example');
  assert.deepEqual(interceptor.observedLookups[0].returnedAddresses, [{ address: '93.184.216.34', family: 4 }]);
  assert.deepEqual(interceptor.observedLookups[0].singleRecord, { address: '93.184.216.34', family: 4 });

  // Confirm the stateful mock truly rebinds on a subsequent lookup
  const reboundCheck = await statefulDnsLookup('initial.rebind.example');
  assert.deepEqual(reboundCheck, [{ address: '127.0.0.1', family: 4 }]);

  // 2) Redirect hop DNS rebinding: each hop pins its own validated public IP
  interceptor.observedLookups.length = 0;
  const redirectRes = await fetchWithTimeout(`http://hop1.rebind.example:${port}/start`, {
    dnsLookup: statefulDnsLookup,
    timeoutMs: 2000
  });
  assert.equal(redirectRes.ok, true, `Expected redirected pinned fetch to succeed, got: ${redirectRes.error}`);
  assert.equal(redirectRes.status, 200);
  assert.deepEqual(redirectRes.json, {
    ok: true,
    host: `hop2.rebind.example:${port}`,
    path: '/final'
  });
  assert.equal(lookupCounts.get('hop1.rebind.example'), 1);
  assert.equal(lookupCounts.get('hop2.rebind.example'), 1);
  assert.equal(interceptor.observedLookups.length, 2);
  assert.equal(interceptor.observedLookups[0].hostname, 'hop1.rebind.example');
  assert.deepEqual(interceptor.observedLookups[0].returnedAddresses, [{ address: '93.184.216.35', family: 4 }]);
  assert.equal(interceptor.observedLookups[1].hostname, 'hop2.rebind.example');
  assert.deepEqual(interceptor.observedLookups[1].returnedAddresses, [{ address: '1.1.1.1', family: 4 }]);

  // 3) Redirect to a hostname resolving to loopback is blocked before opening a second socket
  interceptor.observedLookups.length = 0;
  const blockedRedirectRes = await fetchWithTimeout(`http://safe-hop.example:${port}/to-private`, {
    dnsLookup: statefulDnsLookup,
    timeoutMs: 2000
  });
  assert.equal(blockedRedirectRes.ok, false);
  assert.match(blockedRedirectRes.error, /SSRF blocked/i);
  assert.equal(interceptor.observedLookups.length, 1, 'Second hop socket must never be opened for blocked redirect');
  assert.equal(interceptor.getSystemDnsLookupCalls(), 0, 'System dns.lookup must never be called for pinned requests');
});

test('fetchWithTimeout pinned http transport enforces content-length cap, streaming maxResponseBytes, and AbortController timeout', async (t) => {
  let slowTimer = null;
  const server = http.createServer((req, res) => {
    if (req.url === '/large-header') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Content-Length': '10000' });
      res.write('x'.repeat(200));
      return;
    }
    if (req.url === '/large-stream') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('a'.repeat(64));
      res.write('b'.repeat(64));
      res.end('c'.repeat(64));
      return;
    }
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.write('partial');
      slowTimer = setTimeout(() => {
        if (!res.destroyed) res.end('done');
      }, 2000);
      slowTimer.unref();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    if (slowTimer) clearTimeout(slowTimer);
    return new Promise(resolve => server.close(resolve));
  });

  const port = server.address().port;
  installPinnedConnectInterceptor(t, port);
  const dnsLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  const headerCapRes = await fetchWithTimeout(`http://caps.example:${port}/large-header`, {
    dnsLookup,
    maxResponseBytes: 100,
    timeoutMs: 2000
  });
  assert.equal(headerCapRes.ok, false);
  assert.match(headerCapRes.error, /Response too large: content-length 10000 exceeds 100 byte cap/i);

  const streamCapRes = await fetchWithTimeout(`http://caps.example:${port}/large-stream`, {
    dnsLookup,
    maxResponseBytes: 100,
    timeoutMs: 2000
  });
  assert.equal(streamCapRes.ok, false);
  assert.match(streamCapRes.error, /Response too large: body exceeded 100 byte cap/i);

  const timeoutRes = await fetchWithTimeout(`http://caps.example:${port}/slow`, {
    dnsLookup,
    timeoutMs: 80
  });
  assert.equal(timeoutRes.ok, false);
  assert.match(timeoutRes.error, /Timeout after 80ms/i);
});
