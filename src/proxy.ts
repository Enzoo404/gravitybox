/**
 * 代理模块统一对外入口（薄 barrel）：
 * 实际实现按职责拆分至 `src/proxy/{types,url,bypass,system-proxy,config,transport}.ts`，
 * 保持所有外部导入路径与公开符号 100% 向后兼容。
 */
export type {
  EffectiveProxyResolution,
  EffectiveProxySource,
  ProxyFetchFactoryOptions,
  ProxyMode,
  ProxyRuntimeConfig,
  ProxyStreamDownloadOptions,
  ProxyStreamDownloadResult,
  SystemProxySnapshot,
} from './proxy/types.js';
export {
  containsRedactedProxyCredentials,
  normalizeManualProxyUrl,
  proxyUrlHasCredentials,
  redactProxyUrl,
} from './proxy/url.js';
export { shouldBypassProxy } from './proxy/bypass.js';
export {
  clearSystemProxyCache,
  parseEnvProxySnapshot,
  parseScutilProxyOutput,
  parseWindowsInternetSettingsOutput,
  readSystemProxySnapshot,
  resolveWindowsRegExePath,
} from './proxy/system-proxy.js';
export {
  ProxyConfigurationError,
  decideProxyRoute,
  getRuntimeProxyConfig,
  loadProxyConfigFromStateDir,
  readMacProxyAuthFromKeychain,
  resolveEffectiveProxy,
  setRuntimeProxyConfig,
  type ProxyRouteDecision,
} from './proxy/config.js';
export {
  createProxyFetch,
  downloadFileWithProxy,
  fetchWithProxy,
  isRedirectStatus,
  resolveOutboundFetch,
} from './proxy/transport.js';
