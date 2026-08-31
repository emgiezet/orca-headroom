import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

export const SUPPORTED_SCHEMA_VERSION = 5;
export const PROXY_FILE = 'proxy_savings.json';
export const LEDGER_FILE = 'savings_events.jsonl';
export const LEDGER_WINDOW_DAYS = 30;

export function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function toEpochMs(iso) {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function share(removed, input) {
  if (num(removed) === null || num(input) === null) return null;
  const total = removed + input;
  return total > 0 ? (removed / total) * 100 : null;
}

export function differenceHistory(points) {
  if (!Array.isArray(points)) return [];
  const deltas = [];
  let previous = null;
  for (const point of points) {
    const ts = toEpochMs(point?.timestamp);
    if (ts === null) continue;
    const tokens = num(point?.total_tokens_saved);
    const usd = num(point?.compression_savings_usd);
    if (tokens === null || usd === null) continue; // skip non-numeric cumulative values
    if (previous) {
      deltas.push({
        ts,
        tokensRemoved: Math.max(0, tokens - previous.tokens),
        compressionUsd: Math.max(0, usd - previous.usd),
      });
    }
    previous = { tokens, usd };
  }
  return deltas;
}

export function parseLedger(text) {
  const events = [];
  for (const line of String(text ?? '').split('\n')) {
    if (!line.trim()) continue;
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      continue; // urwana lub uszkodzona linia — plik jest append-only, czytamy bez locka
    }
    // Admit a record only when ts, saved, after, and cost_usd are all valid finite numbers
    const ts = toEpochMs(raw?.ts);
    const saved = num(raw?.saved);
    const after = num(raw?.after);
    const costUsd = num(raw?.cost_usd);
    if (ts === null || saved === null || after === null || costUsd === null) continue;
    events.push({
      ts,
      saved,
      after,
      costUsd,
      model: typeof raw?.model === 'string' ? raw.model : 'unknown',
      client: typeof raw?.client === 'string' ? raw.client : 'unknown',
    });
  }
  events.sort((left, right) => left.ts - right.ts);
  return events;
}

export function buildProxyView(data) {
  const warnings = [];
  const schemaVersion = num(data?.schema_version);
  if (schemaVersion !== SUPPORTED_SCHEMA_VERSION) warnings.push('schema-mismatch');

  const lifetime = data?.lifetime ?? {};
  // Distinguish absent/invalid by_model from genuinely empty object
  const byModelPresent = data?.by_model && typeof data.by_model === 'object' && !Array.isArray(data.by_model);
  const rows = byModelPresent ? data.by_model : null;

  let toolTotal = null;
  const models = [];
  if (rows !== null) {
    toolTotal = 0;
    let allModelsComplete = true;  // Track if all models have both tool and message data
    for (const [model, row] of Object.entries(rows)) {
      const tool = num(row?.tool_tokens_saved);
      const message = num(row?.tokens_saved);
      const inputTokens = num(row?.total_input_tokens);
      // Track if any model is missing either field
      if (tool === null || message === null) allModelsComplete = false;
      // tokensRemoved requires BOTH tool and message to be known - no zero substitution
      const tokensRemoved = tool !== null && message !== null ? tool + message : null;
      if (tool !== null) toolTotal += tool;
      // Hide row if we cannot render it - skip rows with unknown tokensRemoved
      if (tokensRemoved === null && inputTokens === null) continue;
      if (tokensRemoved === null || tokensRemoved <= 0) continue;
      models.push({
        model,
        tokensRemoved,
        inputTokens,
        percent: share(tokensRemoved, inputTokens),
        compressionUsd: num(row?.compression_savings_usd),
      });
    }
    models.sort((left, right) => right.tokensRemoved - left.tokensRemoved);
    // If any model is incomplete, the tool total is incomplete
    if (!allModelsComplete) toolTotal = null;
  }

  const prefixCache = data?.lifetime_metrics?.prefix_cache ?? {};
  const cacheRequests = num(prefixCache.requests);
  const cacheHits = num(prefixCache.hit_requests);
  const session = data?.display_session ?? null;

  // Headline requires complete data: both lifetime.tokens_saved and the full tool sum
  const lifetimeTokensSaved = num(lifetime.tokens_saved);
  const headlineTokensRemoved = lifetimeTokensSaved === null || toolTotal === null ? null : lifetimeTokensSaved + toolTotal;

  return {
    schemaVersion,
    warnings,
    tokensRemoved: headlineTokensRemoved,
    inputTokens: num(lifetime.total_input_tokens),
    compressionUsd: num(lifetime.compression_savings_usd),
    cache: {
      savingsUsd: num(lifetime.cache_savings_usd),
      readTokens: num(lifetime.cache_read_tokens) ?? num(prefixCache.cache_read_tokens),
      requests: cacheRequests,
      hitRequests: cacheHits,
      hitRate: cacheRequests && cacheHits !== null ? (cacheHits / cacheRequests) * 100 : null,
    },
    session: session
      ? {
          requests: num(session.requests),
          tokensSaved: num(session.tokens_saved),
          compressionUsd: num(session.compression_savings_usd),
          startedAt: typeof session.started_at === 'string' ? session.started_at : null,
          lastActivityAt: typeof session.last_activity_at === 'string' ? session.last_activity_at : null,
        }
      : null,
    models,
    history: differenceHistory(data?.history),
    lastActivityMs:
      toEpochMs(data?.lifetime_metrics?.last_activity_at) ?? toEpochMs(data?.display_session?.last_activity_at),
  };
}

export function aggregateClients(events) {
  const totals = new Map();
  for (const event of events) {
    const entry = totals.get(event.client) ?? { client: event.client, tokensRemoved: 0, calls: 0 };
    entry.tokensRemoved += event.saved;
    entry.calls += 1;
    totals.set(event.client, entry);
  }
  return [...totals.values()].sort((left, right) => right.tokensRemoved - left.tokensRemoved);
}

export function aggregateLedger(events, { now = Date.now(), windowDays = LEDGER_WINDOW_DAYS } = {}) {
  const cutoff = now - windowDays * 86_400_000;
  const inWindow = events.filter((event) => event.ts >= cutoff);
  const byModel = new Map();
  let tokensRemoved = 0;
  let inputTokens = 0;
  let costUsd = 0;
  for (const event of inWindow) {
    tokensRemoved += event.saved;
    inputTokens += event.after;
    costUsd += event.costUsd;
    const entry = byModel.get(event.model) ?? { model: event.model, tokensRemoved: 0, inputTokens: 0, compressionUsd: 0 };
    entry.tokensRemoved += event.saved;
    entry.inputTokens += event.after;
    entry.compressionUsd += event.costUsd;
    byModel.set(event.model, entry);
  }
  const models = [...byModel.values()]
    .map((row) => ({ ...row, percent: share(row.tokensRemoved, row.inputTokens) }))
    .sort((left, right) => right.tokensRemoved - left.tokensRemoved);
  return {
    tokensRemoved,
    inputTokens,
    compressionUsd: costUsd,
    models,
    clients: aggregateClients(inWindow),
    events: inWindow,
  };
}

function hourlyHistory(events) {
  const buckets = new Map();
  for (const event of events) {
    const bucket = Math.floor(event.ts / 3_600_000) * 3_600_000;
    const entry = buckets.get(bucket) ?? { ts: bucket, tokensRemoved: 0, compressionUsd: 0 };
    entry.tokensRemoved += event.saved;
    entry.compressionUsd += event.costUsd;
    buckets.set(bucket, entry);
  }
  return [...buckets.values()].sort((left, right) => left.ts - right.ts);
}

export function mergeSnapshot({ proxy, events = [], now = Date.now(), fileMtimeMs = null }) {
  if (!proxy) {
    if (events.length === 0) {
      return {
        mode: 'missing',
        schemaVersion: null,
        warnings: ['no-data'],
        headline: { tokensRemoved: null, inputTokens: null, percent: null, liveTokens: 0, liveEvents: 0 },
        compressionUsd: null,
        cache: null,
        session: null,
        models: [],
        clients: [],
        history: [],
        lastActivityMs: null,
        fileMtimeMs,
        generatedAt: now,
        _rawProxyView: null,
      };
    }
    const ledger = aggregateLedger(events, { now });
    return {
      mode: 'ledger-only',
      schemaVersion: null,
      warnings: ['no-proxy'],
      headline: {
        tokensRemoved: ledger.tokensRemoved,
        inputTokens: ledger.inputTokens,
        percent: share(ledger.tokensRemoved, ledger.inputTokens),
        liveTokens: 0,
        liveEvents: 0,
      },
      compressionUsd: ledger.compressionUsd,
      cache: null,
      session: null,
      models: ledger.models,
      clients: ledger.clients,
      history: hourlyHistory(ledger.events),
      lastActivityMs: ledger.events.length > 0 ? ledger.events.reduce((max, e) => Math.max(max, e.ts), -Infinity) : null,
      fileMtimeMs,
      generatedAt: now,
      _rawProxyView: null,
    };
  }

  const fresh = proxy.lastActivityMs === null ? [] : events.filter((event) => event.ts > proxy.lastActivityMs);
  const liveTokens = fresh.reduce((sum, event) => sum + event.saved, 0);
  const liveInput = fresh.reduce((sum, event) => sum + event.after, 0);
  const liveUsd = fresh.reduce((sum, event) => sum + event.costUsd, 0);
  const tokensRemoved = proxy.tokensRemoved === null ? null : proxy.tokensRemoved + liveTokens;
  const inputTokens = proxy.inputTokens === null ? null : proxy.inputTokens + liveInput;

  return {
    mode: 'proxy',
    schemaVersion: proxy.schemaVersion,
    warnings: proxy.warnings,
    headline: {
      tokensRemoved,
      inputTokens,
      percent: share(tokensRemoved, inputTokens),
      liveTokens,
      liveEvents: fresh.length,
    },
    compressionUsd: proxy.compressionUsd === null ? null : proxy.compressionUsd + liveUsd,
    cache: proxy.cache,
    session: proxy.session,
    models: proxy.models,
    clients: aggregateClients(events),
    history: proxy.history,
    lastActivityMs: fresh.length > 0 ? fresh.reduce((max, e) => Math.max(max, e.ts), proxy.lastActivityMs ?? -Infinity) : proxy.lastActivityMs,
    fileMtimeMs,
    generatedAt: now,
    _rawProxyView: proxy,
  };
}

async function readTextIfPresent(path) {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    // Only treat ENOENT and ENOTDIR as absence; propagate other read failures
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

export async function readSnapshot({ dir, previousSnapshot = null, now = Date.now() }) {
  const proxyPath = join(dir, PROXY_FILE);
  const ledgerPath = join(dir, LEDGER_FILE);
  
  // Extract previous proxy view if available
  const previousProxy = previousSnapshot?._rawProxyView ?? null;
  
  let proxyText = null;
  let proxyReadError = null;
  try {
    proxyText = await readTextIfPresent(proxyPath);
  } catch (error) {
    proxyReadError = error;
  }

  const ledgerText = await readTextIfPresent(ledgerPath);

  let fileMtimeMs = null;
  try {
    fileMtimeMs = (await stat(proxyPath)).mtimeMs;
  } catch {
    fileMtimeMs = null;
  }

  let proxy = null;
  let parseError = false;
  if (proxyText !== null) {
    try {
      proxy = buildProxyView(JSON.parse(proxyText));
    } catch {
      parseError = true;
      proxy = null;
    }
  }

  // On parse or read failure, retain the previous good proxy if available
  if ((parseError || proxyReadError) && previousProxy !== null) {
    proxy = previousProxy;
  }

  const events = ledgerText === null ? [] : parseLedger(ledgerText);
  const snapshot = mergeSnapshot({ proxy, events, now, fileMtimeMs });
  
  // Attach proxy-unparsable warning for corruption (parse failure or non-ENOENT read error)
  // even when there's no previous proxy to retain
  if (parseError || proxyReadError) {
    snapshot.warnings = [...snapshot.warnings, 'proxy-unparsable'];
  }
  
  return snapshot;
}


/**
 * Stateful snapshot reader that retains the last good proxy on parse/read errors.
 * ENOENT/ENOTDIR are treated as genuine absence, not errors.
 */
export function createSnapshotReader({ dir }) {
  let lastSnapshot = null;
  
  return {
    async read({ now = Date.now() } = {}) {
      const snapshot = await readSnapshot({ dir, previousSnapshot: lastSnapshot, now });
      
      // Update lastSnapshot if this is a successful proxy read (no proxy-unparsable warning)
      if (snapshot.mode === 'proxy' && !snapshot.warnings.includes('proxy-unparsable')) {
        lastSnapshot = snapshot;
      } else if (snapshot.mode === 'missing' || snapshot.mode === 'ledger-only') {
        // Genuine absence or ledger-only mode - clear the retained state
        lastSnapshot = null;
      }
      // If mode is 'proxy' with 'proxy-unparsable', lastSnapshot stays unchanged (retained)
      
      return snapshot;
    }
  };
}