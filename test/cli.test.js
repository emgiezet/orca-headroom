// test/cli.test.js
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';

import { findOrcaCli, openInOrcaBrowser } from '../src/cli.js';

test('ustawienie ma pierwszeństwo nad PATH i shimem', () => {
  const found = findOrcaCli({
    settingPath: '/opt/orca',
    env: { PATH: '/usr/bin', XDG_CONFIG_HOME: '/cfg' },
    exists: () => true,
  });
  assert.equal(found, '/opt/orca');
});

test('PATH jest przeszukiwany przed shimem', () => {
  const found = findOrcaCli({
    env: { PATH: ['/a', '/b'].join(':'), XDG_CONFIG_HOME: '/cfg' },
    exists: (path) => path === '/b/orca',
  });
  assert.equal(found, '/b/orca');
});

test('shim jest ostatnią deską ratunku', () => {
  const shim = join('/cfg', 'orca', 'linux-orca-cli-shim', 'orca');
  const found = findOrcaCli({ env: { PATH: '/a', XDG_CONFIG_HOME: '/cfg' }, exists: (path) => path === shim });
  assert.equal(found, shim);
});

test('brak CLI zwraca null, nie wyjątek', () => {
  assert.equal(findOrcaCli({ env: { PATH: '/a' }, exists: () => false }), null);
});

test('otwarcie dashboardu woła orca browser goto z cwd worktree', async () => {
  const calls = [];
  const spawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setTimeout(() => child.emit('close', 0), 5);
    return child;
  };
  const result = await openInOrcaBrowser({
    cliPath: '/opt/orca',
    url: 'http://127.0.0.1:45123/d/abc/',
    cwd: '/home/mgz/workspace/repo',
    spawnFn,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls[0].command, '/opt/orca');
  assert.deepEqual(calls[0].args, ['browser', 'goto', '--url', 'http://127.0.0.1:45123/d/abc/']);
  assert.equal(calls[0].options.cwd, '/home/mgz/workspace/repo');
});

test('niezerowy kod wyjścia wraca jako błąd z treścią stderr', async () => {
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setTimeout(() => {
      child.stderr.emit('data', Buffer.from('Orca is not running'));
      child.emit('close', 1);
    }, 5);
    return child;
  };
  const result = await openInOrcaBrowser({ cliPath: '/opt/orca', url: 'http://x/', spawnFn });
  assert.equal(result.ok, false);
  assert.match(result.error, /Orca is not running/);
});
