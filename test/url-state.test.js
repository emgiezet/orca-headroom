// test/url-state.test.js
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { dashboardUrlPath, removeDashboardUrl, stateDir, writeDashboardUrl } from '../src/url-state.js';

test('XDG_STATE_HOME jest respektowany, z fallbackiem na ~/.local/state', () => {
  assert.equal(stateDir({ XDG_STATE_HOME: '/xdg' }), join('/xdg', 'orca-headroom'));
  assert.equal(stateDir({ XDG_STATE_HOME: '   ' }).endsWith(join('.local', 'state', 'orca-headroom')), true);
  assert.equal(stateDir({}).endsWith(join('.local', 'state', 'orca-headroom')), true);
});

test('URL zapisywany jest z trybem 0600 i usuwalny idempotentnie', async () => {
  const base = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const env = { XDG_STATE_HOME: base };
  try {
    const path = await writeDashboardUrl('http://127.0.0.1:45123/d/abc', env);
    assert.equal(path, dashboardUrlPath(env));
    assert.equal((await readFile(path, 'utf8')).trim(), 'http://127.0.0.1:45123/d/abc');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await removeDashboardUrl(env);
    await removeDashboardUrl(env); // drugi raz nie może rzucić
    await assert.rejects(() => stat(path));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
