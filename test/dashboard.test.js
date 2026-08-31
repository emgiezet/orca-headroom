// test/dashboard.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const HTML = readFileSync(new URL('../src/dashboard/index.html', import.meta.url), 'utf8');
const JS = readFileSync(new URL('../src/dashboard/app.js', import.meta.url), 'utf8');

test('dashboard nie ładuje niczego z sieci poza własnym originem', () => {
  assert.equal(/https?:\/\/(?!127\.0\.0\.1)/.test(HTML), false, 'zewnętrzny URL w HTML');
  assert.equal(/https?:\/\/(?!127\.0\.0\.1)/.test(JS), false, 'zewnętrzny URL w JS');
  assert.equal(/<script[^>]+src=/.test(HTML.replace('src="app.js"', '')), false, 'zewnętrzny skrypt');
});

test('dashboard konsumuje SSE i endpoint statystyk relatywnie', () => {
  assert.match(JS, /EventSource\('api\/stream'\)|EventSource\("api\/stream"\)/);
  assert.match(JS, /['"]api\/stats['"]/);
});

test('gęstość jest pamiętana w localStorage', () => {
  assert.match(JS, /orca-headroom-density/);
});

test('cache jest opisany jako prompt caching providera', () => {
  assert.match(HTML + JS, /prompt caching/i);
});

test('brakujące wartości ukrywają element, nie renderują zera', () => {
  assert.match(JS, /hidden/);
  assert.equal(/\|\|\s*0\b/.test(JS), false, 'fallback na 0 kłamie o brakujących danych');
});
