import { decodeScopedKey } from './candidates.js';
import { access, open, readdir, lstat } from 'node:fs/promises';
import { watch, type FSWatcher, type Stats } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { normalizeText as normalize } from './bundle.js';
import { bt, getActiveLocale } from './i18n.js';
import { isOwnedByCurrentUser, safeOpenFlagsNoFollow } from './platform/index.js';
import {
  compareLayers,
  validateEntries,
  migrateLegacyIncrementalDictionaries,
  INCREMENTAL_DICTIONARY_FILE,
  incrementalDictionaryPath,
  readIncrementalEntries,
  removeIncrementalEntries,
  removeIncrementalBatch,
  restoreIncrementalSnapshot,
} from './dictionary-incremental.js';
import type {
  IncrementalSnapshot,
  IncrementalRemovalOptions,
  IncrementalRemoval,
  IncrementalBatch,
} from './dictionary-incremental.js';

import type { DeclarativeTemplateRule, Dictionary } from './dictionary-types.js';
export type { DeclarativeTemplateRule, Dictionary };
export {
  compareLayers,
  validateEntries,
  migrateLegacyIncrementalDictionaries,
  INCREMENTAL_DICTIONARY_FILE,
  incrementalDictionaryPath,
  readIncrementalEntries,
  removeIncrementalEntries,
  removeIncrementalBatch,
  restoreIncrementalSnapshot,
};
export type {
  IncrementalSnapshot,
  IncrementalRemovalOptions,
  IncrementalRemoval,
  IncrementalBatch,
};
export type LayerCounts = { builtin:number; incremental:number; personal:number };
export function sourceCategory(source:string):keyof LayerCounts { return source.endsWith('个人覆盖.json') ? 'personal' : source.includes('增量补全') ? 'incremental' : (source.startsWith('内置') || source.startsWith('Built-in') || source.startsWith('远端') || source.startsWith('Remote') || source.startsWith(bt('dictionary.source.builtin')) || source.startsWith(bt('dictionary.source.remote'))) ? 'builtin' : 'personal'; }
export type LayeredDictionary = {
  dictionary: Dictionary;
  /** 被更高层覆盖的词条，供覆盖率报告与发布门禁核对，不静默吞掉 */
  overrode: { key: string; from: string; to: string }[];
  files: string[];
  sources: Record<string, string>;
};

function isRepeatableBraceQuantifier(tail: string): boolean {
  const m = tail.match(/^\{(\d+)(?:,(\d*))?\}/);
  if (!m) return false;
  if (m[2] === undefined) return Number(m[1]) >= 2;
  if (m[2] === '') return true;
  return Number(m[2]) >= 2;
}

export function hasNestedQuantifiedGroup(pattern: string): boolean {
  const groupState: Array<{ quantified: boolean; alternated: boolean }> = [];
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === '\\') {
      const escaped = pattern[i + 1] ?? '';
      if (!inCharClass) {
        if ((escaped >= '1' && escaped <= '9') || (escaped === 'k' && pattern[i + 2] === '<')) {
          return true;
        }
      }
      i++;
      continue;
    }
    if (ch === '[') { inCharClass = true; continue; }
    if (ch === ']' && inCharClass) { inCharClass = false; continue; }
    if (inCharClass) continue;
    if (ch === '(') {
      if (
        pattern[i + 1] === '?' &&
        (pattern[i + 2] === '=' ||
          pattern[i + 2] === '!' ||
          (pattern[i + 2] === '<' && (pattern[i + 3] === '=' || pattern[i + 3] === '!')))
      ) {
        return true;
      }
      groupState.push({ quantified: false, alternated: false });
    } else if (ch === '|') {
      if (groupState.length > 0) {
        groupState[groupState.length - 1]!.alternated = true;
      }
    } else if (ch === ')') {
      const state = groupState.pop() ?? { quantified: false, alternated: false };
      const next = pattern[i + 1] ?? '';
      const outerRepeats =
        next === '+' ||
        next === '*' ||
        (next === '{' && isRepeatableBraceQuantifier(pattern.slice(i + 1)));
      const outerOptional = next === '?';
      if (state.quantified && (outerRepeats || outerOptional)) return true;
      if (state.alternated && outerRepeats) return true;
      if ((state.quantified || outerRepeats) && groupState.length > 0) {
        groupState[groupState.length - 1]!.quantified = true;
      }
      if (state.alternated && groupState.length > 0) {
        groupState[groupState.length - 1]!.alternated = true;
      }
    } else if (
      (ch === '+' || ch === '*' || (ch === '{' && isRepeatableBraceQuantifier(pattern.slice(i))))
      && groupState.length > 0
    ) {
      groupState[groupState.length - 1]!.quantified = true;
    }
  }
  return false;
}

export function validateTemplateRules(data: unknown): DeclarativeTemplateRule[] {
  const rawList = Array.isArray(data)
    ? data
    : data && typeof data === 'object' && Array.isArray((data as { rules?: unknown }).rules)
    ? (data as { rules: unknown[] }).rules
    : [];
  const out: DeclarativeTemplateRule[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const candidate = item as Record<string, unknown>;
    const key = typeof candidate.key === 'string' ? normalize(candidate.key) : '';
    const pattern = typeof candidate.pattern === 'string' ? candidate.pattern : '';
    const flags = typeof candidate.flags === 'string' ? candidate.flags : 'i';
    const replacement = typeof candidate.replacement === 'string' ? candidate.replacement : '';
    if (!key || key.length > 240 || !pattern || pattern.length > 320 || !pattern.startsWith('^') || !replacement || replacement.length > 400) continue;
    if (!/^[iu]*$/.test(flags)) continue;
    if (hasNestedQuantifiedGroup(pattern) || /(\([^)]*[+*][^)]*\))[+*?]/.test(pattern)) continue;
    if (!/\{\d+\}/.test(key) && candidate.inlineOnly !== true && /\{\d+\}/.test(replacement)) continue;
    try {
      new RegExp(pattern, flags);
      out.push({
        key,
        pattern,
        flags,
        replacement,
        ...(typeof candidate.inlineOnly === 'boolean' ? { inlineOnly: candidate.inlineOnly } : {}),
      });
      if (out.length >= 256) break;
    } catch {}
  }
  return out;
}

export function dictionaryFromEntries(entries: Record<string, string>, templateRules?: DeclarativeTemplateRule[]): Dictionary {
  const sorted = Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b)));
  const cleanRules = templateRules && templateRules.length > 0 ? templateRules : undefined;
  const hashPayload = cleanRules ? JSON.stringify({ entries: sorted, templateRules: cleanRules }) : JSON.stringify(sorted);
  return {
    schema: 1,
    version: createHash('sha256').update(hashPayload).digest('hex').slice(0, 16),
    entries: sorted,
    ...(cleanRules ? { templateRules: cleanRules } : {}),
  };
}

/**
 * 词典分层加载：`base.json` 是历史积累层，`<应用版本>.json` 是针对某个版本的层，用户目录最高。
 * 后加载的层覆盖先加载的层——这正是"新版本新增一批译文"该有的语义。
 *
 * 旧实现遇到跨文件重复键直接抛错，后果是"新版本词典只要与 base 撞任意一个键，
 * 整份词典加载失败、新词一条都不生效"。覆盖是预期行为，因此这里允许覆盖，
 * 但把每一次覆盖记进 `overrode`，让覆盖率报告与发布门禁能核对，而不是静默吞掉。
 */
const TEMPLATE_RULES_FILE = 'template-rules.json';
const MAX_LAYER_FILE_CACHE_ENTRIES = 32;
const layerFileCache = new Map<string, { mtimeMs: number; size: number; ino: number; dev: number; validated: Record<string, string> }>();

function setLayerFileCacheEntry(filePath: string, entry: { mtimeMs: number; size: number; ino: number; dev: number; validated: Record<string, string> }): void {
  layerFileCache.delete(filePath);
  if (layerFileCache.size >= MAX_LAYER_FILE_CACHE_ENTRIES) {
    const oldest = layerFileCache.keys().next().value;
    if (oldest !== undefined) layerFileCache.delete(oldest);
  }
  layerFileCache.set(filePath, entry);
}

async function readSafeDictionaryFile(
  filePath: string,
  file: string,
  maxBytes: number,
  checkOwner: boolean,
): Promise<{ content: string; stat: Stats }> {
  const st = await lstat(filePath);
  if (st.isSymbolicLink() || !st.isFile() || (checkOwner && !isOwnedByCurrentUser(st))) {
    throw new Error(bt('files.refuse_non_user_file'));
  }
  if (st.size > maxBytes) {
    throw new Error(bt('dictionary.err.size_limit', { file }));
  }
  const fh = await open(filePath, safeOpenFlagsNoFollow());
  try {
    const fst = await fh.stat();
    if (!fst.isFile() || fst.dev !== st.dev || fst.ino !== st.ino || (checkOwner && !isOwnedByCurrentUser(fst))) {
      throw new Error(bt('files.refuse_non_user_file'));
    }
    if (fst.size > maxBytes) {
      throw new Error(bt('dictionary.err.size_limit', { file }));
    }
    const content = await fh.readFile('utf8');
    if (content.length > maxBytes || Buffer.byteLength(content, 'utf8') > maxBytes) {
      throw new Error(bt('dictionary.err.size_limit', { file }));
    }
    return { content, stat: fst };
  } finally {
    await fh.close();
  }
}

export async function loadDictionaryLayers(baseDir: string, userDir?: string,targetVersion?:string,remoteLayer?:Record<string,string>): Promise<LayeredDictionary> {
  const entries: Record<string, string> = Object.create(null);
  const templateRuleByKey = new Map<string, DeclarativeTemplateRule>();
  const owner = new Map<string, { file: string; dir: string }>();
  const overrode: { key: string; from: string; to: string }[] = [];
  const files: string[] = [];
  const personalGlobals=new Set<string>();
  const userOverrideEntries: Record<string, string> = Object.create(null);
  const sources: Record<string, string> = Object.create(null);
  for (const dir of userDir ? [baseDir, userDir] : [baseDir]) {
    const checkOwner = Boolean(userDir && dir === userDir);
    const names = (await readdir(dir)).filter(name => name.endsWith('.json')).sort(compareLayers);
    for (const file of names) {
      if (file.toLowerCase() === TEMPLATE_RULES_FILE) {
        const rulePath = join(dir, file);
        const { content: ruleContent } = await readSafeDictionaryFile(rulePath, file, 512_000, checkOwner);
        let ruleData: unknown;
        try { ruleData = JSON.parse(ruleContent); } catch { throw new Error(bt('dictionary.err.invalid_json', { file })); }
        for (const rule of validateTemplateRules(ruleData)) {
          templateRuleByKey.delete(rule.key);
          templateRuleByKey.set(rule.key, rule);
        }
        files.push(file);
        continue;
      }
      const version=file.match(/^(?:增量补全-)?(\d+\.\d+\.\d+)\.json$/)?.[1];
      if(targetVersion&&version&&compareLayers(version+'.json',targetVersion+'.json')>0)continue;
      const filePath = join(dir, file);
      const st = await lstat(filePath);
      if (st.isSymbolicLink() || !st.isFile() || (checkOwner && !isOwnedByCurrentUser(st))) {
        throw new Error(bt('files.refuse_non_user_file'));
      }
      if (st.size > 2_000_000) {
        throw new Error(bt('dictionary.err.size_limit', { file }));
      }
      const cached = layerFileCache.get(filePath);
      let validated: Record<string, string>;
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino && cached.dev === st.dev) {
        setLayerFileCacheEntry(filePath, cached);
        validated = cached.validated;
      } else {
        const { content, stat: fst } = await readSafeDictionaryFile(filePath, file, 2_000_000, checkOwner);
        let data: unknown;
        try { data = JSON.parse(content); } catch { throw new Error(bt('dictionary.err.invalid_json', { file })); }
        validated = validateEntries(data, file);
        /* 同一个文件里出现重复 JSON 键属于写错（JSON.parse 会静默保留最后一个），必须拦下；
           跨文件重复是分层覆盖，允许。 */
        const seen = new Set<string>();
        for (const match of content.matchAll(/("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*")/g)) {
          const key = normalize(JSON.parse(match[1]!));
          if (seen.has(key)) throw new Error(bt('dictionary.err.duplicate_json_key', { file }));
          seen.add(key);
        }
        setLayerFileCacheEntry(filePath, { mtimeMs: fst.mtimeMs, size: fst.size, ino: fst.ino, dev: fst.dev, validated });
      }
      if(dir===userDir&&file==='个人覆盖.json')for(const key of Object.keys(validated))if(!decodeScopedKey(key))personalGlobals.add(key.toLowerCase());
      for (const [key, value] of Object.entries(validated)) {
        const previous = owner.get(key);
        if (previous && (previous.file !== file || previous.dir !== dir) && entries[key] !== value) {
          overrode.push({ key, from: previous.file, to: file });
        }
        sources[key] = `${dir === baseDir ? bt('dictionary.source.builtin') : bt('dictionary.source.personal')} · ${file}`;
        entries[key] = value;
        if (userDir && dir === userDir) {
          userOverrideEntries[key] = value;
        }
        owner.set(key, { file, dir });
      }
      files.push(file);
    }
    if (dir === baseDir && remoteLayer && Object.keys(remoteLayer).length > 0) {
      const validatedRemote = validateEntries(remoteLayer, 'remote-base.json');
      const remoteFile = 'remote-base.json';
      const remoteLabel = bt('dictionary.source.remote');
      for (const [key, value] of Object.entries(validatedRemote)) {
        const previous = owner.get(key);
        if (previous && (previous.file !== remoteFile || previous.dir !== 'remote') && entries[key] !== value) {
          overrode.push({ key, from: previous.file, to: remoteFile });
        }
        sources[key] = `${remoteLabel} · ${remoteFile}`;
        entries[key] = value;
        owner.set(key, { file: remoteFile, dir: 'remote' });
      }
      files.push(remoteFile);
    }
  }
  for(const key of Object.keys(entries)){const context=decodeScopedKey(key);if(context&&personalGlobals.has(context.key.toLowerCase())&&!sources[key]?.endsWith('个人覆盖.json')){delete entries[key];delete sources[key];}}
  const mergedRules = templateRuleByKey.size > 0 ? [...templateRuleByKey.values()] : undefined;
  const dictionary = dictionaryFromEntries(entries, mergedRules);
  if (Object.keys(userOverrideEntries).length > 0) {
    dictionary.userOverrideEntries = userOverrideEntries;
  }
  if (personalGlobals.size > 0) {
    dictionary.personalGlobalKeys = [...personalGlobals];
  }
  return { dictionary, overrode, files, sources };
}

export async function resolveDictionaryForLocale(baseDir: string, locale: string): Promise<{ baseDir: string; hasTargetDictionary: boolean }> {
  const normalized = locale.trim();
  if (!normalized || normalized === 'en') {
    return { baseDir, hasTargetDictionary: false };
  }
  const localizedDir = join(baseDir, normalized);
  try {
    await access(join(localizedDir, 'base.json'));
    return { baseDir: localizedDir, hasTargetDictionary: true };
  } catch {
    if (normalized === 'zh-Hans' || normalized === 'zh') {
      return { baseDir, hasTargetDictionary: true };
    }
    return { baseDir, hasTargetDictionary: false };
  }
}

export async function loadDictionary(baseDir: string, userDir?: string,targetVersion?:string): Promise<Dictionary> {
  return (await loadDictionaryLayers(baseDir, userDir,targetVersion)).dictionary;
}

export class DictionaryStore extends EventEmitter {
  baseDir: string;
  current?: Dictionary;
  lastError?: string;
  sources: Record<string,string> = {};
  layerCounts: LayerCounts | null = null;
  private acceptLayers(layered:LayeredDictionary) {
    this.sources = layered.sources; const counts:LayerCounts = {builtin:0,incremental:0,personal:0};
    for(const source of Object.values(layered.sources)) counts[sourceCategory(source)]++;
    this.layerCounts = counts;
  }
  private watchers: FSWatcher[] = [];
  private timer?: NodeJS.Timeout;
  private closed = false;
  targetVersion?:string;
  /**
   * 切换目标版本并重载词典。**尝试过重载但失败时抛错并回滚 targetVersion**：
   * 调用方可以继续使用上一份有效词典，但不会把失败当成“已切换成功”，也不会静默拿到旧词典。
   * 版本未变化时不重载（启动时已用 fallback 降级的情况由 lastError + 'invalid' 事件上报，不在这里重复抛错，
   * 否则会破坏“损坏词典仍保持连接/最后有效词典”的既有恢复路径）。
   */
  async selectVersion(version:string):Promise<Dictionary>{
    const next=version==='fixture'?undefined:(version.match(/^(\d+\.\d+\.\d+)/)?.[1]??undefined);
    const run=this.chain.then(async ():Promise<Dictionary>=>{
      if(next===this.targetVersion){
        if(!this.current)throw new Error(bt('dictionary.err.not_ready'));
        return this.current;
      }
      if(this.deferred){
        this.targetVersion=next;
        if(!this.current)throw new Error(bt('dictionary.err.not_ready'));
        return this.current;
      }
      const previous=this.targetVersion;
      this.targetVersion=next;
      await this.reloadInternal();
      if(this.lastError){
        /* 回滚到上一次成功的目标版本；失败由抛出的错误显式暴露，current/layerCounts 保持上一份有效值。 */
        this.targetVersion=previous;
        throw new Error(bt('dictionary.err.load_version_failed', { version, error: this.lastError }));
      }
      if(!this.current){this.targetVersion=previous;throw new Error(bt('dictionary.err.not_ready'));}
      return this.current;
    });
    this.chain=run.then(()=>undefined,()=>undefined);
    return run;
  }
  /**
   * 不抛错的版本切换：显式返回 ok:false + error，同时给出仍可用的上一份有效词典。
   * 即便返回 ok:true，若当前词典仍处于降级状态也会带 `degraded` 原因，不会静默。
   */
  async selectVersionResult(version:string):Promise<
    | { ok:true; requestedVersion:string; targetVersion?:string; dictionary:Dictionary; degraded?:string }
    | { ok:false; requestedVersion:string; targetVersion?:string; error:string; dictionary:Dictionary }
  >{
    try{
      const dictionary=await this.selectVersion(version);
      return { ok:true, requestedVersion:version, targetVersion:this.targetVersion, dictionary, ...(this.lastError?{degraded:this.lastError}:{}) };
    }catch(error){
      if(!this.current)throw error; // 连上一份有效词典都没有时不能伪造成 ok:false 的“可降级”结果
      return { ok:false, requestedVersion:version, targetVersion:this.targetVersion, error:(error as Error).message, dictionary:this.current };
    }
  }
  /** 重载词典，失败时抛错（与只记录 lastError 的 reload() 并存，供需要显式失败语义的调用方使用）。 */
  async reloadStrict():Promise<void>{
    await this.reload();
    if(this.lastError)throw new Error(bt('dictionary.err.reload_failed', { error: this.lastError }));
  }
  private chain: Promise<void> = Promise.resolve();
  private sourceLocale = getActiveLocale();
  private started = false;
  private deferred = false;
  private deferredFallbackLoader?: () => Promise<Dictionary | undefined>;
  private remoteLayer?: Record<string, string>;
  constructor(baseDir: string, readonly userDir?: string) { super(); this.baseDir = baseDir; }
  get isLoaded(): boolean { return this.started && !this.deferred; }
  setInitialRemoteLayer(entries: Record<string, string> | null | undefined): void {
    this.remoteLayer = entries && Object.keys(entries).length > 0 ? { ...entries } : undefined;
  }
  async setRemoteLayer(entries: Record<string, string> | null | undefined): Promise<void> {
    const run = this.chain.then(async (): Promise<void> => {
      const prevRemoteLayer = this.remoteLayer;
      this.remoteLayer = entries && Object.keys(entries).length > 0 ? { ...entries } : undefined;
      if (this.deferred) return;
      await this.reloadInternal();
      if (this.lastError) {
        const errorMessage = this.lastError;
        this.remoteLayer = prevRemoteLayer;
        await this.reloadInternal();
        throw new Error(bt('dictionary.err.reload_failed', { error: errorMessage }));
      }
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
  private setupWatchers(): void {
    for (const watcher of this.watchers) {
      try { watcher.close(); } catch {}
    }
    this.watchers = [];
    if (this.closed) return;
    for (const dir of (this.userDir ? [this.baseDir, this.userDir] : [this.baseDir])) {
      const watcher = watch(dir, () => {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.reload(), 150);
        this.timer.unref?.();
      });
      watcher.unref?.();
      watcher.on('error', () => this.emit('invalid', bt('dictionary.err.watcher_failed')));
      this.watchers.push(watcher);
    }
  }
  async setBaseDir(nextBaseDir: string, remoteLayer?: Record<string, string> | null): Promise<void> {
    const run = this.chain.then(async (): Promise<void> => {
      const activeLocale = getActiveLocale();
      const dirChanged = nextBaseDir !== this.baseDir;
      const remoteChanged = remoteLayer !== undefined;
      if (!dirChanged && !remoteChanged && activeLocale === this.sourceLocale) return;
      this.baseDir = nextBaseDir;
      this.sourceLocale = activeLocale;
      if (remoteLayer !== undefined) {
        this.remoteLayer = remoteLayer && Object.keys(remoteLayer).length > 0 ? { ...remoteLayer } : undefined;
      }
      if (dirChanged && this.started && !this.deferred && !this.closed) {
        this.setupWatchers();
      }
      if (this.deferred) return;
      await this.reloadInternal();
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
  /**
   * 惰性空占位启动（用于关闭汉化 / 英文模式冷启动）：
   * 零磁盘词典解析、零用户目录迁移、零 fs.watch 句柄与二次重载，直到首次真正需要词典时再调用 ensureLoaded()。
   */
  startDeferred(fallbackLoader?: () => Promise<Dictionary | undefined>): Dictionary {
    const empty = dictionaryFromEntries({});
    this.current = empty;
    this.deferred = true;
    this.started = true;
    this.deferredFallbackLoader = fallbackLoader;
    this.lastError = undefined;
    this.acceptLayers({ dictionary: empty, overrode: [], files: [], sources: Object.create(null) });
    return empty;
  }
  async ensureLoaded(fallback?: Dictionary): Promise<Dictionary> {
    const run = this.chain.then(async (): Promise<Dictionary> => {
      if (!this.deferred && this.current) return this.current;
      const resolvedFallback = fallback ?? (await this.deferredFallbackLoader?.().catch(() => undefined));
      this.deferred = false;
      this.deferredFallbackLoader = undefined;
      await this.startInternal(resolvedFallback);
      return this.current!;
    });
    this.chain = run.then(() => undefined, () => undefined);
    return run;
  }
  async start(fallback?: Dictionary) {
    this.deferred = false;
    this.deferredFallbackLoader = undefined;
    await this.startInternal(fallback);
  }
  private async computeWatchedDirsSignature(): Promise<string> {
    const dirs = this.userDir ? [this.baseDir, this.userDir] : [this.baseDir];
    const parts: string[] = [];
    for (const dir of dirs) {
      try {
        const names = (await readdir(dir)).filter((n) => n.endsWith('.json')).sort();
        for (const name of names) {
          try {
            const st = await lstat(join(dir, name));
            parts.push(`${dir}/${name}:${st.size}:${Math.trunc(st.mtimeMs)}`);
          } catch {
            parts.push(`${dir}/${name}:err`);
          }
        }
      } catch {
        parts.push(`${dir}:missing`);
      }
    }
    return parts.join('|');
  }
  private async startInternal(fallback?: Dictionary) {
    if (this.userDir) await migrateLegacyIncrementalDictionaries(this.userDir);
    const startupSigBefore = await this.computeWatchedDirsSignature();
    try { const layered=await loadDictionaryLayers(this.baseDir,this.userDir,this.targetVersion,this.remoteLayer); this.current=layered.dictionary; this.acceptLayers(layered); }
    catch (error) {
      if (!fallback) throw error;
      const validRules = fallback.templateRules ? validateTemplateRules(fallback.templateRules) : undefined;
      this.current = dictionaryFromEntries(
        validateEntries(fallback.entries, bt('dictionary.label.valid_cache')),
        validRules
      );
      this.lastError = (error as Error).message;
      const fakeSources: Record<string, string> = Object.create(null);
      for (const k of Object.keys(this.current.entries)) fakeSources[k] = bt('dictionary.source.cache_entry');
      this.acceptLayers({ dictionary: this.current, overrode: [], files: [bt('dictionary.source.cache_file')], sources: fakeSources });
    }
    this.started = true;
    this.setupWatchers();
    // Reconcile once after registering native watchers, but skip full JSON re-parse when
    // watched .json files have identical (size, mtimeMs) fingerprints (avoids +20–28 MB V8 heap churn).
    this.timer = setTimeout(() => {
      void (async () => {
        if (this.closed) return;
        const sigAfter = await this.computeWatchedDirsSignature();
        if (sigAfter === startupSigBefore && !this.lastError) return;
        await this.reload();
      })();
    }, 150);
    this.timer.unref?.();
  }
  private async reloadInternal(): Promise<void> {
    if (this.closed) return;
    if (this.deferred) {
      const resolvedFallback = await this.deferredFallbackLoader?.().catch(() => undefined);
      this.deferred = false;
      this.deferredFallbackLoader = undefined;
      await this.startInternal(resolvedFallback);
      if (!this.closed && this.current) this.emit('updated', this.current);
      return;
    }
    try {
      const layered = await loadDictionaryLayers(this.baseDir, this.userDir, this.targetVersion, this.remoteLayer);
      const next = layered.dictionary;
      if (!this.closed) this.acceptLayers(layered);
      if (!this.closed && next.version !== this.current?.version) { this.current = next; this.emit('updated', next); }
      if (!this.closed) { this.lastError = undefined; this.emit('valid'); }
    } catch (error) {
      if (!this.closed) { this.lastError = (error as Error).message; this.emit('invalid', this.lastError); }
    }
  }
  reload(): Promise<void> {
    this.chain = this.chain.then(() => this.reloadInternal());
    return this.chain;
  }
  close() { this.closed = true; clearTimeout(this.timer); for (const watcher of this.watchers) watcher.close(); }
}
