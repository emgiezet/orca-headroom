import { watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

export function createWatcher({ dir, file, onChange, debounceMs = 250, pollSeconds = 5 }) {
  let stopped = false;
  let debounce = null;
  let lastKey = undefined; // undefined = never polled; null = file missing; string = mtime:size
  let watcher = null;
  let watcherEstablishedAtStartup = false;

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
      // Katalog, nie plik: headroom zapisuje przez tmp+rename, co podmienia inode
      // i uśmierca watch założony na samym pliku.
      watcher = watch(dir, (_event, name) => {
        if (!name || String(name).includes(file)) schedule();
      });
      watcher.on('error', () => {
        watcher?.close();
        watcher = null;
      });
      watcher.unref?.();
      return true; // success
    } catch {
      watcher = null;
      return false; // failed
    }
  };

  watcherEstablishedAtStartup = establishWatch();

  const poll = setInterval(async () => {
    if (stopped) return;
    
    // Retry establishing watch if directory appeared after startup
    establishWatch();
    
    try {
      const info = await stat(join(dir, file));
      const key = `${info.mtimeMs}:${info.size}`;
      
      if (lastKey === undefined) {
        // First successful poll
        if (watcherEstablishedAtStartup) {
          // Directory existed at startup: seed without firing
          lastKey = key;
        } else {
          // Directory appeared after startup: file appearance should fire
          schedule();
          lastKey = key;
        }
      } else if (lastKey === null) {
        // File appeared after being missing: fire
        schedule();
        lastKey = key;
      } else if (key !== lastKey) {
        // File changed: mtime or size differs
        schedule();
        lastKey = key;
      }
    } catch {
      // File missing: clear lastKey so next appearance triggers onChange
      lastKey = null;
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
