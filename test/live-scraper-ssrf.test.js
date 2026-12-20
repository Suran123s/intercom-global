const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_MAX_REDIRECTS,
  isBlockedIpAddress,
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
    '64:ff9b::127.0.0.1'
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
    '192.169.0.1',
    '2606:2800:220:1:248:1893:25c8:1946',
    '::ffff:93.184.216.34'
  ];

  for (const ip of allowed) {
    assert.equal(isBlockedIpAddress(ip), false, `Expected ${ip} to be allowed`);
  }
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
