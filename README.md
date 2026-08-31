# orca-headroom

Savings dashboard for the [headroom](https://github.com/dimfeld/headroom) AI proxy, built as an [Orca](https://orca.dev) plugin.

Headroom compresses tool schemas and removes redundant context from messages before they reach the model. This plugin reads headroom's own state files (`~/.headroom/proxy_savings.json` and `savings_events.jsonl`), serves a live dashboard on a loopback socket, and opens it in Orca's embedded browser. It never writes to headroom's state.

## What it shows

The dashboard displays:

- **Tokens removed** — message compression plus tool schema deferrals. Calculated as `lifetime.tokens_saved` + Σ `by_model[*].tool_tokens_saved` from `proxy_savings.json` (schema version 5), topped up by events in `savings_events.jsonl` whose timestamp is newer than `lifetime_metrics.last_activity_at`.
- **Compression savings** — dollars saved by removing tokens. From `lifetime.compression_savings_usd`. **Not** from `lifetime_metrics.cost.compression_savings_usd`, which reports roughly 8× less.
- **Cache savings** — dollars saved by the provider's prompt caching. From `lifetime.cache_savings_usd`. This is a separate line in the dashboard labelled as the provider's feature, not compression.
- **Session block** — requests, tokens saved, and dollars for the current 60-minute window. Resets when headroom's session boundary moves.
- **Per-model bars** — tokens removed and share of input per model, sorted by removal count.
- **Per-client table** — calls and tokens removed per `client_id` from the ledger.
- **History sparkline** — hourly token removal deltas for the last 24 hours.

Compact mode collapses everything except the session block. Numbers update live via server-sent events when headroom writes to either file.

## Requirements

- Orca **≥ 1.4.192** (the version that ships `pluginApi: 1`).
- [headroom](https://github.com/dimfeld/headroom) writing to `~/.headroom` (or a custom directory set in plugin settings).
- Orca's plugin system enabled in **Settings → Plugins**.

## Install

Orca installs plugins from a local path, a Git URL or its marketplace. For this checkout:

1. Orca → **Settings → Plugins → Install from local path**
2. Point it at this directory (the one containing `orca-plugin.json`).
3. Approve the consent prompt. It lists exactly six capabilities:

   | Capability | Why it is needed |
   | --- | --- |
   | `workspace:read` | Panel's `workspace.readContext` to get terminal list and worktree info; worktree id → path from `worktree.created` events for `orca browser goto` cwd |
   | `terminal:send` | The "Print savings in terminal" panel button writes `headroom savings` to a selected terminal |
   | `notifications:show` | Command results and integration status |
   | `settings:own` | Reads this plugin's own settings (headroom directory, poll interval, keepalive, port, CLI path) |
   | `storage` | Persists the dashboard URL and the map of worktree id → path for `cwd` selection |
   | `events:subscribe` | Learns worktree paths from `worktree.created`; cleans storage on `worktree.removed` |

   **The worker is trusted Node code that listens on a loopback socket** (`127.0.0.1`). Host API v0 has no `net:listen` or `process:exec` capability to scope that with, so the plugin runs as trusted code. The server rejects `host: '0.0.0.0'` outright, allows 8 concurrent SSE clients, and returns 404 for symlinked assets pointing outside the dashboard directory. The dashboard URL includes a 32-hex-character token (16 bytes from randomBytes) required for every request.

## Commands

Run from Orca's command palette:

| Command | Effect |
| --- | --- |
| `Headroom: Open savings dashboard` | Opens the dashboard in Orca's embedded browser; starts the server; retries on an ephemeral port if the preferred port fails |
| `Headroom: Show savings summary` | Notification with tokens removed, compression dollars, cache dollars |
| `Headroom: Show integration status` | headroom directory, server status, port, last error, data age, schema version |

## Panel

The **Headroom Savings** panel in Orca's sidebar offers:

- A terminal picker and an **Open dashboard** button (same as the command).
- A **Print savings in terminal** button that writes `headroom savings` to the selected terminal. **This invokes headroom's own read path, which may compact its ledger during the read** — the plugin itself never writes to `~/.headroom`.

The panel shows no numbers. Host API v1 has no worker → panel channel, so the panel is a launcher and cannot display data. The numbers live in the dashboard.

## Settings

| Setting | Default | Meaning | Clamps |
| --- | --- | --- | --- |
| `headroomDir` | `~/.headroom` | Directory containing `proxy_savings.json` and `savings_events.jsonl` | — |
| `pollSeconds` | `5` | Filesystem polling interval when native watch fails | 1–60 |
| `keepaliveSeconds` | `120` | Interval for `settings.get` calls to prevent worker reaping | 30–240 |
| `orcaCliPath` | `""` | Absolute path to the `orca` CLI; empty means discover it in `PATH` or `~/.config/orca/linux-orca-cli-shim/orca` | — |
| `port` | `0` | Fixed port for the dashboard server; 0 means pick one | 0 or 1–65535 |
| `debug` | `false` | Gates informational logs (`log`) behind this flag; error and warning logs (`logError`) remain unconditional | — |

**Stale data threshold**: The dashboard shows data as stale when `lastActivityMs` is older than 2 hours. This threshold is defined as `STALE_THRESHOLD_MS` in `src/dashboard/app.js`.
### Keepalive

The plugin calls `settings.get` every `keepaliveSeconds` (default 120) because Orca's host reaps a worker after 300 seconds of no worker-initiated host call. This is a deliberate cost: without it the worker would be killed, the file watchers would stop, and the dashboard server would disappear.

The keepalive runs only while the plugin is active. It stops when Orca unloads the plugin.

## Known limits of host API v1

These are Orca's constraints, not workarounds waiting to be written:

- **No `statusBar` contribution**, so there is no always-visible token count. Commands and the dashboard show numbers; the status bar does not.
- **Panels cannot talk to the worker.** The panel bridge relays exactly three panel-callable host methods: `workspace.readContext`, `terminal.sendText`, `notifications.show`, so the panel cannot ask the worker for data. It is a launcher for the dashboard and the terminal command.
- **`workspace.readContext` returns no path**, only worktree id, display name, branch, and terminal ids. The plugin learns paths from `worktree.created` events; worktrees created before the plugin was installed become known the first time Orca reports them.
- **Command invocations carry no worktree context**, so `Headroom: Open savings dashboard` cannot know which worktree you are looking at. It picks the most recently created tracked worktree as the `cwd` for `orca browser goto`; returns undefined if none exist.
- **The panel bridge rate-limits to 30 messages per 10 seconds.** The panel sends at most two messages per button click (readContext + sendText for terminal actions, or a single host call for dashboard).

## Development

```bash
npm test                             # 134 tests
ORCA_RESOURCES=... npm test  # Add host-contract tests if Orca is installed
```

`test/host-contract.test.js` forks `plugin-host-entry.js` from the installed Orca app and speaks Orca's actual worker protocol. It includes a 32-second keepalive proof: start the plugin, wait 32 seconds without host calls, then verify the worker is still alive. These tests skip with a reason when `ORCA_RESOURCES` is unset or the Orca app is not found.

`test/manifest.test.js` validates `orca-plugin.json` with the zod schema shipped inside the app.

No runtime dependencies, no build step: Orca imports `src/index.js` directly.

## Verification

The following has been verified on this branch:

- **138 tests passing**, 0 skipped.
- **Host contract tests (5/5)** run against the real Orca worker and pass, including the 32-second keepalive proof, activation readiness, and an assertion that `headroom.dashboard` launches the CLI as `browser goto --url <url>` with the tracked worktree as its working directory.
- **Server security probes**: loopback-only binding enforced (`host: '0.0.0.0'` rejected outright); a symlinked asset pointing outside the dashboard directory returns 404; a failing snapshot read returns 500 and leaves no counted client; 10 concurrent slow SSE requests → 8 accepted, 2 rejected with 503, count returns to zero after cancellation; listen→close→listen recovery works.
- **Dashboard walkthrough** performed against a real `~/.headroom` in a real browser: the headline, the percentage of input removed, the compression-savings line, a separate cache row explicitly attributed to provider prompt caching, five per-model bars, a per-client row and a populated history canvas all rendered from live data. Values advanced between consecutive reads, proving the SSE push path. Compact mode collapsed the cache, per-model, per-client and history sections while keeping the session block. Figures are intentionally not reproduced here — they are one machine's usage, not a property of the plugin.

**Not yet verified**: Installing from a local path in Orca's GUI, approving the consent prompt, clicking the panel button, and running commands from the palette. This is the remaining manual step.
