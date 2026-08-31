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
    
    // Deliver both declared events and prove they mutate storage
    assert.ok(!harness.store.has('worktrees'), 'worktrees key should not exist before event');
    await harness.deliver('worktree.created', { worktreeId: 'test-wt', path: '/tmp/test' });
    const afterCreate = harness.store.get('worktrees');
    assert.ok(afterCreate && typeof afterCreate === 'object', 'worktree.created should write to storage');
    assert.equal(afterCreate['test-wt'], '/tmp/test', 'worktree.created should store the path');
    
    await harness.deliver('worktree.removed', { worktreeId: 'test-wt' });
    const afterRemove = harness.store.get('worktrees');
    assert.ok(!afterRemove['test-wt'], 'worktree.removed should delete the entry');
    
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
  
  // Create fake orca CLI executable that records its invocation
  const fakeCliDir = mkdtempSync(join(tmpdir(), 'fake-orca-cli-'));
  const fakeCliPath = join(fakeCliDir, 'orca');
  const markerPath = join(fakeCliDir, 'invocation.json');
  const argsFile = `${markerPath}.args`;
  const cwdFile = `${markerPath}.cwd`;
  writeFileSync(fakeCliPath, 
`#!/bin/sh
echo "$@" > "${argsFile}"
pwd > "${cwdFile}"
exit 1
`, { mode: 0o755 });
  
  try {
    const harness = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: fakeCliPath, PATH: '', XDG_CONFIG_HOME: '/nonexistent' } });
    try {
      // Deliver worktree BEFORE dashboard so pickWorktreeCwd finds it
      await harness.deliver('worktree.created', { worktreeId: 'test-wt-2', path: '/tmp/test2' });
      const afterCreate = harness.store.get('worktrees');
      assert.equal(afterCreate['test-wt-2'], '/tmp/test2', 'worktree.created should store the path');
      
      // Exercise commands (dashboard with CLI found -> line 203-207)
      await harness.invoke('headroom.status', {});
      const dashboardResult = await harness.invoke('headroom.dashboard', {});
      await harness.invoke('headroom.savings', {});
      // Prove dashboard called openInOrcaBrowser with the right args
      const argsPath = `${markerPath}.args`;
      const cwdPath = `${markerPath}.cwd`;
      assert.ok(existsSync(argsPath), 'fake CLI should have been invoked');
      const args = readFileSync(argsPath, 'utf8').trim();
      const cwd = readFileSync(cwdPath, 'utf8').trim();
      assert.ok(args.includes('browser goto'), 'should invoke browser goto');
      assert.ok(args.includes('--url'), 'should pass --url flag');
      assert.ok(args.includes('http://127.0.0.1:'), 'should pass dashboard URL');
      assert.equal(cwd, '/tmp/test2', 'should run in worktree directory from pickWorktreeCwd');
      
      // Deliver remove event
      await harness.deliver('worktree.removed', { worktreeId: 'test-wt-2' });
      const afterRemove = harness.store.get('worktrees');
      assert.ok(!afterRemove['test-wt-2'], 'worktree.removed should delete the entry');
      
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
  const harness2 = await runHarness({ resources, capabilities: GRANTED, settings: { orcaCliPath: '', PATH: '', XDG_CONFIG_HOME: '/nonexistent' } });
  
  try {
    // Both harnesses active simultaneously
    const url1Path = harness1.dashboardUrlPath();
    const url2Path = harness2.dashboardUrlPath();
    const headroom1Dir = harness1.tempHeadroomDir;
    const headroom2Dir = harness2.tempHeadroomDir;
    const state1Dir = harness1.tempStateDir;
    const state2Dir = harness2.tempStateDir;
    
    // Prove distinct roots
    assert.notEqual(headroom1Dir, headroom2Dir, 'each harness should have isolated headroom directory');
    assert.notEqual(state1Dir, state2Dir, 'each harness should have isolated state directory');
    assert.notEqual(url1Path, url2Path, 'each harness should have isolated dashboard.url path');
    
    // Both dashboard URLs should exist while active
    assert.ok(existsSync(url1Path), 'first harness dashboard.url should exist while active');
    assert.ok(existsSync(url2Path), 'second harness dashboard.url should exist while active');
    
    // Invoke status to get URLs and prove independent ports
    await harness1.invoke('headroom.status', {});
    await harness2.invoke('headroom.status', {});
    
    const url1Content = readFileSync(url1Path, 'utf8').trim();
    const url2Content = readFileSync(url2Path, 'utf8').trim();
    const port1 = new URL(url1Content).port;
    const port2 = new URL(url2Content).port;
    
    assert.notEqual(port1, port2, 'each harness should bind an independent port');
    assert.ok(Number(port1) > 0, 'first harness port should be valid');
    assert.ok(Number(port2) > 0, 'second harness port should be valid');
    
  } finally {
    // Nested cleanup: always shut down both
    try {
      await harness1.shutdown();
      const url1Path = harness1.dashboardUrlPath();
      const headroom1Dir = harness1.tempHeadroomDir;
      const state1Dir = harness1.tempStateDir;
      assert.ok(!existsSync(url1Path), 'first harness dashboard.url should be removed after shutdown');
      assert.ok(!existsSync(headroom1Dir), 'first harness temp headroom dir should be removed');
      assert.ok(!existsSync(state1Dir), 'first harness temp state dir should be removed');
    } finally {
      await harness2.shutdown();
      const url2Path = harness2.dashboardUrlPath();
      const headroom2Dir = harness2.tempHeadroomDir;
      const state2Dir = harness2.tempStateDir;
      assert.ok(!existsSync(url2Path), 'second harness dashboard.url should be removed after shutdown');
      assert.ok(!existsSync(headroom2Dir), 'second harness temp headroom dir should be removed');
      assert.ok(!existsSync(state2Dir), 'second harness temp state dir should be removed');
    }
  }
});
