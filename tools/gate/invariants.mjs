import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isDirectEntry } from '../lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const AUDITED_RUNTIME_INNER_HTML_ALLOWLIST = new Set([
  'runtime/hud-instance-events.js',
  'runtime/hud-templates.js',
  'runtime/hud-instance.js',
]);

const BANNED_DOMAIN_PATTERNS = [
  {
    ruleId: 'invariants/no-retired-cloud-quota',
    re: /v1internal:(?:fetchAvailableModels|loadCodeAssist|retrieveUserQuota|streamGenerateContent)|fetch\s*\([^)]*cloudcode-pa\.googleapis\.com|https?:\/\/[^\s'"]*cloudcode-pa\.googleapis\.com\/v1/g,
    message: '禁止回流已退役的云端配额直连 RPC（cloudcode-pa / v1internal:*）',
  },
  {
    ruleId: 'invariants/no-retired-weekly-quota-attribution',
    re: /\bweekly-quota-attribution\b/g,
    message: '禁止恢复已退役的 weekly-quota-attribution 模块',
  },
  {
    ruleId: 'invariants/no-external-ssh-spawn',
    re: /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(\s*['"`](?:\/usr\/bin\/)?(?:ssh|scp|sftp)(?:\.exe)?(?:\s|['"`])|Command::new\(\s*"(?:\/usr\/bin\/)?(?:ssh|scp|sftp)(?:\.exe)?"\s*\)/g,
    message: '禁止拉起外部 ssh/scp/sftp 子进程（须走内置/受控通道）',
  },
  {
    ruleId: 'invariants/no-telemetry-sdk',
    re: /https?:\/\/[^\s'"]*(?:sentry\.io|posthog\.com|api\.mixpanel\.com|api\.segment\.io|google-analytics\.com|googletagmanager\.com|api\.amplitude\.com|datadoghq\.com)/gi,
    message: '零遥测红线：禁止引入或外联第三方遥测/埋点服务',
  },
];

function toPosix(p) {
  return p.split('\\').join('/');
}

function walkFiles(rootDir, relDir, exts, out = []) {
  const absDir = join(rootDir, relDir);
  if (!existsSync(absDir)) return out;
  for (const entry of readdirSync(absDir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === 'dist' || entry.name === 'gen') {
      continue;
    }
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) {
      walkFiles(rootDir, rel, exts, out);
    } else if (entry.isFile() && exts.some((ext) => entry.name.endsWith(ext))) {
      out.push({ abs: join(rootDir, rel), rel: toPosix(rel) });
    }
  }
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

/**
 * 提取 Node 后端注册的全部 IPC command 名称（`src/ipc/router.ts` + `src/ipc/handlers/read-system.ts`）。
 */
export function extractBackendIpcCommands(rootDir) {
  const commands = new Set();
  const routerPath = join(rootDir, 'src/ipc/router.ts');
  if (existsSync(routerPath)) {
    const src = readFileSync(routerPath, 'utf8');
    const sf = ts.createSourceFile('src/ipc/router.ts', src, ts.ScriptTarget.ES2022, false, ts.ScriptKind.TS);
    const visit = (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text.endsWith('_COMMANDS') &&
        node.initializer &&
        ts.isNewExpression(node.initializer)
      ) {
        const arg = node.initializer.arguments?.[0];
        if (arg && ts.isArrayLiteralExpression(arg)) {
          for (const el of arg.elements) {
            if (ts.isStringLiteral(el)) commands.add(el.text);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  const readSysPath = join(rootDir, 'src/ipc/handlers/read-system.ts');
  if (existsSync(readSysPath)) {
    const src = readFileSync(readSysPath, 'utf8');
    for (const m of src.matchAll(/\bcommand\s*===\s*['"]([a-z0-9_]+)['"]/g)) {
      commands.add(m[1]);
    }
  }
  return commands;
}

/**
 * 提取 Swift 客户端 (`native/**`) 与 Windows 前端 (`windows/app/src/**`) 调用的后端 IPC command。
 */
export function extractClientIpcInvocations(rootDir) {
  const calls = [];

  for (const file of walkFiles(rootDir, 'native', ['.swift'])) {
    const text = readFileSync(file.abs, 'utf8');
    for (const m of text.matchAll(/"command"\s*:\s*"([a-z0-9_]+)"/g)) {
      calls.push({ client: 'macos-swift', file: file.rel, line: lineNumberAt(text, m.index), command: m[1] });
    }
  }

  for (const file of walkFiles(rootDir, 'windows/app/src', ['.ts', '.tsx'])) {
    const text = readFileSync(file.abs, 'utf8');
    for (const m of text.matchAll(/\bcommand\s*:\s*['"]([a-z0-9_]+)['"]/g)) {
      calls.push({ client: 'windows-react', file: file.rel, line: lineNumberAt(text, m.index), command: m[1] });
    }
  }

  for (const file of walkFiles(rootDir, 'windows/app/src-tauri/src', ['.rs'])) {
    if (file.rel.endsWith('/tests.rs')) continue;
    const text = readFileSync(file.abs, 'utf8');
    // 扫描 Rust 宿主发往 Node 后端的 request(...) / send_session_ndjson_request(...) 中的 "command": "..."
    for (const m of text.matchAll(/(?:\.request|send_session_ndjson_request)\s*\([\s\S]{0,160}?"command"\s*:\s*"([a-z0-9_]+)"/g)) {
      calls.push({ client: 'windows-tauri-rust', file: file.rel, line: lineNumberAt(text, m.index), command: m[1] });
    }
  }

  return calls;
}

/**
 * 提取 Rust Tauri 注册的 command 列表与前端 `invoke()` 调用清单。
 */
export function auditTauriCommandParity(rootDir) {
  const findings = [];
  const libRsPath = join(rootDir, 'windows/app/src-tauri/src/lib.rs');
  const tauriTsPath = join(rootDir, 'windows/app/src/lib/tauri.ts');
  if (!existsSync(libRsPath) || !existsSync(tauriTsPath)) return { checked: false, findings };

  const libSrc = readFileSync(libRsPath, 'utf8');
  const handlerMatch = /tauri::generate_handler!\s*\[([\s\S]*?)\]/.exec(libSrc);
  const registered = new Set();
  if (handlerMatch) {
    for (const m of handlerMatch[1].matchAll(/(?:[a-z0-9_]+::)*([a-z0-9_]+)\s*(?:,|$)/gm)) {
      registered.add(m[1]);
    }
  }

  for (const file of walkFiles(rootDir, 'windows/app/src', ['.ts', '.tsx'])) {
    const tsSrc = readFileSync(file.abs, 'utf8');
    for (const m of tsSrc.matchAll(/\binvoke(?:<[^>]+>)?\(\s*['"]([a-z0-9_]+)['"]/g)) {
      const cmd = m[1];
      if (!registered.has(cmd)) {
        findings.push({
          ruleId: 'invariants/tauri-command-contract',
          file: file.rel,
          line: lineNumberAt(tsSrc, m.index),
          level: 'error',
          message: `Windows 前端调用了未在 Rust generate_handler! 注册的 Tauri 命令：${cmd}`,
        });
      }
    }
  }

  return { checked: true, registeredCount: registered.size, findings };
}

/**
 * 校验 Tauri 最小权限、CSP 与最小窗口尺寸红线。
 */
export function auditTauriSecurityConfig(rootDir) {
  const findings = [];
  const confPath = join(rootDir, 'windows/app/src-tauri/tauri.conf.json');
  if (existsSync(confPath)) {
    const conf = JSON.parse(readFileSync(confPath, 'utf8'));
    if (conf?.app?.withGlobalTauri !== false) {
      findings.push({
        ruleId: 'invariants/tauri-least-privilege',
        file: 'windows/app/src-tauri/tauri.conf.json',
        line: 1,
        level: 'error',
        message: 'tauri.conf.json 必须锁定 app.withGlobalTauri = false',
      });
    }
    const csp = String(conf?.app?.security?.csp ?? '');
    const scriptDirective = /(?:^|;)\s*script-src\s+([^;]+)/i.exec(csp)?.[1] ?? '';
    if (!csp || /unsafe-eval|\*/.test(csp) || /unsafe-inline/i.test(scriptDirective) || !/object-src\s+'none'/i.test(csp)) {
      findings.push({
        ruleId: 'invariants/tauri-csp',
        file: 'windows/app/src-tauri/tauri.conf.json',
        line: 1,
        level: 'error',
        message: "tauri.conf.json CSP 缺失、包含禁止的 unsafe-eval / script unsafe-inline / 通配符 * 或缺少 object-src 'none'",
      });
    }
    const mainWin = (conf?.app?.windows ?? []).find((w) => w.label === 'main');
    if (mainWin && (Number(mainWin.minWidth ?? 0) < 880 || Number(mainWin.minHeight ?? 0) < 580)) {
      findings.push({
        ruleId: 'invariants/window-min-size',
        file: 'windows/app/src-tauri/tauri.conf.json',
        line: 1,
        level: 'error',
        message: '主窗口最小尺寸不得低于 880x580',
      });
    }
  }

  const capDir = join(rootDir, 'windows/app/src-tauri/capabilities');
  if (existsSync(capDir)) {
    const forbiddenPerms = [
      /shell:allow-execute/,
      /shell:allow-spawn/,
      /shell:default/,
      /fs:allow-write/,
      /fs:allow-remove/,
      /fs:default/,
      /http:default/,
      /\*/,
    ];
    for (const entry of readdirSync(capDir)) {
      if (!entry.endsWith('.json')) continue;
      const rel = `windows/app/src-tauri/capabilities/${entry}`;
      const cap = JSON.parse(readFileSync(join(capDir, entry), 'utf8'));
      for (const perm of cap?.permissions ?? []) {
        const permStr = typeof perm === 'string' ? perm : JSON.stringify(perm);
        if (forbiddenPerms.some((re) => re.test(permStr))) {
          findings.push({
            ruleId: 'invariants/tauri-least-privilege',
            file: rel,
            line: 1,
            level: 'error',
            message: `Tauri capability 包含高危越权权限：${permStr}`,
          });
        }
      }
    }
  }

  return findings;
}

/**
 * 从 `struct` 声明所在行向上线性回溯紧邻的属性块（`#[...]`）与注释行，返回其中派生了 `Debug` 的行号。
 * 采用逐行线性扫描避免嵌套量词正则的指数回溯（ReDoS）。
 */
function findAdjacentDeriveDebugLine(lines, structLineIdx) {
  let i = structLineIdx - 1;
  let inBlockComment = false;
  while (i >= 0) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i -= 1;
      continue;
    }
    if (inBlockComment) {
      if (trimmed.includes('/*')) inBlockComment = false;
      i -= 1;
      continue;
    }
    if (trimmed.endsWith('*/')) {
      if (!trimmed.includes('/*')) inBlockComment = true;
      i -= 1;
      continue;
    }
    if (trimmed.startsWith('//')) {
      i -= 1;
      continue;
    }
    if (trimmed.startsWith('#[') && trimmed.endsWith(']')) {
      if (/^#\[(?:cfg_attr\([^,]+,\s*)?derive\([^)]*\bDebug\b[^)]*\)\)?\]$/.test(trimmed)) {
        return i + 1;
      }
      i -= 1;
      continue;
    }
    // 支持跨行属性（从末行 `)]` 向上收集到 `#[`）
    if (trimmed.endsWith(']')) {
      const parts = [trimmed];
      let j = i - 1;
      let foundStart = false;
      while (j >= 0 && i - j <= 32) {
        const prev = lines[j].trim();
        parts.unshift(prev);
        if (prev.startsWith('#[')) {
          foundStart = true;
          break;
        }
        j -= 1;
      }
      if (foundStart) {
        const joined = parts.join(' ');
        if (/^#\[(?:cfg_attr\([^,]+,\s*)?derive\([^)]*\bDebug\b[^)]*\)\)?\]$/.test(joined)) {
          return j + 1;
        }
        i = j - 1;
        continue;
      }
    }
    break;
  }
  return null;
}

/**
 * 校验 Rust 凭据结构体严禁派生 Debug，防止日志/panic 意外打印明文凭据。
 */
export function auditRustCredentialStructs(rootDir) {
  const findings = [];
  const rustFiles = [
    ...walkFiles(rootDir, 'windows/win-helper/src', ['.rs']),
    ...walkFiles(rootDir, 'windows/app/src-tauri/src', ['.rs']),
  ];
  const structDeclRe = /(?:^|\n)\s*(?:pub(?:\([^)\n]*\))?\s+)?struct\s+([A-Za-z0-9_]+)\s*\{([^}]*)\}/g;

  for (const file of rustFiles) {
    if (file.rel.endsWith('/tests.rs')) continue;
    const text = readFileSync(file.abs, 'utf8');
    const lines = text.split('\n');
    for (const m of text.matchAll(structDeclRe)) {
      const structName = m[1];
      const body = m[2];
      const isCredFile = /(?:cred|secret|token|auth|proxy)/i.test(file.rel);
      const hasStrongSecretField =
        /\b(?:secret|password|credential|access_token|refresh_token|oauth_token|auth_token|api_key|cookie|antigravity_proxy_manual_url|cli_proxy_server|https_proxy|http_proxy|all_proxy)\s*:\s*(?:Option<)?String\b/.test(
          body,
        );
      const hasFileScopedSecretField =
        isCredFile && /\b(?:value|token|http_url|https_url)\s*:\s*(?:Option<)?String\b/.test(body);
      if (!hasStrongSecretField && !hasFileScopedSecretField) continue;

      const matchStart = m.index + (m[0].startsWith('\n') ? 1 : 0);
      const structLineIdx = lineNumberAt(text, matchStart) - 1;
      const deriveDebugLine = findAdjacentDeriveDebugLine(lines, structLineIdx);
      if (deriveDebugLine !== null) {
        findings.push({
          ruleId: 'invariants/rust-credential-no-debug',
          file: file.rel,
          line: deriveDebugLine,
          level: 'error',
          message: `Rust 凭据结构体 ${structName} 严禁派生 Debug（防止敏感值泄漏）`,
        });
      }
    }
  }
  return findings;
}

/**
 * 校验 `runtime/*.js` CDP 隔离注入安全红线（禁 eval / new Function / 动态外链脚本 / 非白名单 innerHTML）。
 */
export function auditRuntimeCdpSafety(rootDir) {
  const findings = [];
  for (const file of walkFiles(rootDir, 'runtime', ['.js'])) {
    const text = readFileSync(file.abs, 'utf8');
    for (const m of text.matchAll(/\beval\s*\(|\bnew\s+Function\s*\(/g)) {
      findings.push({
        ruleId: 'invariants/runtime-no-eval',
        file: file.rel,
        line: lineNumberAt(text, m.index),
        level: 'error',
        message: `CDP 运行时 ${file.rel} 禁止使用 eval / new Function`,
      });
    }
    for (const m of text.matchAll(/\bcreateElement\s*\(\s*['"]script['"]\s*\)|\.insertAdjacentHTML\s*\(|\bdocument\.write(?:ln)?\s*\(/g)) {
      findings.push({
        ruleId: 'invariants/runtime-no-script-injection',
        file: file.rel,
        line: lineNumberAt(text, m.index),
        level: 'error',
        message: `CDP 运行时 ${file.rel} 禁止动态脚本或危险 HTML 注入（${m[0]}）`,
      });
    }
    for (const m of text.matchAll(/\.(?:innerHTML|outerHTML)\s*=\s*([^\n;]+)/g)) {
      const rhs = m[1].trim();
      if (rhs === "''" || rhs === '""') continue;
      if (!AUDITED_RUNTIME_INNER_HTML_ALLOWLIST.has(file.rel)) {
        findings.push({
          ruleId: 'invariants/runtime-innerhtml-sink',
          file: file.rel,
          line: lineNumberAt(text, m.index),
          level: 'error',
          message: `CDP 运行时 ${file.rel} 出现未在安全白名单登记的 innerHTML/outerHTML 写入`,
        });
      }
    }
  }
  return findings;
}

/**
 * 扫描全仓业务代码（含 TS / Runtime / Swift / Rust）是否触碰已退役接口或被禁进程行为。
 */
export function auditBannedDomainPatterns(rootDir) {
  const findings = [];
  const targets = [
    ...walkFiles(rootDir, 'src', ['.ts']),
    ...walkFiles(rootDir, 'runtime', ['.js']),
    ...walkFiles(rootDir, 'native', ['.swift']),
    ...walkFiles(rootDir, 'windows/app/src', ['.ts', '.tsx']),
    ...walkFiles(rootDir, 'windows/app/src-tauri/src', ['.rs']),
    ...walkFiles(rootDir, 'windows/win-helper/src', ['.rs']),
  ];
  for (const file of targets) {
    const text = readFileSync(file.abs, 'utf8');
    for (const rule of BANNED_DOMAIN_PATTERNS) {
      rule.re.lastIndex = 0;
      for (const m of text.matchAll(rule.re)) {
        findings.push({
          ruleId: rule.ruleId,
          file: file.rel,
          line: lineNumberAt(text, m.index),
          level: 'error',
          message: `${rule.message}（命中 ${m[0]}）`,
        });
      }
    }
  }
  return findings;
}

/**
 * 校验 `assets/ui-extraction-manifest.json` 中的 `dictionaryBaseSha256` 与 `dict/base.json` 实际 SHA-256 严格一致，
 * 防止改词典后漏刷清单导致全网客户端热同步触发 `dictionary_feed.err.manifest_invalid`。
 */
export function auditDictionaryManifestDigest(rootDir) {
  const findings = [];
  const manifestRel = 'assets/ui-extraction-manifest.json';
  const baseRel = 'dict/base.json';
  const manifestPath = join(rootDir, manifestRel);
  const basePath = join(rootDir, baseRel);
  if (!existsSync(manifestPath) || !existsSync(basePath)) {
    return findings;
  }

  const manifestText = readFileSync(manifestPath, 'utf8');
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    findings.push({
      ruleId: 'invariants/dictionary-manifest-digest',
      file: manifestRel,
      line: 1,
      level: 'error',
      message: `无法解析 ${manifestRel}：${error instanceof Error ? error.message : String(error)}`,
    });
    return findings;
  }

  const actualSha256 = createHash('sha256').update(readFileSync(basePath)).digest('hex');
  const declaredSha256 =
    manifest && typeof manifest === 'object' && !Array.isArray(manifest) ? manifest.dictionaryBaseSha256 : undefined;
  const keyMatch = /"dictionaryBaseSha256"\s*:/.exec(manifestText);
  const line = keyMatch ? lineNumberAt(manifestText, keyMatch.index) : 1;

  if (typeof declaredSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(declaredSha256)) {
    findings.push({
      ruleId: 'invariants/dictionary-manifest-digest',
      file: manifestRel,
      line,
      level: 'error',
      message: `${manifestRel} 缺少合法的 64 位十六进制 dictionaryBaseSha256（当前 ${baseRel} 摘要为 ${actualSha256}）`,
    });
    return findings;
  }

  if (declaredSha256 !== actualSha256) {
    findings.push({
      ruleId: 'invariants/dictionary-manifest-digest',
      file: manifestRel,
      line,
      level: 'error',
      message: `${manifestRel} 的 dictionaryBaseSha256 (${declaredSha256}) 与 ${baseRel} 实际 SHA-256 (${actualSha256}) 不一致`,
    });
  }

  return findings;
}

export function evaluateSecurityInvariants(rootDir = DEFAULT_ROOT) {
  const findings = [];

  // 1. 三端 IPC 后端命令一致性
  const backendCommands = extractBackendIpcCommands(rootDir);
  const clientCalls = extractClientIpcInvocations(rootDir);
  if (backendCommands.size > 0) {
    for (const call of clientCalls) {
      if (!backendCommands.has(call.command)) {
        findings.push({
          ruleId: 'invariants/ipc-backend-contract',
          file: call.file,
          line: call.line,
          level: 'error',
          message: `客户端 (${call.client}) 调用了服务端未注册的 IPC 命令：${call.command}`,
        });
      }
    }
  }

  // 2. Windows Tauri command 一致性
  const tauriParity = auditTauriCommandParity(rootDir);
  findings.push(...tauriParity.findings);

  // 3. Tauri 最小权限 / CSP / 最小窗口
  findings.push(...auditTauriSecurityConfig(rootDir));

  // 4. Rust 凭据结构体禁 Debug
  findings.push(...auditRustCredentialStructs(rootDir));

  // 5. Runtime CDP 注入安全
  findings.push(...auditRuntimeCdpSafety(rootDir));

  // 6. 退役 API / 零遥测 / 禁外部 ssh 拉起
  findings.push(...auditBannedDomainPatterns(rootDir));

  // 7. 词典清单与 dict/base.json 摘要一致性
  findings.push(...auditDictionaryManifestDigest(rootDir));

  return {
    ok: findings.length === 0,
    findings,
    summary: {
      backendCommandCount: backendCommands.size,
      clientIpcCallCount: clientCalls.length,
      tauriCommandCount: tauriParity.registeredCount ?? 0,
      violationCount: findings.length,
    },
  };
}

function main() {
  const argv = process.argv.slice(2);
  const jsonMode = argv.includes('--json');
  const rootIdx = argv.indexOf('--root');
  const rootDir = rootIdx >= 0 && argv[rootIdx + 1] ? resolve(argv[rootIdx + 1]) : resolve(DEFAULT_ROOT);
  const result = evaluateSecurityInvariants(rootDir);

  if (jsonMode) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }

  if (!result.ok) {
    process.stderr.write(`❌ [invariants] 领域安全红线门禁未通过（${result.findings.length} 项违规）：\n`);
    for (const f of result.findings) {
      process.stderr.write(
        `  • [${f.ruleId}] ${relative(rootDir, join(rootDir, f.file)) || f.file}:${f.line} — ${f.message}\n`,
      );
    }
    process.exitCode = 1;
    return;
  }

  const s = result.summary;
  process.stdout.write(
    `✅ [invariants] 领域安全红线与三端 IPC 契约通过（backendCmds=${s.backendCommandCount}, clientCalls=${s.clientIpcCallCount}, tauriCmds=${s.tauriCommandCount}, violations=0）\n`,
  );
}

if (isDirectEntry(import.meta.url)) {
  main();
}
