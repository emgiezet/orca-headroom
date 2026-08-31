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
  
  // CONTROLLER RULING FIX: Use `let` for server so we can reassign it if retry succeeds
  let activeServer = createDashboardServer({
    token,
    dashboardDir: DASHBOARD_DIR,
    getSnapshot: async () => snapshot ?? (await readSnapshot({ dir: settings.headroomDir })),
    port: settings.port || (Number.isInteger(preferredPort) && preferredPort > 0 ? preferredPort : 0),
  });

  let dashboardUrl = null;
  try {
    const bound = await activeServer.listen();
    dashboardUrl = bound.url;
    await writeStorage(STORAGE_LAST_PORT, bound.port);
    await writeDashboardUrl(bound.url);
    log(`dashboard listening on ${bound.url}`);
  } catch (error) {
    lastError = `dashboard server failed: ${error.message}`;
    log(lastError);
    if (settings.port || preferredPort) {
      try {
        // CONTROLLER RULING FIX: Create new server and reassign activeServer
        const retryServer = createDashboardServer({
          token,
          dashboardDir: DASHBOARD_DIR,
          getSnapshot: async () => snapshot ?? (await readSnapshot({ dir: settings.headroomDir })),
          port: 0,
        });
        const bound = await retryServer.listen();
        activeServer = retryServer;  // Reassign so deactivate() closes the right server
        dashboardUrl = bound.url;
        await writeStorage(STORAGE_LAST_PORT, bound.port);
        await writeDashboardUrl(bound.url);
        log(`dashboard listening on ephemeral port ${bound.url}`);
      } catch (retryError) {
        log(`retry on ephemeral port failed: ${retryError.message}`);
      }
    }
  }

  const refresh = async () => {
    try {
      snapshot = await readSnapshot({ dir: settings.headroomDir });
      lastError = null;
      activeServer.broadcast(snapshot);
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
      await activeServer.close();  // CONTROLLER RULING FIX: Close the active server
      await removeDashboardUrl().catch(() => {});
    },
  };
}
