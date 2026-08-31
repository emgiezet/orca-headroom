import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const MANIFEST = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'));

function findOrcaResources() {
  const validateCandidate = (path) => {
    const schemaPath = join(path, 'app.asar.unpacked', 'out', 'shared', 'plugins', 'plugin-manifest.js');
    return existsSync(schemaPath);
  };

  if (process.env.ORCA_RESOURCES && validateCandidate(process.env.ORCA_RESOURCES)) {
    return process.env.ORCA_RESOURCES;
  }

  const mounts = readdirSync('/tmp').filter((name) => name.startsWith('.mount_Orca'));
  for (const mount of mounts) {
    const candidate = join('/tmp', mount, 'resources');
    if (existsSync(candidate) && validateCandidate(candidate)) return candidate;
  }

  const local = join(homedir(), 'Applications', 'orca', 'resources');
  return existsSync(local) && validateCandidate(local) ? local : null;
}

test('manifest deklaruje dokładnie te capabilities, których używamy', () => {
  assert.deepEqual(
    MANIFEST.capabilities.map((entry) => entry.kind).sort(),
    ['events:subscribe', 'notifications:show', 'settings:own', 'storage', 'terminal:send', 'workspace:read'],
  );
  assert.equal(MANIFEST.pluginApi, 1);
  assert.equal(MANIFEST.engines.orca, '>=1.4.192');
  assert.equal(MANIFEST.main, 'src/index.js');
  assert.equal(MANIFEST.contributes.panels.length, 1);
  assert.equal(MANIFEST.contributes.panels[0].entry, 'panel/index.html');
  assert.deepEqual(
    MANIFEST.contributes.commands.map((command) => command.id),
    ['headroom.dashboard', 'headroom.savings', 'headroom.status'],
  );
});

test('manifest przechodzi walidację schematem z zainstalowanej Orki', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const schemaPath = join(resources, 'app.asar.unpacked', 'out', 'shared', 'plugins', 'plugin-manifest.js');
  const require = createRequire(import.meta.url);
  const module = require(schemaPath);
  const parse = module.parsePluginManifest ?? module.default?.parsePluginManifest;
  if (typeof parse !== 'function') return t.skip('parsePluginManifest not exported by this Orca build');
  const result = parse(MANIFEST);
  assert.equal(result.ok, true, result.ok ? '' : `manifest rejected: ${result.error}`);
});