import { fork } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

export function findOrcaResources() {
  const validateCandidate = (path) => {
    const hostEntry = join(path, 'app.asar.unpacked', 'out', 'main', 'plugin-host-entry.js');
    return existsSync(hostEntry);
  };

  if (process.env.ORCA_RESOURCES && validateCandidate(process.env.ORCA_RESOURCES)) {
    return process.env.ORCA_RESOURCES;
  }

  try {
    for (const name of readdirSync('/tmp')) {
      if (!name.startsWith('.mount_Orca')) continue;
      const candidate = join('/tmp', name, 'resources');
      if (existsSync(candidate) && validateCandidate(candidate)) return candidate;
    }
  } catch {
    // brak /tmp do przejrzenia
  }
  const local = join(homedir(), 'Applications', 'orca', 'resources');
  return existsSync(local) && validateCandidate(local) ? local : null;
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

  const tempHeadroomDir = await mkdtemp(join(tmpdir(), 'headroom-test-'));
  const tempStateDir = await mkdtemp(join(tmpdir(), 'orca-headroom-state-'));

  // Default headroomDir to temp, override XDG_STATE_HOME for hermetic state
  const pluginSettings = { headroomDir: tempHeadroomDir, ...settings };
  const childEnv = { 
    ...process.env, 
    ELECTRON_RUN_AS_NODE: '1', 
    XDG_STATE_HOME: tempStateDir,
  };
  // Allow test to override PATH and XDG_CONFIG_HOME for deterministic CLI discovery
  if ('PATH' in settings) childEnv.PATH = settings.PATH;
  if ('XDG_CONFIG_HOME' in settings) childEnv.XDG_CONFIG_HOME = settings.XDG_CONFIG_HOME;

  const child = fork(entry, [], { env: childEnv, stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
  const hostCalls = [];
  const store = new Map(Object.entries(storage));
  const pendingCommands = new Map();
  const pendingEvents = new Map();
  let commands = [];
  let readyResolve;
  let readyReject;
  let exited = false;
  let killTimer = null;
  const ready = new Promise((resolve, reject) => {
    readyResolve = resolve;
    readyReject = reject;
  });
  let cleanupPromise = null;
  let listeners = null;

  const cleanup = async () => {
    clearTimeout(killTimer);
    await rm(tempHeadroomDir, { recursive: true, force: true });
    await rm(tempStateDir, { recursive: true, force: true });
  };

  const memoizedCleanup = async () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = cleanup();
    return cleanupPromise;
  };

  const fail = async (error) => {
    // Reject readiness if still pending
    if (readyReject) {
      readyReject(error);
      readyResolve = null;
      readyReject = null;
    }
    // Always reject pending commands and events, clearing their timers first
    for (const { reject, timer } of pendingCommands.values()) {
      clearTimeout(timer);
      reject(error);
    }
    for (const { reject, timer } of pendingEvents.values()) {
      clearTimeout(timer);
      reject(error);
    }
    pendingCommands.clear();
    pendingEvents.clear();
    // Kill child if not already exited
    if (!exited) {
      exited = true;
      child.kill('SIGKILL');
    }
    // Detach listeners
    if (listeners) {
      child.off('error', listeners.error);
      child.off('disconnect', listeners.disconnect);
      child.off('exit', listeners.exit);
      child.off('message', listeners.message);
    }
    // Cleanup temp dirs (memoized)
    await memoizedCleanup();
  };

  const respond = (callId, value) => child.send({ type: 'hostResult', callId, ok: true, value });

  // Install lifecycle listeners and keep references for later detachment
  const onError = (error) => fail(error).catch(() => {});
  const onDisconnect = () => fail(new Error('worker disconnected')).catch(() => {});
  const onExit = (code, signal) => {
    if (exited) return; // already handled or shutting down
    exited = true;
    fail(new Error(`worker exited: code=${code} signal=${signal}`)).catch(() => {});
  };
  child.on('error', onError);
  child.on('disconnect', onDisconnect);
  child.on('exit', onExit);

  const onMessage = (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'fatal') {
      fail(new Error(message.error ?? 'worker fatal')).catch(() => {});
      return;
    }
    if (message.type === 'ready') {
      commands = message.commands ?? [];
      readyResolve();
      readyResolve = null;
      readyReject = null;
      return;
    }
    if (message.type === 'commandResult') {
      const entry = pendingCommands.get(message.callId);
      if (!entry) return;
      pendingCommands.delete(message.callId);
      clearTimeout(entry.timer);
      if (message.ok) entry.resolve(message.value);
      else entry.reject(new Error(message.error ?? 'command failed'));
      return;
    }
    if (message.type === 'eventAck') {
      const entry = pendingEvents.get(message.eventId);
      if (!entry) return;
      pendingEvents.delete(message.eventId);
      clearTimeout(entry.timer);
      entry.resolve();
      return;
    }
    if (message.type === 'hostCall') {
      hostCalls.push(message.method);
      const { method, params, callId } = message;
      if (method === 'settings.get') return respond(callId, { settings: pluginSettings });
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
  };
  child.on('message', onMessage);

  // Store listener references for detachment in fail()
  listeners = { error: onError, disconnect: onDisconnect, exit: onExit, message: onMessage };

  child.send({
    type: 'init',
    pluginId: 'emgiezet.headroom',
    pluginRoot: PLUGIN_ROOT,
    mainEntry: 'src/index.js',
    grantedCapabilities: capabilities,
  });

  const readyTimer = setTimeout(() => {
    const error = new Error('worker did not become ready within 10s');
    fail(error).catch(() => {}); // async fail, don't await in timeout
  }, 10_000);
  try {
    await ready;
  } finally {
    clearTimeout(readyTimer);
  }

  let nextCallId = 1;
  let nextEventId = 1;

  return {
    commands,
    hostCalls,
    store, // Expose for test assertions
    tempHeadroomDir,
    tempStateDir,
    dashboardUrlPath() {
      return join(tempStateDir, 'orca-headroom', 'dashboard.url');
    },
    invoke(commandId, args) {
      const callId = nextCallId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingCommands.delete(callId);
          reject(new Error(`command ${commandId} timed out after 15s`));
        }, 15_000);
        pendingCommands.set(callId, { resolve, reject, timer });
        child.send({ type: 'invokeCommand', callId, commandId, args });
      });
    },
    deliver(event, payload) {
      const eventId = nextEventId++;
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pendingEvents.delete(eventId);
          reject(new Error(`event ${event} ack timed out after 5s`));
        }, 5_000);
        pendingEvents.set(eventId, { resolve, reject, timer });
        child.send({ type: 'deliverEvent', eventId, event, payload });
      });
    },
    async shutdown() {
      if (exited) {
        await memoizedCleanup();
        return;
      }
      return new Promise((resolve) => {
        child.once('exit', async () => {
          await memoizedCleanup();
          resolve();
        });
        child.send({ type: 'shutdown' });
        killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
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
