import { randomBytes } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize, relative } from 'node:path';

export const MAX_SSE_CLIENTS = 8;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
};

export function createToken() {
  return randomBytes(16).toString('hex');
}

// Test-only: track suppressed writes to closed responses
export const __test = {
  suppressedErrorSends: 0,
  resetCounters() {
    this.suppressedErrorSends = 0;
  },
};

export function createDashboardServer({ token, dashboardDir, getSnapshot, host = '127.0.0.1', port = 0 }) {
  if (host !== '127.0.0.1') throw new Error('dashboard server must bind 127.0.0.1 exclusively');
  const prefix = `/d/${token}`;
  const reserved = new Set();  // All slots (pending + committed)
  const clients = new Set();   // Only broadcast-ready (committed SSE streams)
  let boundPort = null;
  let closing = false;         // Set when shutdown starts

  const send = (res, status, type, body) => {
    res.writeHead(status, { 'content-type': type });
    res.end(body);
  };

  const serveAsset = async (res, requestPath) => {
    const safe = normalize(requestPath).replace(/^(\.\.[/\\])+/, '');
    const candidate = join(dashboardDir, safe);
    try {
      const [canonicalRoot, canonicalCandidate] = await Promise.all([realpath(dashboardDir), realpath(candidate)]);
      const rel = relative(canonicalRoot, canonicalCandidate);
      if (rel.startsWith('..')) return send(res, 404, 'text/plain; charset=utf-8', 'not found');
      const body = await readFile(canonicalCandidate);
      return send(res, 200, CONTENT_TYPES[extname(canonicalCandidate)] ?? 'application/octet-stream', body);
    } catch {
      return send(res, 404, 'text/plain; charset=utf-8', 'not found');
    }
  };

  const openStream = async (req, res) => {
    // Reject immediately if server is shutting down
    if (closing) return send(res, 503, 'text/plain; charset=utf-8', 'server closing');
    if (reserved.size >= MAX_SSE_CLIENTS) return send(res, 503, 'text/plain; charset=utf-8', 'too many dashboard clients');
    
    // Reserve slot and attach cleanup BEFORE awaiting snapshot
    reserved.add(res);
    let cleanedUp = false;
    let requestClosed = false;
    const cleanup = () => {
      if (!cleanedUp) {
        reserved.delete(res);
        clients.delete(res);
        cleanedUp = true;
      }
    };
    req.on('close', () => {
      requestClosed = true;
      cleanup();
    });

    let snapshot;
    let frame;
    try {
      snapshot = await getSnapshot();
      frame = `data: ${JSON.stringify(snapshot)}\n\n`;
    } catch (err) {
      cleanup();
      if (!requestClosed) {
        return send(res, 500, 'text/plain; charset=utf-8', 'snapshot error');
      }
      __test.suppressedErrorSends++;  // Track suppressed writes for testing
      return; // Already closed, don't write
    }

    // Check if request closed while awaiting snapshot OR if server is shutting down
    if (requestClosed || closing) {
      return; // Already cleaned up by close handler or shutdown
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      connection: 'keep-alive',
    });
    clients.add(res);  // Now broadcast-ready
    res.write(frame);
  };

  const server = createServer((req, res) => {
    (async () => {
      const url = new URL(req.url ?? '/', `http://${host}`);
      if (!url.pathname.startsWith(prefix)) return send(res, 404, 'text/plain; charset=utf-8', 'not found');
      const rest = url.pathname.slice(prefix.length) || '/';
      if (rest === '/' || rest === '/index.html') return serveAsset(res, 'index.html');
      if (rest === '/api/stats') return send(res, 200, 'application/json; charset=utf-8', JSON.stringify(await getSnapshot()));
      if (rest === '/api/stream') return openStream(req, res);
      if (rest === '/app.js' || rest === '/app.css') return serveAsset(res, rest.slice(1));
      return send(res, 404, 'text/plain; charset=utf-8', 'not found');
    })().catch(() => {
      if (!res.headersSent) send(res, 500, 'text/plain; charset=utf-8', 'dashboard error');
    });
  });

  return {
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.removeListener('error', reject);
          boundPort = server.address().port;
          closing = false;  // Reset shutdown state on successful listen
          resolve({ port: boundPort, url: `http://${host}:${boundPort}${prefix}/` });
        });
      });
    },
    close() {
      closing = true;
      // End all reserved responses (both committed and uncommitted)
      for (const res of reserved) {
        try {
          if (!res.writableEnded) res.end();
        } catch {
          // Ignore write errors on already-closed sockets
        }
      }
      clients.clear();
      reserved.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
    broadcast(snapshot) {
      const frame = `data: ${JSON.stringify(snapshot)}\n\n`;
      for (const client of clients) {
        try {
          client.write(frame);
        } catch {
          clients.delete(client);
        }
      }
    },
    clientCount: () => reserved.size,
    url: () => (boundPort === null ? null : `http://${host}:${boundPort}${prefix}/`),
  };
}
