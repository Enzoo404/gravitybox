import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));
const doctorSource = join(repoRoot, 'tools', 'doctor.mjs');

const GIT_ENV_KEYS = [
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NO_REPLACE_OBJECTS',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
];

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  delete env.CI;
  for (const key of GIT_ENV_KEYS) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

async function createTempRepo(t, { initGit = true } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'gb-doctor-hooks-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  await mkdir(join(dir, 'tools'), { recursive: true });
  await mkdir(join(dir, '.githooks'), { recursive: true });
  await copyFile(doctorSource, join(dir, 'tools', 'doctor.mjs'));
  await writeFile(join(dir, '.githooks', 'pre-commit'), '#!/usr/bin/env sh\nexit 0\n', { mode: 0o644 });
  await writeFile(join(dir, '.githooks', 'pre-push'), '#!/usr/bin/env sh\nexit 0\n', { mode: 0o644 });

  if (initGit) {
    execFileSync('git', ['init', '-q'], { cwd: dir, env: cleanEnv(), stdio: 'pipe' });
  }
  return dir;
}

function getHooksPath(cwd) {
  const res = spawnSync('git', ['config', '--local', '--get', 'core.hooksPath'], {
    cwd,
    env: cleanEnv(),
    encoding: 'utf8',
  });
  return res.status === 0 ? res.stdout.trim() : null;
}

test('doctor --setup-hooks configures core.hooksPath and hook permissions in a local Git repo', async (t) => {
  const dir = await createTempRepo(t, { initGit: true });

  const res = spawnSync(process.execPath, [join(dir, 'tools', 'doctor.mjs'), '--setup-hooks'], {
    cwd: dir,
    env: cleanEnv(),
    encoding: 'utf8',
  });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(getHooksPath(dir), '.githooks');
  assert.match(res.stdout, /core\.hooksPath = \.githooks/);

  if (process.platform !== 'win32') {
    for (const hookName of ['pre-commit', 'pre-push']) {
      const info = await stat(join(dir, '.githooks', hookName));
      assert.equal(info.mode & 0o111, 0o111, `${hookName} should be executable`);
    }
  }
});

test('doctor --setup-hooks skips hook configuration when CI=true', async (t) => {
  const dir = await createTempRepo(t, { initGit: true });

  const res = spawnSync(process.execPath, [join(dir, 'tools', 'doctor.mjs'), '--setup-hooks'], {
    cwd: dir,
    env: cleanEnv({ CI: 'true' }),
    encoding: 'utf8',
  });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(getHooksPath(dir), null);
  assert.equal(res.stdout.trim(), '');
});

test('doctor --setup-hooks exits 0 cleanly in a non-Git directory', async (t) => {
  const dir = await createTempRepo(t, { initGit: false });

  const res = spawnSync(process.execPath, [join(dir, 'tools', 'doctor.mjs'), '--setup-hooks'], {
    cwd: dir,
    env: cleanEnv(),
    encoding: 'utf8',
  });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), '');
  assert.equal(res.stderr.trim(), '');
});

test('doctor --setup-hooks is idempotent when core.hooksPath is already .githooks', async (t) => {
  const dir = await createTempRepo(t, { initGit: true });
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: dir, env: cleanEnv(), stdio: 'pipe' });

  const res = spawnSync(process.execPath, [join(dir, 'tools', 'doctor.mjs'), '--setup-hooks'], {
    cwd: dir,
    env: cleanEnv(),
    encoding: 'utf8',
  });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(getHooksPath(dir), '.githooks');
  assert.equal(res.stdout.trim(), '');
});

test('doctor --setup-hooks works in a Git worktree where .git is a file', async (t) => {
  const mainRepo = await createTempRepo(t, { initGit: true });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: mainRepo, env: cleanEnv(), stdio: 'pipe' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: mainRepo, env: cleanEnv(), stdio: 'pipe' });
  await writeFile(join(mainRepo, 'README.md'), 'init\n');
  execFileSync('git', ['add', 'README.md'], { cwd: mainRepo, env: cleanEnv(), stdio: 'pipe' });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: mainRepo, env: cleanEnv(), stdio: 'pipe' });

  const worktreeDir = await mkdtemp(join(tmpdir(), 'gb-doctor-worktree-'));
  await rm(worktreeDir, { recursive: true, force: true });
  t.after(() => rm(worktreeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-test', worktreeDir], {
    cwd: mainRepo,
    env: cleanEnv(),
    stdio: 'pipe',
  });
  await mkdir(join(worktreeDir, 'tools'), { recursive: true });
  await mkdir(join(worktreeDir, '.githooks'), { recursive: true });
  await copyFile(doctorSource, join(worktreeDir, 'tools', 'doctor.mjs'));
  await writeFile(join(worktreeDir, '.githooks', 'pre-commit'), '#!/usr/bin/env sh\nexit 0\n', { mode: 0o644 });

  const gitEntry = await stat(join(worktreeDir, '.git'));
  assert.equal(gitEntry.isFile(), true, 'worktree .git should be a file');

  const res = spawnSync(process.execPath, [join(worktreeDir, 'tools', 'doctor.mjs'), '--setup-hooks'], {
    cwd: worktreeDir,
    env: cleanEnv(),
    encoding: 'utf8',
  });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(getHooksPath(worktreeDir), '.githooks');
});

test('doctor --setup-hooks exits 0 cleanly when git is unavailable', async (t) => {
  const dir = await createTempRepo(t, { initGit: true });

  const res = spawnSync(process.execPath, [join(dir, 'tools', 'doctor.mjs'), '--setup-hooks'], {
    cwd: dir,
    env: cleanEnv({ PATH: '' }),
    encoding: 'utf8',
  });

  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stderr.trim(), '');
});
