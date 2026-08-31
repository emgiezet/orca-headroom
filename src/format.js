const UNITS = [
  { limit: 1e9, suffix: ' B', digits: 2 },
  { limit: 1e6, suffix: ' M', digits: 2 },
  { limit: 1e3, suffix: ' K', digits: 1 },
];

export function formatTokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const n = value;
  for (const unit of UNITS) {
    if (Math.abs(n) >= unit.limit) return `${(n / unit.limit).toFixed(unit.digits)}${unit.suffix}`;
  }
  return String(Math.round(n));
}

export function formatUsd(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return `$${value.toFixed(2)}`;
}

export function formatPercent(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return `${value.toFixed(2)}%`;
}
function clamp(text, max) {
  if (text.length <= max) return text;
  let cutIndex = max - 1;
  // Back off if we would split a surrogate pair
  const charCode = text.charCodeAt(cutIndex - 1);
  if (charCode >= 0xD800 && charCode <= 0xDBFF) cutIndex--;
  return `${text.slice(0, cutIndex)}…`;
}

export function formatSummary(snapshot, delta = null) {
  if (snapshot.mode === 'missing') {
    return {
      title: clamp('Headroom: brak danych', 120),
      body: clamp('headroom jeszcze nic nie zapisał w tym katalogu. Uruchom proxy headrooma albo sprawdź ustawienie headroomDir.', 1000),
    };
  }
  const tokensRemoved = formatTokens(snapshot.headline.tokensRemoved);
  const percent = formatPercent(snapshot.headline.percent);
  const deltaText = delta !== null && delta > 0 ? ` (+${formatTokens(delta)})` : '';
  const title = tokensRemoved
    ? clamp(
        `Headroom: ${tokensRemoved} tokenów usuniętych${deltaText}${percent ? ` · ${percent} wejścia` : ''}`,
        120,
      )
    : clamp('Headroom: brak danych o usuniętych tokenach', 120);
  const lines = [];
  const compression = formatUsd(snapshot.compressionUsd);
  if (compression) lines.push(`Oszczędność z kompresji: ${compression}`);
  if (snapshot.cache?.savingsUsd !== null && snapshot.cache?.savingsUsd !== undefined) {
    const hitRate = formatPercent(snapshot.cache.hitRate);
    lines.push(
      `Cache (prompt caching providera, nie kompresja): ${formatUsd(snapshot.cache.savingsUsd)}${hitRate ? `, hit rate ${hitRate}` : ''}`,
    );
  }
  if (snapshot.session?.tokensSaved !== null && snapshot.session?.tokensSaved !== undefined) {
    const sessionTokens = formatTokens(snapshot.session.tokensSaved);
    const prefix = snapshot.session.startedAt ? `Sesja od ${snapshot.session.startedAt}` : 'Sesja';
    lines.push(`${prefix}: ${sessionTokens} tokenów`);
  }
  if (snapshot.headline.liveEvents > 0) {
    lines.push(`Doliczone na żywo z ledgera: ${formatTokens(snapshot.headline.liveTokens)} (${snapshot.headline.liveEvents} zdarzeń)`);
  }
  if (snapshot.mode === 'ledger-only') lines.push('Tryb degradowany: brak proxy, brak danych o cache i o sesji.');
  if (snapshot.warnings.includes('schema-mismatch')) lines.push(`Schemat ${snapshot.schemaVersion ?? '?'} — obsługiwany jest 5.`);
  return { title, body: clamp(lines.join('\n'), 1000) };
}

export function formatStatus({ snapshot, url, port, cliPath, lastError, headroomDir, ledgerAhead, now = Date.now() }) {
  const lines = [];
  lines.push(`Katalog headrooma: ${headroomDir}`);
  lines.push(`Tryb: ${snapshot.mode}${snapshot.schemaVersion ? ` (schema ${snapshot.schemaVersion})` : ''}`);
  lines.push(`Dashboard: ${url ?? 'nie działa'}${port ? ` (port ${port})` : ''}`);
  lines.push(`orca CLI: ${cliPath ?? 'nie znaleziono'}`);
  if (snapshot.fileMtimeMs) {
    const ageMinutes = Math.max(0, Math.round((now - snapshot.fileMtimeMs) / 60_000));
    lines.push(`proxy_savings.json: zapisany ${ageMinutes} min temu`);
  } else {
    lines.push('proxy_savings.json: brak');
  }
  if (snapshot.lastActivityMs) {
    lines.push(`Ostatnia aktywność w danych: ${new Date(snapshot.lastActivityMs).toISOString()}`);
  }
  if (ledgerAhead) lines.push('Ledger wyprzedza proxy (świeże zdarzenia na żywo)');
  if (snapshot.warnings.length > 0) lines.push(`Ostrzeżenia: ${snapshot.warnings.join(', ')}`);
  if (lastError) lines.push(`Ostatni błąd: ${lastError}`);
  return { title: clamp('Headroom: status integracji', 120), body: clamp(lines.join('\n'), 1000) };
}
