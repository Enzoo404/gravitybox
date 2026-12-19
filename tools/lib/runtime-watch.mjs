import { statSync, watch } from 'node:fs';
import { join } from 'node:path';

/**
 * 监听 runtime/、assets/i18n/、dist/metric-format.js 与 src/metric-format.ts 变更，
 * 按防抖延迟触发 copyRuntime()，返回清理定时器和 watcher 的关闭函数。
 */
export function watchRuntimeSources({ root, copyRuntime, onRebuild, onError }) {
  const watchers = [];
  let timer = null;
  let closed = false;
  const metricFormatDist = join(root, 'dist', 'metric-format.js');
  const readMetricSig = () => {
    try {
      const st = statSync(metricFormatDist);
      return `${st.mtimeMs}:${st.size}`;
    } catch {
      return null;
    }
  };
  let lastMetricSig = readMetricSig();

  const trigger = (delayMs = 200) => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      timer = null;
      if (closed) return;
      try {
        lastMetricSig = readMetricSig();
        await copyRuntime();
        onRebuild?.();
      } catch (error) {
        onError?.(error);
      }
    }, delayMs);
  };

  for (const dir of [join(root, 'runtime'), join(root, 'assets', 'i18n')]) {
    try {
      watchers.push(watch(dir, () => trigger(200)));
    } catch {
      // ignore unavailable watcher
    }
  }
  // 监听 src/metric-format.ts 编译产物 dist/metric-format.js，修改格式化逻辑时同步刷新内联的 dist/engine.js（避免因写入 dist/engine.js 触发死循环）
  try {
    watchers.push(
      watch(join(root, 'dist'), (_event, filename) => {
        if (filename && filename !== 'metric-format.js') return;
        const nextSig = readMetricSig();
        if (nextSig && nextSig !== lastMetricSig) {
          lastMetricSig = nextSig;
          trigger(150);
        }
      }),
    );
  } catch {
    // ignore unavailable watcher
  }
  try {
    watchers.push(
      watch(join(root, 'src'), (_event, filename) => {
        if (filename && filename !== 'metric-format.ts') return;
        trigger(400);
      }),
    );
  } catch {
    // ignore unavailable watcher
  }

  return () => {
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    for (const w of watchers) {
      try {
        w.close();
      } catch {}
    }
  };
}
