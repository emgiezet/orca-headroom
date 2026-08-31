import { watch } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';

export function createWatcher({ dir, file, onChange, debounceMs = 250, pollSeconds = 5 }) {
  let stopped = false;
  let debounce = null;
  let lastKey = '';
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
  } catch {
    watcher = null;
  }

  const poll = setInterval(async () => {
    if (stopped) return;
    try {
      const info = await stat(join(dir, file));
      const key = `${info.mtimeMs}:${info.size}`;
      if (lastKey && key !== lastKey) schedule();
      lastKey = key;
    } catch {
      // plik jeszcze nie istnieje — nic do zrobienia
    }
  }, Math.max(1, pollSeconds) * 1000);
  poll.unref?.();

  return {
    poke: schedule,
    stop() {
      stopped = true;
      if (debounce) clearTimeout(debounce);
      clearInterval(poll);
      watcher?.close();
      watcher = null;
    },
  };
}
