import type { open as fsOpen } from 'node:fs';

export type ProxyMode = 'off' | 'system' | 'manual';

export interface ProxyRuntimeConfig {
  mode: ProxyMode;
  manualUrl: string;
}

export interface SystemProxySnapshot {
  httpEnabled: boolean;
  httpUrl: string | null;
  httpsEnabled: boolean;
  httpsUrl: string | null;
  socksEnabled: boolean;
  socksUrl: string | null;
  pacEnabled: boolean;
  pacUrl: string | null;
  exceptions: string[];
}

export type EffectiveProxySource =
  | 'off'
  | 'manual'
  | 'system'
  | 'system_unconfigured'
  | 'system_pac_unsupported'
  | 'system_socks_unsupported'
  | 'invalid_manual';

export interface EffectiveProxyResolution {
  mode: ProxyMode;
  manualUrl: string;
  effectiveUrl: string | null;
  httpUrl: string | null;
  httpsUrl: string | null;
  exceptions: string[];
  source: EffectiveProxySource;
}

export interface ProxyFetchFactoryOptions {
  tlsCa?: string | Buffer | Array<string | Buffer>;
  resolveProxy?: () => Promise<EffectiveProxyResolution>;
  directFetch?: typeof globalThis.fetch;
  maxResponseBytes?: number;
  timeoutMs?: number;
}

export interface ProxyStreamDownloadOptions {
  url: string;
  destinationPath: string;
  allowedHosts: ReadonlySet<string>;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  allowCustomPort?: boolean;
  tlsCa?: string | Buffer | Array<string | Buffer>;
  resolveProxy?: () => Promise<EffectiveProxyResolution>;
  openFile?: typeof fsOpen;
  onProgress?: (info: { downloadedBytes: number; totalBytes: number | null; percent: number | null }) => void;
}

export interface ProxyStreamDownloadResult {
  finalUrl: string;
  bytesWritten: number;
  sha256: string;
  fileOwned?: boolean;
}

export function isProxyMode(value: unknown): value is ProxyMode {
  return value === 'off' || value === 'system' || value === 'manual';
}
