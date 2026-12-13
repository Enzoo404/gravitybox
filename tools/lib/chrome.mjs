import { existsSync } from 'node:fs';
import { TEST_CHROME_PATH } from '../setup-test-browser.mjs';

const SYSTEM_CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
];

/**
 * 统一解析可用的 Chrome / Chromium / chrome-headless-shell 可执行路径；
 * 未找到时返回 `null`。
 */
export function findChromeBinary({
  env = process.env,
  existsFn = existsSync,
  includeTestBrowser = true,
} = {}) {
  const candidates = [
    env.GRAVITYBOX_CHROME,
    env.CHROME_BIN,
    env.CHROME_PATH,
    env.PUPPETEER_EXECUTABLE_PATH,
    ...(includeTestBrowser ? [TEST_CHROME_PATH] : []),
    ...SYSTEM_CHROME_CANDIDATES,
  ].filter(Boolean);
  return candidates.find((candidate) => existsFn(candidate)) ?? null;
}

/**
 * 解析可用的 Chrome / Chromium 路径，未找到时抛出带指引的错误。
 */
export function resolveChromeBinaryOrThrow({
  env = process.env,
  existsFn = existsSync,
  includeTestBrowser = true,
  errorMessage = '未找到可用的 Chrome/Chromium，请设置 CHROME_BIN 或运行 node tools/setup-test-browser.mjs',
} = {}) {
  const hit = findChromeBinary({ env, existsFn, includeTestBrowser });
  if (!hit) throw new Error(errorMessage);
  return hit;
}
