// test/host-contract.test.js
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { findOrcaResources, runHarness } from '../tools/harness.mjs';

const MANIFEST = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'));
const DECLARED = MANIFEST.contributes.commands.map((command) => command.id).sort();
const GRANTED = MANIFEST.capabilities.map((entry) => entry.kind);

test('worker rejestruje dokładnie zadeklarowane komendy', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: '/nonexistent/orca', PATH: '', XDG_CONFIG_HOME: '/nonexistent' } });
  try {
    assert.deepEqual([...harness.commands].sort(), DECLARED);
    const urlPath = harness.dashboardUrlPath();
    assert.ok(existsSync(urlPath), 'dashboard.url should exist while harness is active');
  } finally {
    const headroomDir = harness.tempHeadroomDir;
    const stateDir = harness.tempStateDir;
    const urlPath = harness.dashboardUrlPath();
    await harness.shutdown();
    assert.ok(!existsSync(urlPath), 'dashboard.url should be removed after shutdown');
    assert.ok(!existsSync(headroomDir), 'temp headroom dir should be removed after shutdown');
    assert.ok(!existsSync(stateDir), 'temp state dir should be removed after shutdown');
  }
});

test('worker nie woła żadnej metody hosta poza zadeklarowanymi capabilities (no CLI)', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: '', PATH: '', XDG_CONFIG_HOME: '/nonexistent' } });
  try {
    // Exercise all 3 declared commands (no-CLI path for dashboard)
    await harness.invoke('headroom.status', {});
    await harness.invoke('headroom.dashboard', {}); // no CLI found -> notification (line 200-202)
    await harness.invoke('headroom.savings', {});
    // Deliver both declared events with correct payload shape
    await harness.deliver('worktree.created', { worktreeId: 'test-wt', path: '/tmp/test' });
    await harness.deliver('worktree.removed', { worktreeId: 'test-wt' });
    const allowed = new Set(['settings.get', 'settings.set', 'storage.get', 'storage.set', 'storage.delete', 'storage.keys', 'notifications.show', 'workspace.readContext', 'terminal.sendText', 'events.subscribe']);
    for (const method of harness.hostCalls) {
      assert.ok(allowed.has(method), `worker wywołał ${method}, którego nie deklarujemy`);
    }
  } finally {
    await harness.shutdown();
  }
});

test('worker nie woła żadnej metody hosta poza zadeklarowanymi capabilities (with CLI)', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  
  // Create fake orca CLI executable
  const fakeCliDir = mkdtempSync(join(tmpdir(), 'fake-orca-cli-'));
  const fakeCliPath = join(fakeCliDir, 'orca');
  writeFileSync(fakeCliPath, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  
  try {
    const harness = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: fakeCliPath, PATH: '', XDG_CONFIG_HOME: '/nonexistent' } });
    try {
      // Exercise all 3 declared commands (with-CLI path for dashboard)
      await harness.invoke('headroom.status', {});
      await harness.invoke('headroom.dashboard', {}); // CLI found -> openInOrcaBrowser + pickWorktreeCwd (line 203-207)
      await harness.invoke('headroom.savings', {});
      // Deliver both declared events
      await harness.deliver('worktree.created', { worktreeId: 'test-wt-2', path: '/tmp/test2' });
      await harness.deliver('worktree.removed', { worktreeId: 'test-wt-2' });
      const allowed = new Set(['settings.get', 'settings.set', 'storage.get', 'storage.set', 'storage.delete', 'storage.keys', 'notifications.show', 'workspace.readContext', 'terminal.sendText', 'events.subscribe']);
      for (const method of harness.hostCalls) {
        assert.ok(allowed.has(method), `worker wywołał ${method}, którego nie deklarujemy`);
      }
    } finally {
      await harness.shutdown();
    }
  } finally {
    rmSync(fakeCliDir, { recursive: true, force: true });
  }
});

test('keepalive woła hosta w oknie krótszym niż próg reapa', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED, settings: { keepaliveSeconds: 30, orcaCliPath: '', PATH: '', XDG_CONFIG_HOME: '/nonexistent' } });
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
  
  const harness1 = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: '', PATH: '', XDG_CONFIG_HOME: '/nonexistent' } });
  try {
    const url1Path = harness1.dashboardUrlPath();
    const headroom1Dir = harness1.tempHeadroomDir;
    const state1Dir = harness1.tempStateDir;
    assert.ok(existsSync(url1Path), 'first harness dashboard.url should exist');
    await harness1.invoke('headroom.status', {});
    await harness1.shutdown();
    assert.ok(!existsSync(url1Path), 'first harness dashboard.url should be cleaned up');
    assert.ok(!existsSync(headroom1Dir), 'first harness temp headroom dir should be removed');
    assert.ok(!existsSync(state1Dir), 'first harness temp state dir should be removed');
  } catch (error) {
    await harness1.shutdown().catch(() => {});
    throw error;
  }
  
  const harness2 = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: '', PATH: '', XDG_CONFIG_HOME: '/nonexistent' } });
  try {
    const url2Path = harness2.dashboardUrlPath();
    const headroom2Dir = harness2.tempHeadroomDir;
    const state2Dir = harness2.tempStateDir;
    assert.ok(existsSync(url2Path), 'second harness dashboard.url should exist');
    assert.notEqual(url2Path, harness1.dashboardUrlPath(), 'each harness should have isolated state directory');
    await harness2.invoke('headroom.status', {});
    await harness2.shutdown();
    assert.ok(!existsSync(url2Path), 'second harness dashboard.url should be cleaned up');
    assert.ok(!existsSync(headroom2Dir), 'second harness temp headroom dir should be removed');
    assert.ok(!existsSync(state2Dir), 'second harness temp state dir should be removed');
  } catch (error) {
    await harness2.shutdown().catch(() => {});
    throw error;
  }
});
