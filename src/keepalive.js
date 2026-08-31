import { KEEPALIVE_MAX_SECONDS, KEEPALIVE_MIN_SECONDS } from './settings.js';

/**
 * The host reaps a worker when `now - lastActivityAt() > idleReapMs` (300 s), and
 * `lastActivityAt` is refreshed on every outbound host call from the worker.
 * Therefore a periodic `settings.get` is the only way for the dashboard server
 * to survive user silence.
 */
export function startKeepalive({
  hostCall,
  seconds = 120,
  log = () => {},
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  const validated = typeof seconds === 'number' && Number.isFinite(seconds) ? seconds : 120;
  const clamped = Math.min(KEEPALIVE_MAX_SECONDS, Math.max(KEEPALIVE_MIN_SECONDS, Math.trunc(validated)));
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
