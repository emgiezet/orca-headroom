import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildProxyView, mergeSnapshot } from '../src/sources.js';
import { createDashboardServer, createToken, MAX_SSE_CLIENTS, __test } from '../src/server.js';

const PROXY = JSON.parse(readFileSync(new URL('./fixtures/proxy_savings.json', import.meta.url), 'utf8'));
const SNAPSHOT = mergeSnapshot({ proxy: buildProxyView(PROXY), events: [], now: 0 });
const DASHBOARD_DIR = new URL('../src/dashboard/', import.meta.url).pathname;

async function withServer(run) {
  const token = createToken();
  const server = createDashboardServer({ token, dashboardDir: DASHBOARD_DIR, getSnapshot: async () => SNAPSHOT });
  const { port, url } = await server.listen();
  try {
    await run({ server, token, port, url });
  } finally {
    await server.close();
  }
}

test('server listens only on loopback and returns stats under token', async () => {
  await withServer(async ({ token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stats`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.headline.tokensRemoved, 3575592);
  });
});

test('wrong token is 404, same as path without prefix', async () => {
  await withServer(async ({ port }) => {
    assert.equal((await fetch(`http://127.0.0.1:${port}/d/deadbeef/api/stats`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stats`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  });
});

test('dashboard page is served from the assets directory', async () => {
  await withServer(async ({ token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.match(await response.text(), /Headroom/);
  });
});

test('broadcast arrives at SSE client', async () => {
  await withServer(async ({ server, token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const reader = response.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /^data: /m); // snapshot sent immediately upon connection

    server.broadcast({ ...SNAPSHOT, headline: { ...SNAPSHOT.headline, tokensRemoved: 4242 } });
    const next = new TextDecoder().decode((await reader.read()).value);
    assert.match(next, /4242/);
    await reader.cancel();
  });
});

test('excess SSE clients are rejected with 503', async () => {
  await withServer(async ({ server, token, port }) => {
    const readers = [];
    for (let i = 0; i < MAX_SSE_CLIENTS; i += 1) {
      const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type'), 'text/event-stream');
      readers.push(response.body.getReader());
    }
    assert.equal(server.clientCount(), MAX_SSE_CLIENTS);
    assert.equal((await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`)).status, 503);
    await Promise.all(readers.map((reader) => reader.cancel()));
    // allow close handlers to fire
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(server.clientCount(), 0);
    // confirm new stream can connect
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
    assert.equal(response.status, 200);
    await response.body.getReader().cancel();
  });
});

test('host other than 127.0.0.1 is rejected', () => {
  const token = createToken();
  assert.throws(
    () => createDashboardServer({ token, dashboardDir: DASHBOARD_DIR, getSnapshot: async () => SNAPSHOT, host: '0.0.0.0' }),
    /127\.0\.0\.1 exclusively/
  );
});

test('symlinks outside dashboardDir are rejected', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'dashboard-'));
  const externalFile = join(tmpDir, 'secret.txt');
  writeFileSync(externalFile, 'secret data', 'utf8');
  const dashboardWithSymlink = mkdtempSync(join(tmpdir(), 'dash-'));
  const symlinkPath = join(dashboardWithSymlink, 'index.html');
  symlinkSync(externalFile, symlinkPath);

  const token = createToken();
  const server = createDashboardServer({ token, dashboardDir: dashboardWithSymlink, getSnapshot: async () => SNAPSHOT });
  const { port } = await server.listen();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/`);
    assert.equal(response.status, 404);
  } finally {
    await server.close();
    unlinkSync(symlinkPath);
    unlinkSync(externalFile);
  }
});

test('getSnapshot error closes SSE stream and does not count the client', async () => {
  const token = createToken();
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => { throw new Error('snapshot failed'); },
  });
  const { port } = await server.listen();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
    assert.equal(response.status, 500);
    assert.equal(server.clientCount(), 0);
  } finally {
    await server.close();
  }
});

test('concurrent SSE requests do not exceed the limit', async () => {
  const token = createToken();
  let resolveSnapshot;
  const snapshotPromise = new Promise((resolve) => { resolveSnapshot = resolve; });
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => {
      await snapshotPromise;
      return SNAPSHOT;
    },
  });
  const { port } = await server.listen();
  try {
    // Fire MAX_SSE_CLIENTS + 2 concurrent requests
    const requests = [];
    for (let i = 0; i < MAX_SSE_CLIENTS + 2; i += 1) {
      requests.push(fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`).catch(() => ({ status: 'failed' })));
    }
    // Allow requests to start processing
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Check no more than MAX_SSE_CLIENTS are counted
    assert.equal(server.clientCount(), MAX_SSE_CLIENTS);
    // Resolve snapshot to let requests complete
    resolveSnapshot();
    const responses = await Promise.all(requests);
    const statuses = responses.map((r) => r.status);
    const accepted = statuses.filter((s) => s === 200).length;
    const rejected = statuses.filter((s) => s === 503).length;
    assert.equal(accepted, MAX_SSE_CLIENTS);
    assert.equal(rejected, 2);
    // Cleanup accepted streams
    await Promise.all(responses.filter((r) => r.status === 200).map((r) => r.body.cancel()));
    // Wait for cleanup to complete
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    await server.close();
  }
});

test('request closed before getSnapshot releases the slot', async () => {
  const token = createToken();
  let resolveSnapshot;
  const snapshotPromise = new Promise((resolve) => { resolveSnapshot = resolve; });
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => {
      await snapshotPromise;
      return SNAPSHOT;
    },
  });
  const { port } = await server.listen();
  try {
    // Start stream request
    const controller = new AbortController();
    const requestPromise = fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`, { signal: controller.signal }).catch(() => {});
    // Allow request to start processing and reserve slot
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(server.clientCount(), 1);
    // Abort request before snapshot resolves
    controller.abort();
    // Resolve snapshot to unblock handler
    resolveSnapshot();
    await requestPromise;
    await new Promise((resolve) => setTimeout(resolve, 100));
    // Slot should be freed
    assert.equal(server.clientCount(), 0);
    // Fresh stream should connect
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
    assert.equal(response.status, 200);
    await response.body.cancel();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    await server.close();
  }
});

test('broadcast during pending snapshot does not break the stream', async () => {
  const token = createToken();
  let resolveSnapshot;
  const snapshotPromise = new Promise((resolve) => { resolveSnapshot = resolve; });
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => {
      await snapshotPromise;
      return SNAPSHOT;
    },
  });
  const { port } = await server.listen();
  try {
    // Start stream request
    const responsePromise = fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Broadcast while snapshot is pending
    server.broadcast({ ...SNAPSHOT, headline: { ...SNAPSHOT.headline, tokensRemoved: 9999 } });
    // Resolve snapshot
    resolveSnapshot();
    const response = await responsePromise;
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const reader = response.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /^data: /m);
    assert.match(first, /3575592/); // Initial snapshot, not the broadcast
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    await server.close();
  }
});

test('unserializable snapshot returns 500 and releases the slot', async () => {
  const token = createToken();
  const circular = { a: 1 };
  circular.self = circular;
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => circular,
  });
  const { port } = await server.listen();
  try {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
    assert.equal(response.status, 500);
    assert.equal(server.clientCount(), 0);
  } finally {
    await server.close();
  }
});

test('abort during pending snapshot that rejects does not throw', async () => {
  __test.resetCounters();
  const token = createToken();
  let rejectSnapshot;
  const snapshotPromise = new Promise((resolve, reject) => { rejectSnapshot = reject; });
  
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => {
      await snapshotPromise;
      return SNAPSHOT;
    },
  });
  const { port } = await server.listen();
  
  try {
    // Start stream request
    const controller = new AbortController();
    const requestPromise = fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`, { signal: controller.signal }).catch(() => {});
    
    // Wait for reservation
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(server.clientCount(), 1);
    
    // Abort request first
    controller.abort();
    
    // Wait for close handler to run (observable via clientCount)
    await new Promise((resolve) => {
      const checkCleanup = () => {
        if (server.clientCount() === 0) {
          resolve();
        } else {
          setTimeout(checkCleanup, 10);
        }
      };
      checkCleanup();
    });
    
    // THEN reject snapshot
    rejectSnapshot(new Error('snapshot failed'));
    await requestPromise;
    await new Promise((resolve) => setTimeout(resolve, 50));
    
    // Slot should be freed
    assert.equal(server.clientCount(), 0);
    
    // The guard should have suppressed exactly one error send
    // (Without the guard, send() would be called on a closed response)
    assert.equal(__test.suppressedErrorSends, 1, 'should suppress error send to closed response');
  } finally {
    await server.close();
  }
});

test('close() during pending snapshot ends reservation and resolves promptly', async () => {
  const token = createToken();
  let resolveSnapshot;
  const snapshotPromise = new Promise((resolve) => { resolveSnapshot = resolve; });
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => {
      await snapshotPromise;
      return SNAPSHOT;
    },
  });
  const { port } = await server.listen();

  // Start stream request with delayed snapshot
  const streamPromise = fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(server.clientCount(), 1, 'slot should be reserved');

  // Call close() while snapshot is pending
  const closeStart = Date.now();
  const closePromise = server.close();

  // Resolve snapshot after close() has started
  await new Promise((resolve) => setTimeout(resolve, 50));
  resolveSnapshot(SNAPSHOT);

  // close() should resolve promptly (within 500ms), not wait indefinitely
  await Promise.race([
    closePromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('close() timed out')), 500)),
  ]);
  const closeTime = Date.now() - closeStart;
  assert.ok(closeTime < 500, `close() should resolve promptly, took ${closeTime}ms`);
  assert.equal(server.clientCount(), 0, 'all slots should be freed');

  // Client should not receive a frame written after shutdown
  const response = await streamPromise;
  const reader = response.body.getReader();
  const { value, done } = await reader.read();
  // Response should be ended immediately (either no data or connection closed)
  assert.ok(done || value.length === 0, 'client should not receive post-shutdown frame');
});

test('close() ends reserved response instead of waiting', async () => {
  const token = createToken();
  let resolveSnapshot;
  const snapshotPromise = new Promise((resolve) => { resolveSnapshot = resolve; });
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => {
      await snapshotPromise;
      return SNAPSHOT;
    },
  });
  const { port } = await server.listen();

  // Start stream request
  const streamPromise = fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(server.clientCount(), 1);

  // Close server while request is reserved but not committed
  const closePromise = server.close();

  // Client read should terminate rather than hang
  const readPromise = (async () => {
    const response = await streamPromise;
    const reader = response.body.getReader();
    const result = await reader.read();
    return result.done;
  })();

  // Both close() and client read should complete within 500ms
  await Promise.race([
    Promise.all([closePromise, readPromise]),
    new Promise((_, reject) => setTimeout(() => reject(new Error('operations timed out')), 500)),
  ]);

  const clientReadDone = await readPromise;
  assert.ok(clientReadDone, 'client read should terminate, not hang');
  assert.equal(server.clientCount(), 0);

  // Clean up by resolving snapshot
  resolveSnapshot(SNAPSHOT);
});

test('listen() after close() resets shutdown state and server works normally', async () => {
  const token = createToken();
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => SNAPSHOT,
  });

  // First listen/close cycle
  const { port: port1 } = await server.listen();
  await server.close();
  assert.equal(server.clientCount(), 0);

  // Second listen
  const { port: port2 } = await server.listen();

  // Stream should connect normally
  const response = await fetch(`http://127.0.0.1:${port2}/d/${token}/api/stream`);
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  assert.equal(server.clientCount(), 1);

  // Verify initial frame is received
  const reader = response.body.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.match(first, /^data: /m);
  assert.match(first, /3575592/);

  await reader.cancel();
  await server.close();
});

test('request during closing is rejected without leaking reservation', async () => {
  const token = createToken();
  let resolveSnapshot1;
  let resolveSnapshot2;
  let callCount = 0;
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => {
      callCount++;
      if (callCount === 1) {
        await new Promise((resolve) => { resolveSnapshot1 = resolve; });
      } else {
        await new Promise((resolve) => { resolveSnapshot2 = resolve; });
      }
      return SNAPSHOT;
    },
  });
  const { port } = await server.listen();

  // Start first stream (will be pending during close)
  const firstStream = fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(server.clientCount(), 1);

  // Start second stream (will also be pending)
  const secondStream = fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(server.clientCount(), 2);

  // Start closing (sets closing flag but doesn't complete yet because streams are pending)
  const closePromise = server.close();

  // Resolve first snapshot - should be rejected by closing guard
  resolveSnapshot1(SNAPSHOT);
  
  // Resolve second snapshot - should also be rejected by closing guard  
  resolveSnapshot2(SNAPSHOT);

  // Wait for close to complete
  await closePromise;
  await Promise.all([firstStream, secondStream]);

  // All slots freed (neither request should have been promoted to clients)
  assert.equal(server.clientCount(), 0);
});
