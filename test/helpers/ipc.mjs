import { createServer } from 'node:http';

export * from '../test-ipc.mjs';

/**
 * Start a local ephemeral HTTP mock server on 127.0.0.1 and register
 * automatic teardown on the test context (closes active connections first).
 */
export async function createMockHttpServer(t, handler, opts = {}) {
  const host = opts.host ?? '127.0.0.1';
  const portRequested = opts.port ?? 0;
  const server = createServer(handler);

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(portRequested, host);
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : portRequested;
  const url = `http://${host}:${port}`;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      server.closeIdleConnections?.();
      server.closeAllConnections?.();
    } catch {}
    await new Promise((resolve) => {
      server.close(() => resolve());
    });
  };

  if (t && typeof t.after === 'function') {
    t.after(close);
  }

  return { server, host, port, url, close };
}
