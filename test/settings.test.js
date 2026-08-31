// test/settings.test.js
import assert from 'node:assert/strict';
import test from 'node:test';

import { SETTING_DEFAULTS, normalizeSettings } from '../src/settings.js';

test('śmieci wracają do domyślnych', () => {
  assert.deepEqual(normalizeSettings(undefined), { ...SETTING_DEFAULTS });
  assert.deepEqual(normalizeSettings(null), { ...SETTING_DEFAULTS });
  assert.deepEqual(normalizeSettings('nonsense'), { ...SETTING_DEFAULTS });
  assert.deepEqual(normalizeSettings({ pollSeconds: 'often' }), { ...SETTING_DEFAULTS });
});

test('keepalive nigdy nie przekracza progu reapa hosta', () => {
  assert.equal(normalizeSettings({ keepaliveSeconds: 9999 }).keepaliveSeconds, 240);
  assert.equal(normalizeSettings({ keepaliveSeconds: 1 }).keepaliveSeconds, 30);
  assert.equal(normalizeSettings({ keepaliveSeconds: 200 }).keepaliveSeconds, 200);
});

test('polling i port są zaciskane do sensownych zakresów', () => {
  assert.equal(normalizeSettings({ pollSeconds: 0 }).pollSeconds, 1);
  assert.equal(normalizeSettings({ pollSeconds: 3600 }).pollSeconds, 60);
  assert.equal(normalizeSettings({ port: -1 }).port, 0);
  assert.equal(normalizeSettings({ port: 70000 }).port, 0);
  assert.equal(normalizeSettings({ port: 45999 }).port, 45999);
});

test('ścieżki są przycinane, a puste traktowane jak brak', () => {
  assert.equal(normalizeSettings({ orcaCliPath: '  /usr/bin/orca  ' }).orcaCliPath, '/usr/bin/orca');
  assert.equal(normalizeSettings({ orcaCliPath: '   ' }).orcaCliPath, '');
  assert.equal(normalizeSettings({ headroomDir: '~/.headroom-alt' }).headroomDir, '~/.headroom-alt');
});
