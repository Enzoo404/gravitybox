import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectEntry } from '../lib/common.mjs';

const DEFAULT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const MAX_ALLOWLIST_WINDOW_DAYS = 35;

/**
 * 校验 `.github/security-allowlist.json` 豁免清单合法性与过期日期（离线强校验）。
 */
export function validateSecurityAllowlist(rootDir, nowMs = Date.now()) {
  const rel = '.github/security-allowlist.json';
  const abs = join(rootDir, rel);
  if (!existsSync(abs)) {
    return { ok: true, activeIds: new Set(), findings: [] };
  }

  let data;
  try {
    data = JSON.parse(readFileSync(abs, 'utf8'));
  } catch (e) {
    return {
      ok: false,
      activeIds: new Set(),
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
  }

  return { ok: findings.length === 0, activeIds, findings };
}

function hasBinary(cmd) {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function runNpmAuditForDir(dirAbs, relManifest, activeAllowlistIds, { requireNetwork = false } = {}) {
  const findings = [];
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  let stdout = '';
  try {
    stdout = execFileSync(npmBin, ['audit', '--json', '--audit-level=high'], {
      cwd: dirAbs,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    });
  } catch (err) {
    stdout = String(err?.stdout ?? '');
    if (!stdout.trim().startsWith('{')) {
      if (requireNetwork) {
        findings.push({
          ruleId: 'dep-audit/npm-audit-unavailable',
          file: relManifest,
          line: 1,
          level: 'error',
          message: `npm audit 执行失败（网络或 registry 不可达）：${String(err?.stderr ?? err?.message ?? '').slice(0, 300)}`,
        });
      }
      return { findings, skippedOffline: !requireNetwork };
    }
  }

  try {
    const parsed = JSON.parse(stdout);
    const vulns = parsed?.vulnerabilities ?? {};
    for (const [pkgName, info] of Object.entries(vulns)) {
      const sev = String(info?.severity ?? '').toLowerCase();
      if (sev !== 'high' && sev !== 'critical') continue;
      const via = Array.isArray(info?.via) ? info.via : [];
      const advisoryIds = via
        .map((v) => (typeof v === 'object' && v ? String(v.source ?? v.url ?? v.title ?? '') : String(v)))
        .filter(Boolean);
      const isExempt = advisoryIds.some((id) => activeAllowlistIds.has(id)) || activeAllowlistIds.has(pkgName);
      if (isExempt) continue;
      findings.push({
        ruleId: `dep-audit/npm-${sev}`,
        file: relManifest,
        line: 1,
        level: 'error',
        message: `npm ${sev.toUpperCase()} 漏洞：${pkgName}（${advisoryIds.slice(0, 2).join(', ') || 'see npm audit'}）`,
      });
    }
  } catch {
    // non-JSON output handled above
  }
  return { findings, skippedOffline: false };
}

export function runDependencyAudit(rootDir = DEFAULT_ROOT, { online = false, strict = false } = {}) {
  const allow = validateSecurityAllowlist(rootDir);
  const findings = [...allow.findings];
  const notes = [];

  if (online) {
    const rootRes = runNpmAuditForDir(rootDir, 'package-lock.json', allow.activeIds, { requireNetwork: strict });
    findings.push(...rootRes.findings);
    notes.push(rootRes.skippedOffline ? 'root-npm(offline-skip)' : 'root-npm');

    const winAppDir = join(rootDir, 'windows', 'app');
    if (existsSync(join(winAppDir, 'package-lock.json'))) {
      const winRes = runNpmAuditForDir(winAppDir, 'windows/app/package-lock.json', allow.activeIds, {
        requireNetwork: strict,
      });
      findings.push(...winRes.findings);
      notes.push(winRes.skippedOffline ? 'win-npm(offline-skip)' : 'win-npm');
    }
  } else {
    notes.push('allowlist-offline');
  }

  const denyConfig = join(rootDir, 'windows', 'deny.toml');
  if (existsSync(denyConfig) && hasBinary('cargo-deny')) {
    for (const crateRel of ['windows/win-helper', 'windows/app/src-tauri']) {
      const crateDir = join(rootDir, crateRel);
      if (!existsSync(join(crateDir, 'Cargo.toml'))) continue;
      try {
        execFileSync('cargo', ['deny', '--config', denyConfig, 'check', 'advisories', 'licenses', 'bans'], {
          cwd: crateDir,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        notes.push(`cargo-deny(${crateRel.split('/').pop()})`);
      } catch (err) {
        const out = `${err?.stdout ?? ''}${err?.stderr ?? ''}`.trim();
        findings.push({
          ruleId: 'dep-audit/cargo-deny',
          file: `${crateRel}/Cargo.lock`,
          line: 1,
          level: 'error',
          message: `cargo-deny 未通过（${crateRel}）：${out.slice(0, 600)}`,
        });
      }
    }
  }

  return { ok: findings.length === 0, findings, notes };
}

function main() {
  const argv = process.argv.slice(2);
  const rootIdx = argv.indexOf('--root');
  const rootDir = rootIdx >= 0 && argv[rootIdx + 1] ? resolve(argv[rootIdx + 1]) : resolve(DEFAULT_ROOT);
  const online = argv.includes('--online') || process.env.CI === 'true';
  const strict = argv.includes('--strict');
  const res = runDependencyAudit(rootDir, { online, strict });
  if (argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (!res.ok) {
    process.stderr.write(`❌ [dep-audit] 依赖安全审计未通过（${res.findings.length} 项）：\n`);
    for (const f of res.findings) {
      process.stderr.write(`  • [${f.ruleId}] ${f.file} — ${f.message}\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`✅ [dep-audit] 依赖安全与豁免审计通过（${res.notes.join(', ')}）\n`);
}

if (isDirectEntry(import.meta.url)) {
  main();
}
