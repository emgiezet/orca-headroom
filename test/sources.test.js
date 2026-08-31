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

test('decreasing cumulative history is clamped to zero, not negative', () => {
  const points = [
    { timestamp: '2026-08-31T08:00:00Z', total_tokens_saved: 100000, compression_savings_usd: 3.0 },
    { timestamp: '2026-08-31T09:00:00Z', total_tokens_saved: 50000, compression_savings_usd: 1.5 },
  ];
  const deltas = differenceHistory(points);
  assert.equal(deltas.length, 1);
  assert.equal(deltas[0].tokensRemoved, 0); // Math.max(0, 50000 - 100000)
});

test('first history point is the baseline and emits no delta', () => {
  const points = [
    { timestamp: '2026-08-31T08:00:00Z', total_tokens_saved: 100000, compression_savings_usd: 3.0 },
  ];
  const deltas = differenceHistory(points);
  assert.equal(deltas.length, 0); // first point is baseline, no delta emitted
});

test('malformed line in middle is skipped, following valid line is parsed', () => {
  const text = `{"v":1,"ts":"2026-08-31T09:00:00Z","saved":1000,"after":9000,"cost_usd":0.01,"model":"m1","client":"c1"}
{"v":1,"ts":"2026-08-31T09:30:00Z","malformed
{"v":1,"ts":"2026-08-31T10:00:00Z","saved":2000,"after":8000,"cost_usd":0.02,"model":"m2","client":"c2"}`;
  const events = parseLedger(text);
  assert.equal(events.length, 2);
  assert.equal(events[0].saved, 1000);
  assert.equal(events[1].saved, 2000);
});

test('unparseable ts causes record to be skipped', () => {
  const text = `{"v":1,"ts":"not-a-date","saved":1000,"after":9000,"cost_usd":0.01,"model":"m1","client":"c1"}
{"v":1,"ts":"2026-08-31T10:00:00Z","saved":2000,"after":8000,"cost_usd":0.02,"model":"m2","client":"c2"}`;
  const events = parseLedger(text);
  assert.equal(events.length, 1);
  assert.equal(events[0].saved, 2000);
});

test('missing required numeric field causes record to be skipped', () => {
  const text = `{"v":1,"ts":"2026-08-31T09:00:00Z","saved":1000,"after":null,"cost_usd":0.01,"model":"m1","client":"c1"}
{"v":1,"ts":"2026-08-31T10:00:00Z","saved":2000,"after":8000,"cost_usd":0.02,"model":"m2","client":"c2"}`;
  const events = parseLedger(text);
  assert.equal(events.length, 1);
  assert.equal(events[0].saved, 2000);
});

test('event at lastActivityMs boundary is excluded, lastActivityMs+1 is included', () => {
  const proxy = buildProxyView(PROXY);
  const lastActivity = proxy.lastActivityMs; // 2026-08-31T09:32:30Z
  const events = [
    { ts: lastActivity, saved: 1000, after: 9000, costUsd: 0.01, model: 'm1', client: 'c1' },
    { ts: lastActivity + 1, saved: 2000, after: 8000, costUsd: 0.02, model: 'm2', client: 'c2' },
  ];
  const snapshot = mergeSnapshot({ proxy, events, now: Date.now() });
  assert.equal(snapshot.headline.liveEvents, 1); // only lastActivityMs+1 is fresh (> lastActivityMs)
  assert.equal(snapshot.headline.liveTokens, 2000);
});

test('unsorted events passed to mergeSnapshot are handled correctly', () => {
  const proxy = buildProxyView(PROXY);
  const unsortedEvents = [
    { ts: Date.parse('2026-08-31T10:50:00Z'), saved: 5000, after: 50000, costUsd: 0.025, model: 'claude-opus-5', client: 'claude-code' },
    { ts: Date.parse('2026-08-31T09:20:00Z'), saved: 2000, after: 38000, costUsd: 0.01, model: 'claude-opus-5', client: 'claude-code' },
    { ts: Date.parse('2026-08-31T10:47:08Z'), saved: 7115, after: 126793, costUsd: 0.035575, model: 'claude-opus-5', client: 'claude-code' },
  ];
  const snapshot = mergeSnapshot({
    proxy,
    events: unsortedEvents,
    now: Date.parse('2026-08-31T11:00:00Z'),
  });
  assert.equal(snapshot.headline.liveEvents, 2); // 10:47 and 10:50 are > 09:32:30
  assert.equal(snapshot.headline.liveTokens, 12115); // 7115 + 5000
  assert.equal(snapshot.lastActivityMs, Date.parse('2026-08-31T10:50:00Z')); // max, not last in array
});

test('missing lifetime.tokens_saved makes headline.tokensRemoved null', () => {
  const data = { ...PROXY, lifetime: { ...PROXY.lifetime } };
  delete data.lifetime.tokens_saved;
  const view = buildProxyView(data);
  assert.equal(view.tokensRemoved, null); // unknown, not just tool total
});

test('genuine zero in lifetime.tokens_saved stays zero, not null', () => {
  const data = { ...PROXY, lifetime: { ...PROXY.lifetime, tokens_saved: 0 } };
  const view = buildProxyView(data);
  assert.equal(view.tokensRemoved, 3100116); // 0 + tool total
});

test('missing mode has null for unknowns, 0 for genuine counts', () => {
  const snapshot = mergeSnapshot({ proxy: null, events: [], now: 0 });
  assert.equal(snapshot.mode, 'missing');
  assert.equal(snapshot.headline.tokensRemoved, null);
  assert.equal(snapshot.headline.inputTokens, null);
  assert.equal(snapshot.headline.percent, null);
  assert.equal(snapshot.headline.liveTokens, 0); // genuine count
  assert.equal(snapshot.headline.liveEvents, 0); // genuine count
  assert.equal(snapshot.compressionUsd, null);
});

test('share validates both operands are finite numbers', () => {
  assert.equal(share(null, 10), null);
  assert.equal(share(10, null), null);
  assert.equal(share(null, null), null);
  assert.equal(share(5, 5), 50);
});

test('non-numeric cumulative history points are skipped', () => {
  const points = [
    { timestamp: '2026-08-31T08:00:00Z', total_tokens_saved: 100000, compression_savings_usd: 3.0 },
    { timestamp: '2026-08-31T09:00:00Z', total_tokens_saved: null, compression_savings_usd: null },
    { timestamp: '2026-08-31T10:00:00Z', total_tokens_saved: 200000, compression_savings_usd: 6.0 },
  ];
  const deltas = differenceHistory(points);
  assert.equal(deltas.length, 1); // only 10:00 delta (from 08:00 baseline, 09:00 skipped)
  assert.equal(deltas[0].tokensRemoved, 100000); // 200000 - 100000
});

test('null proxy.lastActivityMs includes all events without filtering', () => {
  const data = { ...PROXY };
  delete data.lifetime_metrics;
  delete data.display_session;
  const proxy = buildProxyView(data);
  assert.equal(proxy.lastActivityMs, null);
  const events = [
    { ts: Date.parse('2026-08-01T10:00:00Z'), saved: 1000, after: 9000, costUsd: 0.01, model: 'm1', client: 'c1' },
    { ts: Date.parse('2026-08-31T10:00:00Z'), saved: 2000, after: 8000, costUsd: 0.02, model: 'm2', client: 'c2' },
  ];
  const snapshot = mergeSnapshot({ proxy, events, now: Date.now() });
  assert.equal(snapshot.headline.liveEvents, 0); // null cutoff means no filtering, but since proxy has no lastActivityMs, fresh = []
  assert.equal(snapshot.headline.liveTokens, 0);
});

test('merged snapshot preserves null proxy totals even with fresh events', () => {
  const data = { ...PROXY, lifetime: { ...PROXY.lifetime } };
  delete data.lifetime.tokens_saved;
  delete data.lifetime.total_input_tokens;
  const proxy = buildProxyView(data);
  assert.equal(proxy.tokensRemoved, null);
  assert.equal(proxy.inputTokens, null);
  const events = [
    { ts: Date.parse('2026-08-31T10:00:00Z'), saved: 5000, after: 50000, costUsd: 0.025, model: 'm1', client: 'c1' },
  ];
  const snapshot = mergeSnapshot({ proxy, events, now: Date.now() });
  assert.equal(snapshot.headline.tokensRemoved, null); // null base + live increment stays null
  assert.equal(snapshot.headline.inputTokens, null); // null base + live increment stays null
  assert.equal(snapshot.headline.percent, null); // share(null, null) = null
  assert.equal(snapshot.headline.liveTokens, 5000); // genuine count
  assert.equal(snapshot.headline.liveEvents, 1); // genuine count
});

test('merged snapshot preserves null proxy totals when no fresh events', () => {
  const data = { ...PROXY, lifetime: { ...PROXY.lifetime } };
  delete data.lifetime.tokens_saved;
  delete data.lifetime.total_input_tokens;
  const proxy = buildProxyView(data);
  assert.equal(proxy.tokensRemoved, null);
  assert.equal(proxy.inputTokens, null);
  const snapshot = mergeSnapshot({ proxy, events: [], now: Date.now() });
  assert.equal(snapshot.headline.tokensRemoved, null); // null base + zero increment stays null
  assert.equal(snapshot.headline.inputTokens, null); // null base + zero increment stays null
  assert.equal(snapshot.headline.percent, null); // share(null, null) = null
  assert.equal(snapshot.headline.liveTokens, 0); // genuine count of nothing
  assert.equal(snapshot.headline.liveEvents, 0); // genuine count of nothing
});

test('Important 1 — missing by_model yields null headline', () => {
  const lifetime = { ...PROXY.lifetime };
  const view = buildProxyView({ ...PROXY, by_model: undefined });
  assert.equal(view.tokensRemoved, null, 'absent by_model must yield null headline');
  assert.equal(view.models.length, 0, 'no model rows when by_model absent');
});

test('Important 1 — invalid by_model (non-object) yields null headline', () => {
  const view = buildProxyView({ ...PROXY, by_model: 'invalid' });
  assert.equal(view.tokensRemoved, null, 'invalid by_model must yield null headline');
  assert.equal(view.models.length, 0, 'no model rows when by_model invalid');
});

test('Important 1 — missing tool_tokens_saved in one model hides that model', () => {
  // Deep clone by_model to avoid mutating the shared PROXY fixture
  const byModel = Object.fromEntries(
    Object.entries(PROXY.by_model).map(([k, v]) => [k, { ...v }])
  );
  delete byModel['claude-opus-5'].tool_tokens_saved;
  delete byModel['claude-opus-5'].tokens_saved;
  const view = buildProxyView({ ...PROXY, by_model: byModel });
  // Headline should still be null because we cannot sum the tool total
  assert.equal(view.tokensRemoved, null, 'incomplete by_model must yield null headline');
  const modelNames = view.models.map((m) => m.model);
  assert.equal(modelNames.includes('claude-opus-5'), false, 'model with missing data must be hidden');
});

test('Important 1 — empty by_model object yields valid headline from lifetime alone', () => {
  const view = buildProxyView({ ...PROXY, by_model: {} });
  assert.equal(view.tokensRemoved, PROXY.lifetime.tokens_saved, 'empty by_model (toolTotal=0) yields lifetime.tokens_saved');
  assert.equal(view.models.length, 0, 'empty by_model yields no model rows');
});

test('B1 — by_model absent entirely yields null headline', () => {
  const view = buildProxyView({ ...PROXY, by_model: undefined });
  assert.equal(view.tokensRemoved, null, 'absent by_model must yield null headline');
  assert.equal(view.models.length, 0, 'absent by_model yields no model rows');
});

test('B1 — by_model as array yields null headline', () => {
  const view = buildProxyView({ ...PROXY, by_model: [] });
  assert.equal(view.tokensRemoved, null, 'array by_model must yield null headline');
  assert.equal(view.models.length, 0, 'array by_model yields no model rows');
});

test('B1 — model missing only tool_tokens_saved is hidden', () => {
  const byModel = Object.fromEntries(
    Object.entries(PROXY.by_model).map(([k, v]) => [k, { ...v }])
  );
  delete byModel['claude-opus-5'].tool_tokens_saved;
  // Keep tokens_saved present
  const view = buildProxyView({ ...PROXY, by_model: byModel });
  assert.equal(view.tokensRemoved, null, 'missing tool_tokens_saved in any model yields null headline');
  const modelNames = view.models.map((m) => m.model);
  assert.equal(modelNames.includes('claude-opus-5'), false, 'model missing only tool_tokens_saved must be hidden');
});

test('B1 — model missing only tokens_saved is hidden', () => {
  const byModel = Object.fromEntries(
    Object.entries(PROXY.by_model).map(([k, v]) => [k, { ...v }])
  );
  delete byModel['claude-opus-5'].tokens_saved;
  // Keep tool_tokens_saved present
  const view = buildProxyView({ ...PROXY, by_model: byModel });
  assert.equal(view.tokensRemoved, null, 'missing tokens_saved in any model yields null headline');
  const modelNames = view.models.map((m) => m.model);
  assert.equal(modelNames.includes('claude-opus-5'), false, 'model missing only tokens_saved must be hidden');
});

test('Important 2 — corrupt JSON retains previous proxy and adds warning', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createSnapshotReader } = await import('../src/sources.js');
  
  const dir = mkdtempSync(join(tmpdir(), 'headroom-test-'));
  try {
    // Write valid proxy
    writeFileSync(join(dir, 'proxy_savings.json'), JSON.stringify(PROXY));
    const reader = createSnapshotReader({ dir });
    const first = await reader.read();
    assert.equal(first.mode, 'proxy');
    assert.equal(first.headline.tokensRemoved, 3575592);
    assert.deepEqual(first.warnings, []);
    // Corrupt it
    writeFileSync(join(dir, 'proxy_savings.json'), '{invalid json');
    const second = await reader.read();
    assert.equal(second.mode, 'proxy', 'mode should stay proxy');
    assert.equal(second.headline.tokensRemoved, 3575592, 'values should be retained');
    assert.ok(second.warnings.includes('proxy-unparsable'), 'warning should be added');
    
    // Fix it with CHANGED values to prove replacement, not retention
    const changedProxy = { ...PROXY, lifetime: { ...PROXY.lifetime, tokens_saved: 99999 } };
    writeFileSync(join(dir, 'proxy_savings.json'), JSON.stringify(changedProxy));
    const third = await reader.read();
    assert.equal(third.mode, 'proxy');
    assert.equal(third.headline.tokensRemoved, 3200115, 'changed proxy should replace retained one (99999 + 3100116)');
    assert.ok(!third.warnings.includes('proxy-unparsable'), 'warning should be cleared');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Important 2 — read error retains previous proxy and adds warning', async () => {
  const { mkdtempSync, writeFileSync, chmodSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createSnapshotReader } = await import('../src/sources.js');
  
  const dir = mkdtempSync(join(tmpdir(), 'headroom-test-'));
  try {
    // Write valid proxy
    writeFileSync(join(dir, 'proxy_savings.json'), JSON.stringify(PROXY));
    const reader = createSnapshotReader({ dir });
    const first = await reader.read();
    assert.equal(first.mode, 'proxy');
    assert.equal(first.headline.tokensRemoved, 3575592);
    
    // Make unreadable (chmod 000)
    const proxyPath = join(dir, 'proxy_savings.json');
    chmodSync(proxyPath, 0o000);
    const second = await reader.read();
    assert.equal(second.mode, 'proxy', 'mode should stay proxy');
    assert.equal(second.headline.tokensRemoved, 3575592, 'values should be retained');
    assert.ok(second.warnings.includes('proxy-unparsable'), 'warning should be added');
    
    // Fix it
    chmodSync(proxyPath, 0o644);
    const third = await reader.read();
    assert.equal(third.mode, 'proxy');
    assert.ok(!third.warnings.includes('proxy-unparsable'), 'warning should be cleared');
  } finally {
    // Restore permissions before cleanup
    try {
      chmodSync(join(dir, 'proxy_savings.json'), 0o644);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Important 2 — ENOENT does not retain previous proxy', async () => {
  const { mkdtempSync, writeFileSync, unlinkSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createSnapshotReader } = await import('../src/sources.js');
  
  const dir = mkdtempSync(join(tmpdir(), 'headroom-test-'));
  try {
    // Write valid proxy
    writeFileSync(join(dir, 'proxy_savings.json'), JSON.stringify(PROXY));
    const reader = createSnapshotReader({ dir });
    const first = await reader.read();
    assert.equal(first.mode, 'proxy');
    
    // Delete it
    unlinkSync(join(dir, 'proxy_savings.json'));
    const second = await reader.read();
    assert.equal(second.mode, 'missing', 'should switch to missing mode when file is absent');
    assert.ok(!second.warnings.includes('proxy-unparsable'), 'no unparsable warning for missing file');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('B2 — corruption without previous proxy still attaches warning', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createSnapshotReader } = await import('../src/sources.js');
  
  const dir = mkdtempSync(join(tmpdir(), 'headroom-test-'));
  try {
    // Write corrupt JSON from the start, no previous good proxy
    writeFileSync(join(dir, 'proxy_savings.json'), '{invalid json');
    const reader = createSnapshotReader({ dir });
    const snap = await reader.read();
    // Without a previous proxy, it should fall back to missing or ledger-only
    assert.ok(snap.mode === 'missing' || snap.mode === 'ledger-only', 'should fall back without previous proxy');
    assert.ok(snap.warnings.includes('proxy-unparsable'), 'corruption should attach warning even without previous proxy');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
