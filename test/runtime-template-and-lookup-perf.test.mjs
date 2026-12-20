import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { createEngineTemplateRules } from '../runtime/engine-template-rules.js';
import { buildTemplateIndex } from '../runtime/engine-template-rules-core.js';

const MODEL_GROUP_LABEL = /^Models within this group:\s*(.+)$/i;

function makeRules() {
  return createEngineTemplateRules({
    nestedLabel: (s) => s,
    entryFor: (s) => s,
    normalize: (s) =>
      String(s || '')
        .replace(/\s+/g, ' ')
        .trim(),
    MODEL_GROUP_LABEL,
    isRelativeTimeBadge: () => true,
    isElapsedDurationNode: () => false,
  });
}

function linearMatchTemplate(rules, key, el = null) {
  const hasInlineSlot = /\{\d+\}/.test(key);
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (Boolean(rule.inlineOnly) !== hasInlineSlot) continue;
    const match = rule.pattern.exec(key);
    if (!match) continue;
    if (rule.guard && !rule.guard(el, match)) continue;
    const replaced = key.replace(rule.pattern, rule.replace);
    if (!hasInlineSlot && /\{\d+\}/.test(replaced)) continue;
    return { key: rule.key, replaced };
  }
  return undefined;
}

function indexedMatchTemplate(index, key, el = null) {
  const LEADING_ASCII_WORD_RE = /^([A-Za-z]+)(?=[^A-Za-z]|$)/;
  const hasInlineSlot = /\{\d+\}/.test(key);
  const bucket = hasInlineSlot ? index.inline : index.nonInline;
  const firstChar = key.charCodeAt(0);
  let primary = null;
  if (firstChar >= 48 && firstChar <= 57) {
    primary = bucket.digitRules;
  } else {
    const wm = LEADING_ASCII_WORD_RE.exec(key);
    if (wm) {
      primary = bucket.wordBuckets.get(wm[1].toLowerCase()) || null;
    } else if (key.length > 0) {
      primary = bucket.charBuckets.get(key[0]) || null;
    }
  }
  const lastChar = key.length > 0 ? key[key.length - 1].toLowerCase() : '';
  const secondary = lastChar ? bucket.suffixCharBuckets.get(lastChar) || null : null;
  const fallback = bucket.fallbackRules;
  let pi = 0;
  let si = 0;
  let fi = 0;
  const plen = primary ? primary.length : 0;
  const slen = secondary ? secondary.length : 0;
  const flen = fallback.length;
  while (pi < plen || si < slen || fi < flen) {
    const pIdx = pi < plen ? primary[pi].idx : Infinity;
    const sIdx = si < slen ? secondary[si].idx : Infinity;
    const fIdx = fi < flen ? fallback[fi].idx : Infinity;
    let entry;
    if (pIdx <= sIdx && pIdx <= fIdx) {
      entry = primary[pi++];
    } else if (sIdx <= fIdx) {
      entry = secondary[si++];
    } else {
      entry = fallback[fi++];
    }
    const rule = entry.rule;
    const match = rule.pattern.exec(key);
    if (!match) continue;
    if (rule.guard && !rule.guard(el, match)) continue;
    const replaced =
      typeof rule.replace === 'function' && match.index === 0 && match[0].length === key.length
        ? match.groups !== undefined
          ? rule.replace(...match, 0, key, match.groups)
          : rule.replace(...match, 0, key)
        : key.replace(rule.pattern, rule.replace);
    if (!hasInlineSlot && /\{\d+\}/.test(replaced)) continue;
    return { key: rule.key, replaced };
  }
  return undefined;
}

test('P5: buildTemplateIndex eliminates fallback scan and matches linear scan 100% across all rule families', () => {
  const rules = makeRules();
  const index = buildTemplateIndex(rules);
  assert.equal(index.nonInline.fallbackRules.length, 0, 'nonInline fallbackRules should be 0');
  assert.equal(index.inline.fallbackRules.length, 0, 'inline fallbackRules should be 0');

  const samples = [
    // Leading parenthesized groups & alternations
    'Gemini 2.5 Pro Weekly Limit',
    'Gemini 3.0 Flash Daily Limit',
    'Gemini 2.5 Pro Five Hour Limit',
    'Models within this group: Gemini 2.5 Pro',
    'Weekly limit, resets in 2d 3h',
    'Daily limit, resets in <1m',
    '5h limit, resets in 45m',
    'Thought for 12s',
    'Thinking for 1m 4s',
    '1d 2h 3m 4s',
    '2h 15m',
    '42s',
    '150ms',
    'Gemini models',
    'Claude and GPT models',
    'Sessions(',
    'Child Subagents (',
    'Generation Steps (',
    'Turns 1-5',
    'Turn 3–7',
    'This plugin in catalog may have looser code review. Review its contents before adding the bundle.',
    'These plugins in catalog may have looser code review. Review their contents before adding the bundle',
    'Resuming environment to load workspace-a',
    'Resume environment to load workspace-b',
    'File size exceeds 10 MB limit',
    'Total media size exceeds 25.5 MB limit',
    'This file exceeds the 10MB upload limit.',
    'The folder "docs" exceeds the 50MB upload limit',
    // Leading 1-letter word & contractions (straight and curly apostrophe)
    'A file already exists at /tmp/demo.txt.',
    "Couldn't connect to server-a",
    'Couldn’t connect to server-b',
    "Couldn't switch accounts: timeout",
    'Couldn’t disconnect remote-1: reset',
    "Couldn't load plugin configuration: invalid json",
    "Couldn't import cookies for 3 sites. Try again.",
    'Couldn’t import cookies for example.com. Try again',
    'Can\'t create this path — "foo" is a file, not a folder.',
    'Can’t create this path - “bar” is a file, not a folder',
    "You're signing in on workstation. Your sign-in stays on that machine.",
    'You’re in control — the agent has stopped. Finish in Chrome, then message the agent if you want it to continue.',
    // Leading symbols & parentheses
    '(5 steps)',
    '(1 comment)',
    '(Steps 1-4)',
    '(Step 2–3)',
    '⚠️ Failed to render LaTeX: bad token',
    '⚠️ Failed to render Mermaid diagram: syntax',
    '· verified by Google',
    ', expires tomorrow',
    // Suffix-anchored rules
    'Workspace A (Default)',
    'Old Project (Archived)',
    'Beta Feature (Experimental)',
    'MCP Server (disabled by admin)',
    'Dev Box [Remote]',
    'GitHub MCP, setup required',
    'Gemini 2.5 Pro · Context window',
    'Session Key: Expired',
    'Token: Invalid',
    'Status: Unknown',
    'Ubuntu Server (Remote)',
    'Build Runner (Cloud)',
    'Workspace, 2 grants',
    'Workspace, 1 grant',
    'Repo (2 folders were cloned before the failure).',
    'Repo (1 folder was cloned before the failure)',
    'Antigravity does not collect any of your prompts, content, or model responses but does collect general usage patterns such as feature adoption and active user counts ("product analytics"). Telemetry data will be handled in accordance with the Google Privacy Policy.',
    'Build step, error',
    'Speaker A, voice 2 of 5',
    'Rule X (excluded by current filter)',
    'Rule Y (incompatible with current filter)',
    'Editor — restore split view',
    'Legacy Plugin (Disabled)',
    'Subagent A has stopped; other agents keep working. The tab is yours until you select Done.',
    'Subagent B waits while you use its tab; other agents keep working. Select Done to hand the tab back.',
    // Inline rules
    'A {0} with the same folders exists.',
    'A similar {0} exists.',
    '({0} menu)',
    // Negative / non-matching inputs
    'Plain English text that should miss all template rules',
    'Unmatched (Other)',
    'Unmatched!',
    '123456',
    '',
  ];

  for (const sample of samples) {
    const expected = linearMatchTemplate(rules, sample);
    const actual = indexedMatchTemplate(index, sample);
    assert.deepEqual(actual, expected, `mismatch for sample: ${JSON.stringify(sample)}`);
  }
});

test('P3: executeSummariesLookup batches parent queries across chunks and prefers exact PK match with case-insensitive fallback', async (t) => {
  const { executeSummariesLookup } = await import('../dist/sqlite/summaries-lookup.js');
  const dir = await mkdtemp(join(tmpdir(), 'gb-summaries-p3-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const dbPath = join(dir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_parents (
      conversation_id TEXT PRIMARY KEY,
      parent_id TEXT NOT NULL
    );
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      parent_conversation_id TEXT,
      status TEXT
    );
  `);

  const mkUuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const parentLower = mkUuid(1);
  const parentUpper = mkUuid(2).toUpperCase();
  const childViaParentsExact = mkUuid(10);
  const childViaParentsUpperPk = mkUuid(11).toUpperCase();
  const childViaSummaryParent = mkUuid(12);
  const selfExactRunning = mkUuid(20);
  const selfUpperRunning = mkUuid(21).toUpperCase();
  const selfIdle = mkUuid(22);

  const insertParent = db.prepare('INSERT INTO conversation_parents (conversation_id, parent_id) VALUES (?, ?)');
  const insertSummary = db.prepare(
    'INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, status) VALUES (?, ?, ?)',
  );

  insertParent.run(childViaParentsExact, parentLower);
  insertParent.run(childViaParentsUpperPk, parentUpper);
  insertSummary.run(childViaParentsExact, null, 'DONE');
  insertSummary.run(childViaParentsUpperPk, null, 'RUNNING');
  insertSummary.run(childViaSummaryParent, parentUpper, 'COMPLETED');
  insertSummary.run(selfExactRunning, null, 'ACTIVE');
  insertSummary.run(selfUpperRunning, null, '2');
  insertSummary.run(selfIdle, null, 'IDLE');
  db.close();

  // Build >420 parent IDs to exercise chunked IN batching (>400 chunk size)
  const manyParents = [parentLower, parentUpper.toLowerCase()];
  for (let i = 100; i < 530; i++) {
    manyParents.push(mkUuid(i));
  }

  const res = executeSummariesLookup({
    dbPath,
    parentIds: manyParents,
    selfIds: [selfIdle],
  });
  assert.equal(res.foundTable, true);
  assert.deepEqual(
    res.childIds.sort(),
    [childViaParentsExact, childViaParentsUpperPk.toLowerCase(), childViaSummaryParent].sort(),
  );
  assert.deepEqual(res.terminalChildIds.sort(), [childViaParentsExact, childViaSummaryParent].sort());
  assert.deepEqual(res.runningChildIds, [childViaParentsUpperPk.toLowerCase()]);
  assert.equal(res.selfRunning, false);

  // Exact lowercase PK selfRunning check
  const resExactSelf = executeSummariesLookup({ dbPath, parentIds: [], selfIds: [selfExactRunning] });
  assert.equal(resExactSelf.selfRunning, true);

  // Uppercase PK fallback selfRunning check
  const resUpperSelf = executeSummariesLookup({ dbPath, parentIds: [], selfIds: [selfUpperRunning.toLowerCase()] });
  assert.equal(resUpperSelf.selfRunning, true);
});

test('P2: resolveBaseExtractedStrings caches by bundleSha256, evicts oldest, and recovers from corrupt cache', async (t) => {
  const { resolveBaseExtractedStrings, BUNDLE_EXTRACT_CACHE_VERSION } = await import(
    '../dist/controller/bundle-extract-cache.js'
  );
  const dir = await mkdtemp(join(tmpdir(), 'gb-bundle-cache-p2-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));

  const shaOf = (s) => createHash('sha256').update(s).digest('hex');
  const sha1 = shaOf('bundle-v1');
  let extractCalls = 0;
  const mockExtractor = (src) => {
    extractCalls++;
    return [{ text: `label:${src}`, kinds: ['jsx'], count: 1 }];
  };

  // Cold miss -> extracts & writes cache
  const first = await resolveBaseExtractedStrings(dir, sha1, 'bundle-v1', mockExtractor);
  assert.equal(extractCalls, 1);
  assert.deepEqual(first, [{ text: 'label:bundle-v1', kinds: ['jsx'], count: 1 }]);

  // Warm hit -> skips extractor completely
  const second = await resolveBaseExtractedStrings(dir, sha1, 'bundle-v1', mockExtractor);
  assert.equal(extractCalls, 1);
  assert.deepEqual(second, first);

  // Undefined stateDir -> bypasses disk cache cleanly
  const noDir = await resolveBaseExtractedStrings(undefined, sha1, 'bundle-v1', mockExtractor);
  assert.equal(extractCalls, 2);
  assert.deepEqual(noDir, first);

  // Eviction: write 4 more distinct hashes -> max 4 kept, oldest evicted
  for (let i = 2; i <= 5; i++) {
    await resolveBaseExtractedStrings(dir, shaOf(`bundle-v${i}`), `bundle-v${i}`, mockExtractor);
  }
  const cachePath = join(dir, 'cache', 'bundle-extract-v1.json');
  const disk = JSON.parse(await readFile(cachePath, 'utf8'));
  assert.equal(disk.version, BUNDLE_EXTRACT_CACHE_VERSION);
  assert.equal(disk.entries.length, 4);
  assert.equal(
    disk.entries.some((e) => e.sha === sha1),
    false,
  );

  // Corrupt cache -> recovers transparently without throwing
  await writeFile(cachePath, '{not-valid-json', 'utf8');
  const beforeCorrupt = extractCalls;
  const recovered = await resolveBaseExtractedStrings(dir, sha1, 'bundle-v1', mockExtractor);
  assert.equal(extractCalls, beforeCorrupt + 1);
  assert.deepEqual(recovered, first);
});
