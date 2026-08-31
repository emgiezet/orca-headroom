import { fork } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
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
