// test/watcher.test.js
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, rename, writeFile } from 'node:fs/promises';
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
  // pollSeconds=60 ensures polling cannot rescue the assertion - we're testing the watch
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 20, pollSeconds: 60, onChange: () => { hits += 1; } });
  try {
    // First tmp+rename cycle
    const tmp1 = join(dir, '.tmp-write-1');
    await writeFile(tmp1, '{"schema_version":5,"lifetime":{}}');
    await rename(tmp1, target); // dokładnie to, co robi savings_tracker.py
    assert.equal(await waitFor(() => hits >= 1), true, 'pierwszy rename nie obudził obserwatora');
    
    // Second tmp+rename cycle - proves directory watch survives inode swap
    // (file-bound watch would be deaf after first rename)
    hits = 0;
    const tmp2 = join(dir, '.tmp-write-2');
    await writeFile(tmp2, '{"schema_version":5,"lifetime":{},"cumulative":{}}');
    await rename(tmp2, target);
    assert.equal(await waitFor(() => hits >= 1), true, 'drugi rename nie obudził obserwatora - watch nie przetrwał podmiany inode');
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('seria poke() jest zdebouncowana do jednego wywołania', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  let hits = 0;
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 120, pollSeconds: 60, onChange: () => { hits += 1; } });
  try {
    // Synchronous poke() calls - deterministic, no filesystem timing dependency
    watcher.poke();
    watcher.poke();
    watcher.poke();
    watcher.poke();
    watcher.poke();
    
    // Wait for debounce window + margin, then ensure full quiet window with no duplicates
    await new Promise((resolve) => setTimeout(resolve, 120 + 50));
    assert.equal(hits, 1, `oczekiwano jednego wywołania, było ${hits}`);
    
    // Verify quiet window: no additional callbacks after debounce settled
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.equal(hits, 1, `callback fired again after settling - debounce broken`);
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

test('watcher na nieistniejącym katalogu łapie pojawienie się pliku', async () => {
  const dir = join(tmpdir(), `orca-headroom-missing-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const target = join(dir, 'proxy_savings.json');
  let hits = 0;
  // Start watching before directory exists - pollSeconds=1 for faster test
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 20, pollSeconds: 1, onChange: () => { hits += 1; } });
  try {
    // Directory doesn't exist yet - watcher should not crash
    await new Promise((resolve) => setTimeout(resolve, 50));
    
    // Create directory and file
    await mkdir(dir, { recursive: true });
    await writeFile(target, '{"schema_version":5}');
    
    // Poll cycle should detect the file appearance and fire onChange
    assert.equal(await waitFor(() => hits >= 1, 3000), true, 'pojawienie się pliku nie obudziło obserwatora');
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test('plik istniejący przy starcie nie budzi obserwatora, nawet gdy watch fails (defect A)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  await writeFile(target, '{"schema_version":5}');
  
  let hits = 0;
  // Inject watchFn that always fails (e.g., inotify limit exhausted)
  const failingWatch = () => { throw new Error('EMFILE: too many open files'); };
  const watcher = createWatcher({ 
    dir, 
    file: 'proxy_savings.json', 
    debounceMs: 20, 
    pollSeconds: 1, 
    onChange: () => { hits += 1; },
    watchFn: failingWatch
  });
  
  try {
    // File existed at startup: should not fire onChange despite watch failure
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(hits, 0, 'pre-existing file fired onChange when watch failed');
    
    // Now change the file: polling should detect and fire
    await writeFile(target, '{"schema_version":5,"lifetime":{}}');
    assert.equal(await waitFor(() => hits >= 1, 2000), true, 'polling did not detect file change');
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('błąd stat inny niż ENOENT nie powoduje spurious onChange (defect B)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  await writeFile(target, '{"schema_version":5}');
  
  let hits = 0;
  let failNextStat = false;
  const realStat = (await import('node:fs/promises')).stat;
  
  // Injectable stat that can fail with EACCES on demand
  const statFn = async (path) => {
    if (failNextStat) {
      failNextStat = false; // fail once
      const err = new Error('EACCES: permission denied');
      err.code = 'EACCES';
      throw err;
    }
    return realStat(path);
  };
  
  const watcher = createWatcher({ 
    dir, 
    file: 'proxy_savings.json', 
    debounceMs: 20, 
    pollSeconds: 1, 
    onChange: () => { hits += 1; },
    statFn
  });
  
  try {
    // Wait for first poll to seed state
    await new Promise((resolve) => setTimeout(resolve, 1200));
    hits = 0; // Reset counter after startup
    
    // Next poll will fail with EACCES
    failNextStat = true;
    await new Promise((resolve) => setTimeout(resolve, 1200)); // poll cycle with EACCES
    
    // Next poll succeeds: file unchanged, should not fire onChange
    await new Promise((resolve) => setTimeout(resolve, 1200)); // poll cycle with success
    
    assert.equal(hits, 0, 'transient EACCES followed by unchanged file fired spurious onChange');
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('startup stat EACCES followed by unchanged file nie powoduje spurious onChange', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  await writeFile(target, '{"schema_version":5}');
  
  let hits = 0;
  const realStatSync = (await import('node:fs')).statSync;
  
  // Injectable statSync that fails with EACCES at startup
  const statSyncFn = (path) => {
    const err = new Error('EACCES: permission denied');
    err.code = 'EACCES';
    throw err;
  };
  
  const watcher = createWatcher({ 
    dir, 
    file: 'proxy_savings.json', 
    debounceMs: 20, 
    pollSeconds: 1, 
    onChange: () => { hits += 1; },
    statSyncFn
  });
  
  try {
    // Startup statSync failed with EACCES, leaving lastKey = undefined (unknown state)
    // Wait for first poll to succeed: should establish baseline without firing
    await new Promise((resolve) => setTimeout(resolve, 1500));
    
    assert.equal(hits, 0, 'startup EACCES followed by unchanged file fired spurious onChange');
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
