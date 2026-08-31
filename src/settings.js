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
