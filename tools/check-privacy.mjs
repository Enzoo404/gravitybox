import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { cpus } from 'node:os';
import { extname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

/** 测试与文档允许使用的邮箱域名白名单（禁止真实私人域名邮箱入库）。 */
export const ALLOWED_EMAIL_DOMAINS = new Set([
  'example.invalid',
  'example.test',
  'example.com',
  'test.com',
  'test.example',
  'antigravity.test',
  'google.test',
  'gravity.test',
  'antigravity.dev',
  'users.noreply.github.com',
]);

/** 测试与系统公共目录允许使用的 /Users/<name> 占位用户名白名单。 */
export const ALLOWED_HOME_USERS = new Set([
  'alice',
  'bob',
  'charlie',
  'demo',
  'example',
  'fixture',
  'private',
  'sandbox',
  'shared',
  'temp',
  'test',
  'user',
]);
export const ALLOWED_MACOS_HOME_USERS = ALLOWED_HOME_USERS;

/** 敏感账号本地标识与全名 SHA-256 指纹（避免源码中明文出现）。 */
export const BANNED_TOKEN_HASHES = new Set([
  '654a64a2b7a73dff84d0077181edaf215876848c834b8af2ca0f146f8b3a93d3',
  '02e2d9c306b6a3516440a9554f6138fa5639308d98f0d601c0bf9e21f2ec7576',
  'cd4133c3f081dd3c655b93dea7db240cde873b67a48f2743d087eea0262bac1a',
  '939ca8a9ad878d9e2ded9c4eef8004d1552685aaa523f0f1720f36eca3a27fa2',
]);

export const BANNED_CJK_BIGRAM_HASHES = new Set([
  'bcdaac6d7ced9038d09b70760d68791ecb03e55caa2f51f894e6c7e6e5414efd',
]);

export const BANNED_QUOTED_ALIAS_HASHES = new Set([
  '8651f50cc42532e3543e36a01dc906cff39c5474ff8f6427f1902841910c717e',
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.icns', '.ico',
  '.dmg', '.zip', '.tar', '.gz', '.pdf', '.woff', '.woff2',
  '.ttf', '.otf', '.node', '.sqlite', '.db', '.bin',
  '.exe', '.dll', '.pdb', '.rlib', '.rmeta', '.lib',
]);

const SKIPPED_DIRS = new Set([
  '.git', '.agents', 'node_modules', 'dist', 'build', 'target', '.cache',
  'vendor', '质检报告', '成品', 'reports', 'artifacts',
]);

const PACKAGE_SKIPPED_DIRS = new Set([
  '.git', '.agents', 'node_modules', 'target', '.cache',
  'vendor', '质检报告', '成品', 'reports', 'artifacts',
]);

const EMAIL_RE = /([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const RETINA_ASSET_RE = /^(?:1|2|3)x\.(?:png|jpe?g|webp|gif|svg)$/i;
const LOCAL_HOME_PATH_PATTERNS = [
  { label: '/Users', re: /(?:^|[^A-Za-z0-9_])\/Users\/([A-Za-z0-9._-]+)(?=\/|[^A-Za-z0-9._-]|$)/g, marker: '/Users/' },
  { label: '/home', re: /(?:^|[^A-Za-z0-9_])\/home\/([A-Za-z0-9._-]+)(?=\/|[^A-Za-z0-9._-]|$)/g, marker: '/home/' },
  { label: 'C:\\Users', re: /(?:^|[^A-Za-z0-9_])[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([A-Za-z0-9._-]+)(?=\\|\/|[^A-Za-z0-9._-]|$)/gi, marker: 'Users' },
];
const SECRET_SYNTHETIC_EXEMPT_WORDS = new Set([
  'abcde',
  'secret',
  'dummy',
  'fake',
  'example',
  'test',
  'placeholder',
  'fixture',
]);
const SECRET_SYNTHETIC_COMPOUND_RE = /(?:abcdef|exampleplaceholder)/i;
const PRIVATE_IP_EXEMPT_WORDS = new Set([
  'dummy',
  'fake',
  'example',
  'test',
  'placeholder',
  'fixture',
  'demo',
  'sample',
  'mock',
]);
const PRIVATE_IP_EXEMPT_CONTEXT_RE = /(?:示例|样例|演示|\brfc\s*1918\b)/i;

const SECRET_ASSIGNMENT_RE =
  /(?:^|[\s,({;])(?:[A-Za-z0-9_]*?(?:api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|oauth[_-]?token|private[_-]?key|secret[_-]?key|signing[_-]?key|webhook[_-]?secret|aws[_-]?secret[_-]?access[_-]?key|password|passwd))["'`]?\s*[:=]\s*["'`]([A-Za-z0-9+/=._-]{24,2048})["'`]/gi;

export function shannonEntropy(str) {
  if (!str) return 0;
  const freq = new Map();
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    freq.set(ch, (freq.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  for (const count of freq.values()) {
    const p = count / str.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function isHighEntropyUnknownSecret(candidate) {
  if (!candidate || candidate.length < 24) return false;
  if (/^[0-9a-f]{32,64}$/i.test(candidate)) return false; // 排除纯十六进制 SHA/MD5 摘要
  if (/^(?:https?:|\/|[A-Za-z0-9_.-]+\.[A-Za-z]{2,})/.test(candidate)) return false;
  if (isSyntheticSecretLiteral(candidate)) return false;
  const hasUpper = /[A-Z]/.test(candidate);
  const hasLower = /[a-z]/.test(candidate);
  const hasDigit = /\d/.test(candidate);
  if (!((hasUpper && hasLower) || (hasDigit && (hasUpper || hasLower)))) return false;
  return shannonEntropy(candidate) >= 4.2;
}

function extractPrivacyIdentifierWords(text) {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(w => w.toLowerCase());
}

function isSyntheticSecretLiteral(raw) {
  if (SECRET_SYNTHETIC_COMPOUND_RE.test(raw)) return true;
  // 1) 显式分隔符（- _ . /）切出的词直接匹配占位词
  const delimWords = raw
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map(w => w.toLowerCase());
  if (delimWords.some(w => SECRET_SYNTHETIC_EXEMPT_WORDS.has(w) || SECRET_SYNTHETIC_EXEMPT_WORDS.has(w.replace(/\d+$/, '')))) {
    return true;
  }
  // 2) 驼峰切词仅对明显非随机低熵占位串（如 superSecretAccessToken123456）放行，防止高熵随机密钥偶含短词（如 Test9）被误豁免
  if (shannonEntropy(raw) < 4.3) {
    const camelWords = extractPrivacyIdentifierWords(raw);
    return camelWords.some(w => w.length >= 5 && SECRET_SYNTHETIC_EXEMPT_WORDS.has(w));
  }
  return false;
}

function isSyntheticPrivateIpContext(lineText) {
  if (PRIVATE_IP_EXEMPT_CONTEXT_RE.test(lineText)) return true;
  const words = extractPrivacyIdentifierWords(lineText);
  return words.some(w => PRIVATE_IP_EXEMPT_WORDS.has(w) || PRIVATE_IP_EXEMPT_WORDS.has(w.replace(/\d+$/, '')));
}
const SSH_PLACEHOLDER_PATH_RE = /(?:demo|example|test|fixture|placeholder|dummy|fake|sample)/i;
const SSH_SAFE_HOST_SUFFIXES = [
  '.example',
  '.example.com',
  '.example.org',
  '.example.net',
  '.example.invalid',
  '.example.test',
  '.invalid',
  '.test',
  '.localhost',
];
const SSH_SAFE_HOST_EXACT = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
  'example.com',
  'example.org',
  'example.net',
  'example.invalid',
  'example.test',
  'ssh-host',
  'demo-ssh-host',
]);
const SSH_HOSTNAME_STOPWORDS = new Set([
  'is', 'was', 'are', 'be', 'to', 'for', 'of', 'in', 'on', 'at', 'by', 'as',
  'or', 'and', 'not', 'if', 'that', 'which', 'with', 'from', 'into', 'only',
  'must', 'should', 'can', 'will', 'may', 'true', 'false', 'null', 'undefined',
  'string', 'number', 'object', 'unknown', 'empty', 'check', 'match', 'mismatch',
]);
const SECRET_PATTERNS = [
  { name: '私钥头', re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g, allowSynthetic: false },
  { name: 'SSH 公钥', re: /\b(?:ssh-rsa|ssh-ed25519|ssh-ecdsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)[ \t]+[A-Za-z0-9+/]{24,}={0,2}(?![A-Za-z0-9+/=])/g, allowSynthetic: true },
  { name: 'Google API Key', re: /\bAIza[0-9A-Za-z\-_]{35}\b/g, allowSynthetic: true },
  { name: 'Google OAuth Token', re: /\bya29\.[0-9A-Za-z\-_.]{24,}\b/g, allowSynthetic: true },
  { name: 'Google OAuth Refresh Token', re: /(?<![A-Za-z0-9_\/-])1\/\/0[0-9A-Za-z\-_]{30,}\b/g, allowSynthetic: true },
  { name: 'JWT Token', re: /\beyJ[A-Za-z0-9\-_]{10,}\.eyJ[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{16,}\b/g, allowSynthetic: true },
  { name: 'Google OAuth Client Secret', re: /\bGOCSPX-[0-9A-Za-z\-_]{20,}\b/g, allowSynthetic: true },
  { name: 'Google OAuth Client ID', re: /\b\d{10,}-[0-9a-z]{20,}\.apps\.googleusercontent\.com\b/gi, allowSynthetic: true },
  { name: 'GitHub Token', re: /\b(?:gh[pousr]_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{30,})\b/g, allowSynthetic: true },
  { name: 'API/Webhook Token', re: /\b(?:(?:sk-proj-|sk-ant-|sk-live-)[0-9A-Za-z\-_]{16,}|xox[baprs]-[0-9A-Za-z-]{16,}|AKIA[0-9A-Z]{16})\b/g, allowSynthetic: true },
  { name: 'SSH Session CSRF Token', re: /(?:agy_session_csrf_token|x-codeium-csrf-token)["'`]?\s*[:=]\s*["'`]([A-Za-z0-9._+\/=-]{16,})["'`]/gi, allowSynthetic: true },
  { name: 'Bearer Token', re: /\bBearer\s+[A-Za-z0-9._~+\/=-]{24,}\b/g, allowSynthetic: true },
];
const SSH_KEY_PATH_RE = /(?:~|[A-Za-z]:|\/[^\s"'`<>|]*)?\.ssh(?:\/|\\)id_[A-Za-z0-9._-]+/gi;
const SSH_HOSTNAME_DIRECTIVE_RE = /(?:^|[\r\n;]|(?:\bHost[ \t]+\S+[ \t]+))[ \t]*(HostName)(?:[ \t]*=[ \t]*|[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#;"'`\r\n]+))/gim;
const SSH_IDENTITY_FILE_DIRECTIVE_RE = /(?:^|[\r\n;]|(?:\bHost[ \t]+\S+[ \t]+))[ \t]*IdentityFile(?:[ \t]*=[ \t]*|[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#;"'`\r\n]+))/gim;
const PRIVATE_IPV4_RE = /(?<![A-Za-z0-9_.])((?:10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))(?![0-9.])/g;
const VERSION_CONTEXT_BEFORE_RE = /(?:\b(?:version|ver|semver|release|sdk|build|bundle|electron|chromium|chrome|node|macos|darwin|ios|swift|antigravity|gravitybox|api|protocol|schema|driver|kernel|os)\b|版本号?)[ \t]*[:=]?[ \t]*["'`]?$/i;
const TIMESTAMP_CONTEXT_BEFORE_RE = /(?:(?:\b(?:timestamp|datetime|date|timecode|oid|mib|asn)\b|时间戳|日期)[ \t]*[:=]?[ \t]*["'`]?|\d{4}[-/]\d{1,2}[-/]\d{1,2}[T\s]+)$/i;
const ASCII_TOKEN_RE = /[A-Za-z0-9]+/g;
const CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g;
const QUOTED_LITERAL_RE = /(["'`])([^"'`\r\n]{1,64})\1/g;

function sha256Hex(text) {
  return createHash('sha256').update(text).digest('hex');
}

const MAX_SAFE_CACHE_SIZE = 250_000;
const SAFE_HASH_CACHES = new WeakMap();

function getSafeHashCache(hashSet, slot = 'default') {
  let slots = SAFE_HASH_CACHES.get(hashSet);
  if (!slots) {
    slots = Object.create(null);
    SAFE_HASH_CACHES.set(hashSet, slots);
  }
  let cache = slots[slot];
  if (!cache) {
    cache = new Set();
    slots[slot] = cache;
  }
  return cache;
}

function matchesBannedHash(value, hashSet, safeCache) {
  if (safeCache.has(value)) return false;
  if (hashSet.has(sha256Hex(value))) return true;
  if (safeCache.size < MAX_SAFE_CACHE_SIZE) {
    safeCache.add(value);
  }
  return false;
}

export function isExcludedPrivacyPath(filePath, { includeBuildOutputs = false } = {}) {
  const rel = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!rel) return true;
  if (rel.startsWith('licenses/')) return true;
  const skippedDirs = includeBuildOutputs ? PACKAGE_SKIPPED_DIRS : SKIPPED_DIRS;
  const segments = rel.split('/');
  if (segments.some(seg => skippedDirs.has(seg))) return true;
  if (BINARY_EXTENSIONS.has(extname(rel).toLowerCase())) return true;
  return false;
}

function lineNumberAt(content, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function redactLocalPart(localPart) {
  if (localPart.length <= 2) return '*'.repeat(localPart.length);
  return `${localPart[0]}***${localPart[localPart.length - 1]}`;
}

function isAllowedHomeUserPath(rawPath, allowedHomeUsers) {
  const norm = rawPath.replaceAll('\\', '/');
  const m = norm.match(/^(?:\/Users|\/home|[A-Za-z]:\/Users)\/([A-Za-z0-9._-]+)(?:\/|$)/i);
  return Boolean(m && allowedHomeUsers.has(m[1].toLowerCase()));
}

function isSafeSshKeyPath(rawPath, allowedHomeUsers) {
  if (isAllowedHomeUserPath(rawPath, allowedHomeUsers)) return true;
  const norm = rawPath.replaceAll('\\', '/');
  return SSH_PLACEHOLDER_PATH_RE.test(norm);
}

function isSafeSshHostValue(rawHost) {
  const lower = rawHost.trim().toLowerCase();
  if (!lower || lower === 'none' || /%[a-z]/i.test(lower)) return true;
  if (SSH_SAFE_HOST_EXACT.has(lower)) return true;
  if (SSH_SAFE_HOST_SUFFIXES.some(suffix => lower.endsWith(suffix))) return true;
  if (/^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/.test(lower)) return true;
  return SSH_PLACEHOLDER_PATH_RE.test(lower);
}

function redactPrivateIp(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return '*.*.*.*';
  return `${parts[0]}.${parts[1]}.*.*`;
}

function isBundledDictionaryPath(rel) {
  return (
    rel.startsWith('dict/') ||
    rel.startsWith('ui-strings/') ||
    rel.startsWith('Resources/core/dict/') ||
    rel.startsWith('Contents/Resources/core/dict/') ||
    rel.startsWith('resources/core/dict/')
  );
}

/**
 * 扫描单个文本文件内容是否包含非白名单邮箱或敏感标识指纹。
 */
export function scanContentForPrivacy(content, filePath, options = {}) {
  const rel = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (isExcludedPrivacyPath(rel, { includeBuildOutputs: Boolean(options.includeBuildOutputs) }) || !content || content.includes('\0')) return [];

  const allowedDomains = options.allowedDomains ?? ALLOWED_EMAIL_DOMAINS;
  const allowedHomeUsers = options.allowedHomeUsers ?? ALLOWED_MACOS_HOME_USERS;
  const tokenHashes = options.tokenHashes ?? BANNED_TOKEN_HASHES;
  const cjkBigramHashes = options.cjkBigramHashes ?? BANNED_CJK_BIGRAM_HASHES;
  const quotedAliasHashes = options.quotedAliasHashes ?? BANNED_QUOTED_ALIAS_HASHES;
  const issues = [];

  if (content.includes('@')) {
    for (const match of content.matchAll(EMAIL_RE)) {
      const [, localPart, domain] = match;
      if (RETINA_ASSET_RE.test(domain)) continue;
      const normalizedDomain = domain.toLowerCase();
      if (!allowedDomains.has(normalizedDomain)) {
        issues.push({
          code: 'DISALLOWED_EMAIL_DOMAIN',
          file: rel,
          line: lineNumberAt(content, match.index ?? 0),
          detail: `发现非测试占位邮箱 ${redactLocalPart(localPart)}@${normalizedDomain}（请改用 *.example.invalid 或 *.example.test）`,
        });
      }
    }
  }

  for (const { label, re, marker } of LOCAL_HOME_PATH_PATTERNS) {
    if (marker === 'Users' ? !/users/i.test(content) : !content.includes(marker)) continue;
    for (const match of content.matchAll(re)) {
      const username = match[1];
      if (!allowedHomeUsers.has(username.toLowerCase())) {
        const markerOffset = match[0].toLowerCase().indexOf(marker.toLowerCase());
        const pos = (match.index ?? 0) + Math.max(0, markerOffset);
        issues.push({
          code: 'DISALLOWED_LOCAL_HOME_PATH',
          file: rel,
          line: lineNumberAt(content, pos),
          detail: `发现疑似本机用户目录路径 ${label}/${redactLocalPart(username)}（请改用相对路径或 /Users/demo、/Users/alice 等占位路径）`,
        });
      }
    }
  }

  for (const { name, re, allowSynthetic } of SECRET_PATTERNS) {
    for (const match of content.matchAll(re)) {
      const raw = match[0];
      if (allowSynthetic && isSyntheticSecretLiteral(raw)) continue;
      issues.push({
        code: 'DISALLOWED_SECRET_LITERAL',
        file: rel,
        line: lineNumberAt(content, match.index ?? 0),
        detail: `发现疑似明文 ${name} 凭据（请改用环境变量或显式测试占位串）`,
      });
    }
  }

  if (/(?:secret|token|key|passw)/i.test(content) && !isBundledDictionaryPath(rel)) {
    SECRET_ASSIGNMENT_RE.lastIndex = 0;
    for (const match of content.matchAll(SECRET_ASSIGNMENT_RE)) {
      const candidate = match[1] ?? '';
      if (!isHighEntropyUnknownSecret(candidate)) continue;
      issues.push({
        code: 'DISALLOWED_HIGH_ENTROPY_SECRET',
        file: rel,
        line: lineNumberAt(content, match.index ?? 0),
        detail: `发现疑似高熵未知凭据字面量（entropy=${shannonEntropy(candidate).toFixed(2)}，请改用环境变量或显式占位串）`,
      });
    }
  }

  if (/\.ssh/i.test(content)) {
    for (const match of content.matchAll(SSH_KEY_PATH_RE)) {
      const rawPath = match[0];
      if (isSafeSshKeyPath(rawPath, allowedHomeUsers)) continue;
      issues.push({
        code: 'DISALLOWED_SSH_CONFIG',
        file: rel,
        line: lineNumberAt(content, match.index ?? 0),
        detail: '发现疑似非占位路径下的 SSH 私钥文件名（请改用 /Users/demo 或 example 占位路径）',
      });
    }
  }

  if (/hostname/i.test(content)) {
    for (const match of content.matchAll(SSH_HOSTNAME_DIRECTIVE_RE)) {
      const keyword = match[1] ?? 'HostName';
      const quoted = match[2] ?? match[3];
      const unquoted = match[4];
      const value = (quoted ?? unquoted ?? '').trim();
      if (!value) continue;
      if (unquoted && keyword === keyword.toLowerCase() && SSH_HOSTNAME_STOPWORDS.has(value.toLowerCase())) continue;
      if (isSafeSshHostValue(value)) continue;
      const directiveOffset = match[0].toLowerCase().indexOf('hostname');
      const pos = (match.index ?? 0) + Math.max(0, directiveOffset);
      issues.push({
        code: 'DISALLOWED_SSH_CONFIG',
        file: rel,
        line: lineNumberAt(content, pos),
        detail: '发现疑似 SSH HostName 指令指向非示例主机（请改用 demo-ssh-host 或 *.example.invalid）',
      });
    }
  }

  if (/identityfile/i.test(content)) {
    for (const match of content.matchAll(SSH_IDENTITY_FILE_DIRECTIVE_RE)) {
      const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (!value || value.toLowerCase() === 'none' || /%[a-z]/i.test(value)) continue;
      if (isSafeSshKeyPath(value, allowedHomeUsers)) continue;
      const directiveOffset = match[0].toLowerCase().indexOf('identityfile');
      const pos = (match.index ?? 0) + Math.max(0, directiveOffset);
      issues.push({
        code: 'DISALLOWED_SSH_CONFIG',
        file: rel,
        line: lineNumberAt(content, pos),
        detail: '发现疑似 SSH IdentityFile 指令指向非占位私钥路径（请改用 /Users/demo 或 example 占位路径）',
      });
    }
  }

  if (content.includes('10.') || content.includes('172.') || content.includes('192.168.')) {
    for (const match of content.matchAll(PRIVATE_IPV4_RE)) {
      const rawIp = match[1];
      const idx = match.index ?? 0;
      const lineStart = content.lastIndexOf('\n', idx - 1) + 1;
      const rawLineEnd = content.indexOf('\n', idx);
      const lineEnd = rawLineEnd === -1 ? content.length : rawLineEnd;
      const lineText = content.slice(lineStart, lineEnd);
      const beforeOnLine = content.slice(lineStart, idx);
      const afterOnLine = content.slice(idx + rawIp.length, lineEnd);

      if (/^[-+][A-Za-z0-9._-]+/.test(afterOnLine)) continue;
      if (VERSION_CONTEXT_BEFORE_RE.test(beforeOnLine) || TIMESTAMP_CONTEXT_BEFORE_RE.test(beforeOnLine)) continue;
      if (/^(?:10\.0\.0\.0\/8|172\.16\.0\.0\/12|192\.168\.0\.0\/16)(?:[^0-9]|$)/.test(`${rawIp}${afterOnLine}`)) {
        continue;
      }
      if (isSyntheticPrivateIpContext(lineText)) continue;

      issues.push({
        code: 'DISALLOWED_PRIVATE_IP',
        file: rel,
        line: lineNumberAt(content, idx),
        detail: `发现疑似非保留私网 IPv4 地址 ${redactPrivateIp(rawIp)}（请改用 127.0.0.1 或显式示例占位上下文）`,
      });
    }
  }

  const safeTokenCache = getSafeHashCache(tokenHashes, 'token');
  const safeTrigramCache = getSafeHashCache(tokenHashes, 'trigram');
  const safeCjkBigramCache = getSafeHashCache(cjkBigramHashes, 'cjk');
  const safeQuotedAliasCache = getSafeHashCache(quotedAliasHashes, 'alias');
  let prev2Lower = '';
  let prev2Index = 0;
  let prev1Lower = '';
  let prev1Index = 0;
  let tokenCount = 0;
  for (const match of content.matchAll(ASCII_TOKEN_RE)) {
    const lower = match[0].toLowerCase();
    const index = match.index ?? 0;
    if (matchesBannedHash(lower, tokenHashes, safeTokenCache)) {
      issues.push({
        code: 'SENSITIVE_TOKEN_MATCH',
        file: rel,
        line: lineNumberAt(content, index),
        detail: '命中已禁止提交的个人敏感标识指纹',
      });
    }
    tokenCount++;
    if (tokenCount >= 3) {
      if (matchesBannedHash(`${prev2Lower} ${prev1Lower} ${lower}`, tokenHashes, safeTrigramCache)) {
        issues.push({
          code: 'SENSITIVE_NAME_MATCH',
          file: rel,
          line: lineNumberAt(content, prev2Index),
          detail: '命中已禁止提交的个人姓名指纹',
        });
      }
    }
    prev2Lower = prev1Lower;
    prev2Index = prev1Index;
    prev1Lower = lower;
    prev1Index = index;
  }

  for (const match of content.matchAll(CJK_RUN_RE)) {
    const run = match[0];
    const baseIndex = match.index ?? 0;
    for (let i = 0; i <= run.length - 2; i++) {
      const bigram = run.slice(i, i + 2);
      if (matchesBannedHash(bigram, cjkBigramHashes, safeCjkBigramCache)) {
        issues.push({
          code: 'SENSITIVE_CJK_NAME_MATCH',
          file: rel,
          line: lineNumberAt(content, baseIndex + i),
          detail: '命中已禁止提交的个人中文姓名指纹',
        });
      }
    }
  }

  if (!isBundledDictionaryPath(rel)) {
    for (const match of content.matchAll(QUOTED_LITERAL_RE)) {
      const literal = match[2].trim();
      if (literal && matchesBannedHash(literal, quotedAliasHashes, safeQuotedAliasCache)) {
        issues.push({
          code: 'SENSITIVE_ALIAS_MATCH',
          file: rel,
          line: lineNumberAt(content, match.index ?? 0),
          detail: '命中已禁止提交的个人账号别名指纹',
        });
      }
    }
  }

  issues.sort((a, b) => a.line - b.line);
  return issues;
}

async function listGitFiles(repoRoot, args) {
  const { stdout } = await execFileAsync('git', args, { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 });
  return stdout.split('\0').filter(Boolean);
}

async function walkDirectory(dir, baseRoot, options = {}) {
  const collected = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    const rel = relative(baseRoot, fullPath).replaceAll('\\', '/');
    if (isExcludedPrivacyPath(rel, options)) continue;
    if (entry.isDirectory()) {
      collected.push(...await walkDirectory(fullPath, baseRoot, options));
    } else if (entry.isFile()) {
      collected.push(rel);
    }
  }
  return collected;
}

function readStagedGitObjectText(repoRoot, rel) {
  return new Promise((resolveDone, rejectDone) => {
    const child = spawn('git', ['show', `:${rel}`], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks = [];
    let stderr = '';
    child.stdout.on('data', chunk => {
      chunks.push(chunk);
    });
    child.stderr.on('data', chunk => {
      if (stderr.length < 4096) stderr += String(chunk);
    });
    child.on('error', rejectDone);
    child.on('close', code => {
      if (code !== 0) {
        rejectDone(new Error(stderr.trim() || `git show exited with code ${code}`));
        return;
      }
      const buf = Buffer.concat(chunks);
      resolveDone(buf.toString('utf8'));
    });
  });
}

async function scanWorkspaceFileBatch(repoRoot, files) {
  const issues = [];
  let scannedCount = 0;
  const BATCH_SIZE = 24;
  for (let i = 0; i < files.length; i += BATCH_SIZE) {
    const batch = files.slice(i, i + BATCH_SIZE);
    const loaded = await Promise.all(
      batch.map(async rel => {
        try {
          return { rel, content: await readFile(join(repoRoot, rel), 'utf8'), err: null };
        } catch (err) {
          return { rel, content: null, err };
        }
      }),
    );
    for (const { rel, content, err } of loaded) {
      if (err) {
        if (err.code === 'ENOENT') continue;
        issues.push({
          code: 'UNREADABLE_WORKSPACE_FILE',
          file: rel,
          line: 1,
          detail: `无法读取工作区文本文件（门禁拒绝静默跳过）：${err?.message ?? err}`,
        });
        continue;
      }
      scannedCount++;
      issues.push(...scanContentForPrivacy(content, rel));
    }
  }
  return { scannedCount, issues };
}

function runWorkerScan(repoRoot, files) {
  return new Promise((resolveDone, rejectDone) => {
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { repoRoot, files },
    });
    let settled = false;
    worker.once('message', (payload) => {
      settled = true;
      resolveDone(payload);
    });
    worker.once('error', (err) => {
      if (!settled) {
        settled = true;
        rejectDone(err);
      }
    });
    worker.once('exit', (code) => {
      if (!settled && code !== 0) {
        settled = true;
        rejectDone(new Error(`privacy worker exited with code ${code}`));
      }
    });
  });
}

if (!isMainThread && parentPort && workerData?.files) {
  scanWorkspaceFileBatch(workerData.repoRoot, workerData.files)
    .then((result) => parentPort.postMessage(result))
    .catch((err) => {
      setImmediate(() => { throw err; });
    });
}

export async function runPrivacyCheck({ repoRoot = root, staged = false, range = '' } = {}) {
  const issues = [];
  let scannedCount = 0;

  if (range) {
    const execGitText = (args) =>
      new Promise((res, rej) => execFile('git', args, { cwd: repoRoot, maxBuffer: 16 * 1024 * 1024 }, (e, out) => (e ? rej(e) : res(out))));
    const commits = (await execGitText(['rev-list', range])).split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const rangeIssues = [];
    let rangeScanned = 0;
    const seenBlobs = new Set();
    for (const commit of commits) {
      const changed = (await listGitFiles(repoRoot, ['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', '--diff-filter=ACMR', commit, '-z']))
        .filter(file => !isExcludedPrivacyPath(file));
      for (const rel of changed) {
        const oid = (await execGitText(['rev-parse', `${commit}:${rel}`]).catch(() => '')).trim();
        if (!oid || seenBlobs.has(oid)) continue;
        seenBlobs.add(oid);
        const content = await execGitText(['cat-file', '-p', oid]);
        if (content.includes('\0')) continue;
        rangeScanned++;
        rangeIssues.push(...scanContentForPrivacy(content, `${rel}@${commit.slice(0, 8)}`));
      }
    }
    return { scannedCount: rangeScanned, issues: rangeIssues };
  }

  if (staged) {
    const stagedFiles = (await listGitFiles(repoRoot, ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']))
      .filter(file => !isExcludedPrivacyPath(file));
    for (const rel of stagedFiles) {
      let content = '';
      try {
        content = await readStagedGitObjectText(repoRoot, rel);
      } catch (err) {
        issues.push({
          code: 'UNREADABLE_STAGED_FILE',
          file: rel,
          line: 1,
          detail: `无法读取暂存文本文件（门禁拒绝静默跳过）：${err?.message ?? err}`,
        });
        continue;
      }
      scannedCount++;
      issues.push(...scanContentForPrivacy(content, rel));
    }
    return { scannedCount, issues };
  }

  let files;
  if (existsSync(join(repoRoot, '.git'))) {
    const tracked = await listGitFiles(repoRoot, ['ls-files', '-z']);
    const untracked = await listGitFiles(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z']);
    files = [...new Set([...tracked, ...untracked])].filter(file => !isExcludedPrivacyPath(file));
  } else {
    files = await walkDirectory(repoRoot, repoRoot);
  }

  const workerCount = isMainThread && files.length >= 120
    ? Math.max(1, Math.min(6, Math.floor((cpus().length || 2) / 2) || 2))
    : 1;

  if (workerCount <= 1) {
    return scanWorkspaceFileBatch(repoRoot, files);
  }

  const buckets = Array.from({ length: workerCount }, () => []);
  for (let i = 0; i < files.length; i++) {
    buckets[i % workerCount].push(files[i]);
  }
  const partials = await Promise.all(buckets.map((bucket) => runWorkerScan(repoRoot, bucket)));
  for (const part of partials) {
    scannedCount += part.scannedCount;
    issues.push(...part.issues);
  }

  return { scannedCount, issues };
}

/**
 * 扫描指定目录（如已打包的 GravityBox.app/Contents）内的非二进制文件是否存在隐私或凭据泄露。
 */
export async function scanDirectoryForPrivacy(targetDir, { excludePrefixes = [], options = {} } = {}) {
  const issues = [];
  let scannedCount = 0;
  const files = await walkDirectory(targetDir, targetDir, { includeBuildOutputs: true });
  for (const rel of files) {
    if (excludePrefixes.some(prefix => rel.startsWith(prefix))) continue;
    let content;
    try {
      content = await readFile(join(targetDir, rel), 'utf8');
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      issues.push({
        code: 'UNREADABLE_PACKAGE_FILE',
        file: rel,
        line: 1,
        detail: `无法读取产物文本文件（门禁拒绝静默跳过）：${err?.message ?? err}`,
      });
      continue;
    }
    scannedCount++;
    issues.push(...scanContentForPrivacy(content, rel, { ...options, includeBuildOutputs: true }));
  }
  return { scannedCount, issues };
}

async function main() {
  const argv = process.argv.slice(2);
  const staged = argv.includes('--staged');
  const jsonMode = argv.includes('--json');
  const rangeIdx = argv.indexOf('--range');
  const range = rangeIdx >= 0 ? String(argv[rangeIdx + 1] ?? '').trim() : '';
  const result = await runPrivacyCheck({ repoRoot: root, staged, range });
  if (jsonMode) {
    process.stdout.write(`${JSON.stringify({ ok: result.issues.length === 0, ...result }, null, 2)}\n`);
    if (result.issues.length > 0) process.exitCode = 1;
    return;
  }
  if (result.issues.length > 0) {
    process.stderr.write(`❌ [privacy-gate] 检测到 ${result.issues.length} 处疑似真实邮箱或个人敏感标识（已扫描 ${result.scannedCount} 个文件）：\n`);
    for (const issue of result.issues) {
      process.stderr.write(`  - ${issue.file}:${issue.line} [${issue.code}] ${issue.detail}\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`✅ [privacy-gate] 隐私检查通过（已扫描 ${result.scannedCount} 个${staged ? '暂存' : range ? `区间(${range})` : '仓库'}文件，未发现真实邮箱或敏感标识）\n`);
}

const isDirectPrivacyEntry =
  typeof process.argv[1] === 'string' &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(fileURLToPath(import.meta.url)).toLowerCase()
    : import.meta.url === pathToFileURL(process.argv[1]).href);

if (isMainThread && isDirectPrivacyEntry) {
  main().catch(error => {
    process.stderr.write(`[privacy-gate] 检查异常: ${error?.message || String(error)}\n`);
    process.exitCode = 1;
  });
}
