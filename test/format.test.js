// test/format.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildProxyView, mergeSnapshot, parseLedger } from '../src/sources.js';
import { formatPercent, formatStatus, formatSummary, formatTokens, formatUsd } from '../src/format.js';

const PROXY = JSON.parse(readFileSync(new URL('./fixtures/proxy_savings.json', import.meta.url), 'utf8'));
const LEDGER = parseLedger(readFileSync(new URL('./fixtures/savings_events.jsonl', import.meta.url), 'utf8'));
const SNAPSHOT = mergeSnapshot({ proxy: buildProxyView(PROXY), events: LEDGER, now: Date.parse('2026-08-31T10:50:00Z') });

test('tokeny skracane są czytelnie', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(12345), '12.3 K');
  assert.equal(formatTokens(3582707), '3.58 M');
  assert.equal(formatTokens(1234567890), '1.23 B');
});

test('brakujące wartości nie udają zer', () => {
  assert.equal(formatUsd(null), null);
  assert.equal(formatPercent(null), null);
  assert.equal(formatUsd(15.649686), '$15.65');
  assert.equal(formatPercent(3.7405), '3.74%');
});

test('podsumowanie mieści się w limitach notyfikacji i nie miesza cache z kompresją', () => {
  const { title, body } = formatSummary(SNAPSHOT);
  assert.ok(title.length <= 120, `title too long: ${title.length}`);
  assert.ok(body.length <= 1000, `body too long: ${body.length}`);
  assert.match(title, /3\.58 M/);
  assert.match(body, /kompresja/i);
  assert.match(body, /cache/i);
  assert.ok(!/^Headroom saved you \$376/.test(title), 'cache nie może udawać zasługi kompresji');
});

test('podsumowanie bez danych mówi wprost, że danych nie ma', () => {
  const empty = mergeSnapshot({ proxy: null, events: [], now: 0 });
  const { body } = formatSummary(empty);
  assert.match(body, /nie zapisał/i);
  assert.ok(!/\b0 tokenów\b/.test(body), 'brak danych to nie zero tokenów');
});

test('status wymienia port, URL, CLI i wiek pliku', () => {
  const { body } = formatStatus({
    snapshot: SNAPSHOT,
    url: 'http://127.0.0.1:45123/d/abc',
    port: 45123,
    cliPath: '/usr/bin/orca',
    lastError: null,
    now: Date.parse('2026-08-31T10:50:00Z'),
  });
  assert.match(body, /45123/);
  assert.match(body, /\/usr\/bin\/orca/);
  assert.match(body, /schema 5/);
});
