import {
  ALLOWED_EMAIL_DOMAINS,
  ALLOWED_MACOS_HOME_USERS,
  ASCII_TOKEN_RE,
  BANNED_CJK_BIGRAM_HASHES,
  BANNED_QUOTED_ALIAS_HASHES,
  BANNED_TOKEN_HASHES,
  CJK_RUN_RE,
  EMAIL_RE,
  isBundledDictionaryPath,
  isExcludedPrivacyPath,
  isHighEntropyUnknownSecret,
  isSafeSshHostValue,
  isSafeSshKeyPath,
  isSafeUrlCredential,
  isSyntheticPrivateIpContext,
  isSyntheticSecretLiteral,
  LOCAL_HOME_PATH_PATTERNS,
  lineNumberAt,
  PRIVATE_IPV4_RE,
  QUOTED_LITERAL_RE,
  RETINA_ASSET_RE,
  redactLocalPart,
  redactPrivateIp,
  SECRET_ASSIGNMENT_RE,
  SECRET_PATTERNS,
  SSH_HOSTNAME_DIRECTIVE_RE,
  SSH_HOSTNAME_STOPWORDS,
  SSH_IDENTITY_FILE_DIRECTIVE_RE,
  SSH_KEY_PATH_RE,
  shannonEntropy,
  TIMESTAMP_CONTEXT_BEFORE_RE,
  URL_CREDENTIAL_RE,
  VERSION_CONTEXT_BEFORE_RE,
} from './rules.mjs';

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

function matchesBannedHash(value, hashSet, safeCache, hashHex) {
  if (safeCache.has(value)) return false;
  if (hashSet.has(hashHex(value))) return true;
  if (safeCache.size < MAX_SAFE_CACHE_SIZE) {
    safeCache.add(value);
  }
  return false;
}

/**
 * 扫描单个文本文件内容是否包含非白名单邮箱或敏感标识指纹。
 */
export function createPrivacyContentScanner(hashHex) {
  return function scanContentForPrivacy(content, filePath, options = {}) {
    const rel = filePath.replaceAll('\\', '/').replace(/^\.\//, '');
    if (
      isExcludedPrivacyPath(rel, { includeBuildOutputs: Boolean(options.includeBuildOutputs) }) ||
      !content ||
      content.includes('\0')
    )
      return [];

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

    if (content.includes('://') && content.includes('@')) {
      URL_CREDENTIAL_RE.lastIndex = 0;
      for (const match of content.matchAll(URL_CREDENTIAL_RE)) {
        const [, user, password, host] = match;
        if (isSafeUrlCredential(user, password, host)) continue;
        issues.push({
          code: 'DISALLOWED_SECRET_LITERAL',
          file: rel,
          line: lineNumberAt(content, match.index ?? 0),
          detail: '发现疑似带明文账号密码的 URL 凭据（请改用环境变量、占位主机或 [REDACTED]）',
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
      if (matchesBannedHash(lower, tokenHashes, safeTokenCache, hashHex)) {
        issues.push({
          code: 'SENSITIVE_TOKEN_MATCH',
          file: rel,
          line: lineNumberAt(content, index),
          detail: '命中已禁止提交的个人敏感标识指纹',
        });
      }
      tokenCount++;
      if (tokenCount >= 3) {
        if (matchesBannedHash(`${prev2Lower} ${prev1Lower} ${lower}`, tokenHashes, safeTrigramCache, hashHex)) {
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
        if (matchesBannedHash(bigram, cjkBigramHashes, safeCjkBigramCache, hashHex)) {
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
        if (literal && matchesBannedHash(literal, quotedAliasHashes, safeQuotedAliasCache, hashHex)) {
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
  };
}
