// test/index.test.js
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import activate from '../src/index.js';

function createContext({ settings = {}, storage = {} } = {}) {
  const registered = new Map();
  const events = new Map();
  const calls = [];
  const store = new Map(Object.entries(storage));
  return {
    registered,
    events,
    calls,
    store,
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
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  try {
    assert.deepEqual([...harness.registered.keys()].sort(), ['headroom.dashboard', 'headroom.savings', 'headroom.status']);
    assert.deepEqual([...harness.events.keys()].sort(), ['worktree.created', 'worktree.removed']);
  } finally {
    await plugin.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('dashboard startuje i oddaje snapshot pod tokenem', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  await writeFile(join(dir, 'proxy_savings.json'), JSON.stringify({
    schema_version: 5,
    lifetime: { tokens_saved: 100, total_input_tokens: 900, compression_savings_usd: 1 },
    by_model: { 'claude-opus-5': { tokens_saved: 100, tool_tokens_saved: 400, total_input_tokens: 900 } },
    lifetime_metrics: { last_activity_at: '2026-08-31T09:00:00Z', prefix_cache: { requests: 10, hit_requests: 5 } },
  }));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  try {
    const response = await fetch(`${plugin.dashboardUrl()}api/stats`);
    const snapshot = await response.json();
    assert.equal(snapshot.headline.tokensRemoved, 500);
  } finally {
    await plugin.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('komenda savings pokazuje notyfikację z liczbami', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  try {
    await harness.registered.get('headroom.savings')({});
    const notification = harness.calls.filter(([method]) => method === 'notifications.show').at(-1);
    assert.ok(notification, 'brak notyfikacji');
    assert.match(notification[1].title, /Headroom/);
  } finally {
    await plugin.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ścieżki worktree ze zdarzeń trafiają do storage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  try {
    await harness.events.get('worktree.created')({ worktreeId: 'w1', path: '/repo/a', branch: 'main' });
    assert.deepEqual(harness.store.get('worktrees'), { w1: '/repo/a' });
    await harness.events.get('worktree.removed')({ worktreeId: 'w1' });
    assert.deepEqual(harness.store.get('worktrees'), {});
  } finally {
    await plugin.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('deactivate zamyka serwer i sprząta plik z URL-em', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  const url = plugin.dashboardUrl();
  await plugin.deactivate();
  await assert.rejects(() => fetch(`${url}api/stats`));
  await rm(dir, { recursive: true, force: true });
});
