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
