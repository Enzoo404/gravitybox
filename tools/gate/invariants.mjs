import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { isDirectEntry } from '../lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const AUDITED_RUNTIME_INNER_HTML_PATTERNS = new Map([
  ['runtime/hud-templates.js', [/^listEl\.innerHTML\s*=\s*htmlParts\.join\((?:''|"")\)$/]],
  [
    'runtime/hud-instance-events.js',
    [/^inst\.shadow\.innerHTML\s*=\s*`<style>\$\{stylesCss\}<\/style>\$\{inst\.buildHudHtml\(\)\}`$/],
  ],
]);

const ALLOWED_TAURI_PERMISSIONS = new Set([
  'core:default',
  'core:event:default',
  'core:window:allow-start-dragging',
  'dialog:allow-open',
  'dialog:allow-save',
]);

const BANNED_DOMAIN_PATTERNS = [
  {
    ruleId: 'invariants/no-retired-cloud-quota',
    re: /v1internal:(?:fetchAvailableModels|loadCodeAssist|retrieveUserQuota|streamGenerateContent)|(?:fetch|https?\.get|https?\.request|axios\.\w+|reqwest::\w+)\s*\([^)\n]*cloudcode-pa(?:\.sandbox)?\.googleapis\.com|https?:\/\/[^\s'"`]*cloudcode-pa(?:\.sandbox)?\.googleapis\.com/gi,
    message: '禁止回流已退役的云端配额直连 RPC（cloudcode-pa / v1internal:*）',
  },
  {
    ruleId: 'invariants/no-retired-weekly-quota-attribution',
    re: /\bweekly-quota-attribution\b/g,
    message: '禁止恢复已退役的 weekly-quota-attribution 模块',
  },
  {
    ruleId: 'invariants/no-external-ssh-spawn',
    re: /\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(\s*['"`](?:\/usr\/bin\/)?(?:ssh|scp|sftp)(?:\.exe)?(?:\s|['"`])|\b(?:exec|execSync)\s*\(\s*['"`][^'"`\n]*\b(?:\/usr\/bin\/)?(?:ssh|scp|sftp)(?:\.exe)?\b|\b(?:exec|execSync|execFile|execFileSync|spawn|spawnSync)\s*\(\s*['"`](?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh|cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?)['"`]\s*,\s*\[[^\]\n]*['"`][^'"`\n]*\b(?:\/usr\/bin\/)?(?:ssh|scp|sftp)(?:\.exe)?\b|Command::new\(\s*"(?:\/usr\/bin\/)?(?:ssh|scp|sftp)(?:\.exe)?"\s*\)|URL\(\s*fileURLWithPath:\s*"(?:\/usr\/bin\/|\/bin\/)?(?:ssh|scp|sftp)"\s*\)|\.launchPath\s*=\s*"(?:\/usr\/bin\/|\/bin\/)?(?:ssh|scp|sftp)"/g,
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
    for (const m of text.matchAll(
      /(?:\.request|send_session_ndjson_request)\s*\([\s\S]{0,160}?"command"\s*:\s*"([a-z0-9_]+)"/g,
    )) {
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
    if (
      !csp ||
      /unsafe-eval|\*/.test(csp) ||
      /unsafe-inline/i.test(scriptDirective) ||
      !/object-src\s+'none'/i.test(csp)
    ) {
      findings.push({
        ruleId: 'invariants/tauri-csp',
        file: 'windows/app/src-tauri/tauri.conf.json',
        line: 1,
        level: 'error',
        message:
          "tauri.conf.json CSP 缺失、包含禁止的 unsafe-eval / script unsafe-inline / 通配符 * 或缺少 object-src 'none'",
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

  const capRelDir = 'windows/app/src-tauri/capabilities';
  const capDir = join(rootDir, capRelDir);
  if (existsSync(capDir)) {
    const capFiles = walkFiles(rootDir, capRelDir, ['.json', '.toml']);
    for (const file of capFiles) {
      const raw = readFileSync(file.abs, 'utf8');
      if (file.rel.endsWith('.json')) {
        let cap;
        try {
          cap = JSON.parse(raw);
        } catch (err) {
          findings.push({
            ruleId: 'invariants/tauri-least-privilege',
            file: file.rel,
            line: 1,
            level: 'error',
            message: `Tauri capability JSON 解析失败：${err instanceof Error ? err.message : String(err)}`,
          });
          continue;
        }
        const perms = Array.isArray(cap?.permissions) ? cap.permissions : [];
        for (const perm of perms) {
          if (typeof perm !== 'string' || !ALLOWED_TAURI_PERMISSIONS.has(perm)) {
            const permStr = typeof perm === 'string' ? perm : JSON.stringify(perm);
            findings.push({
              ruleId: 'invariants/tauri-least-privilege',
              file: file.rel,
              line: 1,
              level: 'error',
              message: `Tauri capability 包含未在最小权限白名单登记的权限：${permStr}`,
            });
          }
        }
      } else if (file.rel.endsWith('.toml')) {
        const permBlockMatch = /(?:^|\n)\s*permissions\s*=\s*\[([\s\S]*?)\]/.exec(raw);
        const inlineTables = raw.match(/\[\[\s*permissions\s*\]\]/g);
        if (inlineTables) {
          findings.push({
            ruleId: 'invariants/tauri-least-privilege',
            file: file.rel,
            line: 1,
            level: 'error',
            message: 'Tauri TOML capability 禁止声明未白名单的对象权限表 [[permissions]]',
          });
        }
        if (!permBlockMatch) {
          findings.push({
            ruleId: 'invariants/tauri-least-privilege',
            file: file.rel,
            line: 1,
            level: 'error',
            message: 'Tauri TOML capability 缺少可解析的 permissions = [...] 白名单数组',
          });
          continue;
        }
        const body = permBlockMatch[1];
        const blockStartLine = lineNumberAt(raw, permBlockMatch.index);
        if (body.includes('{')) {
          findings.push({
            ruleId: 'invariants/tauri-least-privilege',
            file: file.rel,
            line: blockStartLine,
            level: 'error',
            message: 'Tauri TOML capability 包含未白名单的对象权限项',
          });
        }
        const stringEntries = [...body.matchAll(/(?:"([^"\r\n]*)"|'([^'\r\n]*)')/g)];
        for (const m of stringEntries) {
          const perm = m[1] ?? m[2] ?? '';
          if (!ALLOWED_TAURI_PERMISSIONS.has(perm)) {
            findings.push({
              ruleId: 'invariants/tauri-least-privilege',
              file: file.rel,
              line: blockStartLine,
              level: 'error',
              message: `Tauri TOML capability 包含未在最小权限白名单登记的权限：${perm}`,
            });
          }
        }
      }
    }
  }

  return findings;
}

function attributeDerivesDebug(attrText) {
  if (!attrText.startsWith('#[')) return false;
  for (const m of attrText.matchAll(/\bderive\s*\(([^)]*)\)/g)) {
    const traits = m[1].split(',').map((t) => t.trim());
    if (traits.some((t) => /(?:^|::)Debug$/.test(t))) {
      return true;
    }
  }
  return false;
}

/**
 * 从 `struct`/`enum` 声明所在行（含同行前置属性）向上线性回溯紧邻的属性块（`#[...]`）与注释行，
 * 返回其中派生了 `Debug` 的行号。采用逐行线性扫描避免嵌套量词正则的指数回溯（ReDoS）。
 */
function findAdjacentDeriveDebugLine(lines, declLineIdx, inlinePrefix = '') {
  if (inlinePrefix.includes('#[')) {
    for (const m of inlinePrefix.matchAll(/#\[[^\]]*(?:\[[^\]]*\][^\]]*)*\]/g)) {
      if (attributeDerivesDebug(m[0])) {
        return declLineIdx + 1;
      }
    }
  }

  let i = declLineIdx - 1;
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
      if (attributeDerivesDebug(trimmed)) {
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
        if (attributeDerivesDebug(joined)) {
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

function extractBalancedBraces(text, openBraceIdx) {
  let depth = 0;
  for (let i = openBraceIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(openBraceIdx + 1, i);
    }
  }
  return null;
}

/**
 * 校验 Rust 凭据结构体/枚举（含元组 struct、泛型、Zeroizing<...> 及嵌套 cfg_attr）严禁派生 Debug，
 * 防止日志/panic 意外打印明文凭据。
 */
export function auditRustCredentialStructs(rootDir) {
  const findings = [];
  const rustFiles = [
    ...walkFiles(rootDir, 'windows/win-helper/src', ['.rs']),
    ...walkFiles(rootDir, 'windows/app/src-tauri/src', ['.rs']),
  ];
  const SECRET_VALUE_TYPE_RE =
    /(?:(?:Option|Arc|Box|Vec|Zeroizing|Secret|Cow)\s*<\s*(?:'[a-z_]+\s*,\s*)?)*\b(?:String|Zeroizing|ZeroizingString|SecretString|str|u8)\b/;
  const STRONG_SECRET_FIELD_RE = new RegExp(
    `\\b(?:secret|password|passwd|credential|access_token|refresh_token|oauth_token|auth_token|csrf_token|request_line|response_line|content_base64|api_key|cookie|antigravity_proxy_manual_url|cli_proxy_server|https_proxy|http_proxy|all_proxy)\\s*:\\s*${SECRET_VALUE_TYPE_RE.source}`,
  );
  const FILE_SCOPED_SECRET_FIELD_RE = new RegExp(
    `\\b(?:value|token|http_url|https_url)\\s*:\\s*${SECRET_VALUE_TYPE_RE.source}`,
  );
  const SENSITIVE_TYPE_NAME_RE = /(?:secret|password|passwd|credential|cred|token|api_?key|cookie)/i;

  const declRe = /(?:^|\n)([^\n]*?)\b(?:pub(?:\([^)\n]*\))?\s+)?(struct|enum)\s+([A-Za-z0-9_]+)(?:\s*<[^>{;]*>)?/g;

  for (const file of rustFiles) {
    if (file.rel.endsWith('/tests.rs')) continue;
    const text = readFileSync(file.abs, 'utf8');
    const lines = text.split('\n');
    const isCredFile = /(?:cred|secret|token|auth|proxy)/i.test(file.rel);

    for (const m of text.matchAll(declRe)) {
      const inlinePrefix = m[1];
      if (/^\s*\/\//.test(inlinePrefix)) continue;
      const kind = m[2];
      const typeName = m[3];
      const afterDeclIdx = m.index + m[0].length;
      const rest = text.slice(afterDeclIdx);

      let isSensitive = false;
      if (kind === 'struct' && /^\s*\(/.test(rest)) {
        // Tuple struct: struct Foo(pub String);
        const tupleMatch = /^\s*\(([^)]*)\)\s*;/.exec(rest);
        if (!tupleMatch) continue;
        const tupleBody = tupleMatch[1];
        const hasSecretPayload = SECRET_VALUE_TYPE_RE.test(tupleBody);
        isSensitive = hasSecretPayload && (SENSITIVE_TYPE_NAME_RE.test(typeName) || isCredFile);
      } else {
        const headerMatch = /^([^{;]*)\{/.exec(rest);
        if (!headerMatch) continue;
        const openBraceIdx = afterDeclIdx + headerMatch[0].length - 1;
        const body = extractBalancedBraces(text, openBraceIdx);
        if (body === null) continue;
        const hasStrongSecretField = STRONG_SECRET_FIELD_RE.test(body);
        const hasFileScopedSecretField = isCredFile && FILE_SCOPED_SECRET_FIELD_RE.test(body);
        isSensitive = hasStrongSecretField || hasFileScopedSecretField;
      }

      if (!isSensitive) continue;

      const matchStart = m.index + (m[0].startsWith('\n') ? 1 : 0);
      const declLineIdx = lineNumberAt(text, matchStart) - 1;
      const deriveDebugLine = findAdjacentDeriveDebugLine(lines, declLineIdx, inlinePrefix);
      if (deriveDebugLine !== null) {
        findings.push({
          ruleId: 'invariants/rust-credential-no-debug',
          file: file.rel,
          line: deriveDebugLine,
          level: 'error',
          message: `Rust 凭据类型 ${kind} ${typeName} 严禁派生 Debug（防止敏感值泄漏）`,
        });
      }
    }
  }
  return findings;
}

function isStringLikeArg(node) {
  return ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node);
}

function isEmptyStringLiteral(node) {
  return (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === '';
}

function getCalleeName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return null;
}

/**
 * 校验 `runtime/*.js` CDP 隔离注入安全红线（基于 TS AST：禁 eval / Function / setTimeout 字符串首参 /
 * 动态脚本 / createContextualFragment / 非精确白名单 innerHTML & innerHTML +=）。
 */
export function auditRuntimeCdpSafety(rootDir) {
  const findings = [];
  for (const file of walkFiles(rootDir, 'runtime', ['.js'])) {
    const text = readFileSync(file.abs, 'utf8');
    const sf = ts.createSourceFile(file.rel, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    const lineOf = (node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;

    const visit = (node) => {
      if (ts.isNewExpression(node)) {
        const callee = getCalleeName(node.expression);
        if (callee === 'Function') {
          findings.push({
            ruleId: 'invariants/runtime-no-eval',
            file: file.rel,
            line: lineOf(node),
            level: 'error',
            message: `CDP 运行时 ${file.rel} 禁止使用 new Function`,
          });
        }
      } else if (ts.isCallExpression(node)) {
        const callee = getCalleeName(node.expression);
        if (callee === 'eval' || callee === 'Function') {
          findings.push({
            ruleId: 'invariants/runtime-no-eval',
            file: file.rel,
            line: lineOf(node),
            level: 'error',
            message: `CDP 运行时 ${file.rel} 禁止使用 ${callee}()`,
          });
        } else if (
          (callee === 'setTimeout' || callee === 'setInterval') &&
          node.arguments.length >= 1 &&
          isStringLikeArg(node.arguments[0])
        ) {
          findings.push({
            ruleId: 'invariants/runtime-no-eval',
            file: file.rel,
            line: lineOf(node),
            level: 'error',
            message: `CDP 运行时 ${file.rel} 禁止向 ${callee}() 传入字符串代码首参`,
          });
        } else if (
          callee === 'createElement' &&
          node.arguments.length >= 1 &&
          ts.isStringLiteral(node.arguments[0]) &&
          node.arguments[0].text.toLowerCase() === 'script'
        ) {
          findings.push({
            ruleId: 'invariants/runtime-no-script-injection',
            file: file.rel,
            line: lineOf(node),
            level: 'error',
            message: `CDP 运行时 ${file.rel} 禁止动态创建 script 元素`,
          });
        } else if (
          callee === 'createElementNS' &&
          node.arguments.length >= 2 &&
          ts.isStringLiteral(node.arguments[1]) &&
          node.arguments[1].text.toLowerCase() === 'script'
        ) {
          findings.push({
            ruleId: 'invariants/runtime-no-script-injection',
            file: file.rel,
            line: lineOf(node),
            level: 'error',
            message: `CDP 运行时 ${file.rel} 禁止动态创建 script 元素（createElementNS）`,
          });
        } else if (callee === 'insertAdjacentHTML' || callee === 'createContextualFragment') {
          findings.push({
            ruleId: 'invariants/runtime-no-script-injection',
            file: file.rel,
            line: lineOf(node),
            level: 'error',
            message: `CDP 运行时 ${file.rel} 禁止危险 HTML 注入调用（${callee}）`,
          });
        } else if (
          ts.isPropertyAccessExpression(node.expression) &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'document' &&
          (callee === 'write' || callee === 'writeln')
        ) {
          findings.push({
            ruleId: 'invariants/runtime-no-script-injection',
            file: file.rel,
            line: lineOf(node),
            level: 'error',
            message: `CDP 运行时 ${file.rel} 禁止调用 document.${callee}()`,
          });
        }
      } else if (
        ts.isBinaryExpression(node) &&
        (node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
          node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken) &&
        ts.isPropertyAccessExpression(node.left) &&
        (node.left.name.text === 'innerHTML' || node.left.name.text === 'outerHTML')
      ) {
        const isReset = node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isEmptyStringLiteral(node.right);
        if (!isReset) {
          const exprText = node.getText(sf).trim();
          const patterns = AUDITED_RUNTIME_INNER_HTML_PATTERNS.get(file.rel);
          const isAuditedSite =
            node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            Array.isArray(patterns) &&
            patterns.some((re) => re.test(exprText));
          if (!isAuditedSite) {
            findings.push({
              ruleId: 'invariants/runtime-innerhtml-sink',
              file: file.rel,
              line: lineOf(node),
              level: 'error',
              message: `CDP 运行时 ${file.rel} 出现未在精确审计白名单登记的 ${node.left.name.text} 写入`,
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sf);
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
