// test/format.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildProxyView, mergeSnapshot, parseLedger } from '../src/sources.js';
import { formatPercent, formatStatus, formatSummary, formatTokens, formatUsd } from '../src/format.js';

const PROXY = JSON.parse(readFileSync(new URL('./fixtures/proxy_savings.json', import.meta.url), 'utf8'));
const LEDGER = parseLedger(readFileSync(new URL('./fixtures/savings_events.jsonl', import.meta.url), 'utf8'));
const SNAPSHOT = mergeSnapshot({ proxy: buildProxyView(PROXY), events: LEDGER, now: Date.parse('2026-08-31T10:50:00Z') });

test('tokens are formatted readably', () => {
  assert.equal(formatTokens(0), '0');
  assert.equal(formatTokens(999), '999');
  assert.equal(formatTokens(12345), '12.3 K');
  assert.equal(formatTokens(3582707), '3.58 M');
  assert.equal(formatTokens(1234567890), '1.23 B');
});

test('formatTokens returns null for missing values', () => {
  assert.equal(formatTokens(null), null);
  assert.equal(formatTokens(undefined), null);
  assert.equal(formatTokens(NaN), null);
});

test('missing values do not pretend to be zero', () => {
  assert.equal(formatUsd(null), null);
  assert.equal(formatPercent(null), null);
  assert.equal(formatUsd(15.649686), '$15.65');
  assert.equal(formatPercent(3.7405), '3.74%');
});
test('summary fits the notification limits and never conflates cache with compression', () => {
  const { title, body } = formatSummary(SNAPSHOT);
  assert.ok(title.length <= 120, `title too long: ${title.length}`);
  assert.ok(body.length <= 1000, `body too long: ${body.length}`);
  assert.match(title, /3\.58 M/);
  const bodyLines = body.split('\n');
  const compressionLine = bodyLines.find(l => /Compression savings:/i.test(l));
  const cacheLine = bodyLines.find(l => /^Cache \(provider prompt caching/i.test(l));
  assert.ok(compressionLine, 'missing compression line');
  assert.ok(cacheLine, 'missing cache line');
  assert.match(cacheLine, /provider prompt caching, not compression/i, 'cache must have clear attribution');
  assert.notEqual(compressionLine, cacheLine, 'compression and cache must be on separate lines');
  assert.ok(!/cache/i.test(title), 'title must not contain the word cache');
  assert.ok(!/\$/.test(title), 'title must not contain dollar amounts');
  assert.ok(!/376/.test(title), 'title must not contain cache savings amount (376.01)');
});

test('summary with null headline does not pretend to be zero', () => {
  // Proxy mode with null tokensRemoved — producer emits this when lifetime.tokens_saved is unknown
  const proxyWithNullTokens = buildProxyView({
    schema_version: 5,
    lifetime: { total_input_tokens: 10 },
    by_model: {},
  });
  const nullHeadlineProxy = mergeSnapshot({ proxy: proxyWithNullTokens, events: [], now: 1 });
  assert.equal(nullHeadlineProxy.mode, 'proxy', 'test must use proxy mode');
  assert.equal(nullHeadlineProxy.headline.tokensRemoved, null);
  const { title: titleProxy, body: bodyProxy } = formatSummary(nullHeadlineProxy);
  assert.ok(!/\b0 tokens\b/.test(titleProxy), 'title must not pretend zero for null headline in proxy mode');
  assert.ok(!/\b0 tokens\b/.test(bodyProxy), 'body must not pretend zero for null headline in proxy mode');
  assert.match(titleProxy, /no data on removed tokens/, 'title must communicate lack of data');

  // Missing mode should also handle null headline gracefully
  const nullHeadlineMissing = mergeSnapshot({ proxy: null, events: [], now: 1 });
  assert.equal(nullHeadlineMissing.mode, 'missing');
  const { title: titleMissing, body: bodyMissing } = formatSummary(nullHeadlineMissing);
  assert.ok(!/\b0 tokens\b/.test(titleMissing), 'missing mode must not pretend zero');
  assert.ok(!/\b0 tokens\b/.test(bodyMissing), 'missing mode must not pretend zero');
});

test('summary without data says plainly that there is no data', () => {
  const empty = mergeSnapshot({ proxy: null, events: [], now: 0 });
  const { body } = formatSummary(empty);
  assert.match(body, /has not written/i);
  assert.ok(!/\b0 tokens\b/.test(body), 'lack of data is not zero tokens');
});

test('clamp does not leave incomplete surrogate pairs', () => {
  // Compute the actual prefix length (status body without error) to avoid brittleness
  const statusWithoutError = formatStatus({
    snapshot: SNAPSHOT,
    url: 'http://localhost:1234',
    port: 1234,
    cliPath: '/usr/bin/orca',
    headroomDir: '~/.headroom',
    ledgerAhead: false,
    lastError: '',
    now: Date.parse('2026-08-31T10:50:00Z'),
  });
  // The prefix includes all lines except the error, plus "Last error: "
  const prefixLength = statusWithoutError.body.length + '\n'.length + 'Last error: '.length;

  // Case 1: astral pair straddles the cut — high surrogate at index 998
  // Want emoji at index 998, and total length > 1000 to trigger truncation
  // Need (998 - prefixLength) padding chars, then emoji (2 chars), then extra content
  const errorWithAstralAtCut = 'x'.repeat(998 - prefixLength) + '🎉' + 'y'.repeat(10);
  const { body: body1 } = formatStatus({
    snapshot: SNAPSHOT,
    url: 'http://localhost:1234',
    port: 1234,
    cliPath: '/usr/bin/orca',
    headroomDir: '~/.headroom',
    ledgerAhead: false,
    lastError: errorWithAstralAtCut,
    now: Date.parse('2026-08-31T10:50:00Z'),
  });
  assert.ok(body1.isWellFormed(), 'body must be well-formed UTF-16 when astral pair is at cut boundary');
  assert.equal(body1.length, 999, 'body should be 999 chars when pair requires back-off (997 content + ellipsis)');
  assert.ok(body1.endsWith('…'), 'truncated text must end with ellipsis');

  // Case 2: astral pair starts at first excluded code unit (index 999) — should NOT back off
  // Want emoji at 999, plus extra to trigger truncation
  const errorWithAstralAfterCut = 'x'.repeat(999 - prefixLength) + '🎉' + 'y'.repeat(10);
  const { body: body2 } = formatStatus({
    snapshot: SNAPSHOT,
    url: 'http://localhost:1234',
    port: 1234,
    cliPath: '/usr/bin/orca',
    headroomDir: '~/.headroom',
    ledgerAhead: false,
    lastError: errorWithAstralAfterCut,
    now: Date.parse('2026-08-31T10:50:00Z'),
  });
  assert.ok(body2.isWellFormed(), 'body must be well-formed UTF-16 when astral pair is beyond boundary');
  assert.equal(body2.length, 1000, 'body should be 1000 chars when pair starts beyond boundary (999 content + ellipsis, no back-off)');
  assert.ok(body2.endsWith('…'), 'truncated text must end with ellipsis');
});

test('session with tokensSaved but without startedAt does not show "since —"', () => {
  const snapshotWithNullStartedAt = {
    ...SNAPSHOT,
    session: { tokensSaved: 5000, startedAt: null, lastActivityAt: null },
  };
  const { body } = formatSummary(snapshotWithNullStartedAt);
  assert.match(body, /Session:/);
  assert.ok(!/since —/.test(body), 'do not show "since —" when startedAt is null');
  assert.ok(!/since null/.test(body), 'do not show "since null"');
});

test('long summary is truncated to exactly 1000 characters', () => {
  const longStartedAt = '2026-08-31T08:30:00.123456789Z - Sesja rozpoczęta automatycznie po restarcie serwera. Poprzednia sesja została zakończona awaryjnie z powodu błędu segmentacji w module natywnym podczas przetwarzania dużego kontekstu. Administrator został powiadomiony o problemie i zaplanowano audyt stabilności. Ta sesja jest monitorowana pod kątem podobnych anomalii. Dodatkowe informacje diagnostyczne zostały zapisane do logów systemowych dla późniejszej analizy przez zespół inżynieryjny. Zidentyfikowano potencjalną niezgodność z wersją biblioteki kompresji, co może wymagać aktualizacji zależności. Rekomendowane jest przeprowadzenie pełnego testu regresji po zastosowaniu poprawek. System kontynuuje normalną pracę z zachowaniem zwiększonej czujności monitoringu. Backup został wykonany przed restartem. Wszystkie aktywne połączenia zostały zachowane. Metryki wydajności pozostają w normie.';
  const longSnapshot = {
    mode: 'proxy',
    schemaVersion: 5,
    headline: { tokensRemoved: 9876543, inputTokens: 20000000, percent: 49.38, liveTokens: 123456, liveEvents: 42 },
    compressionUsd: 456.78,
    cache: { savingsUsd: 234.56, readTokens: 5000000, requests: 1000, hitRequests: 850, hitRate: 85.0 },
    session: { tokensSaved: 2345678, startedAt: longStartedAt, lastActivityAt: '2026-08-31T10:45:00Z' },
    warnings: ['schema-mismatch'],
    models: {},
    clients: {},
    history: [],
    lastActivityMs: Date.parse('2026-08-31T10:45:00Z'),
    fileMtimeMs: Date.parse('2026-08-31T10:40:00Z'),
    generatedAt: Date.parse('2026-08-31T10:50:00Z'),
  };
  const { body } = formatSummary(longSnapshot);
  const unclampedLines = [
    `Compression savings: $456.78`,
    `Cache (provider prompt caching, not compression): $234.56, hit rate 85.00%`,
    `Session since ${longStartedAt}: 2.35 M tokens`,
    `Added live from the ledger: 123.5 K (42 events)`,
    `Schema 5 — 5 is supported.`,
  ];
  const unclampedBody = unclampedLines.join('\n');
  assert.ok(unclampedBody.length > 1000, `unclamped body should exceed 1000 chars, got ${unclampedBody.length}`);
  assert.equal(body.length, 1000, 'body must be truncated to exactly 1000 characters');
  assert.ok(body.endsWith('…'), 'truncated body must end with ellipsis');
});

test('status lists port, URL, CLI and file age', () => {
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

test('F — status shows configured headroom directory', () => {
  const { body } = formatStatus({
    snapshot: SNAPSHOT,
    url: 'http://127.0.0.1:45123/d/abc',
    port: 45123,
    cliPath: '/usr/bin/orca',
    lastError: null,
    headroomDir: '/custom/headroom/path',
    ledgerAhead: false,
    now: Date.parse('2026-08-31T10:50:00Z'),
  });
  assert.match(body, /Headroom directory: \/custom\/headroom\/path/);
});

test('F — status shows ledger-ahead state', () => {
  const { body } = formatStatus({
    snapshot: SNAPSHOT,
    url: 'http://127.0.0.1:45123/d/abc',
    port: 45123,
    cliPath: '/usr/bin/orca',
    lastError: null,
    headroomDir: '~/.headroom',
    ledgerAhead: true,
    now: Date.parse('2026-08-31T10:50:00Z'),
  });
  assert.match(body, /Ledger ahead of proxy/);
});

test('F — summary without delta', () => {
  const result = formatSummary(SNAPSHOT, null);
  assert.ok(result.title);
  assert.ok(result.body);
  assert.equal(result.title.includes('+'), false, 'title should not include delta when delta is null');
});

test('F — summary with positive delta', () => {
  const result = formatSummary(SNAPSHOT, 150000);
  assert.ok(result.title);
  assert.ok(result.body);
  assert.match(result.title, /\+/, 'title should include + sign for positive delta');
  assert.match(result.title, /150/, 'title should include delta value');
});
