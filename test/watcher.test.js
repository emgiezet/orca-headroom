// test/watcher.test.js
import assert from 'node:assert/strict';
import { mkdtemp, rm, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createWatcher } from '../src/watcher.js';

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

test('atomowy zapis przez tmp+rename budzi obserwatora', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  await writeFile(target, '{"schema_version":5}');
  let hits = 0;
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 20, pollSeconds: 1, onChange: () => { hits += 1; } });
  try {
    const tmp = join(dir, '.tmp-write');
    await writeFile(tmp, '{"schema_version":5,"lifetime":{}}');
    await rename(tmp, target); // dokładnie to, co robi savings_tracker.py
    assert.equal(await waitFor(() => hits >= 1), true, 'rename nie obudził obserwatora');
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('seria zapisów jest zdebouncowana do jednego wywołania', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  let hits = 0;
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 120, pollSeconds: 60, onChange: () => { hits += 1; } });
  try {
    for (let i = 0; i < 5; i += 1) {
      await writeFile(target, `{"n":${i}}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(hits, 1, `oczekiwano jednego wywołania, było ${hits}`);
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stop() ucisza obserwatora na dobre', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  let hits = 0;
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 10, pollSeconds: 1, onChange: () => { hits += 1; } });
  watcher.stop();
  try {
    await writeFile(target, '{"n":1}');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(hits, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
