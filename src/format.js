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
      title: clamp('Headroom: no data', 120),
      body: clamp('headroom has not written anything in this directory. Start the headroom proxy or check the headroomDir setting.', 1000),
    };
  }
  const tokensRemoved = formatTokens(snapshot.headline.tokensRemoved);
  const percent = formatPercent(snapshot.headline.percent);
  const deltaText = delta !== null && delta > 0 ? ` (+${formatTokens(delta)})` : '';
  const title = tokensRemoved
    ? clamp(
        `Headroom: ${tokensRemoved} tokens removed${deltaText}${percent ? ` · ${percent} of input` : ''}`,
        120,
      )
    : clamp('Headroom: no data on removed tokens', 120);
  const lines = [];
  const compression = formatUsd(snapshot.compressionUsd);
  if (compression) lines.push(`Compression savings: ${compression}`);
  if (snapshot.cache?.savingsUsd !== null && snapshot.cache?.savingsUsd !== undefined) {
    const hitRate = formatPercent(snapshot.cache.hitRate);
    lines.push(
      `Cache (provider prompt caching, not compression): ${formatUsd(snapshot.cache.savingsUsd)}${hitRate ? `, hit rate ${hitRate}` : ''}`,
    );
  }
  if (snapshot.session?.tokensSaved !== null && snapshot.session?.tokensSaved !== undefined) {
    const sessionTokens = formatTokens(snapshot.session.tokensSaved);
    const prefix = snapshot.session.startedAt ? `Session since ${snapshot.session.startedAt}` : 'Session';
    lines.push(`${prefix}: ${sessionTokens} tokens`);
  }
  if (snapshot.headline.liveEvents > 0) {
    lines.push(`Added live from the ledger: ${formatTokens(snapshot.headline.liveTokens)} (${snapshot.headline.liveEvents} events)`);
  }
  if (snapshot.mode === 'ledger-only') lines.push('Degraded mode: no proxy, no cache data, no session data.');
  if (snapshot.warnings.includes('schema-mismatch')) lines.push(`Schema ${snapshot.schemaVersion ?? '?'} — 5 is supported.`);
  return { title, body: clamp(lines.join('\n'), 1000) };
}

export function formatStatus({ snapshot, url, port, cliPath, lastError, headroomDir, ledgerAhead, now = Date.now() }) {
  const lines = [];
  lines.push(`Headroom directory: ${headroomDir}`);
  lines.push(`Mode: ${snapshot.mode}${snapshot.schemaVersion ? ` (schema ${snapshot.schemaVersion})` : ''}`);
  lines.push(`Dashboard: ${url ?? 'not running'}${port ? ` (port ${port})` : ''}`);
  lines.push(`orca CLI: ${cliPath ?? 'not found'}`);
  if (snapshot.fileMtimeMs) {
    const ageMinutes = Math.max(0, Math.round((now - snapshot.fileMtimeMs) / 60_000));
    lines.push(`proxy_savings.json: written ${ageMinutes} min ago`);
  } else {
    lines.push('proxy_savings.json: none');
  }
  if (snapshot.lastActivityMs) {
    lines.push(`Last activity in data: ${new Date(snapshot.lastActivityMs).toISOString()}`);
  }
  if (ledgerAhead) lines.push('Ledger ahead of proxy (fresh live events)');
  if (snapshot.warnings.length > 0) lines.push(`Warnings: ${snapshot.warnings.join(', ')}`);
  if (lastError) lines.push(`Last error: ${lastError}`);
  return { title: clamp('Headroom: integration status', 120), body: clamp(lines.join('\n'), 1000) };
}
