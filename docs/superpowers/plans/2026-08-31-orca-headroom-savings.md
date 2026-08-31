# Orca Headroom Savings Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Plugin do Orca ADE, który pokazuje realne oszczędności headrooma: dashboard na loopbacku serwowany przez workera i otwierany we wbudowanej przeglądarce Orki, plus statyczny panel-launcher w sidebarze i trzy komendy w palecie.

**Architecture:** Worker plugina (Node, out-of-process) czyta `~/.headroom/proxy_savings.json` przez watch na katalogu, liczy metryki, trzyma je w pamięci i wystawia pod `http://127.0.0.1:<port>/d/<token>` z SSE. Panel w sidebarze jest statycznym HTML-em bez liczb (piaskownica CSP nie ma kanału do workera) i tylko wstrzykuje do terminala jednolinijkowiec otwierający dashboard. Worker utrzymuje się przy życiu wołając `settings.get` co 120 s, bo host ubija bezczynne workery po 300 s.

**Tech Stack:** Node ≥ 22 (ESM, `"type": "module"`), wyłącznie moduły wbudowane — zero zależności runtime i zero build stepu. Testy: `node:test` + `node:assert/strict`. Orca `pluginApi 1`, manifest `orca-plugin.json`.

**Spec:** `docs/superpowers/specs/2026-08-31-orca-headroom-savings-design.md`

## Global Constraints

- Zero zależności runtime i dev. Tylko moduły `node:*`. Bez bundlera, bez transpilacji — Orca importuje `src/index.js` bezpośrednio.
- ESM. `package.json` ma `"type": "module"`, `"engines": { "node": ">=22" }`.
- `engines.orca` w manifeście: `">=1.4.192"`.
- Kod pluginu **nigdy** nie otwiera niczego w `~/.headroom` w trybie zapisu. Dozwolone wyłącznie `readFile`, `createReadStream`, `stat`, `watch`. Żadnego wołania `headroom` z flagą modyfikującą (`--reset` itp.).
- Panel może wywołać **tylko** `workspace.readContext`, `terminal.sendText`, `notifications.show`. Nic więcej nie przejdzie przez `isPluginPanelAction`.
- Limity mostka panelu: 30 wiadomości / 10 000 ms, wiadomość ≤ 64 KiB. Przekroczenie → `errorCode: "rate_limited"`. Panel nie pollinguje.
- Keepalive musi mieścić się poniżej progu reapa: `idleReapMs = 3e5`. Interwał zaciskany do przedziału 30–240 s.
- Serwer binduje wyłącznie `127.0.0.1`. Każda ścieżka jest pod prefiksem `/d/<token>`; zły token → 404.
- Brakujące pole ukrywa element UI. **Nigdy** nie renderujemy `0` w miejsce nieznanej wartości.
- Nie wolno cicho podstawiać `lifetime_metrics.cost.compression_savings_usd` (podaje ~8x mniej) za `lifetime.compression_savings_usd`.
- Metryka główna: `lifetime.tokens_saved` + Σ`by_model[*].tool_tokens_saved`, doliczana zdarzeniami z ledgera z `ts > last_activity_at`.
- Zero cyklicznych notyfikacji. Notyfikacje wyłącznie w odpowiedzi na komendę.
- Commit po każdym zadaniu. Wiadomości w trybie `feat:` / `test:` / `docs:` / `chore:`.

---

### Task 1: Szkielet repo i manifest

**Files:**
- Create: `package.json`
- Create: `orca-plugin.json`
- Create: `.gitignore`
- Test: `test/manifest.test.js`

**Interfaces:**
- Consumes: nic.
- Produces: `orca-plugin.json` deklarujący panel `savings`, komendy `headroom.dashboard`, `headroom.savings`, `headroom.status`, zdarzenia `worktree.created`, `worktree.removed` i sześć capabilities. Ścieżka `main: "src/index.js"`, panel `entry: "panel/index.html"`.

- [ ] **Step 1: Napisz test walidujący manifest schematem zod z zainstalowanej Orki**

Test lokalizuje resources Orki tak samo jak `orca-wakatime/test/manifest.test.js`: zmienna `ORCA_RESOURCES`, potem typowe ścieżki AppImage. Gdy Orki nie ma — `t.skip` z powodem, nigdy fałszywy PASS.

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

test('manifest deklaruje dokładnie te capabilities, których używamy', () => {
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

test('manifest przechodzi walidację schematem z zainstalowanej Orki', async (t) => {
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

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/manifest.test.js`
Expected: FAIL — `Cannot find module '../orca-plugin.json'`.

- [ ] **Step 3: Dodaj `package.json`, `.gitignore` i manifest**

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

- [ ] **Step 4: Uruchom test i potwierdź, że przechodzi**

Run: `node --test test/manifest.test.js`
Expected: PASS (drugi test może być `skipped`, jeśli Orki nie ma na maszynie — to dopuszczalne).

- [ ] **Step 5: Commit**

```bash
git add package.json orca-plugin.json .gitignore test/manifest.test.js
git commit -m "feat: manifest and repo scaffold for the headroom savings plugin"
```

---

### Task 2: Ustawienia i ich domyślne wartości

**Files:**
- Create: `src/settings.js`
- Test: `test/settings.test.js`

**Interfaces:**
- Consumes: nic.
- Produces: `SETTING_DEFAULTS`, `normalizeSettings(raw) → { headroomDir, pollSeconds, keepaliveSeconds, orcaCliPath, port, debug }`. Wszystkie moduły biorą konfigurację wyłącznie przez ten obiekt.

- [ ] **Step 1: Napisz failujący test**

```js
// test/settings.test.js
import assert from 'node:assert/strict';
import test from 'node:test';

import { SETTING_DEFAULTS, normalizeSettings } from '../src/settings.js';

test('śmieci wracają do domyślnych', () => {
  assert.deepEqual(normalizeSettings(undefined), { ...SETTING_DEFAULTS });
  assert.deepEqual(normalizeSettings(null), { ...SETTING_DEFAULTS });
  assert.deepEqual(normalizeSettings('nonsense'), { ...SETTING_DEFAULTS });
  assert.deepEqual(normalizeSettings({ pollSeconds: 'often' }), { ...SETTING_DEFAULTS });
});

test('keepalive nigdy nie przekracza progu reapa hosta', () => {
  assert.equal(normalizeSettings({ keepaliveSeconds: 9999 }).keepaliveSeconds, 240);
  assert.equal(normalizeSettings({ keepaliveSeconds: 1 }).keepaliveSeconds, 30);
  assert.equal(normalizeSettings({ keepaliveSeconds: 200 }).keepaliveSeconds, 200);
});

test('polling i port są zaciskane do sensownych zakresów', () => {
  assert.equal(normalizeSettings({ pollSeconds: 0 }).pollSeconds, 1);
  assert.equal(normalizeSettings({ pollSeconds: 3600 }).pollSeconds, 60);
  assert.equal(normalizeSettings({ port: -1 }).port, 0);
  assert.equal(normalizeSettings({ port: 70000 }).port, 0);
  assert.equal(normalizeSettings({ port: 45999 }).port, 45999);
});

test('ścieżki są przycinane, a puste traktowane jak brak', () => {
  assert.equal(normalizeSettings({ orcaCliPath: '  /usr/bin/orca  ' }).orcaCliPath, '/usr/bin/orca');
  assert.equal(normalizeSettings({ orcaCliPath: '   ' }).orcaCliPath, '');
  assert.equal(normalizeSettings({ headroomDir: '~/.headroom-alt' }).headroomDir, '~/.headroom-alt');
});
```

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/settings.test.js`
Expected: FAIL — `Cannot find module '../src/settings.js'`.

- [ ] **Step 3: Zaimplementuj `src/settings.js`**

```js
import { homedir } from 'node:os';
import { join } from 'node:path';

export const KEEPALIVE_MIN_SECONDS = 30;
export const KEEPALIVE_MAX_SECONDS = 240; // host reapuje bezczynnego workera po 300 s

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

- [ ] **Step 4: Uruchom test i potwierdź, że przechodzi**

Run: `node --test test/settings.test.js`
Expected: PASS (4 testy).

- [ ] **Step 5: Commit**

```bash
git add src/settings.js test/settings.test.js
git commit -m "feat: settings normalization with keepalive clamped below the reap threshold"
```

---

### Task 3: Odczyt i metryki headrooma

**Files:**
- Create: `src/sources.js`
- Create: `test/fixtures/proxy_savings.json`
- Create: `test/fixtures/savings_events.jsonl`
- Test: `test/sources.test.js`

**Interfaces:**
- Consumes: nic.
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

- [ ] **Step 1: Dodaj fixture'y (odkażone kopie realnych plików)**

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

Ostatnia linia jest celowo urwana — test dowodzi, że parser ją ignoruje zamiast się wywalić:

```
{"v":1,"ts":"2026-08-31T09:20:00.000000+00:00","before":40000,"after":38000,"saved":2000,"cost_usd":0.01,"model":"claude-opus-5","client":"claude-code","source":"proxy","pid":1}
{"v":1,"ts":"2026-08-31T10:47:08.146148+00:00","before":133908,"after":126793,"saved":7115,"cost_usd":0.035575,"model":"claude-opus-5","client":"claude-code","source":"proxy","pid":3608431}
{"v":1,"ts":"2026-08-31T10:48:00.000000+00:00","before":1000,"after":9
```

- [ ] **Step 2: Napisz failujący test**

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
```

- [ ] **Step 3: Uruchom test i potwierdź, że pada**

Run: `node --test test/sources.test.js`
Expected: FAIL — `Cannot find module '../src/sources.js'`.

- [ ] **Step 4: Zaimplementuj `src/sources.js`**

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
      continue; // urwana lub uszkodzona linia — plik jest append-only, czytamy bez locka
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

- [ ] **Step 5: Uruchom test i potwierdź, że przechodzi**

Run: `node --test test/sources.test.js`
Expected: PASS (11 testów).

- [ ] **Step 6: Commit**

```bash
git add src/sources.js test/sources.test.js test/fixtures
git commit -m "feat: headroom savings metrics with ledger top-up and schema guards"
```

---

### Task 4: Formatowanie liczb, notyfikacji i statusu

**Files:**
- Create: `src/format.js`
- Test: `test/format.test.js`

**Interfaces:**
- Consumes: `Snapshot` z Taska 3.
- Produces: `formatTokens(n) → string`, `formatUsd(n) → string|null`, `formatPercent(n) → string|null`, `formatSummary(snapshot) → { title, body }`, `formatStatus(state) → { title, body }`, gdzie `state = { snapshot, url, port, cliPath, lastError, settings }`. Oba wyniki respektują limity hosta: `title` ≤ 120, `body` ≤ 1000 znaków.

- [ ] **Step 1: Napisz failujący test**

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
```

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/format.test.js`
Expected: FAIL — `Cannot find module '../src/format.js'`.

- [ ] **Step 3: Zaimplementuj `src/format.js`**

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
      title: clamp('Headroom: brak danych', 120),
      body: clamp('headroom jeszcze nic nie zapisał w tym katalogu. Uruchom proxy headrooma albo sprawdź ustawienie headroomDir.', 1000),
      };
  }
  const percent = formatPercent(snapshot.headline.percent);
  const title = clamp(
    `Headroom: ${formatTokens(snapshot.headline.tokensRemoved)} tokenów usuniętych${percent ? ` · ${percent} wejścia` : ''}`,
    120,
  );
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
    lines.push(`Sesja od ${snapshot.session.startedAt ?? '—'}: ${formatTokens(snapshot.session.tokensSaved)} tokenów`);
  }
  if (snapshot.headline.liveEvents > 0) {
    lines.push(`Doliczone na żywo z ledgera: ${formatTokens(snapshot.headline.liveTokens)} (${snapshot.headline.liveEvents} zdarzeń)`);
  }
  if (snapshot.mode === 'ledger-only') lines.push('Tryb degradowany: brak proxy, brak danych o cache i o sesji.');
  if (snapshot.warnings.includes('schema-mismatch')) lines.push(`Schemat ${snapshot.schemaVersion ?? '?'} — obsługiwany jest 5.`);
  return { title, body: clamp(lines.join('\n'), 1000) };
}

export function formatStatus({ snapshot, url, port, cliPath, lastError, now = Date.now() }) {
  const lines = [];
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
  if (snapshot.warnings.length > 0) lines.push(`Ostrzeżenia: ${snapshot.warnings.join(', ')}`);
  if (lastError) lines.push(`Ostatni błąd: ${lastError}`);
  return { title: clamp('Headroom: status integracji', 120), body: clamp(lines.join('\n'), 1000) };
}
```

- [ ] **Step 4: Uruchom test i potwierdź, że przechodzi**

Run: `node --test test/format.test.js`
Expected: PASS (5 testów).

- [ ] **Step 5: Commit**

```bash
git add src/format.js test/format.test.js
git commit -m "feat: notification and status formatting within host length limits"
```

---

### Task 5: Obserwator plików odporny na podmianę inode'a

**Files:**
- Create: `src/watcher.js`
- Test: `test/watcher.test.js`

**Interfaces:**
- Consumes: nic.
- Produces: `createWatcher({ dir, file, onChange, debounceMs = 250, pollSeconds = 5 }) → { stop(), poke() }`.

- [ ] **Step 1: Napisz failujący test — dowód, że watch na katalogu łapie `rename`**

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

test('atomowy zapis przez tmp+rename budzi obserwatora', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  await writeFile(target, '{"schema_version":5}');
  let hits = 0;
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 20, pollSeconds: 1, onChange: () => { hits += 1; } });
  try {
    const tmp = join(dir, '.tmp-write');
    await writeFile(tmp, '{"schema_version":5,"lifetime":{}}');
    await rename(tmp, target); // dokładnie to, co robi savings_tracker.py
    assert.equal(await waitFor(() => hits >= 1), true, 'rename nie obudził obserwatora');
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('seria zapisów jest zdebouncowana do jednego wywołania', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-'));
  const target = join(dir, 'proxy_savings.json');
  let hits = 0;
  const watcher = createWatcher({ dir, file: 'proxy_savings.json', debounceMs: 120, pollSeconds: 60, onChange: () => { hits += 1; } });
  try {
    for (let i = 0; i < 5; i += 1) {
      await writeFile(target, `{"n":${i}}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(hits, 1, `oczekiwano jednego wywołania, było ${hits}`);
  } finally {
    watcher.stop();
    await rm(dir, { recursive: true, force: true });
  }
});

test('stop() ucisza obserwatora na dobre', async () => {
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

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/watcher.test.js`
Expected: FAIL — `Cannot find module '../src/watcher.js'`.

- [ ] **Step 3: Zaimplementuj `src/watcher.js`**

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
    // Katalog, nie plik: headroom zapisuje przez tmp+rename, co podmienia inode
    // i uśmierca watch założony na samym pliku.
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
      // plik jeszcze nie istnieje — nic do zrobienia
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

- [ ] **Step 4: Uruchom test i potwierdź, że przechodzi**

Run: `node --test test/watcher.test.js`
Expected: PASS (3 testy).

- [ ] **Step 5: Commit**

```bash
git add src/watcher.js test/watcher.test.js
git commit -m "feat: directory watcher that survives headroom's tmp+rename writes"
```

---

### Task 6: Publikacja URL dashboardu w katalogu stanu

**Files:**
- Create: `src/url-state.js`
- Test: `test/url-state.test.js`

**Interfaces:**
- Consumes: nic.
- Produces: `stateDir(env) → string`, `dashboardUrlPath(env) → string`, `writeDashboardUrl(url, env) → Promise<string>`, `removeDashboardUrl(env) → Promise<void>`. Katalog `orca-headroom` pod `$XDG_STATE_HOME` lub `~/.local/state`; plik `dashboard.url` z trybem 0600.

- [ ] **Step 1: Napisz failujący test**

```js
// test/url-state.test.js
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { dashboardUrlPath, removeDashboardUrl, stateDir, writeDashboardUrl } from '../src/url-state.js';

test('XDG_STATE_HOME jest respektowany, z fallbackiem na ~/.local/state', () => {
  assert.equal(stateDir({ XDG_STATE_HOME: '/xdg' }), join('/xdg', 'orca-headroom'));
  assert.equal(stateDir({ XDG_STATE_HOME: '   ' }).endsWith(join('.local', 'state', 'orca-headroom')), true);
  assert.equal(stateDir({}).endsWith(join('.local', 'state', 'orca-headroom')), true);
});

test('URL zapisywany jest z trybem 0600 i usuwalny idempotentnie', async () => {
  const base = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));
  const env = { XDG_STATE_HOME: base };
  try {
    const path = await writeDashboardUrl('http://127.0.0.1:45123/d/abc', env);
    assert.equal(path, dashboardUrlPath(env));
    assert.equal((await readFile(path, 'utf8')).trim(), 'http://127.0.0.1:45123/d/abc');
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    await removeDashboardUrl(env);
    await removeDashboardUrl(env); // drugi raz nie może rzucić
    await assert.rejects(() => stat(path));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
```

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/url-state.test.js`
Expected: FAIL — `Cannot find module '../src/url-state.js'`.

- [ ] **Step 3: Zaimplementuj `src/url-state.js`**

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
  await chmod(path, 0o600); // plik mógł istnieć z luźniejszym trybem
  return path;
}

export async function removeDashboardUrl(env = process.env) {
  await rm(dashboardUrlPath(env), { force: true });
}
```

- [ ] **Step 4: Uruchom test i potwierdź, że przechodzi**

Run: `node --test test/url-state.test.js`
Expected: PASS (2 testy).

- [ ] **Step 5: Commit**

```bash
git add src/url-state.js test/url-state.test.js
git commit -m "feat: publish the dashboard URL to the XDG state dir"
```

---

### Task 7: Serwer dashboardu na loopbacku z SSE

**Files:**
- Create: `src/server.js`
- Test: `test/server.test.js`

**Interfaces:**
- Consumes: `Snapshot` z Taska 3.
- Produces: `createDashboardServer({ token, dashboardDir, getSnapshot, host = '127.0.0.1', port = 0 }) → { listen(): Promise<{ port, url }>, close(): Promise<void>, broadcast(snapshot): void, clientCount(): number, url(): string|null }`, `MAX_SSE_CLIENTS = 8`, `createToken() → string`.

- [ ] **Step 1: Napisz failujący test**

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

test('serwer słucha tylko na loopbacku i zwraca statystyki pod tokenem', async () => {
  await withServer(async ({ token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stats`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.headline.tokensRemoved, 3575592);
  });
});

test('zły token to 404, tak samo jak ścieżka bez prefiksu', async () => {
  await withServer(async ({ port }) => {
    assert.equal((await fetch(`http://127.0.0.1:${port}/d/deadbeef/api/stats`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/api/stats`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  });
});

test('strona dashboardu jest serwowana z katalogu assetów', async () => {
  await withServer(async ({ token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/html/);
    assert.match(await response.text(), /Headroom/);
  });
});

test('broadcast dolatuje do klienta SSE', async () => {
  await withServer(async ({ server, token, port }) => {
    const response = await fetch(`http://127.0.0.1:${port}/d/${token}/api/stream`);
    assert.equal(response.headers.get('content-type'), 'text/event-stream');
    const reader = response.body.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    assert.match(first, /^data: /m); // snapshot wysyłany natychmiast po podłączeniu

    server.broadcast({ ...SNAPSHOT, headline: { ...SNAPSHOT.headline, tokensRemoved: 4242 } });
    const next = new TextDecoder().decode((await reader.read()).value);
    assert.match(next, /4242/);
    await reader.cancel();
  });
});

test('nadmiarowi klienci SSE są odrzucani z 503', async () => {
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

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/server.test.js`
Expected: FAIL — `Cannot find module '../src/server.js'`.

- [ ] **Step 3: Zaimplementuj `src/server.js`**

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

- [ ] **Step 4: Uruchom test i potwierdź, że przechodzi**

Run: `node --test test/server.test.js`
Expected: PASS (5 testów). Test „strona dashboardu" wymaga `src/dashboard/index.html` z Taska 8 — jeśli wykonujesz zadania w kolejności, ten jeden test na tym etapie pada na 404. Wtedy zaimplementuj Task 8 i uruchom oba pakiety testów razem.

- [ ] **Step 5: Commit**

```bash
git add src/server.js test/server.test.js
git commit -m "feat: loopback dashboard server with token-gated SSE"
```

---

### Task 8: Assety dashboardu

**Files:**
- Create: `src/dashboard/index.html`
- Create: `src/dashboard/app.css`
- Create: `src/dashboard/app.js`
- Test: `test/dashboard.test.js`

**Interfaces:**
- Consumes: `/api/stats` i `/api/stream` z Taska 7, kształt `Snapshot` z Taska 3.
- Produces: statyczne assety serwowane przez workera. `app.js` renderuje headline, paski per model, wiersz cache, wiersz sesji, sparkline z `history[]` i banery ostrzeżeń; tryb `compact`/`detailed` trzyma w `localStorage` pod kluczem `orca-headroom-density`.

- [ ] **Step 1: Napisz failujący test**

```js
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
```

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/dashboard.test.js`
Expected: FAIL — `ENOENT` na `src/dashboard/index.html`.

- [ ] **Step 3: Zaimplementuj assety**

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
  <h2>Sesja bieżąca</h2>
  <p id="session" class="sub"></p>
  <p class="muted">Sesja headrooma resetuje się po 60 minutach bezczynności.</p>
</section>

<section id="cache-block" class="detailed-only" hidden>
  <h2>Cache</h2>
  <p id="cache" class="sub"></p>
  <p class="muted">To oszczędność z prompt caching providera, nie z kompresji headrooma.</p>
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
  'schema-mismatch': 'Nierozpoznany schemat danych headrooma — pokazuję tylko pola, które rozumiem.',
  'no-proxy': 'Brak proxy headrooma: dane z 30-dniowego ledgera, bez cache i bez sesji.',
  'no-data': 'headroom jeszcze nic nie zapisał.',
  'proxy-unparsable': 'proxy_savings.json nie dał się sparsować — pokazuję ostatni dobry stan.',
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
  setText('tokens', snapshot.mode === 'missing' ? 'brak danych' : `${tokens(snapshot.headline.tokensRemoved)} tokenów usuniętych`);
  setText('percent', percent(snapshot.headline.percent) ? `${percent(snapshot.headline.percent)} wejścia wyciętego` : null);
  setText('compression', usd(snapshot.compressionUsd) ? `${usd(snapshot.compressionUsd)} oszczędności z kompresji (lifetime.compression_savings_usd)` : null);
  setText('live', snapshot.headline.liveEvents > 0 ? `+${tokens(snapshot.headline.liveTokens)} doliczone z ledgera na żywo` : null);

  const session = snapshot.session;
  setBlock('session-block', Boolean(session && session.tokensSaved !== null));
  if (session && session.tokensSaved !== null) {
    const parts = [`${tokens(session.tokensSaved)} tokenów`];
    if (session.requests !== null) parts.push(`${session.requests} requestów`);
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
    if (tokens(cache.readTokens)) parts.push(`${tokens(cache.readTokens)} tokenów z cache`);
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
    detail: [tokens(row.tokensRemoved), `${row.calls} wywołań`].filter(Boolean).join(' · '),
  }));
  renderRows('clients', 'clients-block', clients, clients.reduce((sum, row) => sum + row.value, 0));

  renderHistory(snapshot.history ?? []);

  const freshness = document.getElementById('freshness');
  freshness.textContent = snapshot.lastActivityMs
    ? `dane z ${new Date(snapshot.lastActivityMs).toLocaleTimeString()}`
    : 'brak znacznika czasu';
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
    // pojedyncza uszkodzona ramka nie może zabić widoku
  }
});
```

- [ ] **Step 4: Uruchom testy i potwierdź, że przechodzą**

Run: `node --test test/dashboard.test.js test/server.test.js`
Expected: PASS (5 + 5 testów).

- [ ] **Step 5: Commit**

```bash
git add src/dashboard test/dashboard.test.js
git commit -m "feat: dashboard assets with density toggle, per-model bars and history"
```

---

### Task 9: Wykrycie CLI Orki i otwarcie dashboardu

**Files:**
- Create: `src/cli.js`
- Test: `test/cli.test.js`

**Interfaces:**
- Consumes: nic.
- Produces: `findOrcaCli({ settingPath, env, exists }) → string|null`, `openInOrcaBrowser({ cliPath, url, cwd, spawnFn, timeoutMs }) → Promise<{ ok: boolean, error?: string }>`. Kolejność wykrywania: ustawienie → `PATH` → shim `<XDG_CONFIG_HOME|~/.config>/orca/linux-orca-cli-shim/orca`.

- [ ] **Step 1: Napisz failujący test**

```js
// test/cli.test.js
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import test from 'node:test';

import { findOrcaCli, openInOrcaBrowser } from '../src/cli.js';

test('ustawienie ma pierwszeństwo nad PATH i shimem', () => {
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

test('shim jest ostatnią deską ratunku', () => {
  const shim = join('/cfg', 'orca', 'linux-orca-cli-shim', 'orca');
  const found = findOrcaCli({ env: { PATH: '/a', XDG_CONFIG_HOME: '/cfg' }, exists: (path) => path === shim });
  assert.equal(found, shim);
});

test('brak CLI zwraca null, nie wyjątek', () => {
  assert.equal(findOrcaCli({ env: { PATH: '/a' }, exists: () => false }), null);
});

test('otwarcie dashboardu woła orca browser goto z cwd worktree', async () => {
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
    cwd: '/home/mgz/workspace/repo',
    spawnFn,
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls[0].command, '/opt/orca');
  assert.deepEqual(calls[0].args, ['browser', 'goto', '--url', 'http://127.0.0.1:45123/d/abc/']);
  assert.equal(calls[0].options.cwd, '/home/mgz/workspace/repo');
});

test('niezerowy kod wyjścia wraca jako błąd z treścią stderr', async () => {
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

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/cli.test.js`
Expected: FAIL — `Cannot find module '../src/cli.js'`.

- [ ] **Step 3: Zaimplementuj `src/cli.js`**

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

- [ ] **Step 4: Uruchom test i potwierdź, że przechodzi**

Run: `node --test test/cli.test.js`
Expected: PASS (6 testów).

- [ ] **Step 5: Commit**

```bash
git add src/cli.js test/cli.test.js
git commit -m "feat: locate the orca CLI and open the dashboard in Orca's browser"
```

---

### Task 10: Keepalive workera

**Files:**
- Create: `src/keepalive.js`
- Test: `test/keepalive.test.js`

**Interfaces:**
- Consumes: `hostCall(method, params)` z kontekstu pluginu.
- Produces: `startKeepalive({ hostCall, seconds, log, setIntervalFn, clearIntervalFn }) → { stop(), intervalMs }`.

- [ ] **Step 1: Napisz failujący test**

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

test('interwał trzyma się poniżej progu reapa hosta', () => {
  const { setIntervalFn, clearIntervalFn, timers } = fakeTimers();
  const keepalive = startKeepalive({ hostCall: async () => ({}), seconds: 9999, setIntervalFn, clearIntervalFn });
  assert.equal(keepalive.intervalMs, 240_000);
  assert.ok(timers[0].ms < 300_000, 'interwał musi być krótszy niż idleReapMs = 300 s');
  keepalive.stop();
  assert.equal(timers[0].cleared, true);
});

test('tik woła settings.get, czyli metodę bez efektów ubocznych', async () => {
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

test('błąd host calla jest logowany, nie rzucany', async () => {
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

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/keepalive.test.js`
Expected: FAIL — `Cannot find module '../src/keepalive.js'`.

- [ ] **Step 3: Zaimplementuj `src/keepalive.js`**

```js
import { KEEPALIVE_MAX_SECONDS, KEEPALIVE_MIN_SECONDS } from './settings.js';

/**
 * Host reapuje workera, gdy `now - lastActivityAt() > idleReapMs` (300 s), a
 * `lastActivityAt` odświeża się na każdym host callu wychodzącym z workera.
 * Dlatego cykliczny `settings.get` jest jedynym sposobem, by serwer dashboardu
 * przeżył ciszę użytkownika.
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

- [ ] **Step 4: Uruchom test i potwierdź, że przechodzi**

Run: `node --test test/keepalive.test.js`
Expected: PASS (3 testy).

- [ ] **Step 5: Commit**

```bash
git add src/keepalive.js test/keepalive.test.js
git commit -m "feat: keepalive host call so the dashboard survives idle reaping"
```

---

### Task 11: Panel-launcher w sidebarze

**Files:**
- Create: `panel/index.html`
- Test: `test/panel.test.js`

**Interfaces:**
- Consumes: mostek panelu hosta — `postMessage({ type: 'orca-panel-action', requestId, action, params })`, odpowiedź `{ type: 'orca-panel-action-result', requestId, ok, value | errorCode, error }`.
- Produces: statyczny HTML panelu. Wywołuje wyłącznie `workspace.readContext` i `terminal.sendText`.

- [ ] **Step 1: Napisz failujący test**

```js
// test/panel.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const PANEL = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8');

test('panel używa tylko akcji dozwolonych przez mostek', () => {
  const actions = [...PANEL.matchAll(/call\('([a-zA-Z.]+)'/g)].map((match) => match[1]);
  assert.ok(actions.length > 0, 'panel nic nie woła');
  for (const action of actions) {
    assert.ok(
      ['workspace.readContext', 'terminal.sendText', 'notifications.show'].includes(action),
      `${action} nie jest panel-callable`,
    );
  }
});

test('panel nie próbuje sieci ani zewnętrznych zasobów', () => {
  assert.equal(/fetch\(|XMLHttpRequest|EventSource|WebSocket/.test(PANEL), false);
  assert.equal(/<(script|link|img)[^>]+(src|href)="https?:/.test(PANEL), false);
});

test('panel wysyła jednolinijkowiec rozwiązujący URL w chwili uruchomienia', () => {
  assert.match(PANEL, /XDG_STATE_HOME/);
  assert.match(PANEL, /orca browser goto --url/);
  assert.match(PANEL, /dashboard\.url/);
});

test('panel obsługuje utratę sesji i pusty zestaw terminali', () => {
  assert.match(PANEL, /orca-panel-action-result/);
  assert.match(PANEL, /errorCode/);
  assert.match(PANEL, /terminals/);
});

test('panel nie pollinguje hosta', () => {
  assert.equal(/setInterval\(/.test(PANEL), false, 'limit mostka to 30 wiadomości / 10 s');
});
```

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/panel.test.js`
Expected: FAIL — `ENOENT` na `panel/index.html`.

- [ ] **Step 3: Zaimplementuj `panel/index.html`**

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
<p>Liczby żyją w dashboardzie — panel Orki jest piaskownicą bez dostępu do danych pluginu, więc nie udaje, że je ma.</p>

<select id="terminal" aria-label="Terminal"></select>
<button id="open" type="button" disabled>Open dashboard</button>
<button id="print" type="button" disabled>Print savings in terminal</button>
<p class="status" id="status"></p>

<p>Komenda do wklejenia ręcznie:</p>
<code id="snippet"></code>

<dl>
  <dt>Tokeny usunięte</dt>
  <dd>Kompresja wiadomości plus deferral schematów narzędzi — to, czego headroom nie wysłał do modelu.</dd>
  <dt>Cache</dt>
  <dd>Osobna pozycja w dashboardzie. To prompt caching providera, nie zasługa kompresji.</dd>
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
    setStatus('Sesja panelu wygasła — zamknij i otwórz panel ponownie.');
    openButton.disabled = true;
    printButton.disabled = true;
    return;
  }
  setStatus(error && error.message ? error.message : 'Nie udało się wykonać akcji.');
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
    setStatus(usable ? '' : 'Brak otwartego terminala w tym worktree — otwórz terminal i wróć tutaj.');
  } catch (error) {
    fail(error);
  }
}

async function sendToTerminal(text) {
  const terminalId = terminalSelect.value;
  if (!terminalId) return setStatus('Wybierz terminal.');
  try {
    const result = await call('terminal.sendText', { terminalId, text, enter: true });
    setStatus(result && result.accepted ? 'Wysłane do terminala.' : 'Terminal odrzucił komendę.');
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

- [ ] **Step 4: Uruchom test i potwierdź, że przechodzi**

Run: `node --test test/panel.test.js`
Expected: PASS (5 testów).

- [ ] **Step 5: Commit**

```bash
git add panel/index.html test/panel.test.js
git commit -m "feat: static sidebar panel that launches the dashboard through a terminal"
```

---

### Task 12: Wejście pluginu i spięcie wszystkiego

**Files:**
- Create: `src/index.js`
- Test: `test/index.test.js`

**Interfaces:**
- Consumes: `normalizeSettings` (Task 2), `readSnapshot` (Task 3), `formatSummary`/`formatStatus` (Task 4), `createWatcher` (Task 5), `writeDashboardUrl`/`removeDashboardUrl` (Task 6), `createDashboardServer`/`createToken` (Task 7), `findOrcaCli`/`openInOrcaBrowser` (Task 9), `startKeepalive` (Task 10).
- Produces: `export default async function activate(context)`. `context` = `{ commands: { register(id, handler) }, events: { on(event, handler) }, host: { call(method, params) }, grantedCapabilities: string[], log(message) }`. Klucze `storage`: `worktrees` (mapa `worktreeId → path`), `lastPort`, `lastSnapshotTokens`.

- [ ] **Step 1: Napisz failujący test**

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

test('activate rejestruje dokładnie zadeklarowane komendy', async () => {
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

test('komenda savings pokazuje notyfikację z liczbami', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  try {
    await harness.registered.get('headroom.savings')({});
    const notification = harness.calls.filter(([method]) => method === 'notifications.show').at(-1);
    assert.ok(notification, 'brak notyfikacji');
    assert.match(notification[1].title, /Headroom/);
  } finally {
    await plugin.deactivate();
    await rm(dir, { recursive: true, force: true });
  }
});

test('ścieżki worktree ze zdarzeń trafiają do storage', async () => {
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

test('deactivate zamyka serwer i sprząta plik z URL-em', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-headroom-activate-'));
  const harness = createContext({ settings: { headroomDir: dir } });
  const plugin = await activate(harness.context);
  const url = plugin.dashboardUrl();
  await plugin.deactivate();
  await assert.rejects(() => fetch(`${url}api/stats`));
  await rm(dir, { recursive: true, force: true });
});
```

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/index.test.js`
Expected: FAIL — `Cannot find module '../src/index.js'`.

- [ ] **Step 3: Zaimplementuj `src/index.js`**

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
 * Wejście pluginu. Orca importuje ten moduł w forkowanym workerze Node i woła
 * domyślny eksport raz, a potem dostarcza zdarzenia i wywołania komend.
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
      return notify({ title: 'Headroom: dashboard nie działa', body: lastError ?? 'Serwer dashboardu nie wystartował. Sprawdź Headroom: Status.' });
    }
    const cliPath = findOrcaCli({ settingPath: settings.orcaCliPath });
    if (!cliPath) {
      return notify({ title: 'Headroom: otwórz ręcznie', body: `Nie znalazłem CLI Orki. Wklej w przeglądarce: ${dashboardUrl}` });
    }
    const result = await openInOrcaBrowser({ cliPath, url: dashboardUrl, cwd: await pickWorktreeCwd() });
    if (!result.ok) {
      lastError = result.error;
      return notify({ title: 'Headroom: nie udało się otworzyć dashboardu', body: `${result.error}\n\nURL: ${dashboardUrl}` });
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

- [ ] **Step 4: Uruchom cały pakiet testów**

Run: `npm test`
Expected: PASS — wszystkie pliki testowe zielone.

- [ ] **Step 5: Commit**

```bash
git add src/index.js test/index.test.js
git commit -m "feat: plugin entry wiring dashboard, commands, events and keepalive"
```

---

### Task 13: Harness i kontrakt z prawdziwym hostem Orki

**Files:**
- Create: `tools/harness.mjs`
- Test: `test/host-contract.test.js`

**Interfaces:**
- Consumes: `src/index.js` (Task 12), `orca-plugin.json` (Task 1).
- Produces: `tools/harness.mjs` forkujący `plugin-host-entry.js` z **zainstalowanej** Orki i mówiący jej protokołem (`init`, `invokeCommand`, `deliverEvent`, `hostCall`/`hostResult`, `shutdown`). Eksport `runHarness({ resources, capabilities }) → Promise<{ commands, hostCalls, invoke, deliver, shutdown }>`.

- [ ] **Step 1: Napisz failujący test kontraktowy**

```js
// test/host-contract.test.js
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { findOrcaResources, runHarness } from '../tools/harness.mjs';

const MANIFEST = JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'));
const DECLARED = MANIFEST.contributes.commands.map((command) => command.id).sort();
const GRANTED = MANIFEST.capabilities.map((entry) => entry.kind);

test('worker rejestruje dokładnie zadeklarowane komendy', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED });
  try {
    assert.deepEqual([...harness.commands].sort(), DECLARED);
  } finally {
    await harness.shutdown();
  }
});

test('worker nie woła żadnej metody hosta poza zadeklarowanymi capabilities', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED });
  try {
    await harness.invoke('headroom.status', {});
    const allowed = new Set(['settings.get', 'settings.set', 'storage.get', 'storage.set', 'storage.delete', 'storage.keys', 'notifications.show', 'workspace.readContext', 'terminal.sendText', 'events.subscribe']);
    for (const method of harness.hostCalls) {
      assert.ok(allowed.has(method), `worker wywołał ${method}, którego nie deklarujemy`);
    }
  } finally {
    await harness.shutdown();
  }
});

test('keepalive woła hosta w oknie krótszym niż próg reapa', async (t) => {
  const resources = findOrcaResources();
  if (!resources) return t.skip('Orca resources not found; set ORCA_RESOURCES');
  const harness = await runHarness({ resources, capabilities: GRANTED, settings: { keepaliveSeconds: 30 } });
  try {
    const before = harness.hostCalls.filter((method) => method === 'settings.get').length;
    await new Promise((resolve) => setTimeout(resolve, 32_000));
    const after = harness.hostCalls.filter((method) => method === 'settings.get').length;
    assert.ok(after > before, 'keepalive nie strzelił w 32 s');
  } finally {
    await harness.shutdown();
  }
});
```

- [ ] **Step 2: Uruchom test i potwierdź, że pada**

Run: `node --test test/host-contract.test.js`
Expected: FAIL — `Cannot find module '../tools/harness.mjs'`.

- [ ] **Step 3: Zaimplementuj `tools/harness.mjs`**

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
    // brak /tmp do przejrzenia
  }
  const local = join(homedir(), 'Applications', 'orca', 'resources');
  return existsSync(local) ? local : null;
}

export function hostEntryPath(resources) {
  return join(resources, 'app.asar.unpacked', 'out', 'main', 'plugin-host-entry.js');
}

/**
 * Forkuje prawdziwy host workera z zainstalowanej Orki, więc kontrakt pęka tutaj,
 * a nie na maszynie użytkownika, gdy Orca zmieni protokół.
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

- [ ] **Step 4: Uruchom testy i harness ręcznie**

Run: `node --test test/host-contract.test.js`
Expected: PASS albo `skipped` z powodem, jeśli Orki nie ma na maszynie.

Run: `node tools/harness.mjs`
Expected: wypisane trzy zarejestrowane komendy, wynik `headroom.status` i lista host calli zawierająca `settings.get`, `storage.get`, `notifications.show`.

- [ ] **Step 5: Commit**

```bash
git add tools/harness.mjs test/host-contract.test.js
git commit -m "test: host contract against the real Orca plugin worker host"
```

---

### Task 14: README i weryfikacja końcowa

**Files:**
- Create: `README.md`
- Modify: `docs/superpowers/plans/2026-08-31-orca-headroom-savings.md` (odhaczenie kroków)

**Interfaces:**
- Consumes: wszystko powyżej.
- Produces: README opisujący instalację, sześć capabilities wiersz po wierszu, keepalive, ograniczenia panelu i definicje metryk.

- [ ] **Step 1: Napisz README**

README musi zawierać, bez owijania:

- co plugin pokazuje i skąd bierze liczby: `lifetime.tokens_saved` + Σ`by_model[*].tool_tokens_saved`, doliczanie z ledgera, `lifetime.compression_savings_usd`, `lifetime.cache_savings_usd`
- tabelę „capability → dlaczego jest potrzebna" dla wszystkich sześciu
- akapit o tym, że worker jest zaufanym kodem Node **nasłuchującym na sockecie** `127.0.0.1`, bo API v0 nie ma `net:listen` ani `process:exec`, którymi dałoby się to zawęzić
- akapit o keepalive: `settings.get` co 120 s, bo host reapuje bezczynnego workera po 300 s
- sekcję „Known limits of host API v1": brak `statusBar`, panel bez kanału do workera, `workspace.readContext` bez ścieżki, komendy bez kontekstu worktree
- zdanie, że plugin nigdy nie pisze do `~/.headroom`, oraz zastrzeżenie, że `headroom savings` uruchomione z przycisku panelu jest ścieżką odczytu headrooma, która może skompaktować jego własny ledger
- instrukcję instalacji z lokalnej ścieżki i informację, że w Orce trzeba włączyć system pluginów (`pluginSystemEnabled`)

- [ ] **Step 2: Uruchom pełny pakiet testów**

Run: `npm test`
Expected: PASS wszędzie; testy zależne od Orki albo PASS, albo `skipped` z powodem.

- [ ] **Step 3: Weryfikacja dashboardu na żywo**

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

Otwórz wypisany URL w przeglądarce i potwierdź wzrokowo: headline z tokenami, `%` wejścia, paski per model, wiersz cache podpisany jako prompt caching, przełącznik Compact/Detailed przeżywający reload, sparkline. Zrób zrzut ekranu. Potem sprawdź, że zapis do `~/.headroom/proxy_savings.json` (naturalny, przez pracę agenta) aktualizuje widok bez przeładowania strony.

- [ ] **Step 4: Weryfikacja w Orce**

1. Orca → Settings → Plugins → włącz system pluginów, zainstaluj z lokalnej ścieżki `/home/mgz/workspace/orca-headroom`.
2. Zatwierdź zgodę i sprawdź, że lista capabilities pokazuje dokładnie sześć pozycji.
3. Otwórz panel „Headroom Savings" w sidebarze, wybierz terminal, kliknij „Open dashboard" — dashboard musi otworzyć się we wbudowanej przeglądarce.
4. Z palety uruchom `Headroom: Show savings summary` i `Headroom: Show integration status` — obie notyfikacje muszą pokazać realne liczby.
5. Zostaw Orkę bezczynną 10 minut i odśwież kartę dashboardu — musi żyć (dowód na keepalive).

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
| §4 dane i definicje metryk | Task 3 |
| §4.4 doliczanie z ledgera | Task 3, test „doliczane są wyłącznie zdarzenia świeższe…" |
| §4.6 rozjazd dwóch pól z dolarem | Task 3, test „brak pola z dolarem ukrywa dolara" |
| §5.1 watch katalogu | Task 5 |
| §5.2 serwer, token, port | Task 7 |
| §5.3 otwieranie dashboardu | Task 9 (CLI), Task 11 (panel), Task 12 (komenda) |
| §5.4 moduły | Task 2–12, 1:1 z tabelą plików |
| §5.5 manifest | Task 1 |
| §5.6 ustawienia | Task 2 |
| §6 treść dashboardu | Task 8 |
| §7 panel | Task 11 |
| §8 komendy | Task 12 |
| §9 błędy i stany brzegowe | Task 3 (dane), 7 (limit SSE, 404), 11 (sesja, brak terminali), 12 (brak serwera, brak CLI, retry portu) |
| §10 testy | każde zadanie + Task 13 |
| §12 kryteria akceptacji | Task 14 kroki 2–4 |

Luka świadoma: kryterium akceptacji §12.1 (instalacja hash-addressed) da się sprawdzić wyłącznie ręcznie w Orce — Task 14 krok 4.

**2. Placeholder scan** — brak „TBD", „TODO", „obsłuż błędy" bez kodu. Każdy krok kodowy ma treść do wklejenia.

**3. Type consistency** — sprawdzone przejścia: `Snapshot` z Taska 3 jest konsumowany identycznie w Taskach 4, 7, 8, 12 (`headline.tokensRemoved`, `headline.liveTokens`, `cache.hitRate`, `session.tokensSaved`, `models[].tokensRemoved`, `clients[].calls`, `history[].tokensRemoved`). `createWatcher` ma wszędzie sygnaturę `{ dir, file, onChange, debounceMs, pollSeconds }`. `KEEPALIVE_MIN_SECONDS`/`KEEPALIVE_MAX_SECONDS` są zdefiniowane raz, w `src/settings.js` (Task 2), i importowane w Tasku 10. `PROXY_FILE`/`LEDGER_FILE` eksportuje `src/sources.js` i używa `src/index.js`. `findOrcaCli`/`openInOrcaBrowser` mają te same nazwy w Taskach 9 i 12.

Jedna świadoma zależność wsteczna: test „strona dashboardu jest serwowana" (Task 7) potrzebuje assetów z Taska 8 — zapisane wprost w kroku 4 Taska 7.
