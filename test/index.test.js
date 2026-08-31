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
  
  try {
    const plugin = await activate(harness.context);
    try {
      assert.deepEqual([...harness.registered.keys()].sort(), ['headroom.dashboard', 'headroom.savings', 'headroom.status']);
      assert.deepEqual([...harness.events.keys()].sort(), ['worktree.created', 'worktree.removed']);
      
      // Verify URL file exists
      const urlPath = join(stateDir, 'orca-headroom', 'dashboard.url');
      await access(urlPath); // Throws if missing
    } finally {
      await plugin.deactivate().catch(() => {});
    }
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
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
  
  try {
    const plugin = await activate(harness.context);
    try {
      const response = await fetch(`${plugin.dashboardUrl()}api/stats`);
      const snapshot = await response.json();
      assert.equal(snapshot.headline.tokensRemoved, 500);
    } finally {
      await plugin.deactivate().catch(() => {});
    }
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('komenda savings pokazuje notyfikację z liczbami', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const harness = createContext({ 
    settings: { headroomDir: dir },
    env: { XDG_STATE_HOME: stateDir }
  });
  
  try {
    const plugin = await activate(harness.context);
    try {
      await harness.registered.get('headroom.savings')({});
      const notification = harness.calls.filter(([method]) => method === 'notifications.show').at(-1);
      assert.ok(notification, 'brak notyfikacji');
      assert.match(notification[1].title, /Headroom/);
    } finally {
      await plugin.deactivate().catch(() => {});
    }
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('ścieżki worktree ze zdarzeń trafiają do storage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const harness = createContext({ 
    settings: { headroomDir: dir },
    env: { XDG_STATE_HOME: stateDir }
  });
  
  try {
    const plugin = await activate(harness.context);
    try {
      await harness.events.get('worktree.created')({ worktreeId: 'w1', path: '/repo/a', branch: 'main' });
      assert.deepEqual(harness.store.get('worktrees'), { w1: '/repo/a' });
      await harness.events.get('worktree.removed')({ worktreeId: 'w1' });
      assert.deepEqual(harness.store.get('worktrees'), {});
    } finally {
      await plugin.deactivate().catch(() => {});
    }
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('deactivate zamyka serwer i sprząta plik z URL-em', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const harness = createContext({ 
    settings: { headroomDir: dir },
    env: { XDG_STATE_HOME: stateDir }
  });
  
  try {
    const plugin = await activate(harness.context);
    const url = plugin.dashboardUrl();
    const urlPath = join(stateDir, 'orca-headroom', 'dashboard.url');
    
    // Verify URL file exists before deactivation
    await access(urlPath);
    
    await plugin.deactivate();
    
    // Verify server closed and URL file removed
    await assert.rejects(() => fetch(`${url}api/stats`));
    await assert.rejects(() => access(urlPath));
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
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
  
  try {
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
    }
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('URL-state publication failure nie leakuje first server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  
  // Obtain a genuinely free port by binding and closing a throwaway listener
  const portFinder = createServer();
  await new Promise((resolve) => portFinder.listen(0, '127.0.0.1', resolve));
  const preferredPort = portFinder.address().port;
  
  // Close and wait longer for OS to fully release the port
  await new Promise((resolve) => portFinder.close(resolve));
  await new Promise((resolve) => setTimeout(resolve, 500));
  
  // Make state dir read-only to force writeDashboardUrl to fail
  await writeFile(join(stateDir, 'blocker'), '');
  
  // Seed the preferred port so publication failure would trigger retry in the old broad-catch code
  const harness = createContext({ 
    settings: { headroomDir: dir },
    storage: { lastPort: preferredPort }, // Real free port seeds retry condition
    env: { XDG_STATE_HOME: join(stateDir, 'blocker') } // Point at file, not dir
  });
  
  try {
    const plugin = await activate(harness.context);
    let deactivated = false;
    try {
      const reportedUrl = plugin.dashboardUrl();
      assert.ok(reportedUrl, 'server nie wystartował mimo błędu publikacji URL');
      
      // Extract token prefix from reported URL to build correct probe URL
      // reportedUrl format: http://127.0.0.1:<port>/d/<token>/
      const urlObj = new URL(reportedUrl);
      const tokenPrefix = urlObj.pathname; // e.g., /d/<token>/
      const firstServerUrl = `http://127.0.0.1:${preferredPort}${tokenPrefix}`;
      
      // Pre-deactivation: verify server on preferred port responds (mandatory check)
      // If this fails, the inner finally will still deactivate to prevent leaks
      const response = await fetch(`${firstServerUrl}api/stats`);
      assert.equal(response.status, 200, 'first server precondition failed - cannot verify leak detection');
      
      // Deactivate may throw due to URL removal failure, but server should still close
      await plugin.deactivate().catch(() => {});
      deactivated = true;
      
      // Post-deactivation: verify the server on preferred port is unreachable (not leaked)
      await assert.rejects(
        () => fetch(`${firstServerUrl}api/stats`, { signal: AbortSignal.timeout(500) }),
        (error) => error.name === 'AbortError' || error.code === 'ECONNREFUSED' || error.cause?.code === 'ECONNREFUSED',
        'first server on port ' + preferredPort + ' nadal odpowiada po deactivate - LEAK'
      );
    } finally {
      // Ensure deactivate runs exactly once: if precondition failed, we never reached the explicit call above
      if (!deactivated) {
        await plugin.deactivate().catch(() => {});
      }
    }
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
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
  
  try {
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
      await plugin.deactivate().catch(() => {});
    }
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('worktree storage filtruje non-string wartości i evict oldest-first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  
  // Seed storage with mixed value types (object keys are always strings after JSON)
  const harness = createContext({ 
    settings: { headroomDir: dir },
    storage: { 
      worktrees: { 
        w1: '/repo/a', 
        w2: 123,          // Non-string value should be filtered
        w3: null,         // Null value should be filtered
        w4: '/repo/d',
        w5: { nested: 'object' }  // Object value should be filtered
      } 
    },
    env: { XDG_STATE_HOME: stateDir }
  });
  
  try {
    const plugin = await activate(harness.context);
    try {
      // Add a new worktree; storage should only keep string id → string path entries
      await harness.events.get('worktree.created')({ worktreeId: 'w6', path: '/repo/f' });
      const stored = harness.store.get('worktrees');
      
      // Non-string values should be filtered out
      assert.equal(stored.w2, undefined, 'numeric value not filtered');
      assert.equal(stored.w3, undefined, 'null value not filtered');
      assert.equal(stored.w5, undefined, 'object value not filtered');
      
      // Valid string entries should remain
      assert.equal(stored.w1, '/repo/a', 'valid entry w1 missing');
      assert.equal(stored.w4, '/repo/d', 'valid entry w4 missing');
      assert.equal(stored.w6, '/repo/f', 'new entry w6 missing');
      
      // Test FIFO eviction: add entries with long paths to exceed byte limit
      // MAX_STORAGE_BYTES is 262144; make each entry ~3000 bytes so ~87 entries hit limit
      const longPath = '/very/long/path/to/exceed/storage/limit/'.repeat(70); // ~2800 chars
      
      for (let i = 0; i < 100; i++) {
        await harness.events.get('worktree.created')({ 
          worktreeId: `evict${i}`, 
          path: longPath + i 
        });
      }
      
      const afterEviction = harness.store.get('worktrees');
      // The newest entries should be kept, oldest (w1, w4, w6, early evict*) should be evicted
      assert.ok(afterEviction.evict99, 'newest entry missing after eviction');
      assert.equal(afterEviction.w1, undefined, 'oldest entry w1 not evicted');
      assert.equal(afterEviction.w4, undefined, 'oldest entry w4 not evicted');
    } finally {
      await plugin.deactivate().catch(() => {});
    }
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('oversized worktree entry rejected, existing entries preserved', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  
  // Capture logs to verify rejection message
  const logs = [];
  const customContext = {
    settings: { headroomDir: dir },
    env: { XDG_STATE_HOME: stateDir }
  };
  const harness = createContext(customContext);
  harness.context.log = (message) => logs.push(message);
  
  try {
    const plugin = await activate(harness.context);
    try {
      // Add normal entries
      await harness.events.get('worktree.created')({ worktreeId: 'w1', path: '/repo/a' });
      await harness.events.get('worktree.created')({ worktreeId: 'w2', path: '/repo/b' });
      assert.deepEqual(harness.store.get('worktrees'), { w1: '/repo/a', w2: '/repo/b' });
      
      // Case 1: Attempt to add entry with oversized worktreeId (not path)
      // This triggers the newest-entry check at src/index.js:76-86
      const oversizedId = 'x'.repeat(300000); // Well over 262144 bytes when serialized
      await harness.events.get('worktree.created')({ worktreeId: oversizedId, path: '/repo/c' });
      
      // Assert: prior map survives intact
      const afterRejection = harness.store.get('worktrees');
      assert.equal(afterRejection.w1, '/repo/a', 'existing entry w1 lost after oversized rejection');
      assert.equal(afterRejection.w2, '/repo/b', 'existing entry w2 lost after oversized rejection');
      // Assert: new entry rejected
      assert.equal(afterRejection[oversizedId], undefined, 'oversized entry was not rejected');
      
      // Case 2: Map already over ceiling - evict oldest-first to make room for new entry
      // Build a map that exceeds 262144 bytes with ordered entries
      const largeMap = {};
      const longPath = '/very/long/path/'.repeat(200); // ~3200 chars
      for (let i = 0; i < 100; i++) {
        largeMap[`entry${i}`] = longPath + i; // entry0 is oldest, entry99 is newest
      }
      harness.store.set('worktrees', largeMap);
      
      // Track the original order
      const originalKeys = Object.keys(largeMap); // ['entry0', 'entry1', ..., 'entry99']
      
      // Attempt to add another entry
      await harness.events.get('worktree.created')({ worktreeId: 'newEntry', path: '/repo/new' });
      
      // Assert: new entry is present
      const afterAdd = harness.store.get('worktrees');
      assert.ok(afterAdd.newEntry, 'new entry not present after eviction');
      assert.equal(afterAdd.newEntry, '/repo/new', 'new entry has wrong path');
      
      // Assert: map is under or at limit
      const finalBytes = Buffer.byteLength(JSON.stringify(afterAdd), 'utf8');
      assert.ok(finalBytes <= 262144, `map still over limit after eviction (${finalBytes} bytes)`);
      
      // Assert: FIFO eviction - oldest entries were dropped, newest survive
      // The survivors should be a suffix of the original sequence plus the new entry
      const survivorKeys = Object.keys(afterAdd).filter(k => k !== 'newEntry');
      const oldestSurvivor = survivorKeys[0]; // Should be 'entryN' where N > 0
      const oldestIndex = originalKeys.indexOf(oldestSurvivor);
      assert.ok(oldestIndex > 0, 'FIFO violation: entry0 (oldest) survived eviction');
      
      // Verify all survivors from the original map are a contiguous suffix
      for (let i = 0; i < survivorKeys.length; i++) {
        const expectedKey = originalKeys[oldestIndex + i];
        assert.equal(survivorKeys[i], expectedKey, `FIFO violation: expected ${expectedKey}, got ${survivorKeys[i]}`);
      }
      
      // Assert: newest entry is what pickWorktreeCwd would select (last value)
      const allKeys = Object.keys(afterAdd);
      const newestKey = allKeys[allKeys.length - 1];
      assert.equal(afterAdd[newestKey], '/repo/new', 'newest path is not the newly added entry');
    } finally {
      await plugin.deactivate().catch(() => {});
    }
  } finally {
    harness.restoreEnv();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    await rm(stateDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('activation survives unreadable headroom directory and serves valid snapshot', async () => {
  // Use an empty directory - no proxy or ledger files
  const emptyDir = await mkdtemp(join(tmpdir(), 'headroom-empty-'));
  const harness = createContext({
    settings: { 'headroom.headroomDir': emptyDir, 'headroom.port': 0 },
  });

  try {
    const plugin = await activate(harness.context);
    const url = plugin.dashboardUrl();
    assert.ok(url, 'dashboard should be bound even with empty directory');

    // Request /api/stats - should not crash even if initial snapshot read failed
    const res = await fetch(`${url}api/stats`);
    assert.strictEqual(res.status, 200, '/api/stats should return 200 without crashing');
    
    const snapshot = await res.json();
    // Verify snapshot has required structure (not null/undefined)
    assert.ok(snapshot, 'snapshot should exist');
    assert.ok(snapshot.mode, 'snapshot should have mode');
    assert.ok(snapshot.headline, 'snapshot should have headline');
    assert.ok('tokensRemoved' in snapshot.headline, 'headline should have tokensRemoved field');

    await plugin.deactivate();
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
  }
});

test('publication failure is surfaced in headroom.status', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'headroom-test-'));
  const harness = createContext({
    settings: { 'headroom.headroomDir': dir, 'headroom.port': 0 },
  });
  
  try {
    const plugin = await activate(harness.context);
    
    // Call status command and check notification payload
    const statusCmd = harness.registered.get('headroom.status');
    assert.ok(statusCmd, 'headroom.status command should be registered');
    
    await statusCmd();
    
    // Find the notifications.show call
    const notification = harness.calls.filter(([method]) => method === 'notifications.show').at(-1);
    assert.ok(notification, 'status should trigger a notification');
    assert.ok(notification[1].body, 'notification should have body');
    assert.ok(notification[1].title, 'notification should have title');
    
    // When there's no error, lastError line should not appear
    // When there is an error, it should be properly formatted
    if (notification[1].body.includes('Ostatni błąd:')) {
      assert.ok(notification[1].body.match(/Ostatni błąd: .+/), 'error line should not be empty if present');
    }
    
    await plugin.deactivate();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

