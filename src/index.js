import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findOrcaCli, openInOrcaBrowser } from './cli.js';
import { formatStatus, formatSummary } from './format.js';
import { startKeepalive } from './keepalive.js';
import { normalizeSettings } from './settings.js';
import { createDashboardServer, createToken } from './server.js';
import { LEDGER_FILE, PROXY_FILE, createSnapshotReader } from './sources.js';
import { removeDashboardUrl, writeDashboardUrl } from './url-state.js';
import { createWatcher } from './watcher.js';

const DASHBOARD_DIR = join(dirname(fileURLToPath(import.meta.url)), 'dashboard');
const STORAGE_WORKTREES = 'worktrees';
const STORAGE_LAST_PORT = 'lastPort';
const STORAGE_LAST_METRICS = 'lastMetrics';
const MAX_STORAGE_BYTES = 262144;
const MAX_WORKTREE_PATH_LENGTH = 4096;
const MAX_METRICS_BYTES = 1024; // Well under MAX_STORAGE_BYTES limit

/**
 * Wejście pluginu. Orca importuje ten moduł w forkowanym workerze Node i woła
 * domyślny eksport raz, a potem dostarcza zdarzenia i wywołania komend.
 */
export default async function activate(context) {
  const hostCall = (method, params) => context.host.call(method, params);

  const settingsResult = await hostCall('settings.get', {}).catch(() => ({ settings: {} }));
  const settings = normalizeSettings(settingsResult?.settings);

  const log = (message) => settings.debug && context.log?.(`[headroom] ${message}`);
  const logError = (message) => context.log?.(`[headroom] ${message}`);

  let lastError = null;
  const snapshotReader = createSnapshotReader({ dir: settings.headroomDir });
  let snapshot = await snapshotReader.read().catch((error) => {
    logError(`initial snapshot failed: ${error.message}`);
    // Return a valid missing-mode snapshot so downstream never sees null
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
      fileMtimeMs: null,
      generatedAt: Date.now(),
    };
  });

  // Track whether we've shown the one-time activation notification
  let hasShownActivationNotification = false;

  const readStorage = async (key) => {
    const result = await hostCall('storage.get', { key }).catch(() => ({ value: undefined }));
    return result?.value;
  };
  const writeStorage = async (key, value) => {
    const serialized = JSON.stringify(value);
    const bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes > MAX_STORAGE_BYTES) {
      throw new Error(`storage value exceeds ${MAX_STORAGE_BYTES} bytes: ${bytes}`);
    }
    return hostCall('storage.set', { key, value }).catch((error) => {
      logError(`storage.set ${key} failed: ${error.message}`);
      throw error;
    });
  };

  // Validate and evict worktrees map to stay under byte limit
  const validateWorktrees = (worktrees) => {
    if (!worktrees || typeof worktrees !== 'object' || Array.isArray(worktrees)) {
      return {};
    }
    // Reconstruct by filtering: only string ids → bounded string paths
    const validated = {};
    for (const [id, path] of Object.entries(worktrees)) {
      if (typeof id === 'string' && id && 
          typeof path === 'string' && path && 
          path.length <= MAX_WORKTREE_PATH_LENGTH) {
        validated[id] = path;
      }
    }
    return validated;
  };

  const evictWorktreesIfNeeded = (worktrees) => {
    let serialized = JSON.stringify(worktrees);
    let bytes = Buffer.byteLength(serialized, 'utf8');
    if (bytes <= MAX_STORAGE_BYTES) return worktrees;

    const entries = Object.entries(worktrees);
    
    // Before evicting anything, check if the NEWEST entry alone can fit
    // If it cannot, reject it and leave existing map untouched
    if (entries.length > 0) {
      const newestEntry = entries[entries.length - 1];
      const newestAlone = { [newestEntry[0]]: newestEntry[1] };
      const newestBytes = Buffer.byteLength(JSON.stringify(newestAlone), 'utf8');
      
      if (newestBytes > MAX_STORAGE_BYTES) {
        log(`worktree entry ${newestEntry[0]} exceeds storage limit (${newestBytes} bytes), rejecting`);
        // Return map without the newest entry
        return Object.fromEntries(entries.slice(0, -1));
      }
    }
    
    // FIFO eviction: drop oldest entries from start until serialized map fits
    let startIndex = 0;
    while (startIndex < entries.length && bytes > MAX_STORAGE_BYTES) {
      const candidate = Object.fromEntries(entries.slice(startIndex + 1));
      serialized = JSON.stringify(candidate);
      bytes = Buffer.byteLength(serialized, 'utf8');
      startIndex++;
    }
    
    const kept = Object.fromEntries(entries.slice(startIndex));
    const evicted = entries.length - Object.keys(kept).length;
    if (evicted > 0) {
      log(`evicted ${evicted} oldest worktree entries to fit storage limit`);
    }
    return kept;
  };

  const token = createToken();
  const preferredPort = Number(await readStorage(STORAGE_LAST_PORT));
  // Server reference must be reassignable: ephemeral-port retry creates new instance
  let activeServer = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => ({ ...(snapshot ?? (await snapshotReader.read())), headroomDir: settings.headroomDir }),
    port: settings.port || (Number.isInteger(preferredPort) && preferredPort > 0 ? preferredPort : 0),
  });

  let dashboardUrl = null;
  let bound = null;

  // Try to bind the server; narrow catch to listen() only
  try {
    bound = await activeServer.listen();
    dashboardUrl = bound.url;
  } catch (listenError) {
    lastError = `dashboard server failed: ${listenError.message}`;
    logError(lastError);

    // Retry on ephemeral port if a preferred port was attempted
    if (settings.port || preferredPort) {
      try {
        const retryServer = createDashboardServer({
          token,
          dashboardDir: DASHBOARD_DIR,
          getSnapshot: async () => ({ ...(snapshot ?? (await snapshotReader.read())), headroomDir: settings.headroomDir }),
          port: 0,
        });
        bound = await retryServer.listen();
        await activeServer.close().catch(() => {}); // Close failed server before replacing
        activeServer = retryServer;
        dashboardUrl = bound.url;
        log(`dashboard listening on ephemeral port ${dashboardUrl}`);
      } catch (retryError) {
        lastError = `retry on ephemeral port failed: ${retryError.message}`;
        logError(lastError);
        bound = null;
        // Invalidate stale lastPort since both attempts failed
        await writeStorage(STORAGE_LAST_PORT, null).catch(() => {});
      }
    } else {
      bound = null;
    }
  }

  // Publish bound state if successful; keep server intact if publication fails
  if (bound) {
    try {
      await writeStorage(STORAGE_LAST_PORT, bound.port);
      await writeDashboardUrl(bound.url);
      log(`dashboard state published: ${bound.url}`);
    } catch (pubError) {
      lastError = `dashboard bound but state publication failed: ${pubError.message}`;
      logError(lastError);
      // Server remains bound and functional; URL state inconsistent but not fatal
    }
  } else {
    // No server bound; clear stale URL state
    await removeDashboardUrl().catch(() => {});
  }

  const refresh = async () => {
    try {
      snapshot = await snapshotReader.read();
      lastError = null;
      activeServer.broadcast(snapshot);
    } catch (error) {
      lastError = error.message;
      logError(`refresh failed: ${error.message}`);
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

  const notify = (payload) => hostCall('notifications.show', payload).catch((error) => logError(`notification failed: ${error.message}`));

  // Emit exactly ONE activation notification when data is missing
  if (snapshot?.mode === 'missing' && !hasShownActivationNotification) {
    hasShownActivationNotification = true;
    notify({
      type: 'info',
      title: 'Headroom: brak danych',
      body: `headroom jeszcze nic nie zapisał w ${settings.headroomDir}. Włącz proxy headrooma lub sprawdź ustawienie headroomDir.`,
    }).catch(() => {});
  }

  const pickWorktreeCwd = async () => {
    const stored = await readStorage(STORAGE_WORKTREES);
    const worktrees = validateWorktrees(stored);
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
    // Refresh snapshot first to ensure current data
    await refresh();
    
    // Load last metrics for delta
    const lastMetrics = await readStorage(STORAGE_LAST_METRICS);
    const delta = lastMetrics && snapshot?.headline?.tokensRemoved !== null && lastMetrics.tokensRemoved !== null
      ? snapshot.headline.tokensRemoved - lastMetrics.tokensRemoved
      : null;
    
    const result = formatSummary(snapshot, delta);
    
    // Persist current metrics as bounded scalars
    if (snapshot?.headline?.tokensRemoved !== null) {
      const metricsToStore = {
        tokensRemoved: snapshot.headline.tokensRemoved,
        compressionUsd: snapshot.compressionUsd,
        cacheUsd: snapshot.cache?.savingsUsd,
      };
      const serialized = JSON.stringify(metricsToStore);
      if (serialized.length <= MAX_METRICS_BYTES) {
        await writeStorage(STORAGE_LAST_METRICS, metricsToStore).catch(() => {});
      }
    }
    
    return notify(result);
  });
  context.commands.register('headroom.status', async () => {
    const cliPath = settings.orcaCliPath || (await findOrcaCli());
    const ledgerAhead = snapshot?.headline?.liveEvents > 0;
    return notify(formatStatus({
      snapshot,
      url: dashboardUrl,
      port: bound?.port,
      cliPath,
      lastError,
      headroomDir: settings.headroomDir,
      ledgerAhead,
    }));
  });

  context.events.on('worktree.created', async (payload) => {
    const { worktreeId, path } = payload || {};
    if (typeof worktreeId !== 'string' || !worktreeId) return;
    if (typeof path !== 'string' || !path || path.length > MAX_WORKTREE_PATH_LENGTH) {
      log(`worktree.created: invalid path for ${worktreeId}`);
      return;
    }

    const stored = await readStorage(STORAGE_WORKTREES);
    const worktrees = validateWorktrees(stored);
    worktrees[worktreeId] = path;
    const evicted = evictWorktreesIfNeeded(worktrees);
    await writeStorage(STORAGE_WORKTREES, evicted).catch((error) => {
      logError(`worktree.created storage failed: ${error.message}`);
    });
  });

  context.events.on('worktree.removed', async (payload) => {
    const { worktreeId } = payload || {};
    if (typeof worktreeId !== 'string' || !worktreeId) return;

    const stored = await readStorage(STORAGE_WORKTREES);
    const worktrees = validateWorktrees(stored);
    delete worktrees[worktreeId];
    await writeStorage(STORAGE_WORKTREES, worktrees).catch((error) => {
      logError(`worktree.removed storage failed: ${error.message}`);
    });
  });

  return {
    dashboardUrl: () => dashboardUrl,
    async deactivate() {
      // Run every cleanup independently to prevent one failure from skipping others
      const cleanups = [];
      
      try {
        keepalive.stop();
      } catch (error) {
        cleanups.push(`keepalive.stop: ${error.message}`);
      }

      for (const watcher of watchers) {
        try {
          watcher.stop();
        } catch (error) {
          cleanups.push(`watcher.stop: ${error.message}`);
        }
      }

      try {
        await activeServer.close();
      } catch (error) {
        cleanups.push(`server.close: ${error.message}`);
      }

      try {
        await removeDashboardUrl();
      } catch (error) {
        cleanups.push(`removeDashboardUrl: ${error.message}`);
      }

      if (cleanups.length > 0) {
        throw new Error(`deactivate encountered errors: ${cleanups.join('; ')}`);
      }
    },
  };
}
