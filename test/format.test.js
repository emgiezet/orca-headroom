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

test('formatTokens zwraca null dla brakujących wartości', () => {
  assert.equal(formatTokens(null), null);
  assert.equal(formatTokens(undefined), null);
  assert.equal(formatTokens(NaN), null);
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
  const bodyLines = body.split('\n');
  const compressionLine = bodyLines.find(l => /Oszczędność z kompresji:/i.test(l));
  const cacheLine = bodyLines.find(l => /^Cache \(prompt caching providera/i.test(l));
  assert.ok(compressionLine, 'brak linii z kompresją');
  assert.ok(cacheLine, 'brak linii z cache');
  assert.match(cacheLine, /prompt caching providera, nie kompresja/i, 'cache musi mieć wyraźną atrybucję');
  assert.notEqual(compressionLine, cacheLine, 'kompresja i cache muszą być w osobnych liniach');
  assert.ok(!/cache/i.test(title), 'tytuł nie może zawierać słowa cache');
  assert.ok(!/\$/.test(title), 'tytuł nie może zawierać kwot w dolarach');
  assert.ok(!/376/.test(title), 'tytuł nie może zawierać kwoty oszczędności cache (376.01)');
});

test('podsumowanie z null headline nie udaje zer', () => {
  // Proxy mode with null tokensRemoved — producer emits this when lifetime.tokens_saved is unknown
  const proxyWithNullTokens = buildProxyView({
    schema_version: 5,
    lifetime: { total_input_tokens: 10 },
    by_model: {},
  });
  const nullHeadlineProxy = mergeSnapshot({ proxy: proxyWithNullTokens, events: [], now: 1 });
  assert.equal(nullHeadlineProxy.mode, 'proxy', 'test musi używać proxy mode');
  assert.equal(nullHeadlineProxy.headline.tokensRemoved, null);
  const { title: titleProxy, body: bodyProxy } = formatSummary(nullHeadlineProxy);
  assert.ok(!/\b0 tokenów\b/.test(titleProxy), 'tytuł nie może udawać zera dla null headline w proxy mode');
  assert.ok(!/\b0 tokenów\b/.test(bodyProxy), 'body nie może udawać zera dla null headline w proxy mode');
  assert.match(titleProxy, /brak danych o usuniętych tokenach/, 'tytuł musi komunikować brak danych');

  // Missing mode should also handle null headline gracefully
  const nullHeadlineMissing = mergeSnapshot({ proxy: null, events: [], now: 1 });
  assert.equal(nullHeadlineMissing.mode, 'missing');
  const { title: titleMissing, body: bodyMissing } = formatSummary(nullHeadlineMissing);
  assert.ok(!/\b0 tokenów\b/.test(titleMissing), 'missing mode nie może udawać zera');
  assert.ok(!/\b0 tokenów\b/.test(bodyMissing), 'missing mode nie może udawać zera');
});

test('podsumowanie bez danych mówi wprost, że danych nie ma', () => {
  const empty = mergeSnapshot({ proxy: null, events: [], now: 0 });
  const { body } = formatSummary(empty);
  assert.match(body, /nie zapisał/i);
  assert.ok(!/\b0 tokenów\b/.test(body), 'brak danych to nie zero tokenów');
});

test('clamp nie pozostawia niepełnych surrogate pairs', () => {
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
  // The prefix includes all lines except the error, plus "Ostatni błąd: "
  const prefixLength = statusWithoutError.body.length + '\n'.length + 'Ostatni błąd: '.length;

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
  assert.ok(body1.isWellFormed(), 'body musi być poprawnym UTF-16 gdy para astral jest na granicy cięcia');
  assert.equal(body1.length, 999, 'body powinno być 999 znaków gdy para wymaga back-off (997 content + ellipsis)');
  assert.ok(body1.endsWith('…'), 'obcięty tekst musi kończyć się ellipsis');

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
  assert.ok(body2.isWellFormed(), 'body musi być poprawnym UTF-16 gdy para astral jest za granicą');
  assert.equal(body2.length, 1000, 'body powinno być 1000 znaków gdy para zaczyna się za granicą (999 content + ellipsis, no back-off)');
  assert.ok(body2.endsWith('…'), 'obcięty tekst musi kończyć się ellipsis');
});

test('sesja z tokensSaved ale bez startedAt nie pokazuje "od —"', () => {
  const snapshotWithNullStartedAt = {
    ...SNAPSHOT,
    session: { tokensSaved: 5000, startedAt: null, lastActivityAt: null },
  };
  const { body } = formatSummary(snapshotWithNullStartedAt);
  assert.match(body, /Sesja:/);
  assert.ok(!/od —/.test(body), 'nie pokazuj "od —" gdy startedAt to null');
  assert.ok(!/od null/.test(body), 'nie pokazuj "od null"');
});

test('długie podsumowanie jest obcinane do dokładnie 1000 znaków', () => {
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
    `Oszczędność z kompresji: $456.78`,
    `Cache (prompt caching providera, nie kompresja): $234.56, hit rate 85.00%`,
    `Sesja od ${longStartedAt}: 2.35 M tokenów`,
    `Doliczone na żywo z ledgera: 123.5 K (42 zdarzeń)`,
    `Schemat 5 — obsługiwany jest 5.`,
  ];
  const unclampedBody = unclampedLines.join('\n');
  assert.ok(unclampedBody.length > 1000, `niecięte body powinno przekraczać 1000 znaków, ma ${unclampedBody.length}`);
  assert.equal(body.length, 1000, 'body musi być obcięte do dokładnie 1000 znaków');
  assert.ok(body.endsWith('…'), 'obcięte body musi kończyć się ellipsis');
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
  assert.match(body, /Katalog headrooma: \/custom\/headroom\/path/);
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
  assert.match(body, /Ledger wyprzedza proxy/);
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
