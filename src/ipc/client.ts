import { createConnection } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { resolve } from 'node:path';
import { bt } from '../i18n.js';
import {
  Win32HelperError,
  defaultGravityBoxStateDir,
  isNamedPipe,
  resolveClientIpcTarget,
  sendAuthenticatedPipeRequest,
  validateIpcEndpointForClient,
} from '../platform/index.js';
import { cliOption } from './utils.js';

export interface IpcClientRequestDeps {
  platform?: NodeJS.Platform;
  stateDir?: string;
  resolveClientIpcTargetImpl?: typeof resolveClientIpcTarget;
  sendAuthenticatedPipeRequestImpl?: typeof sendAuthenticatedPipeRequest;
  sendIpcRequestToEndpointImpl?: typeof sendIpcRequestToEndpoint;
}

export function sendIpcRequestToEndpoint(
  endpoint: string,
  requestPayload: Record<string, unknown>,
  timeoutMs: number
): Promise<unknown> {
  return new Promise((resolveReply, reject) => {
    const client = createConnection(endpoint);
    let buffer = '';
    let received = 0;
    let settled = false;
    const decoder = new StringDecoder('utf8');
    const finishResolve = (value: unknown) => {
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

export async function request(command: string, deps: IpcClientRequestDeps = {}): Promise<unknown> {
  const argv = process.argv.slice(2);
  const targetStateDir = resolve(deps.stateDir ?? cliOption(argv, '--state-dir', defaultGravityBoxStateDir()));
  const platform = deps.platform ?? process.platform;
  const resolveTarget = deps.resolveClientIpcTargetImpl ?? resolveClientIpcTarget;
  const isWin = platform === 'win32';
  const target = await resolveTarget(targetStateDir, {
    platform,
    deferPipeVerification: isWin,
  });
  if (!target) {
    throw new Error(bt('main.assistant_not_running'));
  }
  await validateIpcEndpointForClient(target.endpoint);
  const requestPayload = target.authToken ? { command, authToken: target.authToken } : { command };
  const timeoutMs = [
    'status',
    'ping',
    'task_list',
    'proxy_get',
    'release_update_check',
    'release_update_download_start',
    'release_update_download_status',
    'release_update_download_cancel',
  ].includes(command) ? 8000 : 120000;
  if (isNamedPipe(target.endpoint)) {
    if (!target.session) {
      throw new Error(bt('main.socket_mismatch'));
    }
    const sendPipe = deps.sendAuthenticatedPipeRequestImpl ?? sendAuthenticatedPipeRequest;
    let responseLine: string;
    try {
      responseLine = await sendPipe({
        pipeName: target.endpoint,
        expectedPid: target.session.pid,
        expectedExe: 'node.exe',
        requestPayload,
        timeoutMs,
      });
    } catch (error) {
      if (error instanceof Win32HelperError) {
        if (error.code === 'PIPE_NOT_FOUND') {
          throw new Error(bt('main.assistant_not_running'));
        }
        if (error.code === 'PIPE_IDENTITY_MISMATCH' || error.code === 'HELPER_NOT_FOUND') {
          throw new Error(bt('main.socket_mismatch'));
        }
        if (error.code === 'PIPE_TIMEOUT' || error.code === 'HELPER_TIMEOUT') {
          throw new Error(bt('main.request_timeout'));
        }
        if (error.code === 'RESPONSE_TOO_LARGE' || error.code === 'HELPER_OUTPUT_TOO_LARGE') {
          throw new Error(bt('main.response_too_large'));
        }
      }
      throw error;
    }
    try {
      return JSON.parse(responseLine);
    } catch {
      throw new Error(bt('main.response_invalid_format'));
    }
  }
  const sendEndpoint = deps.sendIpcRequestToEndpointImpl ?? sendIpcRequestToEndpoint;
  return sendEndpoint(target.endpoint, requestPayload, timeoutMs);
}
