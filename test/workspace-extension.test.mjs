import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { Script } from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

import {
  DEFAULT_WORKSPACE_PREFS,
  clampConversationFontSizePx,
  extractWorkspacePrefsPatch,
  normalizeWorkspacePrefs,
  sanitizeCssFontFamily,
} from '../dist/workspace-prefs.js';
import {
  UNASSIGNED_PROJECT_ID,
  WorkspaceService,
  listLocalProjects,
  pickAutoSelectedConversation,
  sortWorkspaceConversations,
  sortWorkspaceProjects,
} from '../dist/workspace-service.js';
import { CdpWorkspaceBridge } from '../dist/workspace-bridge.js';
import { applicationTarget, resolveBundleLayout } from '../dist/application-target.js';

test('workspace-prefs: CSS 字体安全清洗与字号 clamp', () => {
  assert.equal(sanitizeCssFontFamily('"PingFang SC", Inter, sans-serif'), '"PingFang SC", Inter, sans-serif');
  assert.equal(sanitizeCssFontFamily('Microsoft YaHei; color: red'), '');
  assert.equal(sanitizeCssFontFamily('foo } body { display: none'), '');
  assert.equal(sanitizeCssFontFamily('url(https://evil.example/a.woff2)'), '');
  assert.equal(sanitizeCssFontFamily('expression(alert(1))'), '');
  assert.equal(sanitizeCssFontFamily('a'.repeat(200)), '');

  assert.equal(clampConversationFontSizePx(8), 12);
  assert.equal(clampConversationFontSizePx(36), 24);
  assert.equal(clampConversationFontSizePx(16.6), 17);
  assert.equal(clampConversationFontSizePx('abc', 14), 14);

  const normalized = normalizeWorkspacePrefs({
    threeColumnEnabled: false,
    showArchivedConversations: true,
    projectSortOrder: 'name_asc',
    proseFontFamily: '"Noto Sans SC", sans-serif',
    codeFontFamily: 'evil;injection',
    fontSizePx: 18,
  });
  assert.deepEqual(normalized, {
    threeColumnEnabled: false,
    showArchivedConversations: true,
    projectSortOrder: 'name_asc',
    proseFontFamily: '"Noto Sans SC", sans-serif',
    codeFontFamily: '',
    fontSizePx: 18,
  });

  const fallbackSort = normalizeWorkspacePrefs({ projectSortOrder: 'invalid_order' });
  assert.equal(fallbackSort.projectSortOrder, 'recent_desc');

  const patch = extractWorkspacePrefsPatch({
    fontSizePx: 22,
    threeColumnEnabled: true,
    projectSortOrder: 'recent_asc',
    ignored: 123,
  });
  assert.deepEqual(patch, { fontSizePx: 22, threeColumnEnabled: true, projectSortOrder: 'recent_asc' });
});

test('workspace-service: listLocalProjects 读取本地项目并在底部固定「无项目」', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gb-ws-projects-'));
  try {
    const projDir = join(root, 'config', 'projects');
    mkdirSync(projDir, { recursive: true });
    writeFileSync(
      join(projDir, 'proj-alpha.json'),
      JSON.stringify({
        id: 'proj-alpha',
        name: 'Alpha Repo',
        projectResources: {
          resources: [{ gitFolder: { folderUri: 'file:///D:/work/alpha' } }],
        },
      })
    );
    writeFileSync(
      join(projDir, 'proj-beta.json'),
      JSON.stringify({
        id: 'proj-beta',
        name: 'Beta App',
        projectResources: {
          resources: [{ folder: { folderUri: 'file:///D:/work/beta' } }],
        },
      })
    );
    writeFileSync(join(projDir, 'broken.json'), '{not-valid-json');

    const projects = await listLocalProjects(root);
    assert.equal(projects.length, 3);
    assert.equal(projects[projects.length - 1].id, UNASSIGNED_PROJECT_ID);
    assert.equal(projects[projects.length - 1].isVirtualUnassigned, true);
    const realNames = projects.filter((p) => !p.isVirtualUnassigned).map((p) => p.name).sort();
    assert.deepEqual(realNames, ['Alpha Repo', 'Beta App']);
    const alpha = projects.find((p) => p.id === 'proj-alpha');
    assert.ok(alpha && alpha.primaryFolder.toLowerCase().includes('alpha'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace-service: 分页会话过滤、排序与切换项目自动选中进行中会话', async () => {
  const expectedLsExe = resolveBundleLayout(applicationTarget().appPath).languageServerPath;
  const service = new WorkspaceService({
    isWindowsPlatform: true,
    lsInspectImpl: async () => [
      {
        pid: 12345,
        exePath: expectedLsExe,
        cmdLine: `"${expectedLsExe}"`,
        ports: [54418],
        csrfToken: 'test-csrf',
      },
    ],
    rpcFetchImpl: async (_proto, _port, path, _csrf, body) => {
      const req = JSON.parse(body || '{}');
      if (path.endsWith('/ListConversations') && req.pageSize === 1 && !req.projectId) {
        return { conversations: [] };
      }
      if (path.endsWith('/ListConversations')) {
        return {
          conversations: [
            {
              id: 'conv-child',
              metadata: { projectId: req.projectId, parentConversationId: 'conv-idle-new' },
              annotations: { title: 'Subagent Child' },
              state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-07T02:00:00Z' },
            },
            {
              id: 'conv-idle-new',
              metadata: { projectId: req.projectId },
              annotations: { title: 'Idle Newest', pinned: false },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-07T01:55:00Z' },
            },
            {
              id: 'conv-run-older',
              metadata: { projectId: req.projectId },
              annotations: { title: 'Running Older' },
              state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-07T01:40:00Z' },
            },
            {
              id: 'conv-run-newer',
              metadata: { projectId: req.projectId },
              annotations: { title: 'Running Newer' },
              state: { runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-07T01:50:00Z' },
            },
            {
              id: 'conv-pinned',
              metadata: { projectId: req.projectId },
              annotations: { title: 'Pinned Idle', pinned: true },
              state: { runState: 'RUN_STATE_IDLE', updateTime: '2026-12-06T10:00:00Z' },
            },
          ],
          nextPageToken: 'next-tok-2',
        };
      }
      if (path.endsWith('/CreateConversation')) {
        return {
          conversation: {
            id: 'conv-created-1',
            metadata: { projectId: req.projectId, createTime: '2026-12-07T02:05:00Z' },
            annotations: {},
            state: { summary: '', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-07T02:05:00Z' },
          },
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  });

  const page1 = await service.listConversationsPage({ projectId: 'proj-alpha', pageSize: 30 });
  assert.equal(page1.nextPageToken, 'next-tok-2');
  // 应自动排除子智能体会话 conv-child
  assert.equal(page1.conversations.some((c) => c.id === 'conv-child'), false);
  // 进行中置前（按更新时间降序），然后置顶，再普通
  assert.deepEqual(
    page1.conversations.map((c) => c.id),
    ['conv-run-newer', 'conv-run-older', 'conv-pinned', 'conv-idle-new']
  );
  // 切换项目自动选中最近更新的进行中会话
  assert.equal(page1.autoSelectedConversationId, 'conv-run-newer');

  // 无进行中会话时，自动选中最新非归档会话
  const idleOnly = sortWorkspaceConversations([
    {
      id: 'a-old-pinned',
      projectId: 'p',
      title: 'Old Pinned',
      summary: '',
      runState: 'RUN_STATE_IDLE',
      isRunning: false,
      pinned: true,
      starred: false,
      archived: false,
      createTime: '',
      updateTime: '2026-12-01T00:00:00Z',
      updateTimeMs: Date.parse('2026-12-01T00:00:00Z'),
    },
    {
      id: 'b-newest-idle',
      projectId: 'p',
      title: 'Newest Idle',
      summary: '',
      runState: 'RUN_STATE_IDLE',
      isRunning: false,
      pinned: false,
      starred: false,
      archived: false,
      createTime: '',
      updateTime: '2026-12-07T00:00:00Z',
      updateTimeMs: Date.parse('2026-12-07T00:00:00Z'),
    },
  ]);
  assert.equal(pickAutoSelectedConversation(idleOnly), 'b-newest-idle');
  assert.equal(pickAutoSelectedConversation([]), null);

  const created = await service.createConversation({ projectId: 'proj-alpha' });
  assert.equal(created.id, 'conv-created-1');
  assert.equal(created.projectId, 'proj-alpha');
});

test('workspace-bridge & runtime bundle: 双向通信持久化偏好并校验 IIFE 产物可解析', async () => {
  const bundleSource = await readFile(new URL('../dist/workspace-runtime.js', import.meta.url), 'utf8');
  assert.doesNotThrow(() => new Script(bundleSource, { filename: 'workspace-runtime.js' }));

  let savedPrefs = { ...DEFAULT_WORKSPACE_PREFS };
  const evaluated = [];
  const fakeCdp = {
    async send() {
      return {};
    },
    async evaluateIsolated(expr, contextId) {
      evaluated.push({ expr, contextId });
      return undefined;
    },
  };

  const fakeService = new WorkspaceService({
    isWindowsPlatform: true,
    lsInspectImpl: async () => [],
  });
  const bridge = new CdpWorkspaceBridge({
    workspaceService: fakeService,
    getPrefs: () => ({ ...savedPrefs }),
    savePrefs: async (patch) => {
      savedPrefs = normalizeWorkspacePrefs({ ...savedPrefs, ...patch });
      return { ...savedPrefs };
    },
    getLocale: () => 'zh-Hans',
  });

  await bridge.attachToTarget('t-1', fakeCdp, () => 42);
  bridge.handleRawBindingPayload(
    't-1',
    JSON.stringify({
      reqId: 'req-1',
      action: 'SAVE_PREFS',
      payload: { proseFontFamily: '"Inter", sans-serif', fontSizePx: 17 },
    })
  );

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(savedPrefs.proseFontFamily, '"Inter", sans-serif');
  assert.equal(savedPrefs.fontSizePx, 17);
  assert.ok(evaluated.some((item) => item.contextId === 42 && item.expr.includes('onBridgeResponse')));
  assert.ok(evaluated.some((item) => item.contextId === 42 && item.expr.includes('setPrefs')));
  bridge.dispose();
});

test('WorkspaceService SQLite fast-path: 分页、未分配兜底、归档过滤与进行中自动选中', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gb-ws-sqlite-'));
  const dbPath = join(dir, 'conversation_summaries.db');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        project_id TEXT,
        status TEXT,
        not_fully_idle INTEGER DEFAULT 0,
        parent_conversation_id TEXT DEFAULT '',
        last_modified_time TEXT
      );
      CREATE VIRTUAL TABLE conversations_fts USING fts5(
        conversation_id UNINDEXED,
        title,
        archived UNINDEXED
      );
    `);

    const insertRow = db.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, preview, project_id, status, not_fully_idle, parent_conversation_id, last_modified_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertFts = db.prepare(`INSERT INTO conversations_fts (conversation_id, title, archived) VALUES (?, ?, ?)`);

    // 目标项目会话：1 个运行中（较旧但应置顶并自动选中），2 个空闲，1 个已归档，1 个子智能体
    insertRow.run('c-idle-new', 'Idle New', 'p1', 'proj-1', 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-07T08:00:00Z');
    insertRow.run('c-run-1', 'Running One', 'p2', 'proj-1', 'CASCADE_RUN_STATUS_RUNNING', 1, '', '2026-12-06T08:00:00Z');
    insertRow.run('c-idle-old', 'Idle Old', 'p3', 'proj-1', 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-05T08:00:00Z');
    insertRow.run('c-archived', 'Archived Conv', 'p4', 'proj-1', 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-07T09:00:00Z');
    insertRow.run('c-child', 'Child Agent', 'p5', 'proj-1', 'CASCADE_RUN_STATUS_RUNNING', 1, 'c-run-1', '2026-12-07T10:00:00Z');

    insertFts.run('c-idle-new', 'Idle New', 0);
    insertFts.run('c-run-1', 'Running One', 0);
    insertFts.run('c-idle-old', 'Idle Old', 0);
    insertFts.run('c-archived', 'Archived Conv', 1);

    // 未分配项目（outside-of-project / '' / default-cli-project）
    insertRow.run('u-empty', 'Legacy Empty Project', 'u1', '', 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-07T01:00:00Z');
    insertRow.run('u-cli', 'CLI Default', 'u2', 'default-cli-project', 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-07T02:00:00Z');
    insertRow.run('u-outside', 'Outside Project', 'u3', UNASSIGNED_PROJECT_ID, 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-07T03:00:00Z');
    db.close();

    const service = new WorkspaceService({
      summariesDbPath: dbPath,
      isWindowsPlatform: true,
      lsInspectImpl: async () => [],
    });

    const page1 = await service.listConversationsPage({ projectId: 'proj-1', pageSize: 2 });
    assert.equal(page1.autoSelectedConversationId, 'c-run-1');
    assert.deepEqual(page1.conversations.map((c) => c.id), ['c-run-1', 'c-idle-new']);
    assert.equal(page1.nextPageToken, 'sqlite_offset:2');

    const page2 = await service.listConversationsPage({
      projectId: 'proj-1',
      pageSize: 2,
      pageToken: page1.nextPageToken,
    });
    assert.deepEqual(page2.conversations.map((c) => c.id), ['c-idle-old']);
    assert.equal(page2.nextPageToken, '');

    const withArchived = await service.listConversationsPage({
      projectId: 'proj-1',
      pageSize: 10,
      includeArchived: true,
    });
    assert.equal(withArchived.conversations.some((c) => c.id === 'c-archived'), true);
    assert.equal(withArchived.conversations.some((c) => c.id === 'c-child'), false);

    // onlyArchived: true 仅返回已归档会话，绝不混入未归档会话
    const onlyArchived = await service.listConversationsPage({
      projectId: 'proj-1',
      pageSize: 10,
      includeArchived: true,
      onlyArchived: true,
    });
    assert.deepEqual(onlyArchived.conversations.map((c) => c.id), ['c-archived']);

    const unassignedPage = await service.listConversationsPage({
      projectId: UNASSIGNED_PROJECT_ID,
      pageSize: 10,
    });
    assert.deepEqual(
      unassignedPage.conversations.map((c) => c.id),
      ['u-outside', 'u-cli', 'u-empty']
    );
    assert.equal(unassignedPage.autoSelectedConversationId, 'u-outside');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('workspace-service: 同路径项目自动去重、过滤 sidecar 并按 4 种方式正确排序且可联合查会话', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gb-ws-dedup-sort-'));
  try {
    const projDir = join(root, 'config', 'projects');
    const dbDir = join(root, 'antigravity');
    mkdirSync(projDir, { recursive: true });
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'conversation_summaries.db');

    // 同一路径的两个重复项目 + 带编号后缀 + sidecar + 另外两个项目
    writeFileSync(
      join(projDir, 'dup-old.json'),
      JSON.stringify({
        id: 'dup-old',
        name: 'my_app 18',
        projectResources: { resources: [{ gitFolder: { folderUri: 'file:///D:/work/my_app' } }] },
      })
    );
    writeFileSync(
      join(projDir, 'dup-new.json'),
      JSON.stringify({
        id: 'dup-new',
        name: 'my_app 25',
        projectResources: { resources: [{ gitFolder: { folderUri: 'file:///d:/work/my_app/' } }] },
      })
    );
    writeFileSync(
      join(projDir, 'zebra.json'),
      JSON.stringify({
        id: 'proj-zebra',
        name: 'Zebra Tool',
        projectResources: { resources: [{ folder: { folderUri: 'file:///D:/work/zebra' } }] },
      })
    );
    writeFileSync(
      join(projDir, 'alpha.json'),
      JSON.stringify({
        id: 'proj-alpha',
        name: 'Alpha Empty',
        projectResources: { resources: [{ folder: { folderUri: 'file:///D:/work/alpha' } }] },
      })
    );
    writeFileSync(
      join(projDir, 'sidecar-swarm.json'),
      JSON.stringify({
        id: 'sidecar-swarm',
        name: 'swarm/swarm_board',
        sidecar: { sidecarId: 'swarm/swarm_board' },
      })
    );

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        project_id TEXT,
        status TEXT,
        not_fully_idle INTEGER DEFAULT 0,
        parent_conversation_id TEXT DEFAULT '',
        last_modified_time TEXT
      );
      CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title, archived UNINDEXED);
    `);
    const ins = db.prepare(`
      INSERT INTO conversation_summaries
      (conversation_id, title, preview, project_id, status, not_fully_idle, parent_conversation_id, last_modified_time)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // dup-old 有较旧对话，dup-new 有最新对话，Zebra 有中间对话，Alpha 无对话
    ins.run('c-dup-1', 'Dup Chat 1', 'p1', 'dup-old', 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-01T10:00:00Z');
    ins.run('c-dup-2', 'Dup Chat 2', 'p2', 'dup-new', 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-07T08:00:00Z');
    ins.run('c-zebra', 'Zebra Chat', 'p3', 'proj-zebra', 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-05T10:00:00Z');
    db.close();

    // 默认 recent_desc：过滤 sidecar，同路径合并，干净名称去编号，最近对话排前面
    const byRecentDesc = await listLocalProjects(root, { summariesDbPath: dbPath, isWindowsPlatform: true });
    const realDesc = byRecentDesc.filter((p) => !p.isVirtualUnassigned);
    assert.equal(realDesc.length, 3);
    assert.equal(realDesc[0].id, 'dup-new');
    assert.equal(realDesc[0].name, 'my_app');
    assert.deepEqual([...realDesc[0].projectIds].sort(), ['dup-new', 'dup-old']);
    assert.deepEqual(realDesc.map((p) => p.name), ['my_app', 'Zebra Tool', 'Alpha Empty']);
    assert.equal(byRecentDesc[byRecentDesc.length - 1].isVirtualUnassigned, true);

    // 对话时间升序：有对话按旧->新，无对话放后面
    const byRecentAsc = sortWorkspaceProjects(byRecentDesc, 'recent_asc');
    assert.deepEqual(
      byRecentAsc.filter((p) => !p.isVirtualUnassigned).map((p) => p.name),
      ['Zebra Tool', 'my_app', 'Alpha Empty']
    );

    // 名称升/降序
    assert.deepEqual(
      sortWorkspaceProjects(byRecentDesc, 'name_asc').filter((p) => !p.isVirtualUnassigned).map((p) => p.name),
      ['Alpha Empty', 'my_app', 'Zebra Tool']
    );
    assert.deepEqual(
      sortWorkspaceProjects(byRecentDesc, 'name_desc').filter((p) => !p.isVirtualUnassigned).map((p) => p.name),
      ['Zebra Tool', 'my_app', 'Alpha Empty']
    );

    // 查询合并后项目能一次拉出 dup-old 与 dup-new 下的全部对话
    const service = new WorkspaceService({
      geminiDir: root,
      summariesDbPath: dbPath,
      isWindowsPlatform: true,
      lsInspectImpl: async () => [],
    });
    const mergedPage = await service.listConversationsPage({ projectId: 'dup-new' });
    assert.deepEqual(mergedPage.conversations.map((c) => c.id), ['c-dup-2', 'c-dup-1']);

    // 原先无对话的 proj-alpha 在创建新会话后（即使 SQLite 尚未落盘），listProjects('recent_desc') 应立即将其置顶
    const expectedLsExe = resolveBundleLayout(applicationTarget().appPath).languageServerPath;
    const liveService = new WorkspaceService({
      geminiDir: root,
      summariesDbPath: dbPath,
      isWindowsPlatform: true,
      lsInspectImpl: async () => [
        {
          pid: 23456,
          exePath: expectedLsExe,
          cmdLine: `"${expectedLsExe}"`,
          ports: [54419],
          csrfToken: 'test-csrf',
        },
      ],
      rpcFetchImpl: async (_p, _port, path, _csrf, body) => {
        const req = JSON.parse(body || '{}');
        if (path.endsWith('/CreateConversation')) {
          return {
            conversation: {
              id: 'conv-alpha-fresh',
              metadata: { projectId: req.projectId, createTime: '2026-12-08T01:00:00Z' },
              annotations: {},
              state: { summary: '', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-08T01:00:00Z' },
            },
          };
        }
        return { trajectorySummaries: {} };
      },
    });
    const beforeCreate = (await liveService.listProjects('recent_desc')).filter((p) => !p.isVirtualUnassigned);
    assert.equal(beforeCreate[beforeCreate.length - 1].id, 'proj-alpha');
    await liveService.createConversation({ projectId: 'proj-alpha' });
    const afterCreate = (await liveService.listProjects('recent_desc')).filter((p) => !p.isVirtualUnassigned);
    assert.equal(afterCreate[0].id, 'proj-alpha');

    // 当 SQLite 或 recentCreated 仍为 UUID 占位标题时，自动融合 GetAllCascadeTrajectories 的实时 summary 与 RUNNING 状态
    const renamedService = new WorkspaceService({
      geminiDir: root,
      summariesDbPath: dbPath,
      isWindowsPlatform: true,
      lsInspectImpl: async () => [
        {
          pid: 23457,
          exePath: expectedLsExe,
          cmdLine: `"${expectedLsExe}"`,
          ports: [54420],
          csrfToken: 'test-csrf-2',
        },
      ],
      rpcFetchImpl: async (_p, _port, path, _csrf, body) => {
        const req = JSON.parse(body || '{}');
        if (path.endsWith('/CreateConversation')) {
          return {
            conversation: {
              id: 'conv-uuid-placeholder',
              metadata: { projectId: req.projectId, createTime: '2026-12-08T02:00:00Z' },
              annotations: {},
              state: { summary: '', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-08T02:00:00Z' },
            },
          };
        }
        if (path.endsWith('/GetAllCascadeTrajectories')) {
          return {
            trajectorySummaries: {
              'conv-uuid-placeholder': {
                status: 'CASCADE_RUN_STATUS_RUNNING',
                summary: 'Auto Generated Session Title',
                lastModifiedTime: '2026-12-08T02:01:00Z',
              },
            },
          };
        }
        return { trajectorySummaries: {} };
      },
    });
    const createdPlaceholder = await renamedService.createConversation({ projectId: 'proj-alpha' });
    assert.equal(createdPlaceholder.title, 'conv-uuid-placeholder');
    const refreshedAlpha = await renamedService.listConversationsPage({ projectId: 'proj-alpha', pageSize: 10 });
    assert.equal(refreshedAlpha.conversations[0].id, 'conv-uuid-placeholder');
    assert.equal(refreshedAlpha.conversations[0].title, 'Auto Generated Session Title');
    assert.equal(refreshedAlpha.conversations[0].isRunning, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('workspace-service: 归档与快速取消归档已落盘的新建会话时绝不退化为 ID 占位标题', async () => {
  const root = mkdtempSync(join(tmpdir(), 'gb-ws-archive-title-'));
  try {
    const dbDir = join(root, 'antigravity');
    mkdirSync(dbDir, { recursive: true });
    const dbPath = join(dbDir, 'conversation_summaries.db');

    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        project_id TEXT,
        status TEXT,
        not_fully_idle INTEGER DEFAULT 0,
        parent_conversation_id TEXT DEFAULT '',
        last_modified_time TEXT
      );
      CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title, archived UNINDEXED);
    `);
    db.close();

    const expectedLsExe = resolveBundleLayout(applicationTarget().appPath).languageServerPath;
    let remoteArchived = false;
    const service = new WorkspaceService({
      geminiDir: root,
      summariesDbPath: dbPath,
      isWindowsPlatform: true,
      lsInspectImpl: async () => [
        {
          pid: 34567,
          exePath: expectedLsExe,
          cmdLine: `"${expectedLsExe}"`,
          ports: [54421],
          csrfToken: 'test-csrf-archive',
        },
      ],
      rpcFetchImpl: async (_p, _port, path, _csrf, body) => {
        const req = JSON.parse(body || '{}');
        if (path.endsWith('/CreateConversation')) {
          return {
            conversation: {
              id: 'conv-arch-1',
              metadata: { projectId: req.projectId, createTime: '2026-12-08T03:00:00Z' },
              annotations: {},
              state: { summary: '', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-08T03:00:00Z' },
            },
          };
        }
        if (path.endsWith('/UpdateConversation')) {
          if (typeof req?.annotations?.archived === 'boolean') {
            remoteArchived = req.annotations.archived;
          }
          return {
            conversation: {
              id: req.conversationId,
              metadata: { projectId: 'proj-arch', createTime: '2026-12-08T03:00:00Z' },
              annotations: { title: 'Archive Regression Chat', archived: remoteArchived },
              state: { summary: 'Archive Regression Chat', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-08T03:05:00Z' },
            },
          };
        }
        return { trajectorySummaries: {} };
      },
    });

    // 1. 新建会话（初始 title 为 ID）
    const created = await service.createConversation({ projectId: 'proj-arch' });
    assert.equal(created.title, 'conv-arch-1');

    // 2. 服务端将其写入 SQLite 并生成真实标题
    const dbWrite = new DatabaseSync(dbPath);
    dbWrite
      .prepare(
        'INSERT INTO conversation_summaries (conversation_id, title, preview, project_id, status, not_fully_idle, parent_conversation_id, last_modified_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      )
      .run('conv-arch-1', 'Archive Regression Chat', 'Archive Regression Chat', 'proj-arch', 'CASCADE_RUN_STATUS_IDLE', 0, '', '2026-12-08T03:05:00Z');
    dbWrite.prepare('INSERT INTO conversations_fts (conversation_id, title, archived) VALUES (?, ?, ?)').run('conv-arch-1', 'Archive Regression Chat', 0);
    dbWrite.close();

    // 3. 点击归档并同步 FTS archived=1：默认列表必须彻底隐藏，绝不能用 recentCreatedByProject 里的 ID 旧快照补回
    await service.updateConversation({ conversationId: 'conv-arch-1', annotations: { archived: true } });
    const dbArch = new DatabaseSync(dbPath);
    dbArch.prepare('DELETE FROM conversations_fts WHERE conversation_id = ?').run('conv-arch-1');
    dbArch.prepare('INSERT INTO conversations_fts (conversation_id, title, archived) VALUES (?, ?, ?)').run('conv-arch-1', 'Archive Regression Chat', 1);
    dbArch.close();

    const defaultAfterArchive = await service.listConversationsPage({ projectId: 'proj-arch', includeArchived: false });
    assert.equal(defaultAfterArchive.conversations.length, 0);

    const archivedView = await service.listConversationsPage({ projectId: 'proj-arch', includeArchived: true, onlyArchived: true });
    assert.equal(archivedView.conversations.length, 1);
    assert.equal(archivedView.conversations[0].title, 'Archive Regression Chat');
    assert.equal(archivedView.conversations[0].archived, true);

    // 4. 在 5 秒 archivedCache 窗口内立即取消归档（即便 FTS 尚未更新回 0），也应立即恢复显示且保留真实标题
    await service.updateConversation({ conversationId: 'conv-arch-1', annotations: { archived: false } });
    const afterUnarchive = await service.listConversationsPage({ projectId: 'proj-arch', includeArchived: false });
    assert.equal(afterUnarchive.conversations.length, 1);
    assert.equal(afterUnarchive.conversations[0].title, 'Archive Regression Chat');
    assert.equal(afterUnarchive.conversations[0].archived, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

