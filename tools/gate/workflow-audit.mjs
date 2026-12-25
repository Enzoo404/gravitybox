import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from '../lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SHA_USES_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/;
const LOCAL_WORKFLOW_RE = /^\.\/\.github\/workflows\/[A-Za-z0-9_.-]+\.yml$/;
const BLOCK_SCALAR_HEADER_RE = /^[|>](?:[1-9][-+]?|[-+]?[1-9]?)\s*(?:#.*)?$/;
const ANY_GH_EXPR_RE = /\$\{\{[^}]*?\}\}/g;
const DEFAULT_GH_TOKEN_RE = /^\$\{\{\s*(?:github\.token|secrets\.GITHUB_TOKEN)\s*\}\}$/;
const UNTRUSTED_EXPR_RE =
  /\$\{\{[^}]*?\b(?:github\.head_ref|github\.ref_name|github\.ref|inputs\.[A-Za-z0-9_.-]+|github\.event\.(?:inputs\.[A-Za-z0-9_.-]+|repository\.default_branch|sender\.login|issue\.(?:title|body)|pull_request\.(?:title|body|head\.ref|head\.label|head\.repo\.full_name)|comment\.body|review\.body|discussion\.(?:title|body)|release\.(?:body|name|tag_name)|workflow_run\.head_branch|head_commit\.(?:message|author\.[A-Za-z0-9_]+)|commits\[[^\]]+\]\.message))\b[^}]*?\}\}/g;

function probeBinaryVersion(cmd, versionArgs = ['--version'], { spawnImpl = spawnSync } = {}) {
  const res = spawnImpl(cmd, versionArgs, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    windowsHide: true,
  });
  if (res.error) {
    if (res.error.code === 'ENOENT') return { available: false, version: null, error: 'ENOENT' };
    return { available: false, version: null, error: res.error.message };
  }
  if (res.status !== 0) {
    return {
      available: false,
      version: null,
      error: `${cmd} ${versionArgs.join(' ')} exited with ${res.status}`,
    };
  }
  const line = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/)[0] || '';
  return { available: true, version: line || 'unknown', error: null };
}

/**
 * 确定性内置 GitHub Actions 安全审计（零外部依赖，随时可跑并输出 SARIF findings）：
 * 1) 第三方 Action 强制 40 位 commit SHA 锁定；
 * 2) 顶层必须声明最小 `permissions:`，禁止 `write-all`；
 * 3) 拦截 `run:` 块内直接插值不可信或分支类 GitHub 表达式（防命令注入）；
 * 4) 只读 `actions/checkout` 步骤必须显式设置 `persist-credentials: false`（除非传入显式 `token:`）；
 * 5) 若本机/CI 已安装 `actionlint` / `zizmor`，自动联动执行并记录版本、范围与退出码。
 */
export function auditWorkflows(
  rootDir = DEFAULT_ROOT,
  { runExternal = true, requireExternal = false, spawnImpl = spawnSync } = {},
) {
  const workflowsDir = join(rootDir, '.github', 'workflows');
  if (!existsSync(workflowsDir)) {
    return { ok: true, findings: [], externalRan: [], externalDetails: [], fileCount: 0 };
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
    if (/^\s*pull_request_target\s*:|^\s*on\s*:\s*(?:\[[^\]]*\b)?pull_request_target\b/m.test(text)) {
      findings.push({
        ruleId: 'workflow/no-pull-request-target',
        file: rel,
        line: 1,
        level: 'error',
        message: `${name} 禁止使用高危触发器 pull_request_target`,
      });
    }

    let inRunBlock = false;
    let runIndent = 0;
    let inScriptBlock = false;
    let scriptIndent = 0;
    let currentStep = null;

    const stripYamlComment = (value) => value.replace(/\s+#.*$/, '').trim();
    const unquoteYamlScalar = (value) => {
      if (
        (value.startsWith("'") && value.endsWith("'") && value.length >= 2) ||
        (value.startsWith('"') && value.endsWith('"') && value.length >= 2)
      ) {
        return value.slice(1, -1).trim();
      }
      return value;
    };
    const recordWithInput = (step, key, rawVal, lineNo, propIndent) => {
      const cleaned = unquoteYamlScalar(stripYamlComment(rawVal));
      if (key === 'persist-credentials' && cleaned.toLowerCase() === 'false') {
        step.hasPersistCredentialsFalse = true;
      } else if (key === 'token' && cleaned.length > 0) {
        if (!DEFAULT_GH_TOKEN_RE.test(cleaned)) {
          step.hasExplicitToken = true;
        }
      } else if (key === 'script' && step.isGithubScript) {
        const trimmedVal = rawVal.trim();
        if (BLOCK_SCALAR_HEADER_RE.test(trimmedVal)) {
          inScriptBlock = true;
          scriptIndent = propIndent;
        } else {
          ANY_GH_EXPR_RE.lastIndex = 0;
          for (const m of rawVal.matchAll(ANY_GH_EXPR_RE)) {
            findings.push({
              ruleId: 'workflow/template-injection',
              file: rel,
              line: lineNo,
              level: 'error',
              message: `actions/github-script 的 script 中禁止直接插值表达式（请改经 env: 传参）：${m[0]}`,
            });
          }
        }
      }
    };
    const parseInlineWithMapping = (step, body, lineNo, propIndent) => {
      const inner = body.slice(1, -1);
      for (const part of inner.split(',')) {
        const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(part.trim());
        if (kv) recordWithInput(step, kv[1], kv[2], lineNo, propIndent);
      }
    };
    const finalizeStep = () => {
      if (!currentStep) return;
      if (
        currentStep.checkoutLine !== null &&
        !currentStep.hasPersistCredentialsFalse &&
        !currentStep.hasExplicitToken
      ) {
        findings.push({
          ruleId: 'workflow/checkout-persist-credentials',
          file: rel,
          line: currentStep.checkoutLine,
          level: 'error',
          message: 'actions/checkout 必须显式设置 persist-credentials: false（或在写场景显式传入非默认 token:）',
        });
      }
      currentStep = null;
    };
    const inspectStepProperty = (step, propText, propIndent, lineNo) => {
      step.inWith = false;
      step.withKeyIndent = null;

      const stepUses = /^uses:\s*([^\s#]+)/.exec(propText);
      if (stepUses) {
        const ref = unquoteYamlScalar(stepUses[1]);
        if (ref.startsWith('actions/checkout@')) {
          step.checkoutLine = lineNo;
        } else if (ref.startsWith('actions/github-script@')) {
          step.isGithubScript = true;
        }
        return;
      }

      const withMatch = /^with\s*:\s*(.*)$/.exec(propText);
      if (withMatch) {
        const rest = stripYamlComment(withMatch[1]);
        if (rest.startsWith('{') && rest.endsWith('}')) {
          parseInlineWithMapping(step, rest, lineNo, propIndent);
        } else if (rest === '') {
          step.inWith = true;
          step.withIndent = propIndent;
          step.withKeyIndent = null;
        }
      }
    };

    for (let idx = 0; idx < lines.length; idx++) {
      const raw = lines[idx];
      const trimmed = raw.trim();
      const lineNo = idx + 1;
      if (!trimmed || trimmed.startsWith('#')) continue;

      const indent = raw.length - raw.trimStart().length;
      if (inRunBlock && indent <= runIndent) {
        inRunBlock = false;
      }
      if (inScriptBlock && indent <= scriptIndent) {
        inScriptBlock = false;
      }

      if (inScriptBlock) {
        ANY_GH_EXPR_RE.lastIndex = 0;
        for (const m of raw.matchAll(ANY_GH_EXPR_RE)) {
          findings.push({
            ruleId: 'workflow/template-injection',
            file: rel,
            line: lineNo,
            level: 'error',
            message: `actions/github-script 的 script 脚本块中禁止直接插值表达式（请改经 env: 传参）：${m[0]}`,
          });
        }
        continue;
      }

      if (!inRunBlock) {
        if (currentStep && indent <= currentStep.dashIndent) {
          finalizeStep();
        }

        const dashMatch = /^(-\s+)(.*)$/.exec(trimmed);
        if (dashMatch && !currentStep) {
          const propIndent = indent + dashMatch[1].length;
          currentStep = {
            dashIndent: indent,
            propIndent,
            checkoutLine: null,
            isGithubScript: false,
            inWith: false,
            withIndent: 0,
            withKeyIndent: null,
            hasPersistCredentialsFalse: false,
            hasExplicitToken: false,
          };
          if (dashMatch[2]) {
            inspectStepProperty(currentStep, dashMatch[2], propIndent, lineNo);
          }
        } else if (currentStep) {
          if (indent === currentStep.propIndent) {
            inspectStepProperty(currentStep, trimmed, indent, lineNo);
          } else if (currentStep.inWith && indent > currentStep.withIndent) {
            if (currentStep.withKeyIndent === null) {
              currentStep.withKeyIndent = indent;
            }
            if (indent === currentStep.withKeyIndent) {
              const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
              if (kv) {
                recordWithInput(currentStep, kv[1], kv[2], lineNo, indent);
              }
            }
          }
        }
      }

      const usesMatch = /^(?:-\s*)?uses:\s*([^\s#]+)/.exec(trimmed);
      if (usesMatch) {
        const ref = unquoteYamlScalar(usesMatch[1]);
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

      const runMatch = /^(?:-\s*)?run:\s*(.*)$/.exec(trimmed);
      if (runMatch) {
        inRunBlock = BLOCK_SCALAR_HEADER_RE.test(runMatch[1]);
        runIndent = indent;
        UNTRUSTED_EXPR_RE.lastIndex = 0;
        for (const m of trimmed.matchAll(UNTRUSTED_EXPR_RE)) {
          findings.push({
            ruleId: 'workflow/template-injection',
            file: rel,
            line: lineNo,
            level: 'error',
            message: `run 命令中禁止直接插值不可信/分支表达式（请改经 env: 传参）：${m[0]}`,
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
            message: `run 脚本块中禁止直接插值不可信/分支表达式（请改经 env: 传参）：${m[0]}`,
          });
        }
      }
    }
    finalizeStep();
  }

  const externalRan = [];
  const externalDetails = [];

  if (runExternal) {
    const actionlintProbe = probeBinaryVersion('actionlint', ['-version'], { spawnImpl });
    if (actionlintProbe.available) {
      externalRan.push('actionlint');
      const run = spawnImpl('actionlint', [], {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        windowsHide: true,
      });
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim();
      if (run.error || run.signal) {
        externalDetails.push({
          tool: 'actionlint',
          version: actionlintProbe.version,
          scope: '.github/workflows',
          exitCode: run.status,
          status: 'tool_error',
        });
        findings.push({
          ruleId: 'actionlint/tool-error',
          file: '.github/workflows',
          line: 1,
          level: 'error',
          message: `actionlint 执行异常：${run.error?.message || `signal ${run.signal}`}`,
        });
      } else if (run.status !== 0) {
        externalDetails.push({
          tool: 'actionlint',
          version: actionlintProbe.version,
          scope: '.github/workflows',
          exitCode: run.status,
          status: 'findings',
        });
        const outLines = out.split(/\r?\n/).filter(Boolean);
        if (outLines.length === 0) {
          findings.push({
            ruleId: 'actionlint/tool-error',
            file: '.github/workflows',
            line: 1,
            level: 'error',
            message: `actionlint 非零退出（exit ${run.status}）且无诊断输出`,
          });
        } else {
          for (const line of outLines) {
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
      } else {
        externalDetails.push({
          tool: 'actionlint',
          version: actionlintProbe.version,
          scope: '.github/workflows',
          exitCode: 0,
          status: 'passed',
        });
      }
    } else {
      externalDetails.push({
        tool: 'actionlint',
        version: null,
        scope: '.github/workflows',
        exitCode: null,
        status: 'missing',
      });
      if (requireExternal) {
        findings.push({
          ruleId: 'workflow/actionlint-missing',
          file: '.github/workflows',
          line: 1,
          level: 'error',
          message: `已启用 --require-external，但环境中未安装或无法运行 actionlint（${actionlintProbe.error}）`,
        });
      }
    }

    const zizmorProbe = probeBinaryVersion('zizmor', ['--version'], { spawnImpl });
    if (zizmorProbe.available) {
      externalRan.push('zizmor');
      const zizmorArgs = ['--offline', '--min-severity', 'high', '--persona', 'regular', '.github/workflows'];
      const run = spawnImpl('zizmor', zizmorArgs, {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 60_000,
        windowsHide: true,
      });
      const out = `${run.stdout ?? ''}${run.stderr ?? ''}`.trim();
      if (run.error || run.signal) {
        externalDetails.push({
          tool: 'zizmor',
          version: zizmorProbe.version,
          scope: zizmorArgs.join(' '),
          exitCode: run.status,
          status: 'tool_error',
        });
        findings.push({
          ruleId: 'zizmor/tool-error',
          file: '.github/workflows',
          line: 1,
          level: 'error',
          message: `zizmor 执行异常：${run.error?.message || `signal ${run.signal}`}`,
        });
      } else if (run.status !== 0) {
        // zizmor exits 10..14 when findings are present; exit 1/2 with usage/parse error is a tool error.
        const isFindingExit = typeof run.status === 'number' && run.status >= 10 && run.status <= 19;
        externalDetails.push({
          tool: 'zizmor',
          version: zizmorProbe.version,
          scope: zizmorArgs.join(' '),
          exitCode: run.status,
          status: isFindingExit ? 'findings' : 'tool_error',
        });
        findings.push({
          ruleId: isFindingExit ? 'zizmor/high-severity' : 'zizmor/tool-error',
          file: '.github/workflows',
          line: 1,
          level: 'error',
          message: out.slice(0, 1200) || `zizmor 退出异常（exit ${run.status}）`,
        });
      } else {
        externalDetails.push({
          tool: 'zizmor',
          version: zizmorProbe.version,
          scope: zizmorArgs.join(' '),
          exitCode: 0,
          status: 'passed',
        });
      }
    } else {
      externalDetails.push({
        tool: 'zizmor',
        version: null,
        scope: '.github/workflows',
        exitCode: null,
        status: 'missing',
      });
      if (requireExternal) {
        findings.push({
          ruleId: 'workflow/zizmor-missing',
          file: '.github/workflows',
          line: 1,
          level: 'error',
          message: `已启用 --require-external，但环境中未安装或无法运行 zizmor（${zizmorProbe.error}）`,
        });
      }
    }
  }

  return {
    ok: findings.length === 0,
    findings,
    externalRan,
    externalDetails,
    fileCount: files.length,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const rootIdx = argv.indexOf('--root');
  const rootDir = rootIdx >= 0 && argv[rootIdx + 1] ? resolve(argv[rootIdx + 1]) : resolve(DEFAULT_ROOT);
  const res = auditWorkflows(rootDir, {
    runExternal: !argv.includes('--builtin-only'),
    requireExternal: argv.includes('--require-external'),
  });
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
  const ext =
    res.externalDetails.length > 0
      ? `, external=[${res.externalDetails.map((d) => `${d.tool}:${d.status}${d.version ? `(${d.version})` : ''}`).join(', ')}]`
      : ', builtin-only';
  process.stdout.write(`✅ [workflow-sec] ${res.fileCount} 个工作流安全审计通过（0 违规${ext}）\n`);
}

if (isDirectEntry(import.meta.url)) {
  main();
}
