import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const fixtureHtmlUrl = new URL('./fixture.html', import.meta.url);
const hudRuntimeUrl = new URL('../dist/hud-runtime.js', import.meta.url);

export async function createFixtureServer() {
  if (!existsSync(hudRuntimeUrl)) {
    throw new Error(`缺少 ${fileURLToPath(hudRuntimeUrl)}，请先运行 npm run build`);
  }
  const [html, hudRuntime] = await Promise.all([readFile(fixtureHtmlUrl, 'utf8'), readFile(hudRuntimeUrl, 'utf8')]);
  return createServer((req, res) => {
    if (req.url !== '/fixture') {
      res.writeHead(404);
      res.end();
      return;
    }
    const address = res.socket?.localPort ?? 0;
    const origin = `http://127.0.0.1:${address}`;
    const bootPayload = {
      origin,
      path: '/fixture',
      standalone: true,
      hudEnabled: true,
      locale: 'zh-Hans',
      runtimeId: 'fixture-demo',
    };
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      `${html}<script>globalThis.__GRAVITYBOX_HUD_BOOT__=${JSON.stringify(bootPayload).replaceAll('<', '\\u003c')};\n${hudRuntime}</script>`,
    );
  });
}

const invokedDirectly = typeof process.argv[1] === 'string' && import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  const server = await createFixtureServer();
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    console.log(`http://127.0.0.1:${port}/fixture`);
  });
  process.on('SIGTERM', () => {
    server.closeAllConnections?.();
    server.close();
  });
}
