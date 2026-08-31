// test/host-contract.test.js
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import test from 'node:test';

import { findOrcaResources, runHarness } from '../tools/harness.mjs';

const MANIFEST = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'));
const DECLARED = MANIFEST.contributes.commands.map((command) => command.id).sort();
const GRANTED = MANIFEST.capabilities.map((entry) => entry.kind);

test('worker rejestruje dokładnie zadeklarowane komendy', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: '/nonexistent/orca' } });
  try {
    assert.deepEqual([...harness.commands].sort(), DECLARED);
    const urlPath = harness.dashboardUrlPath();
    assert.ok(existsSync(urlPath), 'dashboard.url should exist while harness is active');
  } finally {
    const urlPath = harness.dashboardUrlPath();
    await harness.shutdown();
    assert.ok(!existsSync(urlPath), 'dashboard.url should be removed after shutdown');
  }
});

test('worker nie woła żadnej metody hosta poza zadeklarowanymi capabilities', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: '/nonexistent/orca' } });
  try {
    // Exercise all 3 declared commands
    await harness.invoke('headroom.status', {});
    await harness.invoke('headroom.dashboard', {});
    await harness.invoke('headroom.savings', {});
    // Deliver both declared events
    await harness.deliver('worktree.created', { id: 'test-wt', path: '/tmp/test' });
    await harness.deliver('worktree.removed', { id: 'test-wt' });
    const allowed = new Set(['settings.get', 'settings.set', 'storage.get', 'storage.set', 'storage.delete', 'storage.keys', 'notifications.show', 'workspace.readContext', 'terminal.sendText', 'events.subscribe']);
    for (const method of harness.hostCalls) {
      assert.ok(allowed.has(method), `worker wywołał ${method}, którego nie deklarujemy`);
    }
  } finally {
    await harness.shutdown();
  }
});

test('keepalive woła hosta w oknie krótszym niż próg reapa', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED, settings: { keepaliveSeconds: 30, orcaCliPath: '/nonexistent/orca' } });
  try {
    const before = harness.hostCalls.filter((method) => method === 'settings.get').length;
    await new Promise((resolve) => setTimeout(resolve, 32_000));
    const after = harness.hostCalls.filter((method) => method === 'settings.get').length;
    assert.ok(after > before, 'keepalive nie strzelił w 32 s');
  } finally {
    await harness.shutdown();
  }
});

test('harness może uruchomić workera dwukrotnie bez kolizji portów ani plików', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  
  const harness1 = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: '/nonexistent/orca' } });
  const url1Path = harness1.dashboardUrlPath();
  assert.ok(existsSync(url1Path), 'first harness dashboard.url should exist');
  await harness1.invoke('headroom.status', {});
  await harness1.shutdown();
  assert.ok(!existsSync(url1Path), 'first harness dashboard.url should be cleaned up');
  
  const harness2 = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: '/nonexistent/orca' } });
  const url2Path = harness2.dashboardUrlPath();
  assert.ok(existsSync(url2Path), 'second harness dashboard.url should exist');
  assert.notEqual(url1Path, url2Path, 'each harness should have isolated state directory');
  await harness2.invoke('headroom.status', {});
  await harness2.shutdown();
  assert.ok(!existsSync(url2Path), 'second harness dashboard.url should be cleaned up');
});
