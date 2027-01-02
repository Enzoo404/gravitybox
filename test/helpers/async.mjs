/**
 * Bounded condition waiter replacing brittle fixed short sleeps in async tests.
 * Polls `check()` at `intervalMs` until it returns a truthy value or `timeoutMs` elapses.
 */
export async function waitFor(check, options = {}) {
  const timeoutMs = options.timeoutMs ?? 3000;
  const intervalMs = options.intervalMs ?? 15;
  const label = options.label ?? 'condition';
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (true) {
    try {
      const value = await check();
      if (value) return value;
      lastError = undefined;
    } catch (err) {
      lastError = err;
    }
    if (Date.now() >= deadline) {
      if (lastError instanceof Error) throw lastError;
      throw new Error(`waitFor timed out after ${timeoutMs}ms waiting for ${label}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

/**
 * Gracefully drains keep-alive sockets before closing a Node HTTP/HTTPS server,
 * preventing sporadic shutdown hangs in test teardowns.
 */
export async function closeHttpServer(server) {
  if (!server) return;
  if (typeof server.closeAllConnections === 'function') {
    server.closeAllConnections();
  }
  await new Promise((resolve) => server.close(() => resolve()));
}
