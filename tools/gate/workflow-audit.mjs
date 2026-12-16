import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from '../lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SHA_USES_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/;
const LOCAL_WORKFLOW_RE = /^\.\/\.github\/workflows\/[A-Za-z0-9_.-]+\.yml$/;
const UNTRUSTED_EXPR_RE =
  /\$\{\{\s*github\.event\.(?:issue\.(?:title|body)|pull_request\.(?:title|body|head\.ref|head\.label)|comment\.body|review\.body|head_commit\.message|commits\[[^\]]+\]\.message)\s*\}\}/g;

function hasBinary(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * 确定性内置 GitHub Actions 安全审计（零外部依赖，随时可跑并输出 SARIF findings）：
 * 1) 第三方 Action 强制 40 位 commit SHA 锁定；
 * 2) 顶层必须声明最小 `permissions:`，禁止 `write-all`；
 * 3) 拦截 `run:` 块内直接插值不可信 GitHub 事件表达式（防命令注入）；
 * 4) 若本机/CI 已安装 `actionlint` / `zizmor`，自动联动执行深度审计。
 */
export function auditWorkflows(rootDir = DEFAULT_ROOT, { runExternal = true } = {}) {
  const workflowsDir = join(rootDir, '.github', 'workflows');
  if (!existsSync(workflowsDir)) {
    return { ok: true, findings: [], externalRan: [], fileCount: 0 };
  }

  const files = readdirSync(workflowsDir)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .sort();
  const findings = [];

  for (const name of files) {
    const rel = `.github/workflows/${name}`;
    const text = readFileSync(join(workflowsDir, name), 'utf8');
    const lines = text.split(/\r?\n/);

    if (!/^permissions\s*:/m.test(text)) {
      findings.push({
        ruleId: 'workflow/missing-top-level-permissions',
        file: rel,
        line: 1,
        level: 'error',
        message: `${name} 缺少顶层最小 permissions: 声明`,
      });
    }
    if (/^\s*permissions\s*:\s*write-all\b/m.test(text)) {
      findings.push({
        ruleId: 'workflow/overbroad-permissions',
        file: rel,
        line: 1,
        level: 'error',
        message: `${name} 禁止使用 permissions: write-all`,
      });
    }

    let inRunBlock = false;
    let runIndent = 0;

    for (let idx = 0; idx < lines.length; idx++) {
      const raw = lines[idx];
      const trimmed = raw.trim();
      const lineNo = idx + 1;
      if (!trimmed || trimmed.startsWith('#')) continue;

      const indent = raw.length - raw.trimStart().length;
      if (inRunBlock && indent <= runIndent && !trimmed.startsWith('-')) {
        inRunBlock = false;
      }

      const usesMatch = /^(?:-\s*)?uses:\s*([^\s#]+)/.exec(trimmed);
      if (usesMatch) {
        const ref = usesMatch[1];
        if (LOCAL_WORKFLOW_RE.test(ref)) {
          const localName = ref.split('/').pop();
          if (!files.includes(localName)) {
            findings.push({
              ruleId: 'workflow/missing-local-workflow',
              file: rel,
              line: lineNo,
              level: 'error',
              message: `引用的本地可复用工作流不存在：${ref}`,
            });
          }
        } else if (!SHA_USES_RE.test(ref)) {
          findings.push({
            ruleId: 'workflow/unpinned-action',
            file: rel,
            line: lineNo,
            level: 'error',
            message: `第三方 Action 未使用 40 位 commit SHA 锁定：${ref}`,
          });
        }
      }

      if (/^(?:-\s*)?run:\s*/.test(trimmed)) {
        inRunBlock = /run:\s*[|>][-+]?\s*$/.test(trimmed);
        runIndent = indent;
        UNTRUSTED_EXPR_RE.lastIndex = 0;
        for (const m of trimmed.matchAll(UNTRUSTED_EXPR_RE)) {
          findings.push({
            ruleId: 'workflow/template-injection',
            file: rel,
            line: lineNo,
            level: 'error',
            message: `run 命令中禁止直接插值不可信事件表达式（请改经 env: 传参）：${m[0]}`,
          });
        }
      } else if (inRunBlock) {
        UNTRUSTED_EXPR_RE.lastIndex = 0;
        for (const m of raw.matchAll(UNTRUSTED_EXPR_RE)) {
          findings.push({
            ruleId: 'workflow/template-injection',
            file: rel,
            line: lineNo,
            level: 'error',
            message: `run 脚本块中禁止直接插值不可信事件表达式（请改经 env: 传参）：${m[0]}`,
          });
        }
      }
    }
  }

  const externalRan = [];
  if (runExternal && hasBinary('actionlint')) {
    externalRan.push('actionlint');
    try {
      execFileSync('actionlint', [], { cwd: rootDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      const out = `${err?.stdout ?? ''}${err?.stderr ?? ''}`.trim();
      for (const line of out.split(/\r?\n/).filter(Boolean)) {
        const m = /^([^:]+):(\d+):(\d+):\s*(.+)$/.exec(line);
        findings.push({
          ruleId: 'actionlint/error',
          file: m ? m[1] : '.github/workflows',
          line: m ? Number(m[2]) : 1,
          column: m ? Number(m[3]) : 1,
          level: 'error',
          message: m ? m[4] : line,
        });
      }
    }
  }

  if (runExternal && hasBinary('zizmor')) {
    externalRan.push('zizmor');
    try {
      execFileSync('zizmor', ['--min-severity', 'high', '--persona', 'regular', '.github/workflows'], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      const out = `${err?.stdout ?? ''}${err?.stderr ?? ''}`.trim();
      findings.push({
        ruleId: 'zizmor/high-severity',
        file: '.github/workflows',
        line: 1,
        level: 'error',
        message: out.slice(0, 1200) || 'zizmor 检出高危工作流安全风险',
      });
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    externalRan,
    fileCount: files.length,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const rootIdx = argv.indexOf('--root');
  const rootDir = rootIdx >= 0 && argv[rootIdx + 1] ? resolve(argv[rootIdx + 1]) : resolve(DEFAULT_ROOT);
  const res = auditWorkflows(rootDir, { runExternal: !argv.includes('--builtin-only') });
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (!res.ok) {
    process.stderr.write(`❌ [workflow-sec] 工作流安全审计未通过（${res.findings.length} 项）：\n`);
    for (const f of res.findings) {
      process.stderr.write(`  • [${f.ruleId}] ${f.file}:${f.line} — ${f.message}\n`);
    }
    process.exitCode = 1;
    return;
  }
  const ext = res.externalRan.length > 0 ? `, external=[${res.externalRan.join(',')}]` : ', builtin';
  process.stdout.write(`✅ [workflow-sec] ${res.fileCount} 个工作流安全审计通过（0 违规${ext}）\n`);
}

if (isDirectEntry(import.meta.url)) {
  main();
}
