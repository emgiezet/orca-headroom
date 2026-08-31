// test/keepalive.test.js
import assert from 'node:assert/strict';
import test from 'node:test';

import { startKeepalive } from '../src/keepalive.js';

function fakeTimers() {
  const timers = [];
  return {
    setIntervalFn: (fn, ms) => {
      const timer = { fn, ms, cleared: false, unref() { return this; } };
      timers.push(timer);
      return timer;
    },
    clearIntervalFn: (timer) => { timer.cleared = true; },
    timers,
  };
}

test('interwał trzyma się poniżej progu reapa hosta', () => {
  const { setIntervalFn, clearIntervalFn, timers } = fakeTimers();
  const keepalive = startKeepalive({ hostCall: async () => ({}), seconds: 9999, setIntervalFn, clearIntervalFn });
  assert.equal(keepalive.intervalMs, 240_000);
  assert.ok(timers[0].ms < 300_000, 'interwał musi być krótszy niż idleReapMs = 300 s');
  keepalive.stop();
  assert.equal(timers[0].cleared, true);
});

test('tik woła settings.get, czyli metodę bez efektów ubocznych', async () => {
  const { setIntervalFn, clearIntervalFn, timers } = fakeTimers();
  const calls = [];
  startKeepalive({
    hostCall: async (method, params) => { calls.push([method, params]); return {}; },
    seconds: 120,
    setIntervalFn,
    clearIntervalFn,
  });
  await timers[0].fn();
  assert.deepEqual(calls, [['settings.get', {}]]);
});

test('błąd host calla jest logowany, nie rzucany', async () => {
  const { setIntervalFn, clearIntervalFn, timers } = fakeTimers();
  const logs = [];
  startKeepalive({
    hostCall: async () => { throw new Error('host gone'); },
    seconds: 120,
    log: (line) => logs.push(line),
    setIntervalFn,
    clearIntervalFn,
  });
  await timers[0].fn();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /host gone/);
});

test('śmieci lub NaN w seconds wracają do domyślnego 120 s w przedziale', () => {
  const { setIntervalFn, clearIntervalFn } = fakeTimers();
  // NaN
  assert.equal(startKeepalive({ hostCall: async () => ({}), seconds: NaN, setIntervalFn, clearIntervalFn }).intervalMs, 120_000);
  // non-numeric string
  assert.equal(startKeepalive({ hostCall: async () => ({}), seconds: 'nonsense', setIntervalFn, clearIntervalFn }).intervalMs, 120_000);
  // numeric string (not a number type)
  assert.equal(startKeepalive({ hostCall: async () => ({}), seconds: '200', setIntervalFn, clearIntervalFn }).intervalMs, 120_000);
  // fractional value truncated and clamped
  assert.equal(startKeepalive({ hostCall: async () => ({}), seconds: 45.7, setIntervalFn, clearIntervalFn }).intervalMs, 45_000);
  // verify all stay within bounds
  for (const input of [NaN, 'nonsense', '200', 45.7, -1, 9999]) {
    const result = startKeepalive({ hostCall: async () => ({}), seconds: input, setIntervalFn, clearIntervalFn });
    assert.ok(result.intervalMs >= 30_000 && result.intervalMs <= 240_000, `intervalMs ${result.intervalMs} must be in [30_000, 240_000] for input ${input}`);
  }
});
