import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseGateArgs } from '../tools/gate.mjs';
import { runGateAutoFix } from '../tools/gate/fix.mjs';
import { buildPushContext } from '../tools/gate/registry.mjs';
import { detectLocalChangedFiles } from '../tools/gate/scope.mjs';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

async function makeTempGitRepo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'gb-diff-format-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  git(dir, ['init', '-b', 'main']);
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'windows', 'tools'), { recursive: true });
  await copyFile(join(REPO_ROOT, 'biome.json'), join(dir, 'biome.json'));
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'tmp-gb', version: '1.0.0', type: 'module' }));
  await symlink(join(REPO_ROOT, 'node_modules'), join(dir, 'node_modules'));

  await writeFile(join(dir, 'src', 'existing.ts'), 'export const value = 1;\n');
  await writeFile(join(dir, 'windows', 'tools', 'helper.mjs'), 'export const winTool = 1;\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']);
  return { dir, baseSha };
}

test('gate defaults: parseGateArgs and buildPushContext enable diff-scoped formatting by default', async (t) => {
  const parsed = parseGateArgs(['pr']);
  assert.equal(parsed.checkDiffFormat, true);

  const { dir } = await makeTempGitRepo(t);
  const ctx = buildPushContext(dir, ['src/existing.ts', 'windows/tools/helper.mjs'], { addedFiles: [] });
  assert.deepEqual(ctx.formatTargets, ['src/existing.ts', 'windows/tools/helper.mjs']);
});

test('scope CI resolution: computes PR diff from BASE_SHA and throws when base cannot be resolved', async (t) => {
  const { dir, baseSha } = await makeTempGitRepo(t);

  git(dir, ['checkout', '-b', 'feat/edit']);
  await writeFile(join(dir, 'src', 'existing.ts'), 'export const value=2\n');
  git(dir, ['add', 'src/existing.ts']);
  git(dir, ['commit', '-m', 'edit existing']);

  const changed = detectLocalChangedFiles(dir, {
    env: { CI: 'true', GITHUB_EVENT_NAME: 'pull_request', BASE_SHA: baseSha },
  });
  assert.deepEqual(changed, ['src/existing.ts']);

  assert.throws(
    () =>
      detectLocalChangedFiles(dir, {
        env: { CI: 'true', GITHUB_EVENT_NAME: 'pull_request', BASE_SHA: 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef' },
      }),
    /CI base commit resolution failed/,
  );

  assert.throws(
    () =>
      detectLocalChangedFiles(dir, {
        env: { CI: 'true', GITHUB_EVENT_NAME: 'pull_request', BASE_SHA: '' },
      }),
    /CI base commit resolution failed/,
  );
});

test('gate biome: fails in CI on unformatted modified file and on unresolvable BASE_SHA', async (t) => {
  const { dir, baseSha } = await makeTempGitRepo(t);
  await cp(join(REPO_ROOT, 'tools'), join(dir, 'tools'), { recursive: true });

  git(dir, ['checkout', '-b', 'feat/unformatted']);
  await writeFile(join(dir, 'src', 'existing.ts'), 'export const value=2\n');
  git(dir, ['add', 'src/existing.ts']);
  git(dir, ['commit', '-m', 'unformatted edit']);

  const unformattedRes = spawnSync(
    process.execPath,
    [join(dir, 'tools/gate.mjs'), 'pr', '--only', 'biome', '--no-cache'],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        BASE_SHA: baseSha,
      },
    },
  );
  assert.notEqual(unformattedRes.status, 0, 'unformatted modified file must fail biome gate in CI');

  const missingBaseRes = spawnSync(
    process.execPath,
    [join(dir, 'tools/gate.mjs'), 'pr', '--only', 'biome', '--no-cache'],
    {
      cwd: dir,
      encoding: 'utf8',
      env: {
        ...process.env,
        CI: 'true',
        GITHUB_EVENT_NAME: 'pull_request',
        BASE_SHA: '1111111111111111111111111111111111111111',
      },
    },
  );
  assert.notEqual(missingBaseRes.status, 0, 'unresolvable BASE_SHA in CI must fail loudly');
  assert.match(`${missingBaseRes.stdout}\n${missingBaseRes.stderr}`, /CI base commit resolution failed/);
});

test('pre-commit & gate --fix: catches staged unformatted windows/tools edit and formats modified + added files', async (t) => {
  const { dir } = await makeTempGitRepo(t);
  await cp(join(REPO_ROOT, 'tools'), join(dir, 'tools'), { recursive: true });
  await cp(join(REPO_ROOT, '.githooks'), join(dir, '.githooks'), { recursive: true });
  git(dir, ['add', 'tools', '.githooks']);
  git(dir, ['commit', '-m', 'add gate tooling']);
  git(dir, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);

  // Stage an unformatted modification under windows/tools
  await writeFile(join(dir, 'windows', 'tools', 'helper.mjs'), 'export const winTool=42\n');
  git(dir, ['add', 'windows/tools/helper.mjs']);

  const preCommitRes = spawnSync('sh', [join(dir, '.githooks/pre-commit')], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, CI: '', GITHUB_ACTIONS: '' },
  });
  assert.notEqual(preCommitRes.status, 0, 'pre-commit must fail on unformatted staged edit in windows/tools');

  // Also add a new unformatted file and run runGateAutoFix
  await writeFile(join(dir, 'windows', 'tools', 'added.mjs'), 'export const addedTool=99\n');
  const prevCi = process.env.CI;
  const prevGha = process.env.GITHUB_ACTIONS;
  delete process.env.CI;
  delete process.env.GITHUB_ACTIONS;
  try {
    const actions = await runGateAutoFix(dir);
    assert.ok(actions.some((a) => a.includes('formatted 2 changed TS/JS files')));
  } finally {
    if (prevCi !== undefined) process.env.CI = prevCi;
    if (prevGha !== undefined) process.env.GITHUB_ACTIONS = prevGha;
  }

  assert.equal(await readFile(join(dir, 'windows', 'tools', 'helper.mjs'), 'utf8'), 'export const winTool = 42;\n');
  assert.equal(await readFile(join(dir, 'windows', 'tools', 'added.mjs'), 'utf8'), 'export const addedTool = 99;\n');
});
