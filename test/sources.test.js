import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  aggregateLedger,
  buildProxyView,
  differenceHistory,
  mergeSnapshot,
  parseLedger,
  share,
} from '../src/sources.js';

const PROXY = JSON.parse(readFileSync(new URL('./fixtures/proxy_savings.json', import.meta.url), 'utf8'));
const LEDGER_TEXT = readFileSync(new URL('./fixtures/savings_events.jsonl', import.meta.url), 'utf8');

test('headline to kompresja wiadomości plus deferral narzędzi', () => {
  const view = buildProxyView(PROXY);
  assert.equal(view.tokensRemoved, 3575592); // 475476 + 3100116
  assert.equal(view.inputTokens, 92071738);
  assert.equal(view.compressionUsd, 15.649686);
  assert.equal(view.schemaVersion, 5);
  assert.deepEqual(view.warnings, []);
});

test('modele bez usuniętych tokenów nie zaśmiecają listy, reszta jest malejąco', () => {
  const view = buildProxyView(PROXY);
  assert.deepEqual(view.models.map((row) => row.model), [
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-haiku-4-5',
    'claude-sonnet-4-0',
  ]);
  assert.equal(view.models[0].tokensRemoved, 2847315); // 326243 + 2521072
});

test('nieobsługiwany schemat daje ostrzeżenie, nie wyjątek', () => {
  const view = buildProxyView({ ...PROXY, schema_version: 6 });
  assert.deepEqual(view.warnings, ['schema-mismatch']);
  assert.equal(view.tokensRemoved, 3575592);
});

test('brak pola z dolarem ukrywa dolara, nie podstawia lifetime_metrics', () => {
  const lifetime = { ...PROXY.lifetime };
  delete lifetime.compression_savings_usd;
  const view = buildProxyView({ ...PROXY, lifetime });
  assert.equal(view.compressionUsd, null);
});

test('historia kumulatywna jest różnicowana, pierwszy punkt jest bazą', () => {
  const deltas = differenceHistory(PROXY.history);
  assert.equal(deltas.length, 2);
  assert.equal(deltas[0].tokensRemoved, 200000);
  assert.equal(deltas[1].tokensRemoved, 175476);
  assert.ok(Math.abs(deltas[0].compressionUsd - 6.5) < 1e-9);
});

test('urwana ostatnia linia ledgera jest ignorowana', () => {
  const events = parseLedger(LEDGER_TEXT);
  assert.equal(events.length, 2);
  assert.equal(events[1].saved, 7115);
  assert.equal(events[1].after, 126793);
  assert.equal(events[1].client, 'claude-code');
});

test('doliczane są wyłącznie zdarzenia świeższe niż ostatni flush proxy', () => {
  const snapshot = mergeSnapshot({
    proxy: buildProxyView(PROXY),
    events: parseLedger(LEDGER_TEXT),
    now: Date.parse('2026-08-31T10:50:00Z'),
  });
  assert.equal(snapshot.mode, 'proxy');
  assert.equal(snapshot.headline.liveEvents, 1);
  assert.equal(snapshot.headline.liveTokens, 7115);
  assert.equal(snapshot.headline.tokensRemoved, 3582707); // 3575592 + 7115
  assert.equal(snapshot.headline.inputTokens, 92198531); // 92071738 + 126793
  assert.ok(Math.abs(snapshot.headline.percent - 3.74) < 0.01);
  assert.ok(Math.abs(snapshot.compressionUsd - 15.685261) < 1e-6);
});

test('cache jest osobnym kubełkiem z hit rate', () => {
  const snapshot = mergeSnapshot({ proxy: buildProxyView(PROXY), events: [], now: 0 });
  assert.equal(snapshot.cache.savingsUsd, 376.009024);
  assert.equal(snapshot.cache.hitRequests, 492);
  assert.ok(Math.abs(snapshot.cache.hitRate - 75.46) < 0.01);
});

test('bez proxy wchodzi tryb degradowany z ostrzeżeniem i bez cache', () => {
  const snapshot = mergeSnapshot({
    proxy: null,
    events: parseLedger(LEDGER_TEXT),
    now: Date.parse('2026-08-31T10:50:00Z'),
  });
  assert.equal(snapshot.mode, 'ledger-only');
  assert.deepEqual(snapshot.warnings, ['no-proxy']);
  assert.equal(snapshot.cache, null);
  assert.equal(snapshot.session, null);
  assert.equal(snapshot.headline.tokensRemoved, 9115); // 2000 + 7115
});

test('zdarzenia starsze niż okno retencji nie wchodzą do trybu degradowanego', () => {
  const view = aggregateLedger(parseLedger(LEDGER_TEXT), {
    now: Date.parse('2026-10-31T00:00:00Z'),
    windowDays: 30,
  });
  assert.equal(view.tokensRemoved, 0);
  assert.deepEqual(view.models, []);
});

test('share zwraca null zamiast dzielić przez zero', () => {
  assert.equal(share(0, 0), null);
  assert.equal(share(1, 1), 50);
});
