# Orca Headroom Savings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

> **Note:** Code snippets embedded in this plan reflect the implementation as it landed in the repository. The commit history preserves the original drafting language.


**Goal:** Plugin for Orca ADE that shows real headroom savings: dashboard on loopback served by the worker and opened in Orca's built-in browser, plus a static panel-launcher in the sidebar and three commands in the palette.

**Architecture:** Plugin worker (Node, out-of-process) reads `~/.headroom/proxy_savings.json` via directory watch, calculates metrics, holds them in memory and exposes them at `http://127.0.0.1:<port>/d/<token>` z SSE. The sidebar panel is static HTML without numbers (CSP sandbox has no channel to the worker) and only injects a one-liner into the terminal to open the dashboard. Worker stays alive by calling `settings.get` co 120 s, because the host kills idle workers after 300 s.

**Tech Stack:** Node ≥ 22 (ESM, `"type": "module"`), built-in modules only — zero runtime dependencies and zero build step. Testy: `node:test` + `node:assert/strict`. Orca `pluginApi 1`, manifest `orca-plugin.json`.

**Spec:** `docs/superpowers/specs/2026-08-31-orca-headroom-savings-design.md`

## Global Constraints

- Zero runtime and dev dependencies. Only modules `node:*`. No bundler, no transpilation — Orca imports `src/index.js` directly.
- ESM. `package.json` ma `"type": "module"`, `"engines": { "node": ">=22" }`.
- `engines.orca` in manifest: `">=1.4.192"`.
- Plugin code **never** opens anything in `~/.headroom` in write mode. Only `readFile`, `createReadStream`, `stat`, `watch`. No calls to `headroom` with modifying flags (`--reset` itp.).
- Panel can call **only** `workspace.readContext`, `terminal.sendText`, `notifications.show`. Nothing else will pass through `isPluginPanelAction`.
- Panel bridge limits: 30 messages / 10 000 ms, message ≤ 64 KiB. Exceeding → `errorCode: "rate_limited"`. Panel doesn't poll.
- Keepalive must stay below the reap threshold: `idleReapMs = 3e5`. Interval clamped to range 30–240 s.
- Server binds only `127.0.0.1`. Every path is under prefix `/d/<token>`; bad token → 404.
- Missing field hides UI element. **Never** render `0` in place of unknown value.
- Never silently substitute `lifetime_metrics.cost.compression_savings_usd` (reports ~8x less) za `lifetime.compression_savings_usd`.
- Primary metric: `lifetime.tokens_saved` + Σ`by_model[*].tool_tokens_saved`, topped up with ledger events with `ts > last_activity_at`.
- Zero cyclic notifications. Notifications only in response to command.
- Commit after each task. Messages in `feat:` / `test:` / `docs:` / `chore:`.

---

### Task 1: Repository scaffold and manifest

**Files:**
- Create: `package.json`
- Create: `orca-plugin.json`
- Create: `.gitignore`
- Test: `test/manifest.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `orca-plugin.json` declaring panel `savings`, commands `headroom.dashboard`, `headroom.savings`, `headroom.status`, events `worktree.created`, `worktree.removed` and six capabilities. Path `main: "src/index.js"`, panel `entry: "panel/index.html"`.

- [ ] **Step 1: Write test validating manifest schematem zod z installed Orki**

Test locates Orca resources the same way as `orca-wakatime/test/manifest.test.js`: variable `ORCA_RESOURCES`, then typical AppImage paths. When Orca is absent — `t.skip` with reason, never false PASS.

```js
// test/manifest.test.js
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const MANIFEST = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'));

function findOrcaResources() {
  if (process.env.ORCA_RESOURCES && existsSync(process.env.ORCA_RESOURCES)) return process.env.ORCA_RESOURCES;
  const mounts = readdirSync('/tmp').filter((name) => name.startsWith('.mount_Orca'));
  for (const mount of mounts) {
    const candidate = join('/tmp', mount, 'resources');
    if (existsSync(candidate)) return candidate;
  }
  const local = join(homedir(), 'Applications', 'orca', 'resources');
  return existsSync(local) ? local : null;
}

test('manifest declares exactly the capabilities we use', () => {
  assert.deepEqual(
    MANIFEST.capabilities.map((entry) => entry.kind).sort(),
    ['events:subscribe', 'notifications:show', 'settings:own', 'storage', 'terminal:send', 'workspace:read'],
  );
  assert.equal(MANIFEST.pluginApi, 1);
  assert.equal(MANIFEST.engines.orca, '>=1.4.192');
  assert.equal(MANIFEST.main, 'src/index.js');
  assert.equal(MANIFEST.contributes.panels.length, 1);
  assert.equal(MANIFEST.contributes.panels[0].entry, 'panel/index.html');
  assert.deepEqual(
    MANIFEST.contributes.commands.map((command) => command.id),
    ['headroom.dashboard', 'headroom.savings', 'headroom.status'],
  );
});

test('manifest passes validation by the installed Orca schema', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const schemaPath = join(resources, 'app.asar.unpacked', 'out', 'shared', 'plugins', 'plugin-manifest.js');
  if (!existsSync(schemaPath)) return t.skip(`no plugin-manifest.js at ${schemaPath}`);
  const module = await import(`file://${schemaPath}`);
  const parse = module.parsePluginManifest ?? module.default?.parsePluginManifest;
  if (typeof parse !== 'function') return t.skip('parsePluginManifest not exported by this Orca build');
  const result = parse(MANIFEST);
  assert.equal(result.ok, true, result.ok ? '' : `manifest rejected: ${result.error}`);
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/manifest.test.js`
Expected: FAIL — `Cannot find module '../orca-plugin.json'`.

- [ ] **Step 3: Add `package.json`, `.gitignore` i manifest**

```json
// package.json
{
  "name": "orca-headroom",
  "version": "0.1.0",
  "private": true,
  "description": "Headroom savings dashboard for the Orca ADE",
  "type": "module",
  "license": "MIT",
  "engines": { "node": ">=22" },
  "scripts": {
    "test": "node --test \"test/**/*.test.js\"",
    "harness": "node tools/harness.mjs"
  }
}
```

```
# .gitignore
node_modules/
*.log
```

```json
// orca-plugin.json
{
  "manifestVersion": 1,
  "id": "headroom",
  "publisher": "emgiezet",
  "name": "Headroom Savings",
  "version": "0.1.0",
  "description": "Shows how many tokens headroom removes from your agent traffic, with a live dashboard served on loopback and opened in Orca's built-in browser.",
  "author": { "name": "Max Malecki" },
  "repository": "https://github.com/emgiezet/orca-headroom",
  "engines": { "orca": ">=1.4.192" },
  "pluginApi": 1,
  "main": "src/index.js",
  "contributes": {
    "panels": [
      { "id": "savings", "title": "Headroom Savings", "entry": "panel/index.html" }
    ],
    "commands": [
      { "id": "headroom.dashboard", "title": "Headroom: Open savings dashboard", "context": "global" },
      { "id": "headroom.savings", "title": "Headroom: Show savings summary", "context": "global" },
      { "id": "headroom.status", "title": "Headroom: Show integration status", "context": "global" }
    ],
    "events": [
      { "on": "worktree.created" },
      { "on": "worktree.removed" }
    ]
  },
  "capabilities": [
    { "kind": "workspace:read" },
    { "kind": "terminal:send" },
    { "kind": "notifications:show" },
    { "kind": "settings:own" },
    { "kind": "storage" },
    { "kind": "events:subscribe" }
  ]
}
```

- [ ] **Step 4: Run test and confirm it passes**

Run: `node --test test/manifest.test.js`
Expected: PASS (second test may be `skipped` if Orca is not on the machine — that's acceptable).

- [ ] **Step 5: Commit**

```bash
git add package.json orca-plugin.json .gitignore test/manifest.test.js
git commit -m "feat: manifest and repo scaffold for the headroom savings plugin"
```

---

### Task 2: Settings and their default values

**Files:**
- Create: `src/settings.js`
- Test: `test/settings.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `SETTING_DEFAULTS`, `normalizeSettings(raw) → { headroomDir, pollSeconds, keepaliveSeconds, orcaCliPath, port, debug }`. All modules take configuration exclusively from this object.

- [ ] **Step 1: Write failing test**

```js
// test/settings.test.js
import assert from 'node:assert/strict';
import test from 'node:test';

import { SETTING_DEFAULTS, normalizeSettings } from '../src/settings.js';

test('garbage returns to defaults', () => {
  assert.deepEqual(normalizeSettings(undefined), { ...SETTING_DEFAULTS });
  assert.deepEqual(normalizeSettings(null), { ...SETTING_DEFAULTS });
  assert.deepEqual(normalizeSettings('nonsense'), { ...SETTING_DEFAULTS });
  assert.deepEqual(normalizeSettings({ pollSeconds: 'often' }), { ...SETTING_DEFAULTS });
});

test('keepalive never exceeds the host reap threshold', () => {
  assert.equal(normalizeSettings({ keepaliveSeconds: 9999 }).keepaliveSeconds, 240);
  assert.equal(normalizeSettings({ keepaliveSeconds: 1 }).keepaliveSeconds, 30);
  assert.equal(normalizeSettings({ keepaliveSeconds: 200 }).keepaliveSeconds, 200);
});

test('polling and port are clamped to sensible ranges', () => {
  assert.equal(normalizeSettings({ pollSeconds: 0 }).pollSeconds, 1);
  assert.equal(normalizeSettings({ pollSeconds: 3600 }).pollSeconds, 60);
  assert.equal(normalizeSettings({ port: -1 }).port, 0);
  assert.equal(normalizeSettings({ port: 70000 }).port, 0);
  assert.equal(normalizeSettings({ port: 45999 }).port, 45999);
});

test('paths are trimmed, and empty ones treated as absent', () => {
  assert.equal(normalizeSettings({ orcaCliPath: '  /usr/bin/orca  ' }).orcaCliPath, '/usr/bin/orca');
  assert.equal(normalizeSettings({ orcaCliPath: '   ' }).orcaCliPath, '');
  assert.equal(normalizeSettings({ headroomDir: '~/.headroom-alt' }).headroomDir, '~/.headroom-alt');
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/settings.test.js`
Expected: FAIL — `Cannot find module '../src/settings.js'`.

- [ ] **Step 3: Implement `src/settings.js`**

```js
import { homedir } from 'node:os';
import { join } from 'node:path';

export const KEEPALIVE_MIN_SECONDS = 30;
export const KEEPALIVE_MAX_SECONDS = 240; // host reaps idle worker after 300 s

export const SETTING_DEFAULTS = Object.freeze({
  headroomDir: join(homedir(), '.headroom'),
  pollSeconds: 5,
  keepaliveSeconds: 120,
  orcaCliPath: '',
  port: 0,
  debug: false,
});

function clampInt(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function text(value, fallback) {
  if (typeof value !== 'string') return fallback;
  return value.trim();
}

export function normalizeSettings(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const port = typeof source.port === 'number' && Number.isFinite(source.port) && source.port >= 1 && source.port <= 65535
    ? Math.trunc(source.port)
    : 0;
  return {
    headroomDir: text(source.headroomDir, SETTING_DEFAULTS.headroomDir) || SETTING_DEFAULTS.headroomDir,
    pollSeconds: clampInt(source.pollSeconds, 1, 60, SETTING_DEFAULTS.pollSeconds),
    keepaliveSeconds: clampInt(source.keepaliveSeconds, KEEPALIVE_MIN_SECONDS, KEEPALIVE_MAX_SECONDS, SETTING_DEFAULTS.keepaliveSeconds),
    orcaCliPath: text(source.orcaCliPath, SETTING_DEFAULTS.orcaCliPath),
    port,
    debug: source.debug === true,
  };
}
```

- [ ] **Step 4: Run test and confirm it passes**

Run: `node --test test/settings.test.js`
Expected: PASS (4 tests).

- [ ] **Step 5: Commit**

```bash
git add src/settings.js test/settings.test.js
git commit -m "feat: settings normalization with keepalive clamped below the reap threshold"
```

---

### Task 3: Reading and metrics from headroom

**Files:**
- Create: `src/sources.js`
- Create: `test/fixtures/proxy_savings.json`
- Create: `test/fixtures/savings_events.jsonl`
- Test: `test/sources.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `SUPPORTED_SCHEMA_VERSION = 5`
  - `num(value) → number|null`, `toEpochMs(iso) → number|null`, `share(removed, input) → number|null`
  - `differenceHistory(points) → Array<{ ts, tokensRemoved, compressionUsd }>`
  - `parseLedger(text) → Array<{ ts, saved, after, costUsd, model, client }>`
  - `buildProxyView(data) → ProxyView`
  - `aggregateLedger(events, { now, windowDays }) → LedgerView`
  - `mergeSnapshot({ proxy, events, now }) → Snapshot`
  - `readSnapshot({ dir, now }) → Promise<Snapshot>`
  - `Snapshot` = `{ mode: 'proxy'|'ledger-only'|'missing', schemaVersion, warnings: string[], headline: { tokensRemoved, inputTokens, percent, liveTokens, liveEvents }, compressionUsd, cache: { savingsUsd, readTokens, requests, hitRequests, hitRate }|null, session: { requests, tokensSaved, compressionUsd, startedAt, lastActivityAt }|null, models: Array<{ model, tokensRemoved, inputTokens, percent, compressionUsd }>, clients: Array<{ client, tokensRemoved, calls }>, history: Array<{ ts, tokensRemoved, compressionUsd }>, lastActivityMs, fileMtimeMs, generatedAt }`

- [ ] **Step 1: Add fixture'y (sanitized copies of real files)**

```json
// test/fixtures/proxy_savings.json
{
  "schema_version": 5,
  "lifetime": {
    "requests": 652,
    "tokens_saved": 475476,
    "compression_savings_usd": 15.649686,
    "cache_read_tokens": 89435925,
    "cache_savings_usd": 376.009024,
    "total_input_tokens": 92071738,
    "total_input_cost_usd": 71.376768
  },
  "display_session": {
    "requests": 332,
    "tokens_saved": 222661,
    "compression_savings_usd": 8.570627,
    "total_input_tokens": 63040600,
    "savings_percent": 0.35,
    "started_at": "2026-08-31T07:28:30Z",
    "last_activity_at": "2026-08-31T09:32:30Z"
  },
  "by_model": {
    "claude-opus-5": { "requests": 356, "tokens_saved": 326243, "tool_tokens_saved": 2521072, "compression_savings_usd": 14.236575, "total_input_tokens": 82996924 },
    "claude-sonnet-5": { "requests": 60, "tokens_saved": 104940, "tool_tokens_saved": 579044, "compression_savings_usd": 1.367968, "total_input_tokens": 3556659 },
    "claude-sonnet-4-0": { "requests": 1, "tokens_saved": 425, "tool_tokens_saved": 0, "compression_savings_usd": 0.001275, "total_input_tokens": 7574 },
    "claude-haiku-4-5": { "requests": 139, "tokens_saved": 43868, "tool_tokens_saved": 0, "compression_savings_usd": 0.043868, "total_input_tokens": 5510581 },
    "passthrough:count_tokens": { "requests": 96, "tokens_saved": 0, "tool_tokens_saved": 0, "compression_savings_usd": 0, "total_input_tokens": 0 }
  },
  "history": [
    { "timestamp": "2026-08-31T08:00:00Z", "total_tokens_saved": 100000, "compression_savings_usd": 3.0 },
    { "timestamp": "2026-08-31T09:00:00Z", "total_tokens_saved": 300000, "compression_savings_usd": 9.5 },
    { "timestamp": "2026-08-31T09:32:30Z", "total_tokens_saved": 475476, "compression_savings_usd": 15.649686 }
  ],
  "lifetime_metrics": {
    "started_at": "2026-08-29T15:25:30Z",
    "last_activity_at": "2026-08-31T09:32:30Z",
    "prefix_cache": { "requests": 652, "hit_requests": 492, "cache_read_tokens": 89435925 },
    "cost": { "compression_savings_usd": 1.886238 }
  }
}
```

The last line is intentionally truncated — test proves the parser ignores it instead of crashing:

```
{"v":1,"ts":"2026-08-31T09:20:00.000000+00:00","before":40000,"after":38000,"saved":2000,"cost_usd":0.01,"model":"claude-opus-5","client":"claude-code","source":"proxy","pid":1}
{"v":1,"ts":"2026-08-31T10:47:08.146148+00:00","before":133908,"after":126793,"saved":7115,"cost_usd":0.035575,"model":"claude-opus-5","client":"claude-code","source":"proxy","pid":3608431}
{"v":1,"ts":"2026-08-31T10:48:00.000000+00:00","before":1000,"after":9
```

- [ ] **Step 2: Write failing test**

```js
// test/sources.test.js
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

test('headline is message compression plus tool deferral', () => {
  const view = buildProxyView(PROXY);
  assert.equal(view.tokensRemoved, 3575592); // 475476 + 3100116
  assert.equal(view.inputTokens, 92071738);
  assert.equal(view.compressionUsd, 15.649686);
  assert.equal(view.schemaVersion, 5);
  assert.deepEqual(view.warnings, []);
});

test('models with zero tokens removed do not clutter the list, rest is descending', () => {
  const view = buildProxyView(PROXY);
  assert.deepEqual(view.models.map((row) => row.model), [
    'claude-opus-5',
    'claude-sonnet-5',
    'claude-haiku-4-5',
    'claude-sonnet-4-0',
  ]);
  assert.equal(view.models[0].tokensRemoved, 2847315); // 326243 + 2521072
});

test('unsupported schema gives a warning, not an exception', () => {
  const view = buildProxyView({ ...PROXY, schema_version: 6 });
  assert.deepEqual(view.warnings, ['schema-mismatch']);
  assert.equal(view.tokensRemoved, 3575592);
});

test('missing dollar field hides the dollar, does not substitute lifetime_metrics', () => {
  const lifetime = { ...PROXY.lifetime };
  delete lifetime.compression_savings_usd;
  const view = buildProxyView({ ...PROXY, lifetime });
  assert.equal(view.compressionUsd, null);
});

test('cumulative history is differenced, first point is the baseline', () => {
  const deltas = differenceHistory(PROXY.history);
  assert.equal(deltas.length, 2);
  assert.equal(deltas[0].tokensRemoved, 200000);
  assert.equal(deltas[1].tokensRemoved, 175476);
  assert.ok(Math.abs(deltas[0].compressionUsd - 6.5) < 1e-9);
});

test('a truncated final ledger line is ignored', () => {
  const events = parseLedger(LEDGER_TEXT);
  assert.equal(events.length, 2);
  assert.equal(events[1].saved, 7115);
  assert.equal(events[1].after, 126793);
  assert.equal(events[1].client, 'claude-code');
});

test('only events fresher than the last proxy flush are counted', () => {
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

test('cache is a separate bucket with hit rate', () => {
  const snapshot = mergeSnapshot({ proxy: buildProxyView(PROXY), events: [], now: 0 });
  assert.equal(snapshot.cache.savingsUsd, 376.009024);
  assert.equal(snapshot.cache.hitRequests, 492);
  assert.ok(Math.abs(snapshot.cache.hitRate - 75.46) < 0.01);
});

test('without proxy enters degraded mode with warning and no cache', () => {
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

test('events older than the retention window do not enter degraded mode', () => {
  const view = aggregateLedger(parseLedger(LEDGER_TEXT), {
    now: Date.parse('2026-10-31T00:00:00Z'),
    windowDays: 30,
  });
  assert.equal(view.tokensRemoved, 0);
  assert.deepEqual(view.models, []);
});

test('share returns null instead of dividing by zero', () => {
  assert.equal(share(0, 0), null);
  assert.equal(share(1, 1), 50);
});
```

- [ ] **Step 3: Run test and confirm it fails**

Run: `node --test test/sources.test.js`
Expected: FAIL — `Cannot find module '../src/sources.js'`.

- [ ] **Step 4: Implement `src/sources.js`**

```js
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
    const tokens = num(point?.total_tokens_saved) ?? 0;
    const usd = num(point?.compression_savings_usd) ?? 0;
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
      continue; // truncated or corrupted line — file is append-only, we read without lock
    }
    const ts = toEpochMs(raw?.ts);
    if (ts === null) continue;
    events.push({
      ts,
      saved: num(raw?.saved) ?? 0,
      after: num(raw?.after) ?? 0,
      costUsd: num(raw?.cost_usd) ?? 0,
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
  const rows = data?.by_model && typeof data.by_model === 'object' ? data.by_model : {};

  let toolTotal = 0;
  const models = [];
  for (const [model, row] of Object.entries(rows)) {
    const tool = num(row?.tool_tokens_saved) ?? 0;
    const message = num(row?.tokens_saved) ?? 0;
    const inputTokens = num(row?.total_input_tokens) ?? 0;
    toolTotal += tool;
    const tokensRemoved = message + tool;
    if (tokensRemoved <= 0) continue;
    models.push({
      model,
      tokensRemoved,
      inputTokens,
      percent: share(tokensRemoved, inputTokens),
      compressionUsd: num(row?.compression_savings_usd),
    });
  }
  models.sort((left, right) => right.tokensRemoved - left.tokensRemoved);

  const prefixCache = data?.lifetime_metrics?.prefix_cache ?? {};
  const cacheRequests = num(prefixCache.requests);
  const cacheHits = num(prefixCache.hit_requests);
  const session = data?.display_session ?? null;

  return {
    schemaVersion,
    warnings,
    tokensRemoved: (num(lifetime.tokens_saved) ?? 0) + toolTotal,
    inputTokens: num(lifetime.total_input_tokens) ?? 0,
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
        headline: { tokensRemoved: 0, inputTokens: 0, percent: null, liveTokens: 0, liveEvents: 0 },
        compressionUsd: null,
        cache: null,
        session: null,
        models: [],
        clients: [],
        history: [],
        lastActivityMs: null,
        fileMtimeMs,
        generatedAt: now,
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
      lastActivityMs: ledger.events.at(-1)?.ts ?? null,
      fileMtimeMs,
      generatedAt: now,
    };
  }

  const fresh = proxy.lastActivityMs === null ? [] : events.filter((event) => event.ts > proxy.lastActivityMs);
  const liveTokens = fresh.reduce((sum, event) => sum + event.saved, 0);
  const liveInput = fresh.reduce((sum, event) => sum + event.after, 0);
  const liveUsd = fresh.reduce((sum, event) => sum + event.costUsd, 0);
  const tokensRemoved = proxy.tokensRemoved + liveTokens;
  const inputTokens = proxy.inputTokens + liveInput;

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
    lastActivityMs: fresh.at(-1)?.ts ?? proxy.lastActivityMs,
    fileMtimeMs,
    generatedAt: now,
  };
}

async function readTextIfPresent(path) {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return null;
  }
}

export async function readSnapshot({ dir, now = Date.now() }) {
  const proxyPath = join(dir, PROXY_FILE);
  const ledgerPath = join(dir, LEDGER_FILE);
  const [proxyText, ledgerText] = await Promise.all([readTextIfPresent(proxyPath), readTextIfPresent(ledgerPath)]);

  let fileMtimeMs = null;
  try {
    fileMtimeMs = (await stat(proxyPath)).mtimeMs;
  } catch {
    fileMtimeMs = null;
  }

  let proxy = null;
  if (proxyText !== null) {
    try {
      proxy = buildProxyView(JSON.parse(proxyText));
    } catch {
      proxy = null;
    }
  }

  const events = ledgerText === null ? [] : parseLedger(ledgerText);
  const snapshot = mergeSnapshot({ proxy, events, now, fileMtimeMs });
  if (proxyText !== null && proxy === null) snapshot.warnings = [...snapshot.warnings, 'proxy-unparsable'];
  return snapshot;
}
```

- [ ] **Step 5: Run test and confirm it passes**

Run: `node --test test/sources.test.js`
Expected: PASS (11 tests).

- [ ] **Step 6: Commit**

```bash
git add src/sources.js test/sources.test.js test/fixtures
git commit -m "feat: headroom savings metrics with ledger top-up and schema guards"
```

---

### Task 4: Formatting numbers, notifications and status

**Files:**
- Create: `src/format.js`
- Test: `test/format.test.js`

**Interfaces:**
- Consumes: `Snapshot` z of Task 3.
- Produces: `formatTokens(n) → string`, `formatUsd(n) → string|null`, `formatPercent(n) → string|null`, `formatSummary(snapshot) → { title, body }`, `formatStatus(state) → { title, body }`, where `state = { snapshot, url, port, cliPath, lastError, settings }`. Both results respect host limits: `title` ≤ 120, `body` ≤ 1000 characters.

- [ ] **Step 1: Write failing test**

```js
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
  assert.match(body, /kompresja/i);
  assert.match(body, /cache/i);
  assert.ok(!/^Headroom saved you \$376/.test(title), 'cache cannot pretend to be compression credit');
});

test('summary with no data states plainly that there is no data', () => {
  const empty = mergeSnapshot({ proxy: null, events: [], now: 0 });
  const { body } = formatSummary(empty);
  assert.match(body, /has not written/i);
  assert.ok(!/\b0 tokens\b/.test(body), 'no danych to nie zero tokens');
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
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/format.test.js`
Expected: FAIL — `Cannot find module '../src/format.js'`.

- [ ] **Step 3: Implement `src/format.js`**

```js
const UNITS = [
  { limit: 1e9, suffix: ' B', digits: 2 },
  { limit: 1e6, suffix: ' M', digits: 2 },
  { limit: 1e3, suffix: ' K', digits: 1 },
];

export function formatTokens(value) {
  const n = typeof value === 'number' && Number.isFinite(value) ? value : 0;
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
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

export function formatSummary(snapshot) {
  if (snapshot.mode === 'missing') {
    return {
      title: clamp('Headroom: no danych', 120),
      body: clamp('headroom has not written anything in this directory. Start the headroom proxy or check the headroomDir setting.', 1000),
      };
  }
  const percent = formatPercent(snapshot.headline.percent);
  const title = clamp(
    `Headroom: ${formatTokens(snapshot.headline.tokensRemoved)} tokens removed${percent ? ` · ${percent} of input` : ''}`,
    120,
  );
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
    lines.push(`Session since ${snapshot.session.startedAt ?? '—'}: ${formatTokens(snapshot.session.tokensSaved)} tokens`);
  }
  if (snapshot.headline.liveEvents > 0) {
    lines.push(`Added live from the ledger: ${formatTokens(snapshot.headline.liveTokens)} (${snapshot.headline.liveEvents} events)`);
  }
  if (snapshot.mode === 'ledger-only') lines.push('Degraded mode: no proxy, no cache data, no session data.');
  if (snapshot.warnings.includes('schema-mismatch')) lines.push(`Schema ${snapshot.schemaVersion ?? '?'} — 5 is supported.`);
  return { title, body: clamp(lines.join('\n'), 1000) };
}

export function formatStatus({ snapshot, url, port, cliPath, lastError, now = Date.now() }) {
  const lines = [];
  lines.push(`Tryb: ${snapshot.mode}${snapshot.schemaVersion ? ` (schema ${snapshot.schemaVersion})` : ''}`);
  lines.push(`Dashboard: ${url ?? 'not running'}${port ? ` (port ${port})` : ''}`);
  lines.push(`orca CLI: ${cliPath ?? 'not found'}`);
  if (snapshot.fileMtimeMs) {
    const ageMinutes = Math.max(0, Math.round((now - snapshot.fileMtimeMs) / 60_000));
    lines.push(`proxy_savings.json: zapisany ${ageMinutes} min temu`);
  } else {
    lines.push('proxy_savings.json: no');
  }
  if (snapshot.lastActivityMs) {
    lines.push(`Last activity in data: ${new Date(snapshot.lastActivityMs).toISOString()}`);
  }
  if (snapshot.warnings.length > 0) lines.push(`Warnings: ${snapshot.warnings.join(', ')}`);
  if (lastError) lines.push(`Last error: ${lastError}`);
  return { title: clamp('Headroom: status integracji', 120), body: clamp(lines.join('\n'), 1000) };
}
```

- [ ] **Step 4: Run test and confirm it passes**

Run: `node --test test/format.test.js`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/format.js test/format.test.js
git commit -m "feat: notification and status formatting within host length limits"
```

---

### Task 5: File watcher resilient to inode replacement'a

**Files:**
- Create: `src/watcher.js`
- Test: `test/watcher.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `createWatcher({ dir, file, onChange, debounceMs = 250, pollSeconds = 5 }) → { stop(), poke() }`.

- [ ] **Step 1: Write failing test — proof that directory watch catches `rename`**

```js
// test/watcher.test.js
import assert from 'node:assert/strict';
import { mkdtemp, rm, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createWatcher } from '../src/watcher.js';

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

test('atomic write via tmp+rename wakes the watcher', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  await writeFile(target, '{"schema_version":5}');
  let hits = 0;
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 20, pollSeconds: 1, onChange: () => { hits += 1; } });
  try {
    const tmp = join(dir, '.tmp-write');
    await writeFile(tmp, '{"schema_version":5,"lifetime":{}}');
    await rename(tmp, target); // exactly what savings_tracker.py does
    assert.equal(await waitFor(() => hits >= 1), true, 'rename did not wake the watcher');
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('a series of writes is debounced to a single call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  let hits = 0;
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 120, pollSeconds: 60, onChange: () => { hits += 1; } });
  try {
    for (let i = 0; i < 5; i += 1) {
      await writeFile(target, `{"n":${i}}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(hits, 1, `expected one call, was ${hits}`);
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stop() silences the watcher for good', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  let hits = 0;
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 10, pollSeconds: 1, onChange: () => { hits += 1; } });
  watcher.stop();
  try {
    await writeFile(target, '{"n":1}');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(hits, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/watcher.test.js`
Expected: FAIL — `Cannot find module '../src/watcher.js'`.

- [ ] **Step 3: Implement `src/watcher.js`**

```js
import { watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

export function createWatcher({ dir, file, onChange, debounceMs = 250, pollSeconds = 5 }) {
  let stopped = false;
  let debounce = null;
  let lastKey = '';
  let watcher = null;

  const schedule = () => {
    if (stopped) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      if (!stopped) onChange();
    }, debounceMs);
    debounce.unref?.();
  };

  try {
    // Directory, not file: headroom writes via tmp+rename, which replaces inode
    // and kills a watch set on the file itself.
    watcher = watch(dir, (_event, name) => {
      if (!name || String(name).includes(file)) schedule();
    });
    watcher.on('error', () => {
      watcher?.close();
      watcher = null;
    });
    watcher.unref?.();
  } catch {
    watcher = null;
  }

  const poll = setInterval(async () => {
    if (stopped) return;
    try {
      const info = await stat(join(dir, file));
      const key = `${info.mtimeMs}:${info.size}`;
      if (lastKey && key !== lastKey) schedule();
      lastKey = key;
    } catch {
      // file doesn't exist yet — nothing to do
    }
  }, Math.max(1, pollSeconds) * 1000);
  poll.unref?.();

  return {
    poke: schedule,
    stop() {
      stopped = true;
      if (debounce) clearTimeout(debounce);
      clearInterval(poll);
      watcher?.close();
      watcher = null;
    },
  };
}
```

- [ ] **Step 4: Run test and confirm it passes**

Run: `node --test test/watcher.test.js`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/watcher.js test/watcher.test.js
git commit -m "feat: directory watcher that survives headroom's tmp+rename writes"
```

---

### Task 6: Publishing dashboard URL in state directory

**Files:**
- Create: `src/url-state.js`
- Test: `test/url-state.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `stateDir(env) → string`, `dashboardUrlPath(env) → string`, `writeDashboardUrl(url, env) → Promise<string>`, `removeDashboardUrl(env) → Promise<void>`. Katalog `orca-headroom` pod `$XDG_STATE_HOME` lub `~/.local/state`; plik `dashboard.url` z trybem 0600.

- [ ] **Step 1: Write failing test**

```js
// test/url-state.test.js
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { dashboardUrlPath, removeDashboardUrl, stateDir, writeDashboardUrl } from '../src/url-state.js';

test('XDG_STATE_HOME is respected, with fallback to ~/.local/state', () => {
  assert.equal(stateDir({ XDG_STATE_HOME: '/xdg' }), join('/xdg', 'orca-headroom'));
  assert.equal(stateDir({ XDG_STATE_HOME: '   ' }).endsWith(join('.local', 'state', 'orca-headroom')), true);
  assert.equal(stateDir({}).endsWith(join('.local', 'state', 'orca-headroom')), true);
});

test('URL is written with mode 0600 and removable idempotently', async () => {
  const base = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const env = { XDG_STATE_HOME: base };
  try {
    const path = await writeDashboardUrl('http://127.0.0.1:45123/d/abc', env);
    assert.equal(path, dashboardUrlPath(env));
    assert.equal((await readFile(path, 'utf8')).trim(), 'http://127.0.0.1:45123/d/abc');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await removeDashboardUrl(env);
    await removeDashboardUrl(env); // second call must not throw
    await assert.rejects(() => stat(path));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/url-state.test.js`
Expected: FAIL — `Cannot find module '../src/url-state.js'`.

- [ ] **Step 3: Implement `src/url-state.js`**

```js
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const STATE_DIR_NAME = 'orca-headroom';
export const URL_FILE_NAME = 'dashboard.url';

export function stateDir(env = process.env) {
  const configured = typeof env.XDG_STATE_HOME === 'string' ? env.XDG_STATE_HOME.trim() : '';
  const base = configured || join(homedir(), '.local', 'state');
  return join(base, STATE_DIR_NAME);
}

export function dashboardUrlPath(env = process.env) {
  return join(stateDir(env), URL_FILE_NAME);
}

export async function writeDashboardUrl(url, env = process.env) {
  const dir = stateDir(env);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = dashboardUrlPath(env);
  await writeFile(path, `${url}\n`, { mode: 0o600 });
  await chmod(path, 0o600); // file may have existed with looser mode
  return path;
}

export async function removeDashboardUrl(env = process.env) {
  await rm(dashboardUrlPath(env), { force: true });
}
```

- [ ] **Step 4: Run test and confirm it passes**

Run: `node --test test/url-state.test.js`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/url-state.js test/url-state.test.js
git commit -m "feat: publish the dashboard URL to the XDG state dir"
```

---

### Task 7: Dashboard server on loopback with SSE

**Files:**
- Create: `src/server.js`
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: `Snapshot` z of Task 3.
- Produces: `createDashboardServer({ token, dashboardDir, getSnapshot, host = '127.0.0.1', port = 0 }) → { listen(): Promise<{ port, url }>, close(): Promise<void>, broadcast(snapshot): void, clientCount(): number, url(): string|null }`, `MAX_SSE_CLIENTS = 8`, `createToken() → string`.

- [ ] **Step 1: Write failing test**

```js
// test/server.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildProxyView, mergeSnapshot } from '../src/sources.js';
import { createDashboardServer, createToken } from '../src/server.js';

const PROXY = JSON.parse(readFileSync(new URL('./fixtures/proxy_savings.json', import.meta.url), 'utf8'));
const SNAPSHOT = mergeSnapshot({ proxy: buildProxyView(PROXY), events: [], now: 0 });
const DASHBOARD_DIR = new URL('../src/dashboard/', import.meta.url).pathname;

async function withServer(run) {
  const token = createToken();
  const server = createDashboardServer({ token, dashboardDir: DASHBOARD_DIR, getSnapshot: async () => SNAPSHOT });
  const { port, url } = await server.listen();
  try {
    await run({ server, token, port, url });
  } finally {
    await server.close();
  }
}

test('server listens only on loopback and returns stats under token', async () => {
  await withServer(async ({ token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stats`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.headline.tokensRemoved, 3575592);
  });
});

test('bad token is 404, same as path without prefix', async () => {
  await withServer(async ({ port }) => {
    assert.equal((await fetch(`http://127.0.0.1:${port}/d/deadbeef/api/stats`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stats`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  });
});

test('dashboard page is served from assets directory', async () => {
  await withServer(async ({ token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.match(await response.text(), /Headroom/);
  });
});

test('broadcast reaches the SSE client', async () => {
  await withServer(async ({ server, token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const reader = response.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /^data: /m); // snapshot sent immediately upon connection

    server.broadcast({ ...SNAPSHOT, headline: { ...SNAPSHOT.headline, tokensRemoved: 4242 } });
    const next = new TextDecoder().decode((await reader.read()).value);
    assert.match(next, /4242/);
    await reader.cancel();
  });
});

test('excess SSE clients are rejected with 503', async () => {
  await withServer(async ({ token, port }) => {
    const readers = [];
    for (let i = 0; i < 8; i += 1) {
      const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
      readers.push(response.body.getReader());
    }
    assert.equal((await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`)).status, 503);
    await Promise.all(readers.map((reader) => reader.cancel()));
  });
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/server.test.js`
Expected: FAIL — `Cannot find module '../src/server.js'`.

- [ ] **Step 3: Implement `src/server.js`**

```js
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';

export const MAX_SSE_CLIENTS = 8;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

export function createToken() {
  return randomBytes(16).toString('hex');
}

export function createDashboardServer({ token, dashboardDir, getSnapshot, host = '127.0.0.1', port = 0 }) {
  const prefix = `/d/${token}`;
  const clients = new Set();
  let boundPort = null;

  const send = (res, status, type, body) => {
    res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(body);
  };

  const serveAsset = async (res, relative) => {
    const safe = normalize(relative).replace(/^(\.\.[/\\])+/, '');
    const path = join(dashboardDir, safe);
    if (!path.startsWith(dashboardDir)) return send(res, 404, 'text/plain; charset=utf-8', 'not found');
    try {
      const body = await readFile(path);
      return send(res, 200, CONTENT_TYPES[extname(path)] ?? 'application/octet-stream', body);
    } catch {
      return send(res, 404, 'text/plain; charset=utf-8', 'not found');
    }
  };

  const openStream = async (req, res) => {
    if (clients.size >= MAX_SSE_CLIENTS) return send(res, 503, 'text/plain; charset=utf-8', 'too many dashboard clients');
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      connection: 'keep-alive',
    });
    clients.add(res);
    req.on('close', () => clients.delete(res));
    const snapshot = await getSnapshot();
    res.write(`data: ${JSON.stringify(snapshot)}\n\n`);
  };

  const server = createServer((req, res) => {
    (async () => {
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (!url.pathname.startsWith(prefix)) return send(res, 404, 'text/plain; charset=utf-8', 'not found');
      const rest = url.pathname.slice(prefix.length) || '/';
      if (rest === '/' || rest === '/index.html') return serveAsset(res, 'index.html');
      if (rest === '/api/stats') return send(res, 200, 'application/json; charset=utf-8', JSON.stringify(await getSnapshot()));
      if (rest === '/api/stream') return openStream(req, res);
      if (rest === '/app.js' || rest === '/app.css') return serveAsset(res, rest.slice(1));
      return send(res, 404, 'text/plain; charset=utf-8', 'not found');
    })().catch(() => {
      if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', 'dashboard error');
    });
  });

  return {
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          boundPort = server.address().port;
          resolve({ port: boundPort, url: `http://${host}:${boundPort}${prefix}/` });
        });
      });
    },
    close() {
      for (const client of clients) client.end();
      clients.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
    broadcast(snapshot) {
      const frame = `data: ${JSON.stringify(snapshot)}\n\n`;
      for (const client of clients) {
        try {
          client.write(frame);
        } catch {
          clients.delete(client);
        }
      }
    },
    clientCount: () => clients.size,
    url: () => (boundPort === null ? null : `http://${host}:${boundPort}${prefix}/`),
  };
}
```

- [ ] **Step 4: Run test and confirm it passes**

Run: `node --test test/server.test.js`
Expected: PASS (5 tests). Test "dashboard page" requires `src/dashboard/index.html` z of Task 8 — if you execute tasks in order, this one test fails with 404 at this stage. Then implement Task 8 and run both test suites together.

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: loopback dashboard server with token-gated SSE"
```

---

### Task 8: Dashboard assets

**Files:**
- Create: `src/dashboard/index.html`
- Create: `src/dashboard/app.css`
- Create: `src/dashboard/app.js`
- Test: `test/dashboard.test.js`

**Interfaces:**
- Consumes: `/api/stats` and `/api/stream` from Task 7, shape `Snapshot` z of Task 3.
- Produces: static assets served by the worker. `app.js` renders headline, bars per model, cache row, session row, sparkline from `history[]` and warning banners; mode `compact`/`detailed` kept in `localStorage` pod kluczem `orca-headroom-density`.

- [ ] **Step 1: Write failing test**

```js
// test/dashboard.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const HTML = readFileSync(new URL('../src/dashboard/index.html', import.meta.url), 'utf8');
const JS = readFileSync(new URL('../src/dashboard/app.js', import.meta.url), 'utf8');

test('dashboard loads nothing from the network except its own origin', () => {
  assert.equal(/https?:\/\/(?!127\.0\.0\.1)/.test(HTML), false, 'external URL in HTML');
  assert.equal(/https?:\/\/(?!127\.0\.0\.1)/.test(JS), false, 'external URL in JS');
  assert.equal(/<script[^>]+src=/.test(HTML.replace('src="app.js"', '')), false, 'external script');
});

test('dashboard consumes SSE and stats endpoint relatively', () => {
  assert.match(JS, /EventSource\('api\/stream'\)|EventSource\("api\/stream"\)/);
  assert.match(JS, /['"]api\/stats['"]/);
});

test('density is remembered in localStorage', () => {
  assert.match(JS, /orca-headroom-density/);
});

test('cache is described as provider prompt caching', () => {
  assert.match(HTML + JS, /prompt caching/i);
});

test('missing values hide element, do not render zero', () => {
  assert.match(JS, /hidden/);
  assert.equal(/\|\|\s*0\b/.test(JS), false, 'fallback to 0 lies about missing data');
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/dashboard.test.js`
Expected: FAIL — `ENOENT` na `src/dashboard/index.html`.

- [ ] **Step 3: Implement assety**

```html
<!-- src/dashboard/index.html -->
<!doctype html>
<html lang="pl" data-density="detailed">
<head>
<meta charset="utf-8">
<title>Headroom Savings</title>
<link rel="stylesheet" href="app.css">
</head>
<body>
<header>
  <h1>Headroom Savings</h1>
  <div class="controls">
    <button id="density" type="button">Compact</button>
    <span id="freshness" class="muted"></span>
  </div>
</header>

<div id="banners" hidden></div>

<section id="headline">
  <p class="metric" id="tokens">—</p>
  <p class="sub" id="percent" hidden></p>
  <p class="sub" id="compression" hidden></p>
  <p class="sub live" id="live" hidden></p>
</section>

<section id="session-block" hidden>
  <h2>Current session</h2>
  <p id="session" class="sub"></p>
  <p class="muted">The headroom session resets after 60 minutes of inactivity.</p>
</section>

<section id="cache-block" class="detailed-only" hidden>
  <h2>Cache</h2>
  <p id="cache" class="sub"></p>
  <p class="muted">This is the provider's prompt caching, not headroom's compression.</p>
</section>

<section id="models-block" class="detailed-only" hidden>
  <h2>Per model</h2>
  <ul id="models"></ul>
</section>

<section id="clients-block" class="detailed-only" hidden>
  <h2>Per klient</h2>
  <ul id="clients"></ul>
</section>

<section id="history-block" class="detailed-only" hidden>
  <h2>Historia</h2>
  <canvas id="history" width="720" height="120"></canvas>
</section>

<script src="app.js"></script>
</body>
</html>
```

```css
/* src/dashboard/app.css */
:root {
  color-scheme: dark;
  --bg: #0f1115;
  --fg: #e6e8ee;
  --muted: #8b93a7;
  --accent: #7aa2f7;
  --warn: #e0af68;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 24px;
  background: var(--bg);
  color: var(--fg);
  font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
}
header { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; }
h1 { font-size: 16px; font-weight: 600; margin: 0 0 16px; }
h2 { font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); margin: 24px 0 8px; }
.controls { display: flex; align-items: center; gap: 12px; }
button { background: transparent; border: 1px solid var(--muted); border-radius: 6px; color: var(--fg); cursor: pointer; padding: 4px 10px; }
button:hover { border-color: var(--accent); color: var(--accent); }
.metric { font-size: 40px; font-weight: 650; margin: 0; letter-spacing: -0.02em; }
.sub { margin: 4px 0 0; }
.muted, .sub.muted { color: var(--muted); }
.live { color: var(--accent); }
#banners { border-left: 3px solid var(--warn); padding: 8px 12px; margin: 16px 0; color: var(--warn); }
ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
li { display: grid; grid-template-columns: 200px 1fr 140px; align-items: center; gap: 12px; }
.bar { background: #1b1f2a; border-radius: 3px; height: 8px; overflow: hidden; }
.bar > span { background: var(--accent); display: block; height: 100%; }
.value { color: var(--muted); text-align: right; font-variant-numeric: tabular-nums; }
[data-density="compact"] .detailed-only { display: none; }
canvas { width: 100%; height: 120px; }
```

```js
// src/dashboard/app.js
const UNITS = [
  { limit: 1e9, suffix: ' B', digits: 2 },
  { limit: 1e6, suffix: ' M', digits: 2 },
  { limit: 1e3, suffix: ' K', digits: 1 },
];

function tokens(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  for (const unit of UNITS) {
    if (Math.abs(value) >= unit.limit) return `${(value / unit.limit).toFixed(unit.digits)}${unit.suffix}`;
  }
  return String(Math.round(value));
}

function usd(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `$${value.toFixed(2)}` : null;
}

function percent(value) {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(2)}%` : null;
}

function setText(id, text) {
  const node = document.getElementById(id);
  if (text === null || text === undefined) {
    node.hidden = true;
    return;
  }
  node.hidden = false;
  node.textContent = text;
}

function setBlock(id, visible) {
  document.getElementById(id).hidden = !visible;
}

const BANNERS = {
  'schema-mismatch': 'Unrecognized headroom data schema — showing only fields I understand.',
  'no-proxy': 'Brak proxy headrooma: data z 30-dniowego ledgera, bez cache i bez sesji.',
  'no-data': 'headroom has not written anything yet.',
  'proxy-unparsable': 'proxy_savings.json could not be parsed — showing last good state.',
};

function renderBanners(warnings) {
  const node = document.getElementById('banners');
  const messages = warnings.map((code) => BANNERS[code]).filter(Boolean);
  node.hidden = messages.length === 0;
  node.textContent = messages.join(' ');
}

function renderRows(listId, blockId, rows, total) {
  const list = document.getElementById(listId);
  list.textContent = '';
  setBlock(blockId, rows.length > 0);
  for (const row of rows) {
    const item = document.createElement('li');
    const label = document.createElement('span');
    label.textContent = row.label;
    const bar = document.createElement('span');
    bar.className = 'bar';
    const fill = document.createElement('span');
    fill.style.width = total > 0 ? `${Math.max(1, Math.round((row.value / total) * 100))}%` : '0%';
    bar.append(fill);
    const value = document.createElement('span');
    value.className = 'value';
    value.textContent = row.detail;
    item.append(label, bar, value);
    list.append(item);
  }
}

function renderHistory(points) {
  setBlock('history-block', points.length > 0);
  if (points.length === 0) return;
  const canvas = document.getElementById('history');
  const context = canvas.getContext('2d');
  const width = canvas.width;
  const height = canvas.height;
  context.clearRect(0, 0, width, height);
  const step = Math.max(1, Math.ceil(points.length / width));
  const sampled = [];
  for (let i = 0; i < points.length; i += step) {
    sampled.push(points.slice(i, i + step).reduce((sum, point) => sum + point.tokensRemoved, 0));
  }
  const peak = Math.max(...sampled, 1);
  const barWidth = width / sampled.length;
  context.fillStyle = '#7aa2f7';
  sampled.forEach((value, index) => {
    const barHeight = Math.max(1, (value / peak) * (height - 4));
    context.fillRect(index * barWidth, height - barHeight, Math.max(1, barWidth - 1), barHeight);
  });
}

function render(snapshot) {
  renderBanners(snapshot.warnings ?? []);
  setText('tokens', snapshot.mode === 'missing' ? 'no danych' : `${tokens(snapshot.headline.tokensRemoved)} tokens removed`);
  setText('percent', percent(snapshot.headline.percent) ? `${percent(snapshot.headline.percent)} of input removed` : null);
  setText('compression', usd(snapshot.compressionUsd) ? `${usd(snapshot.compressionUsd)} saved by compression (lifetime.compression_savings_usd)` : null);
  setText('live', snapshot.headline.liveEvents > 0 ? `+${tokens(snapshot.headline.liveTokens)} added live from the ledger` : null);

  const session = snapshot.session;
  setBlock('session-block', Boolean(session && session.tokensSaved !== null));
  if (session && session.tokensSaved !== null) {
    const parts = [`${tokens(session.tokensSaved)} tokens`];
    if (session.requests !== null) parts.push(`${session.requests} requests`);
    if (usd(session.compressionUsd)) parts.push(usd(session.compressionUsd));
    if (session.startedAt) parts.push(`od ${new Date(session.startedAt).toLocaleString()}`);
    setText('session', parts.join(' · '));
  }

  const cache = snapshot.cache;
  const hasCache = Boolean(cache && cache.savingsUsd !== null);
  setBlock('cache-block', hasCache);
  if (hasCache) {
    const parts = [`${usd(cache.savingsUsd)} z prompt caching`];
    if (percent(cache.hitRate)) parts.push(`hit rate ${percent(cache.hitRate)}`);
    if (tokens(cache.readTokens)) parts.push(`${tokens(cache.readTokens)} tokens z cache`);
    setText('cache', parts.join(' · '));
  }

  const models = (snapshot.models ?? []).map((row) => ({
    label: row.model,
    value: row.tokensRemoved,
    detail: [tokens(row.tokensRemoved), percent(row.percent)].filter(Boolean).join(' · '),
  }));
  renderRows('models', 'models-block', models, models.reduce((sum, row) => sum + row.value, 0));

  const clients = (snapshot.clients ?? []).map((row) => ({
    label: row.client,
    value: row.tokensRemoved,
    detail: [tokens(row.tokensRemoved), `${row.calls} calls`].filter(Boolean).join(' · '),
  }));
  renderRows('clients', 'clients-block', clients, clients.reduce((sum, row) => sum + row.value, 0));

  renderHistory(snapshot.history ?? []);

  const freshness = document.getElementById('freshness');
  freshness.textContent = snapshot.lastActivityMs
    ? `data z ${new Date(snapshot.lastActivityMs).toLocaleTimeString()}`
    : 'no znacznika czasu';
}

const DENSITY_KEY = 'orca-headroom-density';
const densityButton = document.getElementById('density');

function applyDensity(density) {
  document.documentElement.dataset.density = density;
  densityButton.textContent = density === 'compact' ? 'Detailed' : 'Compact';
}

densityButton.addEventListener('click', () => {
  const next = document.documentElement.dataset.density === 'compact' ? 'detailed' : 'compact';
  localStorage.setItem(DENSITY_KEY, next);
  applyDensity(next);
});

applyDensity(localStorage.getItem(DENSITY_KEY) === 'compact' ? 'compact' : 'detailed');

fetch('api/stats')
  .then((response) => response.json())
  .then(render)
  .catch(() => renderBanners(['no-data']));

const stream = new EventSource('api/stream');
stream.addEventListener('message', (event) => {
  try {
    render(JSON.parse(event.data));
  } catch {
    // single corrupted frame cannot kill the view
  }
});
```

- [ ] **Step 4: Run tests and confirm they pass**

Run: `node --test test/dashboard.test.js test/server.test.js`
Expected: PASS (5 + 5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/dashboard test/dashboard.test.js
git commit -m "feat: dashboard assets with density toggle, per-model bars and history"
```

---

### Task 9: Detecting Orca CLI and opening dashboard

**Files:**
- Create: `src/cli.js`
- Test: `test/cli.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: `findOrcaCli({ settingPath, env, exists }) → string|null`, `openInOrcaBrowser({ cliPath, url, cwd, spawnFn, timeoutMs }) → Promise<{ ok: boolean, error?: string }>`. Detection order: ustawienie → `PATH` → shim `<XDG_CONFIG_HOME|~/.config>/orca/linux-orca-cli-shim/orca`.

- [ ] **Step 1: Write failing test**

```js
// test/cli.test.js
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';

import { findOrcaCli, openInOrcaBrowser } from '../src/cli.js';

test('setting takes precedence over PATH and shim', () => {
  const found = findOrcaCli({
    settingPath: '/opt/orca',
    env: { PATH: '/usr/bin', XDG_CONFIG_HOME: '/cfg' },
    exists: () => true,
  });
  assert.equal(found, '/opt/orca');
});

test('PATH jest przeszukiwany przed shimem', () => {
  const found = findOrcaCli({
    env: { PATH: ['/a', '/b'].join(':'), XDG_CONFIG_HOME: '/cfg' },
    exists: (path) => path === '/b/orca',
  });
  assert.equal(found, '/b/orca');
});

test('shim is the last resort', () => {
  const shim = join('/cfg', 'orca', 'linux-orca-cli-shim', 'orca');
  const found = findOrcaCli({ env: { PATH: '/a', XDG_CONFIG_HOME: '/cfg' }, exists: (path) => path === shim });
  assert.equal(found, shim);
});

test('missing CLI returns null, not an exception', () => {
  assert.equal(findOrcaCli({ env: { PATH: '/a' }, exists: () => false }), null);
});

test('opening dashboard calls orca browser goto with cwd worktree', async () => {
  const calls = [];
  const spawnFn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setTimeout(() => child.emit('close', 0), 5);
    return child;
  };
  const result = await openInOrcaBrowser({
    cliPath: '/opt/orca',
    url: 'http://127.0.0.1:45123/d/abc/',
    cwd: '/tmp/example-worktree',
    spawnFn,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls[0].command, '/opt/orca');
  assert.deepEqual(calls[0].args, ['browser', 'goto', '--url', 'http://127.0.0.1:45123/d/abc/']);
  assert.equal(calls[0].options.cwd, '/tmp/example-worktree');
});

test('nonzero exit code returns as error with stderr content', async () => {
  const spawnFn = () => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    setTimeout(() => {
      child.stderr.emit('data', Buffer.from('Orca is not running'));
      child.emit('close', 1);
    }, 5);
    return child;
  };
  const result = await openInOrcaBrowser({ cliPath: '/opt/orca', url: 'http://x/', spawnFn });
  assert.equal(result.ok, false);
  assert.match(result.error, /Orca is not running/);
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/cli.test.js`
Expected: FAIL — `Cannot find module '../src/cli.js'`.

- [ ] **Step 3: Implement `src/cli.js`**

```js
import { spawn as nodeSpawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

function defaultExists(path) {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findOrcaCli({ settingPath = '', env = process.env, exists = defaultExists } = {}) {
  const candidates = [];
  const configured = typeof settingPath === 'string' ? settingPath.trim() : '';
  if (configured) candidates.push(configured);
  for (const dir of String(env.PATH ?? '').split(delimiter)) {
    if (dir) candidates.push(join(dir, 'orca'));
  }
  const configHome = typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
    ? env.XDG_CONFIG_HOME.trim()
    : join(homedir(), '.config');
  candidates.push(join(configHome, 'orca', 'linux-orca-cli-shim', 'orca'));
  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function openInOrcaBrowser({ cliPath, url, cwd, spawnFn = nodeSpawn, timeoutMs = 20_000 }) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawnFn(cliPath, ['browser', 'goto', '--url', url], {
        cwd: cwd || undefined,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
    } catch (error) {
      return finish({ ok: false, error: error instanceof Error ? error.message : String(error) });
    }
    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (error) => finish({ ok: false, error: error.message }));
    child.on('close', (code) => {
      if (code === 0) return finish({ ok: true });
      finish({ ok: false, error: stderr.trim() || `orca browser goto exited with ${code}` });
    });
    const timer = setTimeout(() => {
      child.kill?.('SIGKILL');
      finish({ ok: false, error: `orca browser goto timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
  });
}
```

- [ ] **Step 4: Run test and confirm it passes**

Run: `node --test test/cli.test.js`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add src/cli.js test/cli.test.js
git commit -m "feat: locate the orca CLI and open the dashboard in Orca's browser"
```

---

### Task 10: Worker keepalive

**Files:**
- Create: `src/keepalive.js`
- Test: `test/keepalive.test.js`

**Interfaces:**
- Consumes: `hostCall(method, params)` z kontekstu pluginu.
- Produces: `startKeepalive({ hostCall, seconds, log, setIntervalFn, clearIntervalFn }) → { stop(), intervalMs }`.

- [ ] **Step 1: Write failing test**

```js
// test/keepalive.test.js
import assert from 'node:assert/strict';
import test from 'node:test';

import { startKeepalive } from '../src/keepalive.js';

function fakeTimers() {
  const timers = [];
  return {
    setIntervalFn: (fn, ms) => {
      const timer = { fn, ms, cleared: false, unref() { return this; } };
      timers.push(timer);
      return timer;
    },
    clearIntervalFn: (timer) => { timer.cleared = true; },
    timers,
  };
}

test('interval stays below the host reap threshold', () => {
  const { setIntervalFn, clearIntervalFn, timers } = fakeTimers();
  const keepalive = startKeepalive({ hostCall: async () => ({}), seconds: 9999, setIntervalFn, clearIntervalFn });
  assert.equal(keepalive.intervalMs, 240_000);
  assert.ok(timers[0].ms < 300_000, 'interval must be shorter than idleReapMs = 300 s');
  keepalive.stop();
  assert.equal(timers[0].cleared, true);
});

test('tick calls settings.get, i.e. a method without side effects', async () => {
  const { setIntervalFn, clearIntervalFn, timers } = fakeTimers();
  const calls = [];
  startKeepalive({
    hostCall: async (method, params) => { calls.push([method, params]); return {}; },
    seconds: 120,
    setIntervalFn,
    clearIntervalFn,
  });
  await timers[0].fn();
  assert.deepEqual(calls, [['settings.get', {}]]);
});

test('host call error is logged, not thrown', async () => {
  const { setIntervalFn, clearIntervalFn, timers } = fakeTimers();
  const logs = [];
  startKeepalive({
    hostCall: async () => { throw new Error('host gone'); },
    seconds: 120,
    log: (line) => logs.push(line),
    setIntervalFn,
    clearIntervalFn,
  });
  await timers[0].fn();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /host gone/);
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/keepalive.test.js`
Expected: FAIL — `Cannot find module '../src/keepalive.js'`.

- [ ] **Step 3: Implement `src/keepalive.js`**

```js
import { KEEPALIVE_MAX_SECONDS, KEEPALIVE_MIN_SECONDS } from './settings.js';

/**
 * Host reapuje workera, gdy `now - lastActivityAt() > idleReapMs` (300 s), a
 * `lastActivityAt` refreshes on every host call outgoing from the worker.
 * Dlatego cykliczny `settings.get` jest jedynym sposobem, by serwer dashboardu
 * survived user silence.
 */
export function startKeepalive({
  hostCall,
  seconds = 120,
  log = () => {},
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  const clamped = Math.min(KEEPALIVE_MAX_SECONDS, Math.max(KEEPALIVE_MIN_SECONDS, Math.trunc(seconds)));
  const intervalMs = clamped * 1000;
  const timer = setIntervalFn(() => {
    Promise.resolve()
      .then(() => hostCall('settings.get', {}))
      .catch((error) => log(`keepalive host call failed: ${error instanceof Error ? error.message : String(error)}`));
  }, intervalMs);
  timer?.unref?.();
  return {
    intervalMs,
    stop() {
      clearIntervalFn(timer);
    },
  };
}
```

- [ ] **Step 4: Run test and confirm it passes**

Run: `node --test test/keepalive.test.js`
Expected: PASS (3 tests).

- [ ] **Step 5: Commit**

```bash
git add src/keepalive.js test/keepalive.test.js
git commit -m "feat: keepalive host call so the dashboard survives idle reaping"
```

---

### Task 11: Panel-launcher in sidebar

**Files:**
- Create: `panel/index.html`
- Test: `test/panel.test.js`

**Interfaces:**
- Consumes: host panel bridge — `postMessage({ type: 'orca-panel-action', requestId, action, params })`, response `{ type: 'orca-panel-action-result', requestId, ok, value | errorCode, error }`.
- Produces: statyczny HTML panelu. Calls only `workspace.readContext` i `terminal.sendText`.

- [ ] **Step 1: Write failing test**

```js
// test/panel.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const PANEL = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8');

test('panel uses only actions allowed by the bridge', () => {
  const actions = [...PANEL.matchAll(/call\('([a-zA-Z.]+)'/g)].map((match) => match[1]);
  assert.ok(actions.length > 0, 'panel calls nothing');
  for (const action of actions) {
    assert.ok(
      ['workspace.readContext', 'terminal.sendText', 'notifications.show'].includes(action),
      `${action} nie jest panel-callable`,
    );
  }
});

test('panel doesn't try network or external resources', () => {
  assert.equal(/fetch\(|XMLHttpRequest|EventSource|WebSocket/.test(PANEL), false);
  assert.equal(/<(script|link|img)[^>]+(src|href)="https?:/.test(PANEL), false);
});

test('panel sends one-liner resolving URL at runtime', () => {
  assert.match(PANEL, /XDG_STATE_HOME/);
  assert.match(PANEL, /orca browser goto --url/);
  assert.match(PANEL, /dashboard\.url/);
});

test('panel handles session loss and empty terminal set', () => {
  assert.match(PANEL, /orca-panel-action-result/);
  assert.match(PANEL, /errorCode/);
  assert.match(PANEL, /terminals/);
});

test('panel nie pollinguje hosta', () => {
  assert.equal(/setInterval\(/.test(PANEL), false, 'bridge limit is 30 messages / 10 s');
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/panel.test.js`
Expected: FAIL — `ENOENT` na `panel/index.html`.

- [ ] **Step 3: Implement `panel/index.html`**

```html
<!doctype html>
<html lang="pl">
<head>
<meta charset="utf-8">
<style>
  body { margin: 0; padding: 12px; font: 13px/1.5 ui-sans-serif, system-ui, sans-serif; color: #e6e8ee; background: transparent; }
  h1 { font-size: 13px; font-weight: 600; margin: 0 0 8px; }
  p { margin: 0 0 8px; color: #8b93a7; }
  button { width: 100%; margin-bottom: 6px; padding: 6px 10px; border: 1px solid #8b93a7; border-radius: 6px; background: transparent; color: inherit; cursor: pointer; }
  button:disabled { opacity: 0.5; cursor: default; }
  select { width: 100%; margin-bottom: 10px; padding: 4px; background: #1b1f2a; color: inherit; border: 1px solid #8b93a7; border-radius: 6px; }
  code { display: block; white-space: pre-wrap; word-break: break-all; background: #1b1f2a; border-radius: 6px; padding: 6px; font-size: 11px; color: #b8c0d4; }
  .status { min-height: 1.5em; color: #e0af68; }
  dl { margin: 12px 0 0; color: #8b93a7; font-size: 12px; }
  dt { font-weight: 600; color: #e6e8ee; margin-top: 8px; }
  dd { margin: 2px 0 0; }
</style>
</head>
<body>
<h1>Headroom Savings</h1>
<p>Numbers live in the dashboard — Orca's panel is a sandbox without access to plugin data, so it doesn't pretend to have them.</p>

<select id="terminal" aria-label="Terminal"></select>
<button id="open" type="button" disabled>Open dashboard</button>
<button id="print" type="button" disabled>Print savings in terminal</button>
<p class="status" id="status"></p>

<p>Command to paste manually:</p>
<code id="snippet"></code>

<dl>
  <dt>Tokens removed</dt>
  <dd>Message compression plus tool schema deferral — what headroom didn't send to the model.</dd>
  <dt>Cache</dt>
  <dd>Separate entry in dashboard. This is provider prompt caching, not compression credit.</dd>
</dl>

<script>
'use strict';
const OPEN_SNIPPET = 'f="${XDG_STATE_HOME:-$HOME/.local/state}/orca-headroom/dashboard.url"; [ -s "$f" ] && orca browser goto --url "$(cat "$f")" || echo "Headroom: dashboard nie dziala - uruchom komende Headroom: Status"';
const PRINT_SNIPPET = 'headroom savings --days 7';

const pending = new Map();
let nextRequestId = 1;

function call(action, params) {
  return new Promise((resolve, reject) => {
    const requestId = 'r' + nextRequestId++;
    pending.set(requestId, { resolve, reject });
    parent.postMessage({ type: 'orca-panel-action', requestId, action, params }, '*');
  });
}

window.addEventListener('message', (event) => {
  const data = event.data;
  if (!data || data.type !== 'orca-panel-action-result') return;
  const entry = pending.get(data.requestId);
  if (!entry) return;
  pending.delete(data.requestId);
  if (data.ok) entry.resolve(data.value);
  else entry.reject(new Error(data.errorCode === 'unavailable' ? 'session-lost' : (data.error || 'panel action failed')));
});

const terminalSelect = document.getElementById('terminal');
const openButton = document.getElementById('open');
const printButton = document.getElementById('print');
const statusLine = document.getElementById('status');
document.getElementById('snippet').textContent = OPEN_SNIPPET;

function setStatus(message) {
  statusLine.textContent = message || '';
}

function fail(error) {
  if (error && error.message === 'session-lost') {
    setStatus('Panel session expired — close and reopen the panel.');
    openButton.disabled = true;
    printButton.disabled = true;
    return;
  }
  setStatus(error && error.message ? error.message : 'Failed to execute action.');
}

async function loadTerminals() {
  try {
    const context = await call('workspace.readContext', {});
    const terminals = (context && Array.isArray(context.terminals)) ? context.terminals : [];
    terminalSelect.textContent = '';
    for (const terminal of terminals) {
      const option = document.createElement('option');
      option.value = terminal.id;
      option.textContent = terminal.id;
      terminalSelect.append(option);
    }
    const usable = terminals.length > 0;
    openButton.disabled = !usable;
    printButton.disabled = !usable;
    terminalSelect.disabled = !usable;
    setStatus(usable ? '' : 'No open terminal in this worktree — open a terminal and come back here.');
  } catch (error) {
    fail(error);
  }
}

async function sendToTerminal(text) {
  const terminalId = terminalSelect.value;
  if (!terminalId) return setStatus('Wybierz terminal.');
  try {
    const result = await call('terminal.sendText', { terminalId, text, enter: true });
    setStatus(result && result.accepted ? 'Sent to terminal.' : 'Terminal rejected the command.');
  } catch (error) {
    fail(error);
  }
}

openButton.addEventListener('click', () => sendToTerminal(OPEN_SNIPPET));
printButton.addEventListener('click', () => sendToTerminal(PRINT_SNIPPET));
terminalSelect.addEventListener('focus', loadTerminals);
loadTerminals();
</script>
</body>
</html>
```

- [ ] **Step 4: Run test and confirm it passes**

Run: `node --test test/panel.test.js`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add panel/index.html test/panel.test.js
git commit -m "feat: static sidebar panel that launches the dashboard through a terminal"
```

---

### Task 12: Plugin entry and wiring everything

**Files:**
- Create: `src/index.js`
- Test: `test/index.test.js`

**Interfaces:**
- Consumes: `normalizeSettings` (Task 2), `readSnapshot` (Task 3), `formatSummary`/`formatStatus` (Task 4), `createWatcher` (Task 5), `writeDashboardUrl`/`removeDashboardUrl` (Task 6), `createDashboardServer`/`createToken` (Task 7), `findOrcaCli`/`openInOrcaBrowser` (Task 9), `startKeepalive` (Task 10).
- Produces: `export default async function activate(context)`. `context` = `{ commands: { register(id, handler) }, events: { on(event, handler) }, host: { call(method, params) }, grantedCapabilities: string[], log(message) }`. Klucze `storage`: `worktrees` (mapa `worktreeId → path`), `lastPort`, `lastSnapshotTokens`.

- [ ] **Step 1: Write failing test**

```js
// test/index.test.js
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import activate from '../src/index.js';

function createContext({ settings = {}, storage = {} } = {}) {
  const registered = new Map();
  const events = new Map();
  const calls = [];
  const store = new Map(Object.entries(storage));
  return {
    registered,
    events,
    calls,
    store,
    context: {
      grantedCapabilities: ['workspace:read', 'terminal:send', 'notifications:show', 'settings:own', 'storage', 'events:subscribe'],
      log() {},
      commands: { register: (id, handler) => registered.set(id, handler) },
      events: { on: (event, handler) => events.set(event, handler) },
      host: {
        call: async (method, params) => {
          calls.push([method, params]);
          if (method === 'settings.get') return { settings };
          if (method === 'storage.get') return { value: store.get(params.key) };
          if (method === 'storage.set') { store.set(params.key, params.value); return { ok: true }; }
          if (method === 'notifications.show') return { delivered: true };
          return {};
        },
      },
    },
  };
}

test('activate registers exactly the declared commands', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  try {
    assert.deepEqual([...harness.registered.keys()].sort(), ['headroom.dashboard', 'headroom.savings', 'headroom.status']);
    assert.deepEqual([...harness.events.keys()].sort(), ['worktree.created', 'worktree.removed']);
  } finally {
    await plugin.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('dashboard startuje i oddaje snapshot pod tokenem', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  await writeFile(join(dir, 'proxy_savings.json'), JSON.stringify({
    schema_version: 5,
    lifetime: { tokens_saved: 100, total_input_tokens: 900, compression_savings_usd: 1 },
    by_model: { 'claude-opus-5': { tokens_saved: 100, tool_tokens_saved: 400, total_input_tokens: 900 } },
    lifetime_metrics: { last_activity_at: '2026-08-31T09:00:00Z', prefix_cache: { requests: 10, hit_requests: 5 } },
  }));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  try {
    const response = await fetch(`${plugin.dashboardUrl()}api/stats`);
    const snapshot = await response.json();
    assert.equal(snapshot.headline.tokensRemoved, 500);
  } finally {
    await plugin.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('savings command shows notification with numbers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  try {
    await harness.registered.get('headroom.savings')({});
    const notification = harness.calls.filter(([method]) => method === 'notifications.show').at(-1);
    assert.ok(notification, 'no notyfikacji');
    assert.match(notification[1].title, /Headroom/);
  } finally {
    await plugin.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('worktree paths from events go to storage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  try {
    await harness.events.get('worktree.created')({ worktreeId: 'w1', path: '/repo/a', branch: 'main' });
    assert.deepEqual(harness.store.get('worktrees'), { w1: '/repo/a' });
    await harness.events.get('worktree.removed')({ worktreeId: 'w1' });
    assert.deepEqual(harness.store.get('worktrees'), {});
  } finally {
    await plugin.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('deactivate closes server and cleans up the URL file', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  const url = plugin.dashboardUrl();
  await plugin.deactivate();
  await assert.rejects(() => fetch(`${url}api/stats`));
  await rm(dir, { recursive: true, force: true });
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/index.test.js`
Expected: FAIL — `Cannot find module '../src/index.js'`.

- [ ] **Step 3: Implement `src/index.js`**

```js
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findOrcaCli, openInOrcaBrowser } from './cli.js';
import { formatStatus, formatSummary } from './format.js';
import { startKeepalive } from './keepalive.js';
import { normalizeSettings } from './settings.js';
import { createDashboardServer, createToken } from './server.js';
import { LEDGER_FILE, PROXY_FILE, readSnapshot } from './sources.js';
import { removeDashboardUrl, writeDashboardUrl } from './url-state.js';
import { createWatcher } from './watcher.js';

const DASHBOARD_DIR = join(dirname(fileURLToPath(import.meta.url)), 'dashboard');
const STORAGE_WORKTREES = 'worktrees';
const STORAGE_LAST_PORT = 'lastPort';

/**
 * Plugin entry. Orca imports this module in a forked Node worker and calls
 * the default export once, then delivers events and command invocations.
 */
export default async function activate(context) {
  const log = (message) => context.log?.(`[headroom] ${message}`);
  const hostCall = (method, params) => context.host.call(method, params);

  const settingsResult = await hostCall('settings.get', {}).catch(() => ({ settings: {} }));
  const settings = normalizeSettings(settingsResult?.settings);

  let lastError = null;
  let snapshot = await readSnapshot({ dir: settings.headroomDir }).catch((error) => {
    lastError = error.message;
    return null;
  });

  const readStorage = async (key) => {
    const result = await hostCall('storage.get', { key }).catch(() => ({ value: undefined }));
    return result?.value;
  };
  const writeStorage = (key, value) => hostCall('storage.set', { key, value }).catch((error) => {
    log(`storage.set ${key} failed: ${error.message}`);
  });

  const token = createToken();
  const preferredPort = Number(await readStorage(STORAGE_LAST_PORT));
  const server = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => snapshot ?? (await readSnapshot({ dir: settings.headroomDir })),
    port: settings.port || (Number.isInteger(preferredPort) && preferredPort > 0 ? preferredPort : 0),
  });

  let dashboardUrl = null;
  try {
    const bound = await server.listen();
    dashboardUrl = bound.url;
    await writeStorage(STORAGE_LAST_PORT, bound.port);
    await writeDashboardUrl(bound.url);
    log(`dashboard listening on ${bound.url}`);
  } catch (error) {
    lastError = `dashboard server failed: ${error.message}`;
    log(lastError);
    if (settings.port || preferredPort) {
      try {
        const bound = await createRetryServer();
        dashboardUrl = bound.url;
      } catch (retryError) {
        log(`retry on ephemeral port failed: ${retryError.message}`);
      }
    }
  }

  async function createRetryServer() {
    const retry = createDashboardServer({
      token,
      dashboardDir: DASHBOARD_DIR,
      getSnapshot: async () => snapshot ?? (await readSnapshot({ dir: settings.headroomDir })),
      port: 0,
    });
    const bound = await retry.listen();
    await writeStorage(STORAGE_LAST_PORT, bound.port);
    await writeDashboardUrl(bound.url);
    return bound;
  }

  const refresh = async () => {
    try {
      snapshot = await readSnapshot({ dir: settings.headroomDir });
      lastError = null;
      server.broadcast(snapshot);
    } catch (error) {
      lastError = error.message;
      log(`refresh failed: ${error.message}`);
    }
  };

  const watchers = [PROXY_FILE, LEDGER_FILE].map((file) =>
    createWatcher({
      dir: settings.headroomDir,
      file,
      pollSeconds: settings.pollSeconds,
      onChange: () => void refresh(),
    }),
  );

  const keepalive = startKeepalive({ hostCall, seconds: settings.keepaliveSeconds, log });

  const notify = (payload) => hostCall('notifications.show', payload).catch((error) => log(`notification failed: ${error.message}`));

  const pickWorktreeCwd = async () => {
    const worktrees = (await readStorage(STORAGE_WORKTREES)) ?? {};
    const paths = Object.values(worktrees).filter((path) => typeof path === 'string' && path);
    return paths.at(-1) ?? undefined;
  };

  context.commands.register('headroom.dashboard', async () => {
    if (!dashboardUrl) {
      return notify({ title: 'Headroom: dashboard not running', body: lastError ?? 'Dashboard server did not start. Check Headroom: Status.' });
    }
    const cliPath = findOrcaCli({ settingPath: settings.orcaCliPath });
    if (!cliPath) {
      return notify({ title: 'Headroom: open manually', body: `Could not find Orca CLI. Paste in browser: ${dashboardUrl}` });
    }
    const result = await openInOrcaBrowser({ cliPath, url: dashboardUrl, cwd: await pickWorktreeCwd() });
    if (!result.ok) {
      lastError = result.error;
      return notify({ title: 'Headroom: failed to open dashboard', body: `${result.error}\n\nURL: ${dashboardUrl}` });
    }
    return { ok: true, url: dashboardUrl };
  });

  context.commands.register('headroom.savings', async () => {
    await refresh();
    const current = snapshot ?? (await readSnapshot({ dir: settings.headroomDir }));
    await notify(formatSummary(current));
    return { ok: true };
  });

  context.commands.register('headroom.status', async () => {
    const current = snapshot ?? (await readSnapshot({ dir: settings.headroomDir }));
    await notify(
      formatStatus({
        snapshot: current,
        url: dashboardUrl,
        port: dashboardUrl ? Number(new URL(dashboardUrl).port) : null,
        cliPath: findOrcaCli({ settingPath: settings.orcaCliPath }),
        lastError,
      }),
    );
    return { ok: true };
  });

  context.events.on('worktree.created', async (payload) => {
    if (!payload?.worktreeId || typeof payload.path !== 'string') return;
    const worktrees = (await readStorage(STORAGE_WORKTREES)) ?? {};
    worktrees[payload.worktreeId] = payload.path;
    await writeStorage(STORAGE_WORKTREES, worktrees);
  });

  context.events.on('worktree.removed', async (payload) => {
    if (!payload?.worktreeId) return;
    const worktrees = (await readStorage(STORAGE_WORKTREES)) ?? {};
    delete worktrees[payload.worktreeId];
    await writeStorage(STORAGE_WORKTREES, worktrees);
  });

  return {
    dashboardUrl: () => dashboardUrl,
    async deactivate() {
      keepalive.stop();
      for (const watcher of watchers) watcher.stop();
      await server.close();
      await removeDashboardUrl().catch(() => {});
    },
  };
}
```

- [ ] **Step 4: Run the full test suite**

Run: `npm test`
Expected: PASS — wszystkie pliki testowe zielone.

- [ ] **Step 5: Commit**

```bash
git add src/index.js test/index.test.js
git commit -m "feat: plugin entry wiring dashboard, commands, events and keepalive"
```

---

### Task 13: Harness and contract with real Orca host

**Files:**
- Create: `tools/harness.mjs`
- Test: `test/host-contract.test.js`

**Interfaces:**
- Consumes: `src/index.js` (Task 12), `orca-plugin.json` (Task 1).
- Produces: `tools/harness.mjs` forking `plugin-host-entry.js` z **installed** Orki i speaking its protocol (`init`, `invokeCommand`, `deliverEvent`, `hostCall`/`hostResult`, `shutdown`). Export `runHarness({ resources, capabilities }) → Promise<{ commands, hostCalls, invoke, deliver, shutdown }>`.

- [ ] **Step 1: Write failing test kontraktowy**

```js
// test/host-contract.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { findOrcaResources, runHarness } from '../tools/harness.mjs';

const MANIFEST = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'));
const DECLARED = MANIFEST.contributes.commands.map((command) => command.id).sort();
const GRANTED = MANIFEST.capabilities.map((entry) => entry.kind);

test('worker registers exactly the declared commands', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED });
  try {
    assert.deepEqual([...harness.commands].sort(), DECLARED);
  } finally {
    await harness.shutdown();
  }
});

test('worker doesn't call any host method outside declared capabilities', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED });
  try {
    await harness.invoke('headroom.status', {});
    const allowed = new Set(['settings.get', 'settings.set', 'storage.get', 'storage.set', 'storage.delete', 'storage.keys', 'notifications.show', 'workspace.readContext', 'terminal.sendText', 'events.subscribe']);
    for (const method of harness.hostCalls) {
      assert.ok(allowed.has(method), `worker called ${method}, which we don't declare`);
    }
  } finally {
    await harness.shutdown();
  }
});

test('keepalive calls host in window shorter than reap threshold', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED, settings: { keepaliveSeconds: 30 } });
  try {
    const before = harness.hostCalls.filter((method) => method === 'settings.get').length;
    await new Promise((resolve) => setTimeout(resolve, 32_000));
    const after = harness.hostCalls.filter((method) => method === 'settings.get').length;
    assert.ok(after > before, 'keepalive did not fire in 32 s');
  } finally {
    await harness.shutdown();
  }
});
```

- [ ] **Step 2: Run test and confirm it fails**

Run: `node --test test/host-contract.test.js`
Expected: FAIL — `Cannot find module '../tools/harness.mjs'`.

- [ ] **Step 3: Implement `tools/harness.mjs`**

```js
import { fork } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function findOrcaResources() {
  if (process.env.ORCA_RESOURCES && existsSync(process.env.ORCA_RESOURCES)) return process.env.ORCA_RESOURCES;
  try {
    for (const name of readdirSync('/tmp')) {
      if (!name.startsWith('.mount_Orca')) continue;
      const candidate = join('/tmp', name, 'resources');
      if (existsSync(candidate)) return candidate;
    }
  } catch {
    // no /tmp do przejrzenia
  }
  const local = join(homedir(), 'Applications', 'orca', 'resources');
  return existsSync(local) ? local : null;
}

export function hostEntryPath(resources) {
  return join(resources, 'app.asar.unpacked', 'out', 'main', 'plugin-host-entry.js');
}

/**
 * Forks real worker host from installed Orca, so the contract breaks here,
 * not on the user's machine when Orca changes the protocol.
 */
export async function runHarness({ resources, capabilities, settings = {}, storage = {} } = {}) {
  const entry = hostEntryPath(resources);
  if (!existsSync(entry)) throw new Error(`plugin host entry not found at ${entry}`);

  const child = fork(entry, [], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const hostCalls = [];
  const store = new Map(Object.entries(storage));
  const pendingCommands = new Map();
  let commands = [];
  let readyResolve;
  const ready = new Promise((resolve) => {
    readyResolve = resolve;
  });

  const respond = (callId, value) => child.send({ type: 'hostResult', callId, ok: true, value });

  child.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'ready') {
      commands = message.commands ?? [];
      readyResolve();
      return;
    }
    if (message.type === 'commandResult') {
      const entryPromise = pendingCommands.get(message.callId);
      if (!entryPromise) return;
      pendingCommands.delete(message.callId);
      if (message.ok) entryPromise.resolve(message.value);
      else entryPromise.reject(new Error(message.error ?? 'command failed'));
      return;
    }
    if (message.type === 'hostCall') {
      hostCalls.push(message.method);
      const { method, params, callId } = message;
      if (method === 'settings.get') return respond(callId, { settings });
      if (method === 'storage.get') return respond(callId, { value: store.get(params?.key) });
      if (method === 'storage.set') {
        store.set(params?.key, params?.value);
        return respond(callId, { ok: true });
      }
      if (method === 'storage.keys') return respond(callId, { keys: [...store.keys()] });
      if (method === 'notifications.show') return respond(callId, { delivered: true });
      if (method === 'workspace.readContext') return respond(callId, { branch: 'main', displayName: 'harness', terminals: [] });
      if (method === 'terminal.sendText') return respond(callId, { accepted: true });
      if (method === 'events.subscribe') return respond(callId, { subscribed: params?.events ?? [] });
      return child.send({ type: 'hostResult', callId, ok: false, errorCode: 'unavailable', error: `harness has no ${method}` });
    }
  });

  child.send({
    type: 'init',
    pluginId: 'emgiezet.headroom',
    pluginRoot: PLUGIN_ROOT,
    mainEntry: 'src/index.js',
    grantedCapabilities: capabilities,
  });

  await ready;

  let nextCallId = 1;
  let nextEventId = 1;

  return {
    commands,
    hostCalls,
    invoke(commandId, args) {
      const callId = nextCallId++;
      return new Promise((resolve, reject) => {
        pendingCommands.set(callId, { resolve, reject });
        child.send({ type: 'invokeCommand', callId, commandId, args });
      });
    },
    deliver(event, payload) {
      child.send({ type: 'deliverEvent', eventId: nextEventId++, event, payload });
    },
    shutdown() {
      return new Promise((resolve) => {
        child.once('exit', () => resolve());
        child.send({ type: 'shutdown' });
        setTimeout(() => child.kill('SIGKILL'), 3000).unref?.();
      });
    },
  };
}

if (process.argv[1] && process.argv[1].endsWith('harness.mjs')) {
  const resources = findOrcaResources();
  if (!resources) {
    console.error('Orca resources not found; set ORCA_RESOURCES');
    process.exit(1);
  }
  const harness = await runHarness({ resources, capabilities: ['workspace:read', 'terminal:send', 'notifications:show', 'settings:own', 'storage', 'events:subscribe'] });
  console.log('registered commands:', harness.commands);
  console.log(await harness.invoke('headroom.status', {}));
  console.log('host calls:', harness.hostCalls);
  await harness.shutdown();
}
```

- [ ] **Step 4: Run tests and harness manually**

Run: `node --test test/host-contract.test.js`
Expected: PASS albo `skipped` with reason, if Orca is not on the machine.

Run: `node tools/harness.mjs`
Expected: printed three registered commands, result `headroom.status` and list of host calls containing `settings.get`, `storage.get`, `notifications.show`.

- [ ] **Step 5: Commit**

```bash
git add tools/harness.mjs test/host-contract.test.js
git commit -m "test: host contract against the real Orca plugin worker host"
```

---

### Task 14: README and final verification

**Files:**
- Create: `README.md`
- Modify: `docs/superpowers/plans/2026-08-31-orca-headroom-savings.md` (unchecking steps)

**Interfaces:**
- Consumes: everything above.
- Produces: README describing installation, six capabilities line by line, keepalive, panel limitations and metric definitions.

- [ ] **Step 1: Write README**

README must contain, without wrapping:

- what the plugin shows and where it gets numbers from: `lifetime.tokens_saved` + Σ`by_model[*].tool_tokens_saved`, addition from ledger, `lifetime.compression_savings_usd`, `lifetime.cache_savings_usd`
- table „capability → why it's needed" for all six
- paragraph that worker is trusted Node code **listening on socket** `127.0.0.1`, because API v0 has no `net:listen` ani `process:exec`, with which this could be narrowed
- akapit o keepalive: `settings.get` co 120 s, bo host reapuje bezczynnego workera po 300 s
- section „Known limits of host API v1": no `statusBar`, panel without channel to worker, `workspace.readContext` without path, commands without worktree context
- sentence that plugin never writes to `~/.headroom`, and caveat that `headroom savings` run from panel button is headroom's read path, which may compact its own ledger
- installation instructions from local path and information that Orca needs plugin system enabled (`pluginSystemEnabled`)

- [ ] **Step 2: Run the full test suite**

Run: `npm test`
Expected: PASS everywhere; tests dependent on Orca either PASS or `skipped` with reason.

- [ ] **Step 3: Live dashboard verification**

```bash
node -e "import('./src/index.js').then(async ({ default: activate }) => {
  const settings = { headroomDir: process.env.HOME + '/.headroom' };
  const store = new Map();
  const plugin = await activate({
    grantedCapabilities: [],
    log: console.log,
    commands: { register() {} },
    events: { on() {} },
    host: { call: async (method, params) => {
      if (method === 'settings.get') return { settings };
      if (method === 'storage.get') return { value: store.get(params.key) };
      if (method === 'storage.set') { store.set(params.key, params.value); return { ok: true }; }
      return {};
    } },
  });
  console.log('dashboard:', plugin.dashboardUrl());
})"
```

Open the printed URL in browser and visually confirm: headline z tokenami, `%` of input, paski per model, cache row labeled as prompt caching, Compact/Detailed toggle surviving reload, sparkline. Take screenshot. Then check that writing to `~/.headroom/proxy_savings.json` (natural, through agent work) updates view without page reload.

- [ ] **Step 4: Weryfikacja w Orce**

1. Orca → Settings → Plugins → enable plugin system, install from local path `<path-to-this-checkout>`.
2. Accept consent and verify that the capabilities list shows exactly six items.
3. Open panel „Headroom Savings" in sidebar, select terminal, click „Open dashboard" — dashboard must open in the built-in browser.
4. From palette run `Headroom: Show savings summary` i `Headroom: Show integration status` — both notifications must show real numbers.
5. Leave Orca idle for 10 minutes and refresh the dashboard tab — it must be alive (proof of keepalive).

- [ ] **Step 5: Commit**

```bash
git add README.md docs/superpowers/plans/2026-08-31-orca-headroom-savings.md
git commit -m "docs: README with capability rationale and host API limits"
```

---

## Self-Review

**1. Spec coverage**

| Sekcja spec-u | Zadanie |
| --- | --- |
| §3 ograniczenia platformy (panel, hash, reap, dev watcher, CLI) | Task 1 (manifest), 10 (keepalive), 11 (panel), 13 (kontrakt) |
| §4 data i definicje metryk | Task 3 |
| §4.4 addition from ledger | Task 3, test "only events fresher than the last proxy flush are counted" |
| §4.6 mismatch of two dollar fields | Task 3, test „no pola z dolarem ukrywa dolara" |
| §5.1 watch katalogu | Task 5 |
| §5.2 serwer, token, port | Task 7 |
| §5.3 otwieranie dashboardu | Task 9 (CLI), Task 11 (panel), Task 12 (komenda) |
| §5.4 modules | Task 2–12, 1:1 with files table |
| §5.5 manifest | Task 1 |
| §5.6 ustawienia | Task 2 |
| §6 dashboard content | Task 8 |
| §7 panel | Task 11 |
| §8 commands | Task 12 |
| §9 errors and edge cases | Task 3 (data), 7 (SSE limit, 404), 11 (sesja, no terminali), 12 (no serwera, no CLI, retry portu) |
| §10 tests | every task + Task 13 |
| §12 kryteria akceptacji | Task 14 stepi 2–4 |

Conscious gap: acceptance criterion §12.1 (hash-addressed installation) can be checked only manually in Orca — Task 14 step 4.

**2. Placeholder scan** — no „TBD", „TODO", „handle errors" without code. Every code step has content to paste.

**3. Type consistency** — checked transitions: `Snapshot` z of Task 3 is consumed identically in Tasks 4, 7, 8, 12 (`headline.tokensRemoved`, `headline.liveTokens`, `cache.hitRate`, `session.tokensSaved`, `models[].tokensRemoved`, `clients[].calls`, `history[].tokensRemoved`). `createWatcher` has signature everywhere `{ dir, file, onChange, debounceMs, pollSeconds }`. `KEEPALIVE_MIN_SECONDS`/`KEEPALIVE_MAX_SECONDS` are defined once, in `src/settings.js` (Task 2), and imported in Task 10. `PROXY_FILE`/`LEDGER_FILE` exports `src/sources.js` and uses `src/index.js`. `findOrcaCli`/`openInOrcaBrowser` have the same names in Tasks 9 i 12.

One conscious backward dependency: test „dashboard page is served" (Task 7) requires assets from Task 8 — zapisane wprost w stepu 4 of Task 7.
