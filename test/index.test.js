// test/index.test.js
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import activate from '../src/index.js';

function createContext({ settings = {}, storage = {}, env = {} } = {}) {
  const registered = new Map();
  const events = new Map();
  const calls = [];
  const store = new Map(Object.entries(storage));
  const originalEnv = { ...process.env };
  
  // Apply test environment overrides
  Object.assign(process.env, env);
  
  return {
    registered,
    events,
    calls,
    store,
    originalEnv,
    restoreEnv() {
      // Restore original environment
      for (const key of Object.keys(env)) {
        if (originalEnv[key] === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = originalEnv[key];
        }
      }
    },
    context: {
      grantedCapabilities: ['workspace:read', 'terminal:send', 'notifications:show', 'settings:own', 'storage', 'events:subscribe'],
      log() {},
      commands: { register: (id, handler) => registered.set(id, handler) },
      events: { on: (event, handler) => events.set(event, handler) },
      host: {
        call: async (method, params) => {
          calls.push([method, params]);
          if (method === 'settings.get') return { settings };
          if (method === 'storage.get') return { value: store.get(params.key) };
          if (method === 'storage.set') { store.set(params.key, params.value); return { ok: true }; }
          if (method === 'notifications.show') return { delivered: true };
          return {};
        },
      },
    },
  };
}

test('activate rejestruje dokładnie zadeklarowane komendy', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const harness = createContext({ 
    settings: { headroomDir: dir },
    env: { XDG_STATE_HOME: stateDir }
  });
  const plugin = await activate(harness.context);
  try {
    assert.deepEqual([...harness.registered.keys()].sort(), ['headroom.dashboard', 'headroom.savings', 'headroom.status']);
    assert.deepEqual([...harness.events.keys()].sort(), ['worktree.created', 'worktree.removed']);
    
    // Verify URL file exists
    const urlPath = join(stateDir, 'orca-headroom', 'dashboard.url');
    await access(urlPath); // Throws if missing
  } finally {
    await plugin.deactivate();
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('dashboard startuje i oddaje snapshot pod tokenem', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  await writeFile(join(dir, 'proxy_savings.json'), JSON.stringify({
    schema_version: 5,
    lifetime: { tokens_saved: 100, total_input_tokens: 900, compression_savings_usd: 1 },
    by_model: { 'claude-opus-5': { tokens_saved: 100, tool_tokens_saved: 400, total_input_tokens: 900 } },
    lifetime_metrics: { last_activity_at: '2026-08-31T09:00:00Z', prefix_cache: { requests: 10, hit_requests: 5 } },
  }));
  const harness = createContext({ 
    settings: { headroomDir: dir },
    env: { XDG_STATE_HOME: stateDir }
  });
  const plugin = await activate(harness.context);
  try {
    const response = await fetch(`${plugin.dashboardUrl()}api/stats`);
    const snapshot = await response.json();
    assert.equal(snapshot.headline.tokensRemoved, 500);
  } finally {
    await plugin.deactivate();
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('komenda savings pokazuje notyfikację z liczbami', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const harness = createContext({ 
    settings: { headroomDir: dir },
    env: { XDG_STATE_HOME: stateDir }
  });
  const plugin = await activate(harness.context);
  try {
    await harness.registered.get('headroom.savings')({});
    const notification = harness.calls.filter(([method]) => method === 'notifications.show').at(-1);
    assert.ok(notification, 'brak notyfikacji');
    assert.match(notification[1].title, /Headroom/);
  } finally {
    await plugin.deactivate();
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('ścieżki worktree ze zdarzeń trafiają do storage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const harness = createContext({ 
    settings: { headroomDir: dir },
    env: { XDG_STATE_HOME: stateDir }
  });
  const plugin = await activate(harness.context);
  try {
    await harness.events.get('worktree.created')({ worktreeId: 'w1', path: '/repo/a', branch: 'main' });
    assert.deepEqual(harness.store.get('worktrees'), { w1: '/repo/a' });
    await harness.events.get('worktree.removed')({ worktreeId: 'w1' });
    assert.deepEqual(harness.store.get('worktrees'), {});
  } finally {
    await plugin.deactivate();
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('deactivate zamyka serwer i sprząta plik z URL-em', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const harness = createContext({ 
    settings: { headroomDir: dir },
    env: { XDG_STATE_HOME: stateDir }
  });
  const plugin = await activate(harness.context);
  const url = plugin.dashboardUrl();
  const urlPath = join(stateDir, 'orca-headroom', 'dashboard.url');
  
  // Verify URL file exists before deactivation
  await access(urlPath);
  
  await plugin.deactivate();
  harness.restoreEnv();
  
  // Verify server closed and URL file removed
  await assert.rejects(() => fetch(`${url}api/stats`));
  await assert.rejects(() => access(urlPath));
  
  await rm(dir, { recursive: true, force: true });
  await rm(stateDir, { recursive: true, force: true });
});

test('retry ścieżka zajmuje ephemeral port i deactivate zamyka retry server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  
  // Occupy a port so the plugin must retry
  const blocker = createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const blockedPort = blocker.address().port;
  
  const harness = createContext({ 
    settings: { headroomDir: dir, port: blockedPort },
    env: { XDG_STATE_HOME: stateDir }
  });
  
  const plugin = await activate(harness.context);
  try {
    const retryUrl = plugin.dashboardUrl();
    assert.ok(retryUrl, 'retry server nie wystartował');
    assert.notEqual(new URL(retryUrl).port, String(blockedPort), 'retry użył zablokowanego portu');
    
    // Verify retry server responds
    const response = await fetch(`${retryUrl}api/stats`);
    assert.equal(response.status, 200);
    
    // Deactivate and verify retry server closed
    await plugin.deactivate();
    await assert.rejects(() => fetch(`${retryUrl}api/stats`), 'retry server nadal odpowiada po deactivate');
  } finally {
    blocker.close();
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('URL-state publication failure nie leakuje first server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  
  // Make state dir read-only to force writeDashboardUrl to fail
  await writeFile(join(stateDir, 'blocker'), '');
  
  const harness = createContext({ 
    settings: { headroomDir: dir },
    env: { XDG_STATE_HOME: join(stateDir, 'blocker') } // Point at file, not dir
  });
  
  const plugin = await activate(harness.context);
  try {
    const firstUrl = plugin.dashboardUrl();
    assert.ok(firstUrl, 'first server nie wystartował mimo błędu publikacji URL');
    
    // Verify first server responds
    const response = await fetch(`${firstUrl}api/stats`);
    assert.equal(response.status, 200);
    
    // Deactivate may throw due to URL removal failure, but server should still close
    await plugin.deactivate().catch(() => {});
    
    // Verify first server closed (not leaked) despite URL removal failure
    await assert.rejects(() => fetch(`${firstUrl}api/stats`), 'first server nadal odpowiada po deactivate - LEAK');
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('worktree storage odrzuca nietypowe wartości', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const harness = createContext({ 
    settings: { headroomDir: dir },
    storage: { worktrees: 'corrupted-string' }, // Corrupted storage
    env: { XDG_STATE_HOME: stateDir }
  });
  const plugin = await activate(harness.context);
  try {
    // Should handle corrupted storage gracefully
    await harness.events.get('worktree.created')({ worktreeId: 'w1', path: '/repo/a' });
    assert.deepEqual(harness.store.get('worktrees'), { w1: '/repo/a' });
    
    // Reject invalid worktreeId
    await harness.events.get('worktree.created')({ worktreeId: 123, path: '/repo/b' });
    assert.deepEqual(harness.store.get('worktrees'), { w1: '/repo/a' });
    
    // Reject oversized path
    const hugePath = '/'.repeat(5000);
    await harness.events.get('worktree.created')({ worktreeId: 'w2', path: hugePath });
    assert.deepEqual(harness.store.get('worktrees'), { w1: '/repo/a' });
  } finally {
    await plugin.deactivate();
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true });
    await rm(stateDir, { recursive: true, force: true });
  }
});
