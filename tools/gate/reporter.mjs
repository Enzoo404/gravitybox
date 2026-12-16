import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { testTimingsPath } from './paths.mjs';

const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';

function escapeMdCell(value) {
  return String(value ?? '')
    .replaceAll('|', '\\|')
    .replaceAll('\r', '')
    .replaceAll('\n', ' ');
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '0.00s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

/**
 * 构造标准 SARIF 2.1.0 日志，将多工具静态告警转为 GitHub Code Scanning / PR 行内注解格式。
 */
export function buildSarifLog(toolRuns = []) {
  const runs = toolRuns.map((run) => {
    const ruleMap = new Map();
    const results = (run.findings ?? []).map((finding) => {
      const ruleId = String(finding.ruleId || 'gate/issue');
      if (!ruleMap.has(ruleId)) {
        ruleMap.set(ruleId, {
          id: ruleId,
          shortDescription: { text: String(finding.ruleTitle || ruleId) },
        });
      }
      const artifactUri = String(finding.file || '')
        .replaceAll('\\', '/')
        .replace(/^\.\//, '');
      const line = Number.isInteger(finding.line) && finding.line > 0 ? finding.line : 1;
      const column = Number.isInteger(finding.column) && finding.column > 0 ? finding.column : 1;
      const level = finding.level === 'warning' || finding.level === 'note' ? finding.level : 'error';
      return {
        ruleId,
        level,
        message: { text: String(finding.message || ruleId) },
        locations: artifactUri
          ? [
              {
                physicalLocation: {
                  artifactLocation: { uri: artifactUri },
                  region: { startLine: line, startColumn: column },
                },
              },
            ]
          : [],
      };
    });
    return {
      tool: {
        driver: {
          name: String(run.toolName || 'GravityBox Gate'),
          version: String(run.toolVersion || '2.0.0'),
          rules: [...ruleMap.values()],
        },
      },
      results,
    };
  });

  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs,
  };
}

export async function writeSarifReport(outPath, toolRuns) {
  const sarif = buildSarifLog(toolRuns);
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, `${JSON.stringify(sarif, null, 2)}\n`, 'utf8');
  return sarif;
}

export async function readTopSlowestTests(root, limit = 5) {
  const path = testTimingsPath(root);
  if (!existsSync(path)) return [];
  try {
    const data = JSON.parse(await readFile(path, 'utf8'));
    const entries = Object.entries(data?.tests ?? {})
      .map(([file, rec]) => ({
        file,
        emaMs: Number(rec?.emaMs ?? rec?.lastMs ?? 0),
        lastMs: Number(rec?.lastMs ?? 0),
        spike: Boolean(rec?.lastMs && rec?.prevEmaMs && rec.lastMs > rec.prevEmaMs * 1.5 && rec.lastMs > 1500),
      }))
      .filter((item) => item.emaMs > 0)
      .sort((a, b) => b.emaMs - a.emaMs);
    return entries.slice(0, limit);
  } catch {
    return [];
  }
}

export function renderTerminalSummary({ profile, totalMs, results, cacheHits, cacheEligible }) {
  const lines = [];
  const passed = results.filter((r) => r.status === 'passed').length;
  const cached = results.filter((r) => r.status === 'cached').length;
  const skipped = results.filter((r) => r.status === 'skipped').length;
  const failed = results.filter((r) => r.status === 'failed').length;
  const hitRate = cacheEligible > 0 ? `${Math.round((cacheHits / cacheEligible) * 100)}%` : 'N/A';

  lines.push('');
  lines.push(`=== GravityBox Gate [${profile}] 汇总（总耗时 ${formatDuration(totalMs)}）===`);
  lines.push(`结果：通过 ${passed} | 缓存命中 ${cached} | 跳过 ${skipped} | 失败 ${failed} | 缓存命中率 ${hitRate}`);
  for (const r of results) {
    const icon = r.status === 'passed' ? '✅' : r.status === 'cached' ? '⚡' : r.status === 'skipped' ? '⏭️' : '❌';
    const note = r.note ? ` — ${r.note}` : '';
    lines.push(`  ${icon} ${r.id.padEnd(24)} ${formatDuration(r.durationMs).padStart(8)}${note}`);
  }
  return `${lines.join('\n')}\n`;
}

export async function writeGitHubStepSummary({
  root,
  profile,
  version,
  scopeDesc,
  digest,
  totalMs,
  results,
  failedGate = null,
}) {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;

  const cacheHits = results.filter((r) => r.status === 'cached').length;
  const cacheEligible = results.filter((r) => r.cacheable && r.status !== 'skipped').length;
  const hitRate =
    cacheEligible > 0 ? `${Math.round((cacheHits / cacheEligible) * 100)}% (${cacheHits}/${cacheEligible})` : 'N/A';
  const slowestTests = await readTopSlowestTests(root, 5);
  const ok = !failedGate && results.every((r) => r.status !== 'failed');

  const lines = [
    ok
      ? `## ✅ GravityBox Gate [${profile}] 通过 (v${version})`
      : `## ❌ GravityBox Gate [${profile}] 失败: ${failedGate?.id ?? 'unknown'}`,
    '',
    '| 指标 | 详情 |',
    '| --- | --- |',
    `| **档位 / 版本** | \`${profile}\` / \`v${version}\` |`,
    `| **平台与运行时** | ${process.platform} (${process.arch}) / Node ${process.version} |`,
    `| **总耗时** | \`${formatDuration(totalMs)}\` |`,
    `| **缓存命中率** | ${hitRate} |`,
    ...(scopeDesc ? [`| **词典验证范围** | ${escapeMdCell(scopeDesc)} |`] : []),
    ...(digest ? [`| **源码指纹** | \`${digest.slice(0, 16)}...\` |`] : []),
    '',
    '### 门禁耗时瀑布',
    '',
    '| Gate | 状态 | 耗时 | 说明 |',
    '| --- | --- | ---: | --- |',
    ...results.map((r) => {
      const icon =
        r.status === 'passed'
          ? '✅ 通过'
          : r.status === 'cached'
            ? '⚡ 缓存命中'
            : r.status === 'skipped'
              ? '⏭️ 跳过'
              : '❌ 失败';
      return `| \`${escapeMdCell(r.id)}\` | ${icon} | ${formatDuration(r.durationMs)} | ${escapeMdCell(r.note || r.label || '')} |`;
    }),
    '',
  ];

  if (slowestTests.length > 0) {
    lines.push(
      '### Top 5 最慢单测（历史滑动均值）',
      '',
      '| 测试文件 | 均值耗时 | 最近耗时 | 突增预警 |',
      '| --- | ---: | ---: | --- |',
    );
    for (const item of slowestTests) {
      lines.push(
        `| \`${escapeMdCell(item.file)}\` | ${formatDuration(item.emaMs)} | ${formatDuration(item.lastMs)} | ${item.spike ? '⚠️ >50%' : '—'} |`,
      );
    }
    lines.push('');
  }

  if (failedGate?.detail) {
    const rawLog = String(failedGate.detail).trim();
    lines.push(
      `### 失败详情: \`${failedGate.id}\``,
      '<details open>',
      `<summary>展开 / 折叠 ${escapeMdCell(failedGate.id)} 日志</summary>`,
      '',
      '```text',
      rawLog.length > 50_000 ? `...(截取后 50KB)...\n${rawLog.slice(-50_000)}` : rawLog,
      '```',
      '</details>',
      '',
    );
  }

  try {
    await mkdir(dirname(summaryPath), { recursive: true });
    await appendFile(summaryPath, `${lines.join('\n')}\n`, 'utf8');
  } catch (err) {
    process.stderr.write(`[gate] 写入 GITHUB_STEP_SUMMARY 失败: ${err.message}\n`);
  }
}

export async function writeGateTimingsReport(reportDir, { profile, totalMs, results }) {
  await mkdir(reportDir, { recursive: true });
  const payload = {
    schemaVersion: 2,
    profile,
    totalMs,
    at: new Date().toISOString(),
    steps: results.map((r) => ({
      id: r.id,
      name: r.label || r.id,
      status: r.status,
      durationMs: r.durationMs,
      cached: r.status === 'cached',
    })),
  };
  await writeFile(join(reportDir, 'gate-timings.json'), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}
