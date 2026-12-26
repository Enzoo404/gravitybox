import { open, lstat, mkdir, readFile } from 'node:fs/promises';
import { renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { bt } from './i18n.js';
import { atomicRenameWithRetry, isOwnedByCurrentUser, isWindows, pathsEqual, unlinkWithRetry } from './platform/index.js';

export interface AtomicWriteOptions {
  durability?: 'strict' | 'relaxed';
  compact?: boolean;
}

/** Write completely before committing; cancellation and rename share one event-loop turn. */
export async function atomicText(path: string, text: string, signal?: AbortSignal, options?: AtomicWriteOptions): Promise<void> {
  const strict = options?.durability !== 'relaxed';
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info)) throw new Error(bt('files.refuse_non_user_file'));
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    signal?.throwIfAborted();
    const handle = await open(temp, 'wx', 0o600);
    try {
      await handle.writeFile(text);
      // fsync the payload before the rename: rename is atomic for the namespace, not for the data.
      if (strict) await handle.sync();
    } finally { await handle.close(); }
    signal?.throwIfAborted();
    if (isWindows()) {
      await atomicRenameWithRetry(temp, path, { signal });
    } else {
      renameSync(temp, path);
    }
    if (strict) {
      // Persist the directory entry as well, otherwise a power loss can roll the rename back.
      const dir = await open(dirname(path), 'r').catch(() => null);
      if (dir) { try { await dir.sync(); } catch { /* filesystems without directory fsync */ } finally { await dir.close(); } }
    }
  } finally { await unlinkWithRetry(temp).catch(() => {}); }
}

export async function atomicJson(path: string, value: unknown, signal?: AbortSignal, options?: AtomicWriteOptions): Promise<void> {
  const text = (options?.compact ? JSON.stringify(value) : JSON.stringify(value, null, 2)) + '\n';
  await atomicText(path, text, signal, options);
}

/** Read an optional JSON file; returns null silently on ENOENT, warns on corrupt/unreadable content. */
export async function readOptionalJson<T = Record<string, unknown>>(path: string, label?: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, 'utf8')) as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn(
        bt('files.optional_json_read_failed', {
          name: label ?? basenameForLog(path),
          error: sanitizeError((error as Error)?.message ?? String(error)),
        })
      );
    }
    return null;
  }
}

/**
 * Read a JSON object file for read-modify-write paths: returns null ONLY on ENOENT,
 * and rethrows any I/O lock, parse corruption, or non-object payload so callers never
 * silently overwrite existing user config with `{}`.
 */
export async function readJsonStrictOrMissing<T extends Record<string, unknown> = Record<string, unknown>>(
  path: string,
): Promise<T | null> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${basenameForLog(path)}`);
  }
  return parsed as T;
}

function basenameForLog(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

type FileChange = { path: string; before: string | null; after: string | null };
type FileSetPhase = 'committing' | 'rolling-back';
type FileSetJournal = { schema: 1; phase?: FileSetPhase; changes: FileChange[] };

/** A recoverable file-set transaction. Caller holds the accounts write lease. */
export async function recoverFileSet(journalPath: string, allowedPaths: string[]): Promise<void> {
  const raw = await readOptional(journalPath);
  if (raw === null) return;
  const parsed = JSON.parse(raw) as Partial<FileSetJournal>;
  const changes = parsed.changes as FileChange[];
  const phase: FileSetPhase = parsed.phase === 'rolling-back' ? 'rolling-back' : 'committing';
  const hasDuplicatePath = Array.isArray(changes) && changes.some((change, idx) =>
    typeof change?.path === 'string' && changes.slice(0, idx).some(prev => typeof prev?.path === 'string' && pathsEqual(prev.path, change.path))
  );
  if (
    (parsed.schema !== undefined && parsed.schema !== 1) ||
    (parsed.phase !== undefined && parsed.phase !== 'committing' && parsed.phase !== 'rolling-back') ||
    !Array.isArray(changes) || !changes.length || hasDuplicatePath || changes.some(change =>
      typeof change?.path !== 'string' ||
      !allowedPaths.some(allowed => pathsEqual(allowed, change.path)) ||
      ![change.before, change.after].every(value => value === null || typeof value === 'string'))
  ) {
    throw new Error(bt('files.delete_journal_invalid'));
  }
  for (const change of changes) {
    const current = await readOptional(change.path);
    if (current !== change.before && current !== change.after) throw new Error(bt('files.delete_file_modified'));
  }
  const ordered = phase === 'rolling-back' ? [...changes].reverse() : changes;
  for (const change of ordered) {
    const targetValue = phase === 'rolling-back' ? change.before : change.after;
    if (await readOptional(change.path) === targetValue) continue;
    if (targetValue === null) await unlinkWithRetry(change.path);
    else await atomicText(change.path, targetValue);
  }
  await unlinkWithRetry(journalPath);
}

export async function commitFileSet(
  journalPath: string,
  values: { path: string; after: string | null }[],
  options?: { rollbackOnFailure?: boolean }
): Promise<void> {
  const changes: FileChange[] = [];
  for (const value of values) {
    const info = await lstat(value.path).catch(error => { if (error.code !== 'ENOENT') throw error; return null; });
    if (info && (!info.isFile() || info.isSymbolicLink() || !isOwnedByCurrentUser(info))) throw new Error(bt('files.delete_identity_mismatch'));
    changes.push({ ...value, before: await readOptional(value.path) });
  }
  await atomicJson(journalPath, { schema: 1, phase: 'committing', changes } satisfies FileSetJournal);
  // A crash during committing completes forward by init; rollbackOnFailure persists phase='rolling-back'
  // before compensating so any crash or unlink failure during compensation also converges cleanly to before.
  const allowedPaths = changes.map(change => change.path);
  try {
    await recoverFileSet(journalPath, allowedPaths);
  } catch (commitErr) {
    if (options?.rollbackOnFailure) {
      // R3-P1-01: Persist rollback direction BEFORE reverting any target file.
      // If persisting `phase: 'rolling-back'` fails, do NOT mutate business files in memory;
      // leave the durable `committing` journal consistent so restart recovery converges cleanly.
      try {
        await atomicJson(journalPath, { schema: 1, phase: 'rolling-back', changes } satisfies FileSetJournal);
      } catch (persistErr) {
        const baseMsg = commitErr instanceof Error ? commitErr.message : bt('files.delete_incomplete');
        const pMsg = persistErr instanceof Error ? persistErr.message : String(persistErr);
        throw new Error(`${baseMsg} (forward recovery pending: ${pMsg})`);
      }
      try {
        await recoverFileSet(journalPath, allowedPaths);
      } catch (rollbackErr) {
        const baseMsg = commitErr instanceof Error ? commitErr.message : bt('files.delete_incomplete');
        const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        throw new Error(`${baseMsg} (rollback pending recovery: ${rbMsg})`);
      }
      throw commitErr instanceof Error ? commitErr : new Error(bt('files.delete_incomplete'));
    }
    throw new Error(bt('files.delete_incomplete'));
  }
}

type AccountCommit = { accountPath:string; indexPath:string; phase?:FileSetPhase; beforeAccount:string|null; beforeIndex:string|null; afterAccount:string; afterIndex:string };
async function readOptional(path:string) {try{return await readFile(path,'utf8');}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return null;throw error;}}
async function restoreCommit(record:AccountCommit, forward:boolean) {
  for(const [path,before,after] of [[record.accountPath,record.beforeAccount,record.afterAccount],[record.indexPath,record.beforeIndex,record.afterIndex]] as const) {
    const current=await readOptional(path);
    if(current!==before&&current!==after)throw Error(bt('files.commit_modified'));
  }
  const ordered = forward
    ? ([[record.accountPath,record.afterAccount],[record.indexPath,record.afterIndex]] as const)
    : ([[record.indexPath,record.beforeIndex],[record.accountPath,record.beforeAccount]] as const);
  for(const [path,value] of ordered) {
    if(await readOptional(path)===value)continue;
    if(value===null)await unlinkWithRetry(path);else await atomicText(path,value);
  }
}
/** Called under the account write lease before reading the index. */
export async function recoverAccountCommit(indexPath:string):Promise<void> {
  const journalPath=indexPath+'.commit.json',raw=await readOptional(journalPath);if(raw===null)return;
  const record=JSON.parse(raw) as AccountCommit;
  if(
    !record ||
    typeof record.indexPath !== 'string' ||
    typeof record.accountPath !== 'string' ||
    (record.phase !== undefined && record.phase !== 'committing' && record.phase !== 'rolling-back') ||
    (record.beforeAccount !== null && typeof record.beforeAccount !== 'string') ||
    (record.beforeIndex !== null && typeof record.beforeIndex !== 'string') ||
    typeof record.afterAccount !== 'string' ||
    typeof record.afterIndex !== 'string' ||
    !pathsEqual(record.indexPath, indexPath) ||
    !pathsEqual(dirname(record.accountPath), join(dirname(indexPath), 'accounts')) ||
    !record.accountPath.toLowerCase().endsWith('.json')
  )throw Error(bt('files.commit_journal_invalid'));
  const forward = record.phase !== 'rolling-back';
  await restoreCommit(record,forward);await unlinkWithRetry(journalPath);
}
/** Journal before either replacement; errors persist rollback direction before reverting so restart recovery never flips direction. */
export async function commitAccountAndIndex(accountPath:string,accountData:unknown,indexPath:string,indexData:unknown,signal?:AbortSignal):Promise<void> {
  await mkdir(dirname(accountPath),{recursive:true,mode:0o700});
  await mkdir(dirname(indexPath),{recursive:true,mode:0o700});
  for(const target of [accountPath,indexPath]) {
    try {const info=await lstat(target);if(!info.isFile()||info.isSymbolicLink()||!isOwnedByCurrentUser(info))throw Error(bt('files.refuse_non_user_file'));}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  const journalPath=indexPath+'.commit.json';
  const record:AccountCommit={accountPath,indexPath,phase:'committing',beforeAccount:await readOptional(accountPath),beforeIndex:await readOptional(indexPath),afterAccount:JSON.stringify(accountData,null,2)+'\n',afterIndex:JSON.stringify(indexData)+'\n'};
  signal?.throwIfAborted();await atomicJson(journalPath,record,signal);
  try {
    signal?.throwIfAborted();await atomicText(accountPath,record.afterAccount);await atomicText(indexPath,record.afterIndex);await unlinkWithRetry(journalPath);
  } catch(error) {
    // Persist rollback direction BEFORE reverting any business file so any crash or I/O error
    // during compensation converges to `before` on next recovery instead of flipping forward.
    try {
      await atomicJson(journalPath,{...record,phase:'rolling-back'});
    } catch {
      throw Error(bt('files.commit_incomplete'));
    }
    try {await restoreCommit(record,false);await unlinkWithRetry(journalPath);}catch{throw Error(bt('files.commit_incomplete'));}
    throw error;
  }
}


const REDACTED_KEY = '[REDACTED_API_KEY]';
const REDACTED_TOKEN = '[REDACTED_TOKEN]';
const SECRET_SENTINEL = (index: number) => `\u0000${index}\u0000`;
const URL_HOST_PORT_RE = /^(?:\[[0-9a-fA-F:.]+\]|[^:@/?#]+):(\d{1,5})$/;
const URL_IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const URL_BRACKETED_IPV6_RE = /^\[[0-9a-fA-F:.]+\]$/;
const URL_DOTTED_HOST_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?)+$/;
const URL_SINGLE_HOST_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/;

function isLikelyUrlHost(host: string): boolean {
  return (
    URL_IPV4_RE.test(host) ||
    URL_BRACKETED_IPV6_RE.test(host) ||
    host.toLowerCase() === 'localhost' ||
    URL_DOTTED_HOST_RE.test(host)
  );
}

function isLikelyUrlHostPort(candidate: string): boolean {
  const m = URL_HOST_PORT_RE.exec(candidate);
  if (!m || !m[1]) return false;
  const port = Number.parseInt(m[1], 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const host = candidate.slice(0, candidate.lastIndexOf(':'));
  return isLikelyUrlHost(host);
}

function isPlausibleCandidateUrlHost(candidate: string): boolean {
  if (!candidate) return false;
  if (URL_HOST_PORT_RE.test(candidate)) {
    const port = Number.parseInt(candidate.slice(candidate.lastIndexOf(':') + 1), 10);
    return Number.isInteger(port) && port >= 1 && port <= 65535;
  }
  return isLikelyUrlHost(candidate) || URL_SINGLE_HOST_RE.test(candidate);
}

function formatRedactedUrlUserInfo(userInfo: string): string {
  const colonIdx = userInfo.indexOf(':');
  const hasExplicitPassword = colonIdx >= 0 && colonIdx < userInfo.length - 1;
  // 若用户名自身包含 `@`（如邮箱用户名）则整段脱敏避免泄漏邮箱与凭据；否则保留无敏感前缀（含裸密码前缀 `:`）并脱敏密码
  if (hasExplicitPassword && !userInfo.slice(0, colonIdx).includes('@')) {
    return `${userInfo.slice(0, colonIdx)}:${REDACTED_KEY}`;
  }
  return REDACTED_KEY;
}

function redactUrlCredentialsInToken(scheme: string, rest: string): string {
  if (!rest.includes('@')) return `${scheme}${rest}`;
  const delimIdx = rest.search(/[/?#]/);
  const beforeDelim = delimIdx >= 0 ? rest.slice(0, delimIdx) : rest;
  const suffix = delimIdx >= 0 ? rest.slice(delimIdx) : '';
  const atInBefore = beforeDelim.lastIndexOf('@');
  if (atInBefore > 0 && URL_HOST_PORT_RE.test(beforeDelim.slice(atInBefore + 1))) {
    const userInfo = beforeDelim.slice(0, atInBefore);
    const hostPort = beforeDelim.slice(atInBefore + 1);
    return `${scheme}${formatRedactedUrlUserInfo(userInfo)}@${hostPort}${suffix}`;
  }
  if (delimIdx >= 0) {
    const lastAt = rest.lastIndexOf('@');
    if (lastAt > delimIdx) {
      const afterAt = rest.slice(lastAt + 1);
      const afterDelim = afterAt.search(/[/?#]/);
      const candidateHost = afterDelim >= 0 ? afterAt.slice(0, afterDelim) : afterAt;
      const afterSuffix = afterDelim >= 0 ? afterAt.slice(afterDelim) : '';
      const beforeIsEndpoint = isLikelyUrlHostPort(beforeDelim) || URL_BRACKETED_IPV6_RE.test(beforeDelim);
      const between = rest.slice(delimIdx, lastAt);
      const beforeIsPortlessPathHost =
        !beforeDelim.includes(':') &&
        isLikelyUrlHost(beforeDelim) &&
        (between.includes('=') || (between.startsWith('/') && /[/?#]/.test(between.slice(1))));
      if (
        URL_HOST_PORT_RE.test(candidateHost) ||
        (isPlausibleCandidateUrlHost(candidateHost) && !beforeIsEndpoint && !beforeIsPortlessPathHost)
      ) {
        const userInfo = rest.slice(0, lastAt);
        return `${scheme}${formatRedactedUrlUserInfo(userInfo)}@${candidateHost}${afterSuffix}`;
      }
    }
  }
  if (atInBefore > 0) {
    const userInfo = beforeDelim.slice(0, atInBefore);
    const hostPart = beforeDelim.slice(atInBefore + 1);
    return `${scheme}${formatRedactedUrlUserInfo(userInfo)}@${hostPart}${suffix}`;
  }
  return `${scheme}${rest}`;
}

export function sanitizeError(msg: string, secrets: (string | undefined | null)[] = []): string {
  let cleaned = String(msg ?? '');
  const values = secrets.filter((secret): secret is string => typeof secret === 'string' && secret.length > 0);
  const unique = [...new Set(values)].sort((a, b) => b.length - a.length);
  unique.forEach((secret, index) => { cleaned = cleaned.split(secret).join(SECRET_SENTINEL(index)); });
  cleaned = cleaned.replace(/\b((?:proxy-)?authorization\s*[:=]\s*)(?:bearer|basic|digest|token)\s+[^\s,;]+/gi, `$1${REDACTED_TOKEN}`);
  cleaned = cleaned.replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, `$1 ${REDACTED_TOKEN}`);
  cleaned = cleaned.replace(
    /\b((?:https?|socks4a?|socks5h?|socks):\/\/)((?:\[[0-9a-fA-F:.]+\]|[^\s"'<>()\[\]{},;])+)/gi,
    (_full, scheme: string, rest: string) => redactUrlCredentialsInToken(scheme, rest),
  );
  cleaned = cleaned.replace(/(?<![A-Za-z0-9_-])(?:1\/\/[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{4,}|AIza[A-Za-z0-9_-]{4,}|ya29\.[A-Za-z0-9._-]+|gh[pousr]_[A-Za-z0-9]{4,}|xox[baprs]-[A-Za-z0-9-]{4,}|AKIA[0-9A-Z]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b/g, REDACTED_KEY);
  cleaned = cleaned.replace(/\u0000(\d+)\u0000/g, REDACTED_KEY);
  return cleaned.length > 300 ? `${cleaned.slice(0, 300)}...` : cleaned;
}
