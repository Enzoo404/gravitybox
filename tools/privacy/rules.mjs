import { extname } from 'node:path';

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

export const BANNED_CJK_BIGRAM_HASHES = new Set(['bcdaac6d7ced9038d09b70760d68791ecb03e55caa2f51f894e6c7e6e5414efd']);

export const BANNED_QUOTED_ALIAS_HASHES = new Set(['8651f50cc42532e3543e36a01dc906cff39c5474ff8f6427f1902841910c717e']);

const BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.icns',
  '.ico',
  '.dmg',
  '.zip',
  '.tar',
  '.gz',
  '.pdf',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf',
  '.node',
  '.sqlite',
  '.db',
  '.bin',
  '.exe',
  '.dll',
  '.pdb',
  '.rlib',
  '.rmeta',
  '.lib',
]);

const ANY_DEPTH_SKIPPED_DIRS = new Set(['.git', '.agents', 'node_modules', 'target', '.cache']);

const ROOT_SKIPPED_PREFIXES = [
  '.wrangler/',
  'dist/',
  'build/',
  'windows/app/dist/',
  'windows/app/build/',
  'vendor/',
  '质检报告/',
  '成品/',
  'reports/',
  'artifacts/',
  'licenses/',
];

const PACKAGE_ROOT_SKIPPED_PREFIXES = ['vendor/', '质检报告/', '成品/', 'reports/', 'artifacts/', 'licenses/'];

export const EMAIL_RE = /([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
export const RETINA_ASSET_RE = /^(?:1|2|3)x\.(?:png|jpe?g|webp|gif|svg)$/i;
export const LOCAL_HOME_PATH_PATTERNS = [
  { label: '/Users', re: /(?:^|[^A-Za-z0-9_])\/Users\/([A-Za-z0-9._-]+)(?=\/|[^A-Za-z0-9._-]|$)/g, marker: '/Users/' },
  { label: '/home', re: /(?:^|[^A-Za-z0-9_])\/home\/([A-Za-z0-9._-]+)(?=\/|[^A-Za-z0-9._-]|$)/g, marker: '/home/' },
  {
    label: 'C:\\Users',
    re: /(?:^|[^A-Za-z0-9_])[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)([A-Za-z0-9._-]+)(?=\\|\/|[^A-Za-z0-9._-]|$)/gi,
    marker: 'Users',
  },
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

export const SECRET_ASSIGNMENT_RE =
  /(?:^|[\s,({;])(?:[A-Za-z0-9_]*?(?:api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|oauth[_-]?token|private[_-]?key|secret[_-]?key|signing[_-]?key|webhook[_-]?secret|aws[_-]?secret[_-]?access[_-]?key|password|passwd))["'`]?\s*[:=]\s*["'`]([^\s"'`\\]{24,2048})["'`]/gi;

export const URL_CREDENTIAL_RE =
  /\b(?:https?|socks5h?|socks4a?|ftp|ftps|ws|wss|postgresql|postgres|mysql|mongodb(?:\+srv)?|redis|rediss|amqp|amqps):\/\/([^/\s:@?#"'`<>]{1,128}):([^/\s@?#"'`<>]{2,256})@([A-Za-z0-9._:\[\]-]+)/gi;

const URL_CRED_PLACEHOLDER_PASSWORDS = new Set([
  'pass',
  'password',
  'passwd',
  'secret',
  'token',
  'pw',
  'synth_secret',
  '[redacted]',
  '%5bredacted%5d',
  '***',
  '<pass>',
  '<password>',
]);

const URL_CRED_PLACEHOLDER_USERS = new Set([...ALLOWED_HOME_USERS, 'user', 'u', 'u1', 'u2', 'proxyuser', 'shelluser']);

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

export function isHighEntropyUnknownSecret(candidate) {
  if (!candidate || candidate.length < 24) return false;
  if (/^[0-9a-f]{32,64}$/i.test(candidate)) return false; // 排除纯十六进制 SHA/MD5 摘要
  if (/^(?:https?:|\/|[A-Za-z0-9_.-]+\.[A-Za-z]{2,})/.test(candidate)) return false;
  if (isSyntheticSecretLiteral(candidate)) return false;
  const hasUpper = /[A-Z]/.test(candidate);
  const hasLower = /[a-z]/.test(candidate);
  const hasDigit = /\d/.test(candidate);
  const hasSpecial = /[^A-Za-z0-9]/.test(candidate);
  const classCount = Number(hasUpper) + Number(hasLower) + Number(hasDigit) + Number(hasSpecial);
  if (classCount < 2) return false;
  return shannonEntropy(candidate) >= 4.2;
}

function extractPrivacyIdentifierWords(text) {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
}

function extractSecretPayloadCore(raw) {
  const trimmed = String(raw || '').trim();
  // JWT: inspect signature segment specifically so a synthetic header/payload (e.g. "test") cannot mask a real signature
  if (trimmed.startsWith('eyJ')) {
    const parts = trimmed.split('.');
    if (parts.length === 3) return parts[2];
  }
  // SSH public keys: strip algorithm prefix and standard fixed key-type header prefix
  const sshMatch =
    /^(?:ssh-rsa|ssh-ed25519|ssh-ecdsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)[ \t]+(?:AAAAC3NzaC1lZDI1NTE5AAAAI|AAAAB3NzaC1yc2EAAAADAQAB|AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAI)?(.*)$/.exec(
      trimmed,
    );
  if (sshMatch) return sshMatch[1];
  // Known token prefixes
  const prefixMatch =
    /^(?:Bearer\s+|github_pat_|gh[pousr]_|AIza|ya29\.|1\/\/0|GOCSPX-|sk-proj-|sk-ant-|sk-live-|xox[baprs]-|AKIA)(.*)$/.exec(
      trimmed,
    );
  if (prefixMatch) return prefixMatch[1];
  return trimmed;
}

function hasHighEntropyRandomRemainder(raw) {
  const core = extractSecretPayloadCore(raw);
  const stripped = core
    .replace(
      /(?:exampleplaceholder|placeholder|example|fixture|sample|dummy|fake|secret|test|abcdefghijklmnopqrstuvwxyz|0123456789|1234567890|abcdef)/gi,
      '',
    )
    .replace(/[^A-Za-z0-9]+/g, '');
  if (stripped.length < 16) return false;
  const hasUpper = /[A-Z]/.test(stripped);
  const hasLower = /[a-z]/.test(stripped);
  const hasDigit = /\d/.test(stripped);
  if (!((hasUpper && hasLower) || (hasDigit && (hasUpper || hasLower)))) return false;
  return shannonEntropy(stripped) >= 4.0;
}

export function isSyntheticSecretLiteral(raw) {
  if (/exampleplaceholder/i.test(raw)) return true;
  // 真实高熵凭据（如 ghp_/eyJ 等）禁止仅因偶然包含 abcdef 或 test 分段就被合成白名单豁免
  if (hasHighEntropyRandomRemainder(raw)) {
    return false;
  }
  if (SECRET_SYNTHETIC_COMPOUND_RE.test(raw)) return true;
  // 1) 显式分隔符（- _ . /）切出的词直接匹配占位词
  const delimWords = raw
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((w) => w.toLowerCase());
  if (
    delimWords.some(
      (w) => SECRET_SYNTHETIC_EXEMPT_WORDS.has(w) || SECRET_SYNTHETIC_EXEMPT_WORDS.has(w.replace(/\d+$/, '')),
    )
  ) {
    return true;
  }
  // 2) 驼峰切词仅对明显非随机低熵占位串（如 superSecretAccessToken123456）放行，防止高熵随机密钥偶含短词（如 Test9）被误豁免
  if (shannonEntropy(raw) < 4.3) {
    const camelWords = extractPrivacyIdentifierWords(raw);
    return camelWords.some((w) => w.length >= 5 && SECRET_SYNTHETIC_EXEMPT_WORDS.has(w));
  }
  return false;
}

export function isSafeUrlCredential(user, password, rawHost) {
  const pwLower = String(password || '')
    .trim()
    .toLowerCase();
  if (!pwLower || URL_CRED_PLACEHOLDER_PASSWORDS.has(pwLower)) return true;
  if (isHighEntropyUnknownSecret(password)) return false;

  const hostOnly = String(rawHost || '')
    .trim()
    .replace(/^\[([^\]]+)\](?::\d*)?$/, '$1')
    .replace(/:\d*$/, '')
    .toLowerCase();
  if (isSafeSshHostValue(hostOnly)) return true;
  if (
    !hostOnly.includes('.') &&
    URL_CRED_PLACEHOLDER_USERS.has(
      String(user || '')
        .trim()
        .toLowerCase(),
    )
  ) {
    return true;
  }
  return false;
}

export function isSyntheticPrivateIpContext(lineText) {
  if (PRIVATE_IP_EXEMPT_CONTEXT_RE.test(lineText)) return true;
  const words = extractPrivacyIdentifierWords(lineText);
  return words.some((w) => PRIVATE_IP_EXEMPT_WORDS.has(w) || PRIVATE_IP_EXEMPT_WORDS.has(w.replace(/\d+$/, '')));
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
export const SSH_HOSTNAME_STOPWORDS = new Set([
  'is',
  'was',
  'are',
  'be',
  'to',
  'for',
  'of',
  'in',
  'on',
  'at',
  'by',
  'as',
  'or',
  'and',
  'not',
  'if',
  'that',
  'which',
  'with',
  'from',
  'into',
  'only',
  'must',
  'should',
  'can',
  'will',
  'may',
  'true',
  'false',
  'null',
  'undefined',
  'string',
  'number',
  'object',
  'unknown',
  'empty',
  'check',
  'match',
  'mismatch',
]);
export const SECRET_PATTERNS = [
  { name: '私钥头', re: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/g, allowSynthetic: false },
  {
    name: 'SSH 公钥',
    re: /\b(?:ssh-rsa|ssh-ed25519|ssh-ecdsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)[ \t]+[A-Za-z0-9+/]{24,}={0,2}(?![A-Za-z0-9+/=])/g,
    allowSynthetic: true,
  },
  { name: 'Google API Key', re: /\bAIza[0-9A-Za-z\-_]{35}\b/g, allowSynthetic: true },
  { name: 'Google OAuth Token', re: /\bya29\.[0-9A-Za-z\-_.]{24,}\b/g, allowSynthetic: true },
  { name: 'Google OAuth Refresh Token', re: /(?<![A-Za-z0-9_\/-])1\/\/0[0-9A-Za-z\-_]{30,}\b/g, allowSynthetic: true },
  {
    name: 'JWT Token',
    re: /\beyJ[A-Za-z0-9\-_]{10,}\.eyJ[A-Za-z0-9\-_]{10,}\.[A-Za-z0-9\-_]{16,}\b/g,
    allowSynthetic: true,
  },
  { name: 'Google OAuth Client Secret', re: /\bGOCSPX-[0-9A-Za-z\-_]{20,}\b/g, allowSynthetic: true },
  {
    name: 'Google OAuth Client ID',
    re: /\b\d{10,}-[0-9a-z]{20,}\.apps\.googleusercontent\.com\b/gi,
    allowSynthetic: true,
  },
  {
    name: 'GitHub Token',
    re: /\b(?:gh[pousr]_[0-9A-Za-z]{20,}|github_pat_[0-9A-Za-z_]{30,})\b/g,
    allowSynthetic: true,
  },
  {
    name: 'API/Webhook Token',
    re: /\b(?:(?:sk-proj-|sk-ant-|sk-live-)[0-9A-Za-z\-_]{16,}|xox[baprs]-[0-9A-Za-z-]{16,}|AKIA[0-9A-Z]{16})\b/g,
    allowSynthetic: true,
  },
  {
    name: 'SSH Session CSRF Token',
    re: /(?:agy_session_csrf_token|x-codeium-csrf-token)["'`]?\s*[:=]\s*["'`]([A-Za-z0-9._+\/=-]{16,})["'`]/gi,
    allowSynthetic: true,
  },
  { name: 'Bearer Token', re: /\bBearer\s+[A-Za-z0-9._~+\/=-]{24,}\b/g, allowSynthetic: true },
];
export const SSH_KEY_PATH_RE = /(?:~|[A-Za-z]:|\/[^\s"'`<>|]*)?\.ssh(?:\/|\\)id_[A-Za-z0-9._-]+/gi;
export const SSH_HOSTNAME_DIRECTIVE_RE =
  /(?:^|[\r\n;]|(?:\bHost[ \t]+\S+[ \t]+))[ \t]*(HostName)(?:[ \t]*=[ \t]*|[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#;"'`\r\n]+))/gim;
export const SSH_IDENTITY_FILE_DIRECTIVE_RE =
  /(?:^|[\r\n;]|(?:\bHost[ \t]+\S+[ \t]+))[ \t]*IdentityFile(?:[ \t]*=[ \t]*|[ \t]+)(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s#;"'`\r\n]+))/gim;
export const PRIVATE_IPV4_RE =
  /(?<![A-Za-z0-9_.])((?:10\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d))(?![0-9.])/g;
export const VERSION_CONTEXT_BEFORE_RE =
  /(?:\b(?:version|ver|semver|release|sdk|build|bundle|electron|chromium|chrome|node|macos|darwin|ios|swift|antigravity|gravitybox|api|protocol|schema|driver|kernel|os)\b|版本号?)[ \t]*[:=]?[ \t]*["'`]?$/i;
export const TIMESTAMP_CONTEXT_BEFORE_RE =
  /(?:(?:\b(?:timestamp|datetime|date|timecode|oid|mib|asn)\b|时间戳|日期)[ \t]*[:=]?[ \t]*["'`]?|\d{4}[-/]\d{1,2}[-/]\d{1,2}[T\s]+)$/i;
export const ASCII_TOKEN_RE = /[A-Za-z0-9]+/g;
export const CJK_RUN_RE = /[\u4e00-\u9fff]{2,}/g;
export const QUOTED_LITERAL_RE = /(["'`])([^"'`\r\n]{1,64})\1/g;

export function isExcludedPrivacyPath(filePath, { includeBuildOutputs = false } = {}) {
  const rel = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
  if (!rel) return true;
  const rootPrefixes = includeBuildOutputs ? PACKAGE_ROOT_SKIPPED_PREFIXES : ROOT_SKIPPED_PREFIXES;
  if (rootPrefixes.some((prefix) => rel.startsWith(prefix) || rel === prefix.slice(0, -1))) {
    return true;
  }
  const segments = rel.split('/');
  if (segments.some((seg) => ANY_DEPTH_SKIPPED_DIRS.has(seg))) return true;
  if (BINARY_EXTENSIONS.has(extname(rel).toLowerCase())) return true;
  return false;
}

export function lineNumberAt(content, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

export function redactLocalPart(localPart) {
  if (localPart.length <= 2) return '*'.repeat(localPart.length);
  return `${localPart[0]}***${localPart[localPart.length - 1]}`;
}

function isAllowedHomeUserPath(rawPath, allowedHomeUsers) {
  const norm = rawPath.replaceAll('\\', '/');
  const m = norm.match(/^(?:\/Users|\/home|[A-Za-z]:\/Users)\/([A-Za-z0-9._-]+)(?:\/|$)/i);
  return Boolean(m && allowedHomeUsers.has(m[1].toLowerCase()));
}

export function isSafeSshKeyPath(rawPath, allowedHomeUsers) {
  if (isAllowedHomeUserPath(rawPath, allowedHomeUsers)) return true;
  const norm = rawPath.replaceAll('\\', '/');
  return SSH_PLACEHOLDER_PATH_RE.test(norm);
}

export function isSafeSshHostValue(rawHost) {
  const lower = rawHost.trim().toLowerCase();
  if (!lower || lower === 'none' || /%[a-z]/i.test(lower)) return true;
  if (SSH_SAFE_HOST_EXACT.has(lower)) return true;
  if (SSH_SAFE_HOST_SUFFIXES.some((suffix) => lower.endsWith(suffix))) return true;
  if (/^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.\d+$/.test(lower)) return true;
  return SSH_PLACEHOLDER_PATH_RE.test(lower);
}

export function redactPrivateIp(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return '*.*.*.*';
  return `${parts[0]}.${parts[1]}.*.*`;
}

/** 兼容保留的旧词典路径判断（仅 `dict/` 供历史单测夹具兼容；已清理退役打包词典路径）。 */
export function isBundledDictionaryPath(rel) {
  return rel.startsWith('dict/');
}
