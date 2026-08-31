import { statSync, watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

export function createWatcher({ dir, file, onChange, debounceMs = 250, pollSeconds = 5, watchFn = watch, statSyncFn = statSync, statFn = stat }) {
  let stopped = false;
  let debounce = null;
  let lastKey = undefined; // undefined = never polled; null = file missing; string = mtime:size
  let watcher = null;

  const schedule = () => {
    if (stopped) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => {
      debounce = null;
      if (!stopped) onChange();
    }, debounceMs);
    debounce.unref?.();
  };

  const establishWatch = () => {
    if (watcher || stopped) return;
    try {
      // Watch the directory, not the file: headroom writes via tmp+rename, which swaps the inode
      // and kills a watch bound to the file itself.
      watcher = watchFn(dir, (_event, name) => {
        if (!name || String(name).includes(file)) schedule();
      });
      watcher.on('error', () => {
        watcher?.close();
        watcher = null;
      });
      watcher.unref?.();
    } catch {
      watcher = null;
    }
  };

  // Seed initial file state independently of whether watch succeeds,
  // so polling works correctly even if fs.watch() fails (e.g., inotify limit)
  try {
    const info = statSyncFn(join(dir, file));
    lastKey = `${info.mtimeMs}:${info.size}`;
  } catch (err) {
    // File or directory missing at startup: leave lastKey undefined
    // Only ENOENT/ENOTDIR are expected here; other errors are left to polling
    lastKey = (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') ? null : undefined;
  }

  establishWatch();

  const poll = setInterval(async () => {
    if (stopped) return;
    
    // Retry establishing watch if directory appeared after startup
    establishWatch();
    
    try {
      const info = await statFn(join(dir, file));
      const key = `${info.mtimeMs}:${info.size}`;
      
      if (lastKey === undefined) {
        // Unknown → present: establish baseline without firing
        // (startup stat failed with non-ENOENT error, or this is first poll)
        lastKey = key;
      } else if (lastKey === null) {
        // Known-missing → present: file appeared, fire
        schedule();
        lastKey = key;
      } else if (key !== lastKey) {
        // Known-present, changed: fire
        schedule();
        lastKey = key;
      }
      // else: known-present, unchanged, no action
    } catch (err) {
      // Only ENOENT/ENOTDIR mean file is missing; preserve state for other errors
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        lastKey = null;
      }
      // Other errors (EACCES, EIO, EMFILE) preserve lastKey so we don't fire
      // spurious onChange when the file becomes stat-able again
    }
  }, Math.max(1, pollSeconds) * 1000);
  poll.unref?.();

  return {
    poke: schedule,
    stop() {
      stopped = true;
      clearTimeout(debounce);
      clearInterval(poll);
      watcher?.close();
      watcher = null;
    },
  };
}
