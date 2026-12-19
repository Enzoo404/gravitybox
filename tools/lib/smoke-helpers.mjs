import { createConnection } from 'node:net';

/**
 * 读取支持 `--flag value` 与 `--flag=value` 两种写法的 CLI 选项值；缺省返回 null。
 */
export function cliFlagValue(args, flag) {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === flag) {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error(`${flag} 缺少有效值`);
      return next;
    }
    if (arg.startsWith(`${flag}=`)) {
      const val = arg.slice(flag.length + 1);
      if (!val) throw new Error(`${flag} 缺少有效值`);
      return val;
    }
  }
  return null;
}

/**
 * 通过 Unix Socket / Named Pipe（或任意 node:net 端点）发送单条 NDJSON 请求并解析首行 JSON 响应。
 */
export function sendNdjsonRequest(endpoint, payload, options = {}) {
  const { timeoutMs = 10_000, label = 'IPC' } = options;
  return new Promise((resolveReq, rejectReq) => {
    const client = createConnection(endpoint);
    let buffer = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      if (err) rejectReq(err);
      else resolveReq(val);
    };
    const timer = setTimeout(
      () => finish(new Error(`${label} 请求超时 (${timeoutMs}ms): ${payload?.command}`)),
      timeoutMs,
    );
    client.once('error', (err) => finish(err));
    client.once('connect', () => {
      client.write(`${JSON.stringify(payload)}\n`);
    });
    client.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const nl = buffer.indexOf('\n');
      if (nl < 0) return;
      const line = buffer.slice(0, nl).trim();
      try {
        finish(null, JSON.parse(line));
      } catch (err) {
        finish(new Error(`${label} 返回非 JSON 响应：${err?.message ?? err}`));
      }
    });
    client.once('end', () => {
      if (!settled) {
        finish(new Error(`${label} 连接提前关闭 (${payload?.command})`));
      }
    });
  });
}

/**
 * 创建带耗时统计与统一起止日志的冒烟阶段执行器。
 */
export function createStageRunner({ prefix, steps, stdout = process.stdout }) {
  return async function runStage(name, fn) {
    stdout.write(`[${prefix}] 开始：${name}\n`);
    const started = performance.now();
    try {
      const detail = (await fn()) ?? '通过';
      const durationMs = performance.now() - started;
      steps.push({ name, ok: true, durationMs, detail });
      stdout.write(`[${prefix}] 通过：${name} (${(durationMs / 1000).toFixed(2)}s) - ${detail}\n`);
    } catch (error) {
      const durationMs = performance.now() - started;
      steps.push({ name, ok: false, durationMs, detail: error?.message ?? String(error) });
      throw error;
    }
  };
}
