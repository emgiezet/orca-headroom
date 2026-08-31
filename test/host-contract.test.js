// test/host-contract.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { findOrcaResources, runHarness } from '../tools/harness.mjs';

const MANIFEST = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'));
const DECLARED = MANIFEST.contributes.commands.map((command) => command.id).sort();
const GRANTED = MANIFEST.capabilities.map((entry) => entry.kind);

test('worker rejestruje dokładnie zadeklarowane komendy', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED });
  try {
    assert.deepEqual([...harness.commands].sort(), DECLARED);
  } finally {
    await harness.shutdown();
  }
});

test('worker nie woła żadnej metody hosta poza zadeklarowanymi capabilities', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED });
  try {
    await harness.invoke('headroom.status', {});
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
  const harness = await runHarness({ resources, capabilities: GRANTED, settings: { keepaliveSeconds: 30 } });
  try {
    const before = harness.hostCalls.filter((method) => method === 'settings.get').length;
    await new Promise((resolve) => setTimeout(resolve, 32_000));
    const after = harness.hostCalls.filter((method) => method === 'settings.get').length;
    assert.ok(after > before, 'keepalive nie strzelił w 32 s');
  } finally {
    await harness.shutdown();
  }
});
