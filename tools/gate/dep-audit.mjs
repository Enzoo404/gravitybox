import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from '../lib/common.mjs';
import { npmCommand } from './runners.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAX_ALLOWLIST_WINDOW_DAYS = 35;
const SUPPORTED_NPM_AUDIT_REPORT_VERSIONS = new Set([2]);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 校验 `.github/security-allowlist.json` 豁免清单合法性与过期日期（离线强校验）。
 */
export function validateSecurityAllowlist(rootDir, nowMs = Date.now()) {
  const rel = '.github/security-allowlist.json';
  const abs = join(rootDir, rel);
  if (!existsSync(abs)) {
    return { ok: true, activeIds: new Set(), activeEntries: [], findings: [] };
  }

  let data;
  try {
    data = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (e) {
    return {
      ok: false,
      activeIds: new Set(),
      activeEntries: [],
      findings: [
        {
          ruleId: 'dep-audit/invalid-allowlist',
          file: rel,
          line: 1,
          level: 'error',
          message: `security-allowlist.json JSON 解析失败：${e.message}`,
        },
      ],
    };
  }

  const findings = [];
  const activeIds = new Set();
  const activeEntries = [];
  const entries = Array.isArray(data?.allowlist) ? data.allowlist : [];
  for (const entry of entries) {
    const id = String(entry?.id ?? '').trim();
    const pkg = String(entry?.package ?? '').trim();
    const reason = String(entry?.reason ?? '').trim();
    const expiresAt = String(entry?.expiresAt ?? '').trim();
    if (!id || !pkg || !reason || !expiresAt) {
      findings.push({
        ruleId: 'dep-audit/invalid-allowlist-entry',
        file: rel,
        line: 1,
        level: 'error',
        message: `临时豁免条目缺少必填字段（id/package/reason/expiresAt）：${JSON.stringify(entry)}`,
      });
      continue;
    }
    const expMs = Date.parse(expiresAt);
    if (!Number.isFinite(expMs)) {
      findings.push({
        ruleId: 'dep-audit/invalid-allowlist-expiry',
        file: rel,
        line: 1,
        level: 'error',
        message: `豁免条目 ${id} 的 expiresAt 格式无效：${expiresAt}`,
      });
      continue;
    }
    if (expMs < nowMs) {
      findings.push({
        ruleId: 'dep-audit/expired-allowlist',
        file: rel,
        line: 1,
        level: 'error',
        message: `安全豁免条目已过期（${id} / ${pkg}，过期日 ${expiresAt}），请修复漏洞或重新评估`,
      });
      continue;
    }
    if (expMs - nowMs > MAX_ALLOWLIST_WINDOW_DAYS * 86_400_000) {
      findings.push({
        ruleId: 'dep-audit/excessive-allowlist-window',
        file: rel,
        line: 1,
        level: 'error',
        message: `安全豁免条目 ${id} 有效期超过 ${MAX_ALLOWLIST_WINDOW_DAYS} 天上限`,
      });
      continue;
    }
    activeIds.add(id);
    activeEntries.push({ id, package: pkg, reason, expiresAt });
  }

  return { ok: findings.length === 0, activeIds, activeEntries, findings };
}

function probeBinaryVersion(cmd, args = ['--version'], { spawnImpl = spawnSync } = {}) {
  const res = spawnImpl(cmd, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
    windowsHide: true,
  });
  if (res.error) {
    return { available: false, version: null, error: res.error.code || res.error.message };
  }
  if (res.status !== 0) {
    return { available: false, version: null, error: `exit ${res.status}` };
  }
  const line = `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/)[0] || '';
  return { available: true, version: line || 'unknown', error: null };
}

function extractAdvisoryIdentifiers(viaEntry) {
  const ids = new Set();
  if (typeof viaEntry === 'string') {
    const trimmed = viaEntry.trim();
    if (trimmed) ids.add(trimmed);
    return ids;
  }
  if (!isPlainObject(viaEntry)) return ids;
  if (viaEntry.source !== undefined && viaEntry.source !== null && String(viaEntry.source).trim()) {
    ids.add(String(viaEntry.source).trim());
  }
  if (typeof viaEntry.url === 'string' && viaEntry.url.trim()) {
    const url = viaEntry.url.trim();
    ids.add(url);
    const ghsaMatch = /\b(GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})\b/i.exec(url);
    if (ghsaMatch) ids.add(ghsaMatch[1]);
    const cveMatch = /\b(CVE-\d{4}-\d{4,})\b/i.exec(url);
    if (cveMatch) ids.add(cveMatch[1]);
  }
  if (typeof viaEntry.cwe === 'string' && viaEntry.cwe.trim()) {
    ids.add(viaEntry.cwe.trim());
  }
  if (typeof viaEntry.title === 'string' && viaEntry.title.trim() && ids.size === 0) {
    ids.add(viaEntry.title.trim());
  }
  return ids;
}

function isAdvisoryExempt(pkgName, identifiers, activeEntries) {
  if (!Array.isArray(activeEntries) || activeEntries.length === 0 || identifiers.size === 0) {
    return false;
  }
  const normalizedIds = new Set([...identifiers].map((x) => x.toLowerCase()));
  return activeEntries.some((entry) => entry.package === pkgName && normalizedIds.has(entry.id.toLowerCase()));
}

/**
 * 校验单目录 npm audit JSON 报告并严格区分：
 * - `completed_clean`：检查完整完成且符合策略（0 未豁免 high/critical）
 * - `findings_detected`：检查完整完成但发现未豁免 high/critical 漏洞（即使退出码非零也保留明细）
 * - `incomplete`：命令错误、超时、信号中断、JSON 截断、error 字段、不支持的 auditReportVersion 或结构残缺
 */
export function runNpmAuditForDir(
  dirAbs,
  relManifest,
  activeAllowlistEntries,
  { requireComplete = false, timeoutMs = 30_000, spawnImpl = spawnSync } = {},
) {
  const findings = [];
  const cmd = npmCommand(['audit', '--json', '--audit-level=high']);
  const proc = spawnImpl(cmd.binary, cmd.args, {
    cwd: dirAbs,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs,
    windowsHide: true,
  });

  const makeIncomplete = (reason) => {
    if (requireComplete) {
      findings.push({
        ruleId: 'dep-audit/npm-audit-incomplete',
        file: relManifest,
        line: 1,
        level: 'error',
        message: `npm audit 检查未完成（${reason}）`,
      });
    }
    return {
      manifest: relManifest,
      status: 'incomplete',
      exitCode: proc?.status ?? null,
      signal: proc?.signal ?? null,
      reason,
      findings,
      skippedOffline: !requireComplete,
    };
  };

  if (proc?.error) {
    const code = proc.error.code ? `${proc.error.code}: ` : '';
    return makeIncomplete(`${code}${proc.error.message || String(proc.error)}`.slice(0, 300));
  }
  if (proc?.signal) {
    return makeIncomplete(`terminated by signal ${proc.signal}`);
  }

  const stdout = String(proc?.stdout ?? '').trim();
  const stderr = String(proc?.stderr ?? '').trim();
  if (!stdout) {
    return makeIncomplete(`empty stdout (exit ${proc?.status ?? 'null'}${stderr ? `: ${stderr.slice(0, 200)}` : ''})`);
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    return makeIncomplete(`invalid or truncated JSON: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!isPlainObject(parsed)) {
    return makeIncomplete('report root is not a JSON object');
  }
  if (parsed.error !== undefined && parsed.error !== null) {
    const errDetail = isPlainObject(parsed.error)
      ? `${parsed.error.code ?? 'ERR'}: ${parsed.error.summary ?? parsed.error.detail ?? 'npm error'}`
      : String(parsed.error);
    return makeIncomplete(`npm reported error: ${errDetail.slice(0, 250)}`);
  }
  if (
    typeof parsed.auditReportVersion !== 'number' ||
    !SUPPORTED_NPM_AUDIT_REPORT_VERSIONS.has(parsed.auditReportVersion)
  ) {
    return makeIncomplete(`missing or unsupported auditReportVersion (${String(parsed.auditReportVersion)})`);
  }
  if (!isPlainObject(parsed.vulnerabilities)) {
    return makeIncomplete('missing or invalid vulnerabilities object');
  }
  const metaVulns = parsed.metadata?.vulnerabilities;
  if (!isPlainObject(metaVulns)) {
    return makeIncomplete('missing or invalid metadata.vulnerabilities summary');
  }
  const numericCountsValid = ['high', 'critical'].every(
    (k) => typeof metaVulns[k] === 'number' && Number.isFinite(metaVulns[k]) && metaVulns[k] >= 0,
  );
  if (!numericCountsValid) {
    return makeIncomplete('metadata.vulnerabilities missing finite high/critical counts');
  }

  // 解析完整合法报告中的逐条高危/严重公告（豁免按包名+公告ID逐条匹配）
  const vulnEntries = Object.entries(parsed.vulnerabilities);
  let exemptedHighCritAdvisories = 0;
  let exemptedHighCritPackages = 0;
  for (const [pkgName, info] of vulnEntries) {
    if (!isPlainObject(info)) {
      return makeIncomplete(`malformed vulnerability entry for package "${pkgName}"`);
    }
    const pkgSev = String(info.severity ?? '').toLowerCase();
    const via = Array.isArray(info.via) ? info.via : [];
    const directAdvisories = via.filter((v) => isPlainObject(v));
    let pkgHadExemptedHighCrit = false;
    let pkgHadUnexemptedHighCrit = false;

    if (directAdvisories.length > 0) {
      for (const adv of directAdvisories) {
        const advSev = String(adv.severity ?? pkgSev).toLowerCase();
        if (advSev !== 'high' && advSev !== 'critical') continue;
        const identifiers = extractAdvisoryIdentifiers(adv);
        if (isAdvisoryExempt(pkgName, identifiers, activeAllowlistEntries)) {
          exemptedHighCritAdvisories += 1;
          pkgHadExemptedHighCrit = true;
          continue;
        }
        pkgHadUnexemptedHighCrit = true;
        const label = [...identifiers].slice(0, 2).join(', ') || String(adv.title ?? 'see npm audit');
        findings.push({
          ruleId: `dep-audit/npm-${advSev}`,
          file: relManifest,
          line: 1,
          level: 'error',
          message: `npm ${advSev.toUpperCase()} 漏洞：${pkgName}（${label}）`,
        });
      }
    } else if (pkgSev === 'high' || pkgSev === 'critical') {
      // Transitive-only vulnerability entry (via contains only dependency names):
      // report unless every referenced advisory chain is explicitly exempted for this package.
      const refs = new Set(via.filter((v) => typeof v === 'string' && v.trim()).map((v) => v.trim()));
      const exempt =
        refs.size > 0 && [...refs].every((ref) => isAdvisoryExempt(pkgName, new Set([ref]), activeAllowlistEntries));
      if (exempt) {
        exemptedHighCritAdvisories += 1;
        pkgHadExemptedHighCrit = true;
      } else {
        pkgHadUnexemptedHighCrit = true;
        findings.push({
          ruleId: `dep-audit/npm-${pkgSev}`,
          file: relManifest,
          line: 1,
          level: 'error',
          message: `npm ${pkgSev.toUpperCase()} 漏洞：${pkgName}（${[...refs].slice(0, 2).join(', ') || 'see npm audit'}）`,
        });
      }
    }
    if (pkgHadExemptedHighCrit && !pkgHadUnexemptedHighCrit) {
      exemptedHighCritPackages += 1;
    }
  }

  // 若进程返回非零退出码或 metadata 标明存在 high/critical 但未产出任何 finding，
  // 仅当 vulnerabilities 非空且实际匹配到的显式豁免高危计数精确覆盖 reportedHighCrit 时才允许 completed_clean；
  // 空 vulnerabilities + 非零退出或计数不匹配一律视为报告不完整/被截断，绝不放行。
  const reportedHighCrit = Number(metaVulns.high) + Number(metaVulns.critical);
  if (findings.length === 0 && (proc.status !== 0 || reportedHighCrit > 0)) {
    const exactExemptionCoverage =
      vulnEntries.length > 0 &&
      reportedHighCrit > 0 &&
      exemptedHighCritAdvisories > 0 &&
      (exemptedHighCritAdvisories === reportedHighCrit || exemptedHighCritPackages === reportedHighCrit);
    if (!exactExemptionCoverage) {
      return makeIncomplete(
        `npm exited with ${proc.status ?? 0} without matching high/critical findings in report (reported=${reportedHighCrit}, entries=${vulnEntries.length}, exempted=${exemptedHighCritAdvisories}/${exemptedHighCritPackages})`,
      );
    }
  }

  return {
    manifest: relManifest,
    status: findings.length > 0 ? 'findings_detected' : 'completed_clean',
    exitCode: proc.status ?? 0,
    signal: null,
    summary: {
      high: Number(metaVulns.high),
      critical: Number(metaVulns.critical),
      total: Number(metaVulns.total ?? 0),
    },
    findings,
    skippedOffline: false,
  };
}

function runCargoDenyForCrate(crateDir, crateRel, denyConfig, version, { spawnImpl = spawnSync } = {}) {
  const args = ['--config', denyConfig, 'check', 'advisories', 'licenses', 'bans', 'sources'];
  const proc = spawnImpl('cargo-deny', args, {
    cwd: crateDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
    windowsHide: true,
  });

  if (proc.error || proc.signal) {
    return {
      crate: crateRel,
      version,
      scope: 'advisories,licenses,bans,sources',
      exitCode: proc.status ?? null,
      status: 'tool_error',
      finding: {
        ruleId: 'dep-audit/cargo-deny-tool-error',
        file: `${crateRel}/Cargo.lock`,
        line: 1,
        level: 'error',
        message: `cargo-deny 执行异常（${crateRel}）：${proc.error?.message || `signal ${proc.signal}`}`,
      },
    };
  }
  if (proc.status === 0) {
    return {
      crate: crateRel,
      version,
      scope: 'advisories,licenses,bans,sources',
      exitCode: 0,
      status: 'passed',
      finding: null,
    };
  }

  const out = `${proc.stdout ?? ''}${proc.stderr ?? ''}`.trim();
  const summarizeDenyOutput = (raw) => {
    const lines = raw.split(/\r?\n/);
    const highlights = lines.filter((line) =>
      /^\s*(?:error\[|RUSTSEC-\d{4}-\d+|advisories |licenses |bans |sources )/.test(line),
    );
    const focused = highlights.length > 0 ? highlights.join('\n') : raw;
    return focused.slice(0, 600);
  };
  const isToolOrDbError =
    /unexpected argument|unrecognized subcommand|unsupported CVSS|failed to parse|failed to fetch|unable to load advisory/i.test(
      out,
    ) && !/RUSTSEC-\d{4}-\d+|error\[A\d+\]|advisories FAILED|licenses FAILED|bans FAILED|sources FAILED/i.test(out);

  return {
    crate: crateRel,
    version,
    scope: 'advisories,licenses,bans,sources',
    exitCode: proc.status,
    status: isToolOrDbError ? 'tool_error' : 'findings_detected',
    finding: {
      ruleId: isToolOrDbError ? 'dep-audit/cargo-deny-tool-error' : 'dep-audit/cargo-deny',
      file: `${crateRel}/Cargo.lock`,
      line: 1,
      level: 'error',
      message: isToolOrDbError
        ? `cargo-deny 工具或公告库故障（${crateRel}）：${summarizeDenyOutput(out)}`
        : `cargo-deny 未通过（${crateRel}）：${summarizeDenyOutput(out)}`,
    },
  };
}

export function runDependencyAudit(
  rootDir = DEFAULT_ROOT,
  { online = false, strict = false, requireExternal = false, requireNpmComplete = false, spawnImpl = spawnSync } = {},
) {
  const allow = validateSecurityAllowlist(rootDir);
  const findings = [...allow.findings];
  const notes = [];
  const npmReports = [];
  const rustReports = [];
  const skippedChecks = [];
  let npmComplete = true;
  let rustComplete = true;

  const npmTargets = [
    { dir: rootDir, pkgManifest: 'package.json', manifest: 'package-lock.json', label: 'root-npm' },
    {
      dir: join(rootDir, 'windows', 'app'),
      pkgManifest: 'windows/app/package.json',
      manifest: 'windows/app/package-lock.json',
      label: 'win-npm',
    },
  ];

  for (const target of npmTargets) {
    const hasLock = existsSync(join(rootDir, target.manifest));
    const hasPkg = existsSync(join(rootDir, target.pkgManifest));
    if (!hasLock) {
      if (hasPkg) {
        npmComplete = false;
        skippedChecks.push(target.manifest);
        npmReports.push({
          manifest: target.manifest,
          status: 'missing_lockfile',
          exitCode: null,
          findingsCount: 0,
          reason: `missing lockfile for existing ${target.pkgManifest}`,
        });
        notes.push(`${target.label}(missing_lockfile)`);
        if (strict || requireExternal) {
          findings.push({
            ruleId: 'dep-audit/npm-lockfile-missing',
            file: target.pkgManifest,
            line: 1,
            level: 'error',
            message: `严格依赖审计发现 ${target.pkgManifest} 但缺少对应锁文件 ${target.manifest}，拒绝标记为完整通过`,
          });
        }
      }
      continue;
    }
    if (online) {
      const res = runNpmAuditForDir(target.dir, target.manifest, allow.activeEntries, {
        requireComplete: strict || requireExternal || requireNpmComplete,
        spawnImpl,
      });
      if (res.status === 'incomplete') {
        npmComplete = false;
        skippedChecks.push(target.manifest);
      }
      npmReports.push({
        manifest: res.manifest,
        status: res.status,
        exitCode: res.exitCode,
        findingsCount: res.findings.length,
        ...(res.reason ? { reason: res.reason } : {}),
      });
      findings.push(...res.findings);
      notes.push(`${target.label}(${res.status})`);
    } else {
      npmComplete = false;
      skippedChecks.push(target.manifest);
      npmReports.push({
        manifest: target.manifest,
        status: 'skipped_offline',
        exitCode: null,
        findingsCount: 0,
        reason: 'offline mode (npm audit not executed)',
      });
      notes.push(`${target.label}(skipped_offline)`);
      if (strict || requireExternal) {
        findings.push({
          ruleId: 'dep-audit/npm-audit-skipped',
          file: target.manifest,
          line: 1,
          level: 'error',
          message: `严格依赖审计未联网执行 npm audit（${target.manifest}），拒绝标记为通过`,
        });
      }
    }
  }
  if (!online) {
    notes.unshift('offline(allowlist-only)');
  }

  const rustCrateRels = ['windows/win-helper', 'windows/app/src-tauri'];
  const presentRustCrates = rustCrateRels.filter((crateRel) => existsSync(join(rootDir, crateRel, 'Cargo.toml')));
  const denyConfig = join(rootDir, 'windows', 'deny.toml');
  const hasDenyConfig = existsSync(denyConfig);
  if (hasDenyConfig || presentRustCrates.length > 0) {
    if (!hasDenyConfig) {
      rustComplete = false;
      skippedChecks.push('windows/deny.toml');
      rustReports.push({
        crate: 'windows/*',
        version: null,
        scope: 'advisories,licenses,bans,sources',
        exitCode: null,
        status: 'config_missing',
      });
      notes.push('cargo-deny(config_missing)');
      if (strict || requireExternal) {
        findings.push({
          ruleId: 'dep-audit/deny-config-missing',
          file: 'windows/deny.toml',
          line: 1,
          level: 'error',
          message: `发现 Rust crate 清单（${presentRustCrates.join(', ')}）但缺少 windows/deny.toml 策略配置，Rust 供应链审计无法执行`,
        });
      }
    } else {
      const denyProbe = probeBinaryVersion('cargo-deny', ['--version'], { spawnImpl });
      if (denyProbe.available) {
        for (const crateRel of presentRustCrates) {
          const crateDir = join(rootDir, crateRel);
          const crateRes = runCargoDenyForCrate(crateDir, crateRel, denyConfig, denyProbe.version, { spawnImpl });
          if (crateRes.status === 'tool_error') {
            rustComplete = false;
            skippedChecks.push(`${crateRel}/Cargo.lock`);
          }
          rustReports.push({
            crate: crateRes.crate,
            version: crateRes.version,
            scope: crateRes.scope,
            exitCode: crateRes.exitCode,
            status: crateRes.status,
          });
          if (crateRes.finding) {
            findings.push(crateRes.finding);
          }
          notes.push(`cargo-deny(${crateRel.split('/').pop()}:${crateRes.status})`);
        }
      } else {
        rustComplete = false;
        skippedChecks.push('cargo-deny');
        rustReports.push({
          crate: 'windows/*',
          version: null,
          scope: 'advisories,licenses,bans,sources',
          exitCode: null,
          status: 'missing',
        });
        if (strict || requireExternal) {
          findings.push({
            ruleId: 'dep-audit/cargo-deny-missing',
            file: 'windows/deny.toml',
            line: 1,
            level: 'error',
            message: `严格依赖审计要求完整覆盖 Rust 供应链，但环境中未安装或无法运行 cargo-deny（${denyProbe.error}），Rust 审计未执行`,
          });
        } else {
          notes.push('cargo-deny(not-installed)');
        }
      }
    }
  }

  const ok = findings.length === 0;
  return {
    ok,
    complete: ok && skippedChecks.length === 0,
    npmComplete,
    rustComplete,
    skippedChecks,
    mode: online ? 'online' : 'offline',
    findings,
    notes,
    npmReports,
    rustReports,
  };
}

function main() {
  const argv = process.argv.slice(2);
  const rootIdx = argv.indexOf('--root');
  const rootDir = rootIdx >= 0 && argv[rootIdx + 1] ? resolve(argv[rootIdx + 1]) : resolve(DEFAULT_ROOT);
  const online = argv.includes('--online') || process.env.CI === 'true';
  const strict = argv.includes('--strict');
  const requireExternal = argv.includes('--require-external');
  const res = runDependencyAudit(rootDir, { online, strict, requireExternal });
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (!res.ok) {
    process.stderr.write(`❌ [dep-audit] 依赖安全审计未通过（mode=${res.mode}, ${res.findings.length} 项）：\n`);
    for (const f of res.findings) {
      process.stderr.write(`  • [${f.ruleId}] ${f.file} — ${f.message}\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`✅ [dep-audit] 依赖安全与豁免审计通过（mode=${res.mode}: ${res.notes.join(', ')}）\n`);
}

if (isDirectEntry(import.meta.url)) {
  main();
}
