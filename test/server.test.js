// test/server.test.js
import assert from 'node:assert/strict';
import { readFileSync, symlinkSync, unlinkSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { buildProxyView, mergeSnapshot } from '../src/sources.js';
import { createDashboardServer, createToken, MAX_SSE_CLIENTS } from '../src/server.js';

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

test('serwer słucha tylko na loopbacku i zwraca statystyki pod tokenem', async () => {
  await withServer(async ({ token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stats`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.headline.tokensRemoved, 3575592);
  });
});

test('zły token to 404, tak samo jak ścieżka bez prefiksu', async () => {
  await withServer(async ({ port }) => {
    assert.equal((await fetch(`http://127.0.0.1:${port}/d/deadbeef/api/stats`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stats`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  });
});

test('strona dashboardu jest serwowana z katalogu assetów', async () => {
  await withServer(async ({ token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.match(await response.text(), /Headroom/);
  });
});

test('broadcast dolatuje do klienta SSE', async () => {
  await withServer(async ({ server, token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const reader = response.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /^data: /m); // snapshot wysyłany natychmiast po podłączeniu

    server.broadcast({ ...SNAPSHOT, headline: { ...SNAPSHOT.headline, tokensRemoved: 4242 } });
    const next = new TextDecoder().decode((await reader.read()).value);
    assert.match(next, /4242/);
    await reader.cancel();
  });
});

test('nadmiarowi klienci SSE są odrzucani z 503', async () => {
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

test('host inny niż 127.0.0.1 jest odrzucany', () => {
  const token = createToken();
  assert.throws(
    () => createDashboardServer({ token, dashboardDir: DASHBOARD_DIR, getSnapshot: async () => SNAPSHOT, host: '0.0.0.0' }),
    /127\.0\.0\.1 exclusively/
  );
});

test('symlinki poza dashboardDir są odrzucane', async () => {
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

test('błąd getSnapshot zamyka stream SSE i nie liczy klienta', async () => {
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
