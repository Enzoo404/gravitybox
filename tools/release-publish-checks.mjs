import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { lintReleaseNotes } from './release-prepare.mjs';

export const REQUIRED_RELEASE_CI_WORKFLOWS = ['.github/workflows/ci.yml', '.github/workflows/ci-windows.yml'];

export const REQUIRED_RELEASE_CI_JOBS = {
  '.github/workflows/ci.yml': [
    'Docs & Markdown Links',
    'Unit Tests & Coverage Gates',
    'Browser CDP E2E',
    'Native Swift Compile & Tests',
    'CI Gate',
  ],
  '.github/workflows/ci-windows.yml': ['Build & Tauri Checks (Windows x64)', 'Win-Helper & Unit Tests (Windows x64)'],
};

/** 历史作业名兼容表：允许回溯校验更早标签时匹配重命名前的必跑作业名。 */
export const REQUIRED_RELEASE_CI_JOB_ALIASES = {
  'Unit Tests & Coverage Gates': ['Unit Tests & Dictionary Gates'],
};

export const TRUSTED_RELEASE_CI_EVENTS = new Set(['push', 'workflow_dispatch']);

function isAllowedReleaseBranch(branch, allowedBranches) {
  if (typeof branch !== 'string' || !branch.trim()) return false;
  if (Array.isArray(allowedBranches) && allowedBranches.length > 0) {
    return allowedBranches.some((rule) => (rule instanceof RegExp ? rule.test(branch) : branch === rule));
  }
  return branch === 'main' || /^release\/[^\s]+$/.test(branch);
}

function compareRunsNewestFirst(a, b) {
  const ta = typeof a?.created_at === 'string' ? Date.parse(a.created_at) : Number.NaN;
  const tb = typeof b?.created_at === 'string' ? Date.parse(b.created_at) : Number.NaN;
  if (Number.isFinite(ta) && Number.isFinite(tb) && tb !== ta) return tb - ta;
  return Number(b?.id ?? 0) - Number(a?.id ?? 0);
}

async function fetchWorkflowRunsForCommit(api, commit) {
  const runs = [];
  for (let page = 1; page <= 10; page++) {
    const query =
      page === 1
        ? `head_sha=${encodeURIComponent(commit)}&per_page=100`
        : `head_sha=${encodeURIComponent(commit)}&per_page=100&page=${page}`;
    const payload = await api(`actions/runs?${query}`);
    if (!payload || !Array.isArray(payload.workflow_runs)) {
      throw Error(`GitHub Actions 运行列表响应无效（page=${page}）`);
    }
    runs.push(...payload.workflow_runs);
    if (payload.workflow_runs.length < 100) return runs;
  }
  throw Error(`提交 ${commit.slice(0, 12)} 的 CI 运行列表超出查询上限，无法确定最新运行状态`);
}

async function fetchWorkflowRunAttemptJobs(api, runId, attempt) {
  const jobs = [];
  for (let page = 1; page <= 10; page++) {
    const query = page === 1 ? 'per_page=100' : `per_page=100&page=${page}`;
    const payload = await api(`actions/runs/${runId}/attempts/${attempt}/jobs?${query}`);
    const pageJobs = Array.isArray(payload?.jobs) ? payload.jobs : [];
    jobs.push(...pageJobs);
    if (pageJobs.length < 100) return jobs;
  }
  throw Error(`CI 运行 ${runId} 作业列表超出查询上限`);
}

/**
 * 11-01 / B05-07 / Audit-14:
 * 仅接受同一提交、同一仓库、受信任发布分支与触发事件下的「最新适用 CI 运行」及其「最新尝试」且全部必跑作业成功。
 * 绝不让较早成功掩盖较新失败、取消、排队或进行中的运行。
 */
export async function verifyDualPlatformCiSuccess(
  api,
  commit,
  { repository = '', allowedBranches = null, trustedEvents = TRUSTED_RELEASE_CI_EVENTS, strictMetadata = false } = {},
) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) {
    throw Error('发布提交 SHA 无效，无法核验双端 CI 结论');
  }
  const normalizedRepo = String(repository ?? '')
    .trim()
    .toLowerCase();
  const runs = await fetchWorkflowRunsForCommit(api, commit);
  const failures = [];
  const selectedRuns = [];

  for (const wfPath of REQUIRED_RELEASE_CI_WORKFLOWS) {
    const sameWorkflowRuns = runs.filter((run) => run?.head_sha === commit && run?.path === wfPath);
    const applicableRuns = sameWorkflowRuns.filter((run) => {
      if (normalizedRepo) {
        const runRepo = run?.repository?.full_name;
        if (strictMetadata || run?.repository !== undefined) {
          if (typeof runRepo !== 'string' || runRepo.trim().toLowerCase() !== normalizedRepo) return false;
        }
      }
      if (strictMetadata || run?.event !== undefined) {
        if (typeof run?.event !== 'string' || !trustedEvents.has(run.event)) return false;
      }
      if (strictMetadata || run?.head_branch !== undefined) {
        if (!isAllowedReleaseBranch(run?.head_branch, allowedBranches)) return false;
      }
      return true;
    });

    if (applicableRuns.length === 0) {
      const reason =
        sameWorkflowRuns.length > 0 ? '仅存在非发布分支或不受信任触发事件的运行' : '未找到该提交的运行记录';
      failures.push(`${wfPath} (${reason})`);
      continue;
    }

    const latest = [...applicableRuns].sort(compareRunsNewestFirst)[0];
    if (!Number.isSafeInteger(latest?.id) || latest.id <= 0) {
      failures.push(`${wfPath} (最新运行缺少有效 run.id)`);
      continue;
    }
    const attempt = Number.isSafeInteger(latest.run_attempt) && latest.run_attempt > 0 ? latest.run_attempt : 1;
    const status =
      typeof latest.status === 'string' && latest.status
        ? latest.status
        : !strictMetadata && typeof latest.conclusion === 'string' && latest.conclusion
          ? 'completed'
          : 'unknown';

    if (status !== 'completed') {
      failures.push(`${wfPath} (最新运行 run #${latest.id} attempt ${attempt} 尚未完成: status=${status})`);
      continue;
    }
    if (latest.conclusion !== 'success') {
      failures.push(
        `${wfPath} (最新运行 run #${latest.id} attempt ${attempt} 未通过: conclusion=${latest.conclusion ?? 'unknown'})`,
      );
      continue;
    }

    const requiredJobs = REQUIRED_RELEASE_CI_JOBS[wfPath] ?? [];
    const jobs = await fetchWorkflowRunAttemptJobs(api, latest.id, attempt);
    const jobByName = new Map(jobs.map((job) => [job?.name, job]));
    const unmet = [];
    for (const jobSpec of requiredJobs) {
      const candidates = Array.isArray(jobSpec)
        ? jobSpec
        : [jobSpec, ...(REQUIRED_RELEASE_CI_JOB_ALIASES[jobSpec] ?? [])];
      const canonicalName = candidates[0];
      const job = candidates.map((name) => jobByName.get(name)).find(Boolean);
      if (!job) {
        unmet.push(`${canonicalName}:missing`);
      } else if (job.status !== 'completed' || job.conclusion !== 'success') {
        unmet.push(`${canonicalName}:${job.conclusion ?? job.status}`);
      }
    }
    if (unmet.length > 0) {
      failures.push(`${wfPath} (run #${latest.id} attempt ${attempt}: ${unmet.join(', ')})`);
      continue;
    }

    selectedRuns.push({
      workflow: wfPath,
      runId: latest.id,
      attempt,
      headSha: commit,
      headBranch: latest.head_branch ?? null,
      event: latest.event ?? null,
      status,
      conclusion: latest.conclusion,
    });
  }

  if (failures.length > 0) {
    throw Error(
      `标签提交 ${commit.slice(0, 12)} 缺少最新双端全量 CI 成功结论（必跑作业未执行、未完成或未通过）：${failures.join('; ')}`,
    );
  }
  return {
    commit,
    verifiedWorkflows: [...REQUIRED_RELEASE_CI_WORKFLOWS],
    selectedRuns,
  };
}

/**
 * Audit-15: 公开前校验 GitHub 草稿的实际正文（双语更新块、版本、文件名与三份真实哈希）。
 */
export function validateDraftReleaseNotes(draft, context, expectedShas) {
  const body = typeof draft?.body === 'string' ? draft.body : '';
  if (!body.trim()) {
    throw Error('草稿发布正文（Release Notes）为空，禁止公开发布');
  }
  const problems = lintReleaseNotes(body, {
    version: context.version,
    shas: {
      dmg: expectedShas.dmg,
      zip: expectedShas.zip,
      exe: expectedShas.exe,
    },
  });
  if (problems.length > 0) {
    throw Error(`草稿发布正文（Release Notes）校验失败：${problems.join('；')}`);
  }
  return { ok: true, bodySha256: createHash('sha256').update(body, 'utf8').digest('hex') };
}

function decodeAttestationStatement(record) {
  if (record?.verificationResult?.verified === false || record?.status === 'failed') {
    return { error: '证明状态标记为失败或未验证' };
  }
  if (record?.statement && typeof record.statement === 'object') {
    return { statement: record.statement };
  }
  const b64 = record?.bundle?.dsseEnvelope?.payload;
  if (typeof b64 !== 'string' || !b64.trim()) {
    return { error: '缺少 DSSE payload' };
  }
  try {
    const decoded = Buffer.from(b64, 'base64').toString('utf8');
    const statement = JSON.parse(decoded);
    if (!statement || typeof statement !== 'object') {
      return { error: 'DSSE payload 非有效 JSON 对象' };
    }
    return { statement };
  } catch (err) {
    return { error: `DSSE payload 解码失败: ${err?.message ?? String(err)}` };
  }
}

function normalizeGitHubRepoUrl(url) {
  return String(url ?? '')
    .trim()
    .replace(/\/+$/, '')
    .toLowerCase();
}

export function matchesGitHubRepoDependencyUri(uri, repository) {
  const raw = String(uri ?? '').trim();
  const repo = String(repository ?? '').trim();
  if (!raw || !repo) return false;
  const normalized = raw.toLowerCase();
  const repoLower = repo.toLowerCase();
  const prefixes = [`git+https://github.com/${repoLower}`, `https://github.com/${repoLower}`];
  for (const prefix of prefixes) {
    if (!normalized.startsWith(prefix)) continue;
    const rest = normalized.slice(prefix.length);
    if (
      rest === '' ||
      rest.startsWith('@') ||
      rest.startsWith('/') ||
      rest.startsWith('?') ||
      rest.startsWith('#') ||
      rest === '.git' ||
      rest.startsWith('.git@') ||
      rest.startsWith('.git/') ||
      rest.startsWith('.git?') ||
      rest.startsWith('.git#')
    ) {
      return true;
    }
  }
  return false;
}

function evaluateProvenanceRecord(record, { name, sha256, repository, workflowPath, tag, commit }) {
  const decoded = decodeAttestationStatement(record);
  if (decoded.error) return { ok: false, reason: decoded.error };
  const st = decoded.statement;
  const predicateType = String(st.predicateType ?? '');
  if (!predicateType.startsWith('https://slsa.dev/provenance/')) {
    return { ok: false, reason: `predicateType 非 SLSA provenance (${predicateType || 'empty'})` };
  }
  const subjects = Array.isArray(st.subject) ? st.subject : [];
  const matchedSubject = subjects.find((s) => {
    const digest = String(s?.digest?.sha256 ?? '').toLowerCase();
    if (digest !== sha256.toLowerCase()) return false;
    if (typeof s?.name === 'string' && s.name.trim()) {
      return basename(s.name.trim()) === name;
    }
    return true;
  });
  if (!matchedSubject) {
    return { ok: false, reason: `subject 摘要或文件名与 ${name} (${sha256.slice(0, 12)}) 不匹配` };
  }

  const expectedRepoUrl = `https://github.com/${repository}`.toLowerCase();
  const expectedRef = `refs/tags/${tag}`;
  const workflow = st.predicate?.buildDefinition?.externalParameters?.workflow ?? {};
  const actualRepoUrl = normalizeGitHubRepoUrl(workflow.repository);
  if (actualRepoUrl !== expectedRepoUrl) {
    return { ok: false, reason: `来源仓库不匹配（期望 ${expectedRepoUrl}，实际 ${actualRepoUrl || 'empty'}）` };
  }
  if (workflow.path !== workflowPath) {
    return { ok: false, reason: `签发工作流不匹配（期望 ${workflowPath}，实际 ${workflow.path ?? 'empty'}）` };
  }
  if (workflow.ref !== expectedRef) {
    return { ok: false, reason: `签发标签 ref 不匹配（期望 ${expectedRef}，实际 ${workflow.ref ?? 'empty'}）` };
  }

  const deps = Array.isArray(st.predicate?.buildDefinition?.resolvedDependencies)
    ? st.predicate.buildDefinition.resolvedDependencies
    : [];
  const commitLower = commit.toLowerCase();
  const workflowCommit = String(workflow.commit ?? '').toLowerCase();
  const matchedCommit =
    workflowCommit === commitLower ||
    deps.some((dep) => {
      const depCommit = String(dep?.digest?.gitCommit ?? dep?.digest?.sha1 ?? '').toLowerCase();
      return matchesGitHubRepoDependencyUri(dep?.uri, repository) && depCommit === commitLower;
    });
  if (!matchedCommit) {
    return { ok: false, reason: `签发提交与标签提交 ${commit.slice(0, 12)} 不匹配` };
  }

  return {
    ok: true,
    detail: {
      name,
      sha256,
      repository,
      workflowPath,
      ref: expectedRef,
      commit,
      predicateType,
    },
  };
}

/**
 * Audit-15: 校验 DMG、ZIP、安装器三件核心产物的 SLSA Build Provenance 来源证明。
 */
export async function verifyArtifactProvenanceAttestations({
  api,
  context,
  expectedShas,
  repository,
  workflowPath = '.github/workflows/release.yml',
}) {
  const repo = String(repository ?? '').trim();
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    throw Error('缺少有效的 GitHub 仓库标识，无法核验产物来源证明');
  }
  const items = [
    { role: 'dmg', name: `GravityBox-${context.version}-arm64.dmg`, sha256: expectedShas.dmg },
    { role: 'zip', name: `GravityBox-${context.version}-win-x64.zip`, sha256: expectedShas.zip },
    { role: 'exe', name: `GravityBox-${context.version}-win-x64-setup.exe`, sha256: expectedShas.exe },
  ];
  const verified = {};
  const failures = [];

  for (const item of items) {
    if (!/^[0-9a-f]{64}$/i.test(item.sha256 ?? '')) {
      failures.push(`${item.name}: 缺少有效 SHA-256`);
      continue;
    }
    let payload;
    try {
      payload = await api(`attestations/sha256:${item.sha256.toLowerCase()}`, { allowMissing: true });
    } catch (err) {
      failures.push(`${item.name}: 查询来源证明失败 (${err?.message ?? String(err)})`);
      continue;
    }
    const list = Array.isArray(payload?.attestations) ? payload.attestations : [];
    if (list.length === 0) {
      failures.push(`${item.name}: 缺少可信 SLSA 来源证明`);
      continue;
    }
    const reasons = [];
    let matched = null;
    for (const record of list) {
      const check = evaluateProvenanceRecord(record, {
        name: item.name,
        sha256: item.sha256.toLowerCase(),
        repository: repo,
        workflowPath,
        tag: context.tag,
        commit: context.commit,
      });
      if (check.ok) {
        matched = check.detail;
        break;
      }
      reasons.push(check.reason);
    }
    if (!matched) {
      failures.push(`${item.name}: 来源证明校验不通过（${reasons.join('；')}）`);
      continue;
    }
    verified[item.role] = matched;
  }

  if (failures.length > 0) {
    throw Error(`三件核心产物来源证明校验未通过：${failures.join(' | ')}`);
  }
  return verified;
}

export function assetSnapshot(release) {
  const bodySha256 = createHash('sha256')
    .update(String(release?.body ?? ''), 'utf8')
    .digest('hex');
  return JSON.stringify({
    id: release.id,
    tag: release.tag_name,
    bodySha256,
    assets: release.assets
      .map((a) => ({ id: a.id, name: a.name, size: a.size, digest: a.digest, updated_at: a.updated_at }))
      .sort((a, b) => a.name.localeCompare(b.name)),
  });
}
