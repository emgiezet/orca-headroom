# Orca Headroom Savings — design

Date: 2026-08-31
Status: approved in conversation, before implementation plan
Decision authority: Max Malecki (emgiezet)

## 1. Goal

Plugin for Orca ADE showing how much [headroom](https://github.com/headroomlabs-ai/headroom)
really removes from the context sent to models — with usability at the level of
Orca's native `UsageRosterPanel`, in a **publishable** variant (hash-addressed
installation, marketplace), without faking data that the platform won't allow.

Primary metric: **tokens removed + % of input removed**. Dollars from compression are
secondary, savings from cache are shown separately and explicitly described as
the provider's prompt caching, not headroom's compression.

## 2. Scope

In scope:

- dashboard at `http://127.0.0.1` served by the plugin worker, opened in
  Orca's built-in browser
- static panel in Orca's sidebar as dashboard launcher and metrics description
- three commands in the palette: open dashboard, notification with summary,
  integration status
- reading headroom data without modifying it

Not in scope (deliberate non-goals):

- number on Orca's status bar — `contributes` in `pluginApi 1` has no
  `statusBar`, physically impossible
- numbers inside the panel-iframe — impossible in hash-addressed installation
  (§3.2)
- cyclic notifications with savings — antipattern, not a feature
- breakdown of savings per worktree — headroom data doesn't allow this (§4.5)
- any write to `~/.headroom` **by plugin code**, in particular
  `headroom savings --reset`. Caveat: `headroom savings` run by
  the user in the terminal is a read path for headroom, but headroom may
  compact its own ledger (`savings_ledger.py:384-406`, rewrite at
  > 1 MiB). This is headroom's behavior, not our write — and should be described in
  README so nobody accuses us of silent data modification.

## 3. Platform constraints

Everything below verified in installed Orca **1.4.192**
(`X-AppImage-Version` in `orca-ide.desktop`), files:
`resources/app.asar` → `out/main/index.js`, `out/renderer/assets/PluginPanel-*.js`,
and `resources/app.asar.unpacked/out/shared/plugins/*`.

### 3.1 Panel is a sandbox without data

- `plugin-panel-shell.js:55` `buildPluginPanelShellHtml()` wraps plugin HTML
  with CSP header:
  `default-src 'none'; connect-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'`.
  Renderer mounts this as `srcDoc` in `<iframe sandbox="allow-scripts">`
  (`PluginPanel-*.js`). No network, no files, no storage.
- `plugin-host-api.js:228`:
  `PLUGIN_PANEL_ACTIONS = PLUGIN_HOST_API_V0.filter(entry => entry.panel).map(entry => entry.name)`.
  Panel can call exactly three methods: `workspace.readContext`,
  `terminal.sendText`, `notifications.show`. `storage.*`, `settings.*`,
  `secrets.*`, `events.subscribe` have `panel: false`.
- `plugin-panel-bridge.js:42` validates action through `isPluginPanelAction`, so
  there is no channel panel → worker.
- Panel HTML limit: `PLUGIN_PANEL_ENTRY_MAX_BYTES = 10 MiB`.

### 3.2 Why the panel can't show numbers in marketplace installation

`PluginPanelController.load()` reads the `entry` file from disk on **every**
`plugins:readPanelEntry` (no HTML cache), but first calls
`contentVerifier.verify(plugin)`:

- `verifyHashAddressedPluginContent()` → `hashPluginTree(rootDir)`, sha256 with
  prefix `orca-plugin-tree-v1\0`, framed per file (path + size +
  bytes). Mismatch with `contentHash` = `panel entry … rejected`, panel shows
  "The plugin panel could not be loaded".
- Installation is hash-addressed: `<userData>/plugins/<pluginKey>/<contentHash>/`
  (`readInstalledPlugin`, pointer `current`).
- Symlink escape doesn't work: `resolvePathFromRealRoot()` does `realpath` on
  root and artifact, then `path.relative` → "resolves outside the plugin
  directory".
- Exception exists only for dev-path: `if (plugin.contentHash === null) return { ok: true }`
  (`readManifestDir(devPath, hostVersion, true)` doesn't set `contentHash`).
  In this mode the worker could rewrite panel HTML, and `PluginDevWatcher`
  (debounce 300 ms) → `PluginService.refresh()` → `notifyChanged()` →
  `pluginsApi.onChanged(load)` in `PluginPanel-*.js` would remount the iframe.
  **Rejected**, because it excludes publication (§11).

### 3.3 Worker is killed after 5 minutes of inactivity

`PluginWorkerManager.reapIdle()`:

```js
if (record.handle.inFlightCount() !== 0 || now - record.handle.lastActivityAt() <= this.idleReapMs) continue;
```

`idleReapMs = options.idleReapMs ?? 3e5` (5 min), `reapIdle` called from
`PluginServiceHousekeeping` via `setInterval(..., 6e4)`. After reap
`supervisor.markExited(pluginKey, { crashed: false })` → no automatic
restart; worker returns only on next command invocation.

Rescue in the same file — worker handle bumps counter on call **outgoing
from worker**:

```js
case "hostCall":
  lastActivityAt = Date.now();
```

Hence keepalive: worker calls `settings.get` every `keepaliveSeconds` (default 120,
threshold 300). Without this, the dashboard server dies after 5 minutes of silence.

### 3.4 Plugin refresh doesn't restart worker

`pluginWorkerSpawnSpecsEqual()` compares `pluginKey`, `rootDir`, `mainEntry`,
`manifestRevision` (`JSON.stringify(manifest)`) and capabilities. Writes to files
outside the manifest don't cause worker restart.

### 3.5 Panel session is bound to manifest revision

`PluginPanelController.execute()` rejects the call when
`JSON.stringify(plugin.manifest) !== binding.manifestRevision`, `rootDir` has
changed, or panel disappeared from manifest → `panel session is no longer available`.
Panel must handle this in UI.

### 3.6 Plugin storage — limits

`PluginKvStore`: value ≤ 262 144 B, ≤ 1024 keys, file ≤ 5 MiB, write via
`writeSecureFile`. We keep there exclusively: worktree paths (for `cwd` CLI),
last port, last good metrics snapshot for deltas in notifications.

### 3.7 Orca CLI

- shim `~/.config/orca/linux-orca-cli-shim/orca` launches AppImage with
  `ELECTRON_RUN_AS_NODE=1` → `out/cli/index.js`, communication through daemon
  (`~/.config/orca/daemon/daemon-v36.{pid,token}`).
- `out/cli/handlers/browser-nav.js`: `goto` → `client.call('browser.goto', { url, ...target })`.
- `out/cli/selectors.js`: `getBrowserCommandTarget()` / `getBrowserWorktreeSelector()`
  by default resolve worktree from `cwd` (`path:` selector). That's why a command
  sent to the terminal "just works", and the worker must provide `cwd` explicitly.
- No `plugins` handler in CLI → can't invoke worker command from panel
  via `orca`.

## 4. Data and metric definitions

### 4.1 Source of truth

`~/.headroom/proxy_savings.json`, `schema_version: 5`. Atomic write:
`savings_tracker.py:1557` `tempfile.mkstemp()` + `rename` + `fsync` file and
directory → reader during polling sees old or new state, never partial.
We don't need a lock.

`~/.headroom/savings_events.jsonl` — append-only ledger under `fcntl.LOCK_EX`
(`savings_ledger.py:154-169`), retention `MAX_RETENTION_DAYS = 30`
(`savings_ledger.py:76`), compacted at > 1 MiB. Role: (a) adding
fresh events (§4.4), (b) degraded mode without proxy.

### 4.2 Why sources differ by 7.8x

This isn't an error, it's a different scope:

- ledger: `prometheus_metrics.py:994` reconstructs
  `before = ledger_input_tokens + (tokens_saved + tool_search_saved)`,
  `after = ledger_input_tokens` → one line = message compression **plus**
  tool schema deferral
- `proxy_savings.json`: `display_session.tokens_saved` is **only** message
  compression; deferral sits separately in `by_model[model].tool_tokens_saved`
  (`savings_tracker.py:927`)

Measurement from 2026-08-31 on the author's machine:

```
475 476  lifetime.tokens_saved              (message compression)
3 100 116  Σ by_model[*].tool_tokens_saved   (tool deferral)
---------
3 575 592  sum
3 704 222  Σ ledger.saved
  128 630  difference = events from 75 minutes between last proxy flush
           (last_activity_at 09:32:30Z) and last ledger entry (10:47:08Z)
```

Dollars match independently (proxy $15.65 vs ledger $16.29), because both
sources count deferral in the pricing.

### 4.3 Rendered fields

| UI Element | Calculation | Reference value 2026-08-31 |
| --- | --- | --- |
| Tokens removed (headline) | `lifetime.tokens_saved` + Σ`by_model[*].tool_tokens_saved` + addition from ledger (§4.4) | 3 575 592 |
| % of input removed | `removed / (removed + lifetime.total_input_tokens)`, formula from `savings_tracker.py:1142-1149` | 3.7 % |
| Compression savings | `lifetime.compression_savings_usd` | $15.65 |
| Cache (separate row) | `lifetime.cache_savings_usd`, `lifetime_metrics.prefix_cache.{requests,hit_requests,cache_read_tokens}` | $376.01, 492/652 (75.5 %), 89.4 M |
| Current session | `display_session.*`, `started_at`, `last_activity_at` | 332 req, 222 661 tok |
| Per model | `by_model[*]`: `tokens_saved` + `tool_tokens_saved`, `total_input_tokens` | opus 2.85 M, sonnet 0.68 M |
| History | `history[]` **differentiated** (cumulative snapshots), ≤ 5000 pts / 365 days (`savings_tracker.py:638-639`) | 520 pts |

### 4.4 Adding live data from ledger

If `savings_events.jsonl` has events with `ts > lifetime_metrics.last_activity_at`,
their `saved` and `cost_usd` are added to the headline and marked in UI as "live".
Legal, because the scope `ledger.saved` = `tokens_saved + tool_tokens_saved`
(§4.2). Without this, the dashboard looks frozen exactly at peak activity.

### 4.5 What can't be shown

- **Per worktree / repo.** `projects` is limited to 50 with LRU eviction
  (`savings_tracker.py:1025-1055`) and in practice empty (3 entries with 1 request each).
  Ledger has only `model`, `client`, `pid`. We break down per model and per
  client.
- **Accounts / "not signed in".** Headroom has no notion of provider account.

### 4.6 Known mismatch within schema v5

`lifetime.compression_savings_usd` = $15.65 vs
`lifetime_metrics.cost.compression_savings_usd` = $1.886. We take the first
(consistent with Σ`by_model` and with `headroom savings --json`: $16.29), show in
tooltip **which field we calculate**, and when that field is missing **hide the row with
dollar** instead of silently substituting the second.

## 5. Architecture

```
headroom                          plugin worker (Node, out-of-process)
  proxy_savings.json  ──watch──►  watcher.js ──► sources.js ──► server.js ──► SSE
  savings_events.jsonl ─fallback►                                  │
                                  keepalive: settings.get / 120 s  │
                                  cli.js (orca location)           ▼
                                                    dashboard.url (XDG_STATE_HOME)
                                                                   │
panel/index.html ──terminal.sendText──► terminal in worktree ──orca browser goto──►
                                                        Orca built-in browser
```

### 5.1 File observation

`fs.watch` on **directory** `~/.headroom`, not on file — `mkstemp` + `rename`
replaces inode, so watch on file would go deaf after first write. Debounce
250 ms. Stat-poll every 5 s as a safety net (watch is sometimes unreliable on some
filesystems).

### 5.2 Server and URL

- `server.listen(0, '127.0.0.1')` — ephemeral port; on reactivation first try
  port remembered in `storage`, then `0`
- paths: `/d/<token>`, `/d/<token>/api/stats`, `/d/<token>/api/stream` (SSE);
  token 32 hex from `crypto.randomBytes`; bad token → 404
- URL written to `${XDG_STATE_HOME:-~/.local/state}/orca-headroom/dashboard.url`,
  mode 0600, removed on `shutdown`

### 5.3 Opening the dashboard

Two paths, both without guessing the port:

1. **Panel** injects into terminal a one-liner that resolves the URL at
   runtime:

   ```sh
   f="${XDG_STATE_HOME:-$HOME/.local/state}/orca-headroom/dashboard.url"; [ -s "$f" ] && orca browser goto --url "$(cat "$f")" || echo "Headroom: dashboard not running — run the command Headroom: Status"
   ```

2. **Command `headroom.dashboard`** — worker runs `orca browser goto --url <url>`
   with `cwd` set to the worktree path learned from `worktree.created`
   (kept in `storage`); when CLI is absent, notification with URL to paste.

### 5.4 Modules

| File | Responsibility |
| --- | --- |
| `src/sources.js` | parsing `proxy_savings.json`, metrics §4, fallback to ledger — pure functions |
| `src/watcher.js` | directory watch + debounce + poll |
| `src/server.js` | HTTP on loopback, `/api/stats`, SSE |
| `src/dashboard/*` | dashboard HTML/CSS/JS (served by worker, no CSP restrictions) |
| `src/url-state.js` | writing and cleaning up `dashboard.url` |
| `src/cli.js` | detecting `orca`: setting → PATH → shim `~/.config/orca/linux-orca-cli-shim/orca` |
| `src/keepalive.js` | `settings.get` every `keepaliveSeconds` |
| `src/index.js` | `activate`: commands, events, notifications, assembly of the above |
| `panel/index.html` | static launcher + terminal selector + metrics description |

No runtime dependencies, no build step — Orca imports `src/index.js`
directly.

### 5.5 Manifest

```json
{
  "manifestVersion": 1,
  "id": "headroom",
  "publisher": "emgiezet",
  "name": "Headroom Savings",
  "version": "0.1.0",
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

Six out of seven capabilities is a lot and README must justify it line by
line, just as `orca-wakatime` justifies its five. Additionally the worker runs
as a trusted Node **listening on a socket** — API v0 has no `net:listen` or
`process:exec`, so this can't be narrowed declaratively and must be stated
explicitly.

### 5.6 Settings

Default values enforced in code (manifest doesn't declare settings schema):

| Setting | Default | Meaning |
| --- | --- | --- |
| `headroomDir` | `~/.headroom` | headroom data directory |
| `pollSeconds` | `5` | polling fallback when watch doesn't work |
| `keepaliveSeconds` | `120` | must be < 300 (reap threshold) |
| `orcaCliPath` | `""` | empty = auto-detect |
| `port` | `0` | 0 = ephemeral |
| `debug` | `false` | logging via plugin log |

## 6. Dashboard — content

1:1 mapping to native `UsageRosterPanel` (strings from
`out/renderer/assets/StatusBar-*.js`):

| Native | Ours |
| --- | --- |
| `Usage` + `{{value0}}% used` | headline: tokens removed + % of input removed |
| bars per account/agent | bars per model, descending |
| `Compact` ("only the tightest window") | headline + current session |
| `Detailed` ("bars, labels, and percentages") | + per model, per client, history, cache row |
| `Usage details & history` | sparkline from `history[]`, up to 365 days, `<canvas>`, downsampling to width |
| `No usage data` | "headroom hasn't written anything yet" + how to enable proxy |
| `Usage unavailable` | "data is stale, last written N minutes ago" with counter |
| `Loading usage…` | skeleton until first SSE |
| `not signed in`, switching accounts | not applicable — we don't fake |
| number on status bar | impossible (§2) |

Additionally, what the native panel doesn't have: session row with explicit "reset after 60 min
of inactivity" (`savings_tracker.py:886-892`) and cache row labeled as
provider prompt caching.

Compact/detailed toggle in `localStorage` (dashboard is a regular `http://` origin,
not panel sandbox). Color palette copied manually — Orca's design tokens
(`PANEL_SHELL_TOKENS_PLACEHOLDER`) are injected only into
the panel-iframe; this is a deliberate maintenance cost when Orca's theme changes.

## 7. Sidebar panel

Static HTML, no numbers (§3.2). Contains:

- button "Open dashboard" → `terminal.sendText` with one-liner from §5.3
- terminal selector from `workspace.readContext().terminals[]`; when empty or
  `readContext` returns `null` — button inactive with explanation
- button "Print savings in terminal" → `headroom savings --days 7`
- visible command text for manual copying (clipboard API in sandbox is
  uncertain)
- brief metrics description: what "tokens removed" means, how cache differs from
  compression, why there are no numbers in the panel
- handling `panel session is no longer available` (§3.5) → message "reopen panel"

## 8. Commands

| Command | Effect |
| --- | --- |
| `headroom.dashboard` | opens dashboard (§5.3), fallback: notification with URL |
| `headroom.savings` | notification: tokens removed, %, $ from compression, delta vs last snapshot from `storage`; limits 120/1000 chars |
| `headroom.status` | age of `proxy_savings.json`, `schema_version`, whether ledger is ahead of proxy, port, URL, detected CLI, last error |

## 9. Errors and edge cases

Principle: **null instead of number, never zero as a number** — missing field hides
row.

| Situation | Behavior |
| --- | --- |
| missing `~/.headroom` | dashboard: installation instructions; **one** notification; `headroom.status` says what's missing |
| no `proxy_savings.json`, ledger exists | degraded mode: 30 days from ledger + banner "no proxy: no cache or session data" |
| `schema_version` ≠ 5 | only recognized fields rendered + banner "schema N, supporting 5" |
| missing `lifetime.compression_savings_usd` | dollar row disappears; **no** substitution of `lifetime_metrics.cost.*` (§4.6) |
| corrupted JSON | last good snapshot in memory + banner |
| incomplete last ledger line | ignored (we read without `LOCK_SH`, file is append-only) |
| `listen()` fails | no server; commands → notification; panel one-liner prints message, not garbage URL |
| no `orca` in PATH | notification with URL to paste |
| worker killed despite keepalive (sleep) | reactivation tries port from `storage`, then `0`; dashboard reconnects SSE |
| two Orca instances | two workers, `listen(0)`, `dashboard.url` — last one wins; dashboards equivalent |
| panel session invalidated | message "reopen panel" (§3.5) |
| `terminals: []` / `readContext → null` | button inactive with explanation |
| notifications | only on demand, no cyclic ones |
| security | bind only `127.0.0.1`, token in path, bad token → 404, concurrent SSE limit, close on `shutdown` |

## 10. Tests

`node:test`, zero dependencies, plus harness on real Orca host (pattern
`orca-wakatime/tools/harness.mjs`).

- **`sources.js`** — fixtures from sanitized copies of real files. Guarded
  arithmetic: `475 476 + 3 100 116 = 3 575 592`; adding events
  `ts > last_activity_at` (75 minute case); hiding rows on missing data;
  `schema_version` guard; ignoring incomplete ledger line.
- **`watcher.js`** — tmpdir, write `mkstemp` + `rename`; test **proves** that
  directory watch catches inode replacement. Plus debounce and polling fallback.
- **`server.js`** — real `http` on port 0: bad token → 404, shape of
  `/api/stats`, SSE frame after file replacement (entire chain watcher → sources →
  server).
- **`panel/index.html`** — markup test: no `fetch`, no external URLs,
  calls only from the three allowed actions.
- **`manifest.test.js`** — validation of `orca-plugin.json` against zod schema from inside
  installed Orca; skip with reason when Orca is absent.
- **`host-contract.test.js`** (harness) — declared commands == registered
  (host kills plugin for excess command), keepalive fires in window < 300 s,
  no capability outside manifest is called.
- **Final verification** — dashboard driven by real browser at
  `http://127.0.0.1:PORT` with screenshot; panel and commands: manual checklist in
  Orca.

## 11. Rejected alternatives

| Alternative | Why rejected |
| --- | --- |
| Live panel in sidebar via dev-path (worker rewrites `panel/index.html`, `PluginDevWatcher` → `onChanged`) | works, but only without `contentHash`; excludes marketplace (§3.2) |
| Static HTML in `/tmp` + `file://` + `<meta http-equiv="refresh">` | reload flickers, loses toggle state and scroll; worker keepalive needed anyway, so savings illusory |
| Ledger as headline source | 30 day retention, different `savings_percent` denominator, compression+deferral merged in one line |
| Sum $ (compression + cache) as headline | cache is provider prompt caching credit; first person to check will stop trusting the whole panel |
| Only $ from compression as headline | sells the tool below its value ($1.20 per session) |
| Per worktree breakdown from `pid` → process tree | brittle, `projects` data practically dead (§4.5) |
| Panel → `orca` CLI → worker command | no `plugins` handler in CLI (§3.7) |

## 12. Acceptance criteria

1. Hash-addressed installation (not dev-path) works: panel loads, button
   opens dashboard, no integrity verification failure.
2. Dashboard headline equals `lifetime.tokens_saved` + Σ`tool_tokens_saved`
   + ledger events newer than `last_activity_at`, with tolerance 0.
3. Writing `proxy_savings.json` via `rename` causes update in open
   dashboard in < 1 s without page reload.
4. Dashboard survives 10 minutes of Orca inactivity (proof that keepalive works).
5. Missing `~/.headroom` → dashboard with instructions, exactly one notification,
   zero exceptions in plugin log.
6. Cache and compression are in separate rows, and cache row states explicitly that it's
   provider prompt caching.
7. No number rendered as `0` due to missing field.
8. Plugin code doesn't open any file in `~/.headroom` in write mode
   (verifiable by review: only `createReadStream` / `readFile` /
   `stat` / `watch`), and never calls `headroom` with modifying flag.

## 13. Open questions

1. **Fish shell.** The one-liner from §5.3 uses `$(...)` (fish ≥ 3.4) and
   `[ -s ]`. To be tested on fish and pwsh; if it fails — setting
   choosing simpler form or text to copy.
2. **`orca` availability from worker process.** Shim exists and talks to daemon, but
   does `spawn` from worker reach the same daemon — to be verified in
   implementation; fallback (notification with URL) is already in design.
3. **Orca theme change.** Dashboard palette is copied manually; will
   diverge visually on Orca redesign.
4. **Windows / WSL.** Design written for Linux (XDG paths, shim). Support for
  other platforms is a separate decision.
