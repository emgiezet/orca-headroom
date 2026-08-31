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
  await chmod(path, 0o600); // file may have existed with looser permissions
  return path;
}

export async function removeDashboardUrl(env = process.env) {
  await rm(dashboardUrlPath(env), { force: true });
}
