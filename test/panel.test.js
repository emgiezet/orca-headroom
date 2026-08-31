// test/panel.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const PANEL = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8');

test('panel używa tylko akcji dozwolonych przez mostek', () => {
  const actions = [...PANEL.matchAll(/call\('([a-zA-Z.]+)'/g)].map((match) => match[1]);
  assert.ok(actions.length > 0, 'panel nic nie woła');
  for (const action of actions) {
    assert.ok(
      ['workspace.readContext', 'terminal.sendText', 'notifications.show'].includes(action),
      `${action} nie jest panel-callable`,
    );
  }
});

test('panel nie próbuje sieci ani zewnętrznych zasobów', () => {
  assert.equal(/fetch\(|XMLHttpRequest|EventSource|WebSocket/.test(PANEL), false);
  assert.equal(/<(script|link|img)[^>]+(src|href)="https?:/.test(PANEL), false);
});

test('panel wysyła jednolinijkowiec rozwiązujący URL w chwili uruchomienia', () => {
  assert.match(PANEL, /XDG_STATE_HOME/);
  assert.match(PANEL, /orca browser goto --url/);
  assert.match(PANEL, /dashboard\.url/);
});

test('panel obsługuje utratę sesji i pusty zestaw terminali', () => {
  assert.match(PANEL, /orca-panel-action-result/);
  assert.match(PANEL, /errorCode/);
  assert.match(PANEL, /terminals/);
});

test('panel nie pollinguje hosta', () => {
  assert.equal(/setInterval\(/.test(PANEL), false, 'limit mostka to 30 wiadomości / 10 s');
});
