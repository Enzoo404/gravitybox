import { createConnection } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { resolve } from 'node:path';
import { bt } from '../i18n.js';
import {
  defaultGravityBoxStateDir,
  resolveClientIpcTarget,
  validateIpcEndpointForClient,
} from '../platform/index.js';
import { cliOption } from './utils.js';

export function sendIpcRequestToEndpoint(
  endpoint: string,
  requestPayload: Record<string, unknown>,
  timeoutMs: number
): Promise<any> {
  return new Promise((resolveReply, reject) => {
    const client = createConnection(endpoint);
    let buffer = '';
    let received = 0;
    let settled = false;
    const decoder = new StringDecoder('utf8');
    const finishResolve = (value: any) => {
      if (!settled) {
        settled = true;
        resolveReply(value);
      }
    };
    const finishReject = (err: Error) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    };
    client.setTimeout(timeoutMs, () => {
      client.destroy();
      finishReject(new Error(bt('main.request_timeout')));
    });
    client.on('connect', () => client.write(JSON.stringify(requestPayload) + '\n'));
    client.on('data', bytes => {
      // CLI 必须与 socket 服务端一样按 UTF-8 流解码：多字节中文可能跨 chunk 边界，
      // 逐 chunk toString() 会产生 U+FFFD 并损坏 coverage_report/dictionary_export 的 JSON。
      received += bytes.length;
      if (received > 4_000_000) {
        client.destroy();
        finishReject(new Error(bt('main.response_too_large')));
        return;
      }
      buffer += decoder.write(bytes);
      if (buffer.includes('\n')) {
        client.end();
        try {
          finishResolve(JSON.parse(buffer.split('\n')[0]!));
        } catch {
          finishReject(new Error(bt('main.response_invalid_format')));
        }
      }
    });
    client.on('end', () => {
      buffer += decoder.end();
      if (!settled) {
        const line = buffer.trim();
        if (line) {
          try {
            finishResolve(JSON.parse(line));
            return;
          } catch {}
        }
        finishReject(new Error(bt('main.response_invalid_format')));
      }
    });
    client.on('close', () => {
      if (!settled) {
        finishReject(new Error(bt('main.assistant_not_running')));
      }
    });
    client.on('error', () => finishReject(new Error(bt('main.assistant_not_running'))));
  });
}

export async function request(command: string): Promise<any> {
  const argv = process.argv.slice(2);
  const targetStateDir = resolve(cliOption(argv, '--state-dir', defaultGravityBoxStateDir())!);
  const target = await resolveClientIpcTarget(targetStateDir);
  if (!target) {
    throw new Error(bt('main.assistant_not_running'));
  }
  await validateIpcEndpointForClient(target.endpoint);
  const requestPayload = target.authToken ? { command, authToken: target.authToken } : { command };
  const timeoutMs = ['status', 'ping', 'task_list', 'proxy_get', 'release_update_check'].includes(command) ? 8000 : 120000;
  return sendIpcRequestToEndpoint(target.endpoint, requestPayload, timeoutMs);
}
