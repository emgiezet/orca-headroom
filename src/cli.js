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
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
    timer = setTimeout(() => {
      child.kill?.('SIGKILL');
      finish({ ok: false, error: `orca browser goto timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
  });
}
