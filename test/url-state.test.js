// test/url-state.test.js
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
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
    // Pre-create file with loose permissions to verify chmod is applied
    const dir = stateDir(env);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const path = dashboardUrlPath(env);
    await writeFile(path, 'old content\n');
    await chmod(path, 0o666);
    assert.equal((await stat(path)).mode & 0o777, 0o666, 'precondition: file starts with 0o666');
    
    // Write should tighten to 0o600
    const returnedPath = await writeDashboardUrl('http://127.0.0.1:45123/d/abc', env);
    assert.equal(returnedPath, path);
    assert.equal((await readFile(path, 'utf8')).trim(), 'http://127.0.0.1:45123/d/abc');
    assert.equal((await stat(path)).mode & 0o777, 0o600, 'file must be 0o600 after write');
    
    // Verify directory mode
    assert.equal((await stat(dir)).mode & 0o777, 0o700, 'state directory must be 0o700');
    
    // Idempotent removal
    await removeDashboardUrl(env);
    await removeDashboardUrl(env); // drugi raz nie może rzucić
    await assert.rejects(() => stat(path));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
