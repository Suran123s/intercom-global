/**
 * test/unit/error-log-throttler.test.js
 *
 * Deterministic unit tests for createErrorLogThrottler in src/core/metrics.js:
 * - INTERCOM_ERROR_LOG_THROTTLE_MS environment override, zero disabling, and invalid fallbacks
 * - Window expiry refresh updating LRU recency
 * - Oldest-key LRU eviction at maxKeys
 * - reset() and default Date.now clock behavior
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { createErrorLogThrottler } = require('../../src/core/metrics');

describe('createErrorLogThrottler', () => {
  test('honors INTERCOM_ERROR_LOG_THROTTLE_MS override, zero disabling, invalid fallback, and options.windowMs precedence', (t) => {
    const prevThrottle = process.env.INTERCOM_ERROR_LOG_THROTTLE_MS;
    const prevLogLevel = process.env.INTERCOM_LOG_LEVEL;
    const stderrChunks = [];
    const origStderrWrite = process.stderr.write;
    process.stderr.write = function captureStderr(chunk) {
      stderrChunks.push(String(chunk));
      return true;
    };
    delete process.env.INTERCOM_LOG_LEVEL;

    t.after(() => {
      process.stderr.write = origStderrWrite;
      if (prevThrottle === undefined) delete process.env.INTERCOM_ERROR_LOG_THROTTLE_MS;
      else process.env.INTERCOM_ERROR_LOG_THROTTLE_MS = prevThrottle;
      if (prevLogLevel === undefined) delete process.env.INTERCOM_LOG_LEVEL;
      else process.env.INTERCOM_LOG_LEVEL = prevLogLevel;
    });

    let nowMs = 1000;
    const throttler = createErrorLogThrottler({ now: () => nowMs });

    // 1. Positive INTERCOM_ERROR_LOG_THROTTLE_MS override
    process.env.INTERCOM_ERROR_LOG_THROTTLE_MS = '500';
    assert.equal(throttler.log('env-key', { event: 'test_env', message: 'first' }), true);
    nowMs = 1499;
    assert.equal(throttler.log('env-key', { event: 'test_env', message: 'suppressed' }), false);
    nowMs = 1500;
    assert.equal(throttler.log('env-key', { event: 'test_env', message: 'after window' }), true);

    // 2. INTERCOM_ERROR_LOG_THROTTLE_MS=0 disables throttling
    process.env.INTERCOM_ERROR_LOG_THROTTLE_MS = '0';
    assert.equal(throttler.log('env-key', { event: 'test_zero', message: 'immediate 1' }), true);
    assert.equal(throttler.log('env-key', { event: 'test_zero', message: 'immediate 2' }), true);

    // 3. Invalid / empty env values fall back to default 60000ms window
    throttler.reset();
    for (const invalidVal of ['', 'not-a-number', '-100']) {
      process.env.INTERCOM_ERROR_LOG_THROTTLE_MS = invalidVal;
      nowMs = 10000;
      throttler.reset();
      assert.equal(throttler.log('fallback-key', { event: 'test_fallback', message: 'init' }), true);
      nowMs = 69999;
      assert.equal(throttler.log('fallback-key', { event: 'test_fallback', message: 'still throttled' }), false);
      nowMs = 70000;
      assert.equal(throttler.log('fallback-key', { event: 'test_fallback', message: 'expired' }), true);
    }

    // 4. Explicit options.windowMs takes precedence over INTERCOM_ERROR_LOG_THROTTLE_MS
    process.env.INTERCOM_ERROR_LOG_THROTTLE_MS = '60000';
    let explicitNow = 5000;
    const explicitThrottler = createErrorLogThrottler({ windowMs: 250, now: () => explicitNow });
    assert.equal(explicitThrottler.log('opt-key', { event: 'test_opt', message: 'first' }), true);
    explicitNow = 5249;
    assert.equal(explicitThrottler.log('opt-key', { event: 'test_opt', message: 'suppressed' }), false);
    explicitNow = 5250;
    assert.equal(explicitThrottler.log('opt-key', { event: 'test_opt', message: 'allowed' }), true);

    assert.ok(stderrChunks.length > 0, 'Expected logged entries to emit structured stderr records');
  });

  test('refreshes repeated key recency on window expiry and evicts oldest key via LRU at maxKeys', (t) => {
    const prevThrottle = process.env.INTERCOM_ERROR_LOG_THROTTLE_MS;
    const origStderrWrite = process.stderr.write;
    const emitted = [];
    process.stderr.write = function captureStderr(chunk) {
      emitted.push(String(chunk));
      return true;
    };

    t.after(() => {
      process.stderr.write = origStderrWrite;
      if (prevThrottle === undefined) delete process.env.INTERCOM_ERROR_LOG_THROTTLE_MS;
      else process.env.INTERCOM_ERROR_LOG_THROTTLE_MS = prevThrottle;
    });

    delete process.env.INTERCOM_ERROR_LOG_THROTTLE_MS;
    let nowMs = 0;
    const throttler = createErrorLogThrottler({
      windowMs: 100,
      maxKeys: 2,
      now: () => nowMs
    });

    // Insert k1 @ t=0, k2 @ t=20 -> map order: [k1, k2]
    assert.equal(throttler.log('k1', { event: 'e1', message: 'k1-1' }), true);
    nowMs = 20;
    assert.equal(throttler.log('k2', { event: 'e2', message: 'k2-1' }), true);

    // Within window, k1 is throttled
    nowMs = 50;
    assert.equal(throttler.log('k1', { event: 'e1', message: 'k1-suppressed' }), false);

    // At t=100, k1 window expires: k1 is deleted and re-inserted -> map order becomes [k2, k1]
    nowMs = 100;
    assert.equal(throttler.log('k1', { event: 'e1', message: 'k1-refreshed' }), true);

    // At t=105, inserting k3 hits maxKeys=2 and evicts oldest key (k2) -> map order: [k1, k3]
    nowMs = 105;
    assert.equal(throttler.log('k3', { event: 'e3', message: 'k3-1' }), true);

    // At t=110: k1 is still within its refreshed window (110 - 100 = 10 < 100) -> suppressed
    nowMs = 110;
    assert.equal(throttler.log('k1', { event: 'e1', message: 'k1-still-throttled' }), false);

    // At t=110: k2 would still be within its original window (110 - 20 = 90 < 100),
    // so logging true proves k2 was evicted by LRU when k3 was inserted
    assert.equal(throttler.log('k2', { event: 'e2', message: 'k2-evicted-relogged' }), true);

    assert.equal(emitted.length, 5);
  });

  test('reset() clears throttled keys and defaults to Date.now when now clock is omitted', (t) => {
    const origStderrWrite = process.stderr.write;
    process.stderr.write = () => true;
    t.after(() => {
      process.stderr.write = origStderrWrite;
    });

    const throttler = createErrorLogThrottler({ windowMs: 60000 });
    assert.equal(throttler.log('', { event: 'default_key', message: 'first' }), true);
    assert.equal(throttler.log('', { event: 'default_key', message: 'second' }), false);

    throttler.reset();
    assert.equal(throttler.log('', { event: 'default_key', message: 'after reset' }), true);
  });
});
