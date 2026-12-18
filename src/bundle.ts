import { get as httpsGet } from 'node:https';
import { get as httpGet } from 'node:http';
import { createHash } from 'node:crypto';
import { isValidExecutionContextId, type CDP } from './cdp.js';
import type { Dictionary } from './dictionary-types.js';
import { bt } from './i18n.js';

/** 已收录的界面包指纹清单；不代表当前构建逐版本完成实机验收。 */
export const SUPPORTED_BUNDLES = new Map([
  ['2.23.0', '867d1990b61d87f4b9ff8c5ecb1551c8688135267f32e56e02563f2d3e78fd68'],
  ['2.23.1', 'ad12ecf66061edab6a3835d1360e1bad50787bc7b2f2c9d86568281360864696'],
  ['2.24.0', '7a0bf9576e8ffd8e9fb39716368b1c79c2ccd965da65e049fe846100f34edf88'],
  ['2.26.0', '94abc09ac34dcae3a98f5e0fb74b66c87f8a8ad6ad214136544f924da2099e5e'],
  ['2.27.0', '40f3e1bb1441eebcba05e47c2d043954659b69788e9c513a86fc04493cd5fe66'],
  ['2.28.0', '4d2d2f3ab5aaaeda254ec4b773593fc5db683f0b5ddf81225c65a5f60e644038'],
  ['2.29.0', '8d1196a22cd3eb9779e8faf5c31eb732d3df8d9d037b685733ed4e3d6cdfb5a2'],
  ['2.29.1', 'eec7297695f3b4f25d4e92f5f9d0bc4efeec86523cddcddddefc3410c5efe37a'],
  ['2.30.0', '35e0da21894a7f6560075eae2501c88fede5204eb6067fac2653e2c7a63dc403'],
  ['2.31.0', '00c7aa77bcd1f0bce710f98a97be1e10c0b0fe91770d79216c94b47f2e591308'],
  ['2.31.2', '00c7aa77bcd1f0bce710f98a97be1e10c0b0fe91770d79216c94b47f2e591308'],
  ['2.32.1', '4c0a1ff5659e7dd92e6ad249a386c0dbce2c8e94b88522a2f366ff20b397081e'],
  ['2.32.2', '4c0a1ff5659e7dd92e6ad249a386c0dbce2c8e94b88522a2f366ff20b397081e'],
  ['2.33.0', 'f066a497c9c61198394cb3218e42ff61d85b03910d81282589c3ef066905f347'],
  ['2.34.0', 'd52ce739c15044c02a32e1b9df62bfe39dd8164c70a2ab783540e6ed5e070251'],
  ['2.35.2', '494f0599aa61a7fa97eea7d5d7ab6cd14ddf05866a0bfb0c709a2d75ddfcb58c'],
  ['2.36.0', '8308222d320d1fc27088a886e94e10ff5866ac0ecffd3a4cef07c3c2837eeb55'],
  ['2.38.0', '5c455c02c5337713c3985d452f9b6bf7a476c07af6baf57f826097d41ea4dbd3'],
  ['2.40.0', 'a6b3efbc4b393dcf85219a31d66e27cedc233cfc83312e1e9765db76b4fb37e8'],
  ['2.41.1', '2247c7df07f9863acd02d892f42d6f7510dca8bd547743c2d544a5f427185565'],
  ['2.41.2', '2247c7df07f9863acd02d892f42d6f7510dca8bd547743c2d544a5f427185565'],
  ['2.42.0', '99440909c1456a2bfd01f9c5afd20f7df7e9cef1efe98c496e40aa7a5e3990d2'],
]);
export const VERIFIED_VERSIONS = new Set(SUPPORTED_BUNDLES.keys());
export const ADDITIONAL_REMOTE_BUNDLES = new Map<string, Set<string>>();

export function isSupportedBundleHash(version: string | undefined, sha256: string | undefined): boolean {
  if (!version || !sha256) return false;
  const expected = SUPPORTED_BUNDLES.get(version);
  if (expected && expected === sha256) return true;
  return Boolean(ADDITIONAL_REMOTE_BUNDLES.get(version)?.has(sha256));
}

export function isAnySupportedBundleHash(sha256: string | undefined): boolean {
  if (!sha256) return false;
  for (const expected of SUPPORTED_BUNDLES.values()) {
    if (expected === sha256) return true;
  }
  for (const hashes of ADDITIONAL_REMOTE_BUNDLES.values()) {
    if (hashes.has(sha256)) return true;
  }
  return false;
}

export function isVerifiedVersion(version?: string): boolean {
  return typeof version === 'string' && VERIFIED_VERSIONS.has(version);
}

const BUNDLE_VERSION_RE = /^\d+\.\d+\.\d+$/;
const BUNDLE_SHA256_RE = /^[0-9a-f]{64}$/;
const MAX_REMOTE_BUNDLES = 128;

export function compareSemverString(a: string, b: string): number {
  const pa = String(a || '').split('.').map(n => Number.parseInt(n, 10) || 0);
  const pb = String(b || '').split('.').map(n => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function getLatestSupportedBundleVersion(): string {
  let latest = '';
  for (const ver of SUPPORTED_BUNDLES.keys()) {
    if (!latest || compareSemverString(ver, latest) > 0) latest = ver;
  }
  return latest;
}

/**
 * 注入远端热同步的新版本界面包指纹。
 * 安全硬约束：严禁覆盖或修改内置 `SUPPORTED_BUNDLES` 历史版本指纹，仅追加未知新版本。
 */
export function setRemoteBundleFingerprints(
  bundles: Record<string, string>
): { added: number; skippedBuiltin: number } {
  ADDITIONAL_REMOTE_BUNDLES.clear();
  let added = 0;
  let skippedBuiltin = 0;
  for (const [version, rawSha] of Object.entries(bundles || {})) {
    if (!BUNDLE_VERSION_RE.test(version) || typeof rawSha !== 'string' || !BUNDLE_SHA256_RE.test(rawSha)) {
      continue;
    }
    if (SUPPORTED_BUNDLES.has(version)) {
      skippedBuiltin += 1;
      continue;
    }
    ADDITIONAL_REMOTE_BUNDLES.set(version, new Set([rawSha]));
    added += 1;
    if (added >= MAX_REMOTE_BUNDLES) break;
  }
  return { added, skippedBuiltin };
}

export function clearRemoteBundleFingerprints(): void {
  ADDITIONAL_REMOTE_BUNDLES.clear();
}

export function getRemoteBundleFingerprintsSnapshot(): Record<string, string> {
  const out: Record<string, string> = Object.create(null);
  const versions = [...ADDITIONAL_REMOTE_BUNDLES.keys()].sort(compareSemverString);
  for (const ver of versions) {
    const first = ADDITIONAL_REMOTE_BUNDLES.get(ver)?.values().next().value;
    if (first) out[ver] = first;
  }
  return out;
}

export function listAllSupportedBundleVersions(): string[] {
  const union = new Set<string>([...SUPPORTED_BUNDLES.keys(), ...ADDITIONAL_REMOTE_BUNDLES.keys()]);
  return [...union].sort(compareSemverString);
}

export const normalizeText = (text: string): string => text.replace(/\s+/g, ' ').trim();
export const foldDictionaryKey = (text: string): string => normalizeText(text).toLowerCase().replace(/[\u2018\u2019]/g, "'");
export const SINGLE_LOWER_IDENTIFIER_RE = /^[a-z][a-z0-9_-]*$/;
export const allowsFoldedDictionaryLookup = (text: string): boolean => !SINGLE_LOWER_IDENTIFIER_RE.test(normalizeText(text));

function fetchLoopbackBytes(
  url: string,
  timeout = 10000,
  options: { withHash?: boolean; originError?: string; sizeError?: string; timeoutError?: string } = {}
): Promise<{ buffer: Buffer; hash: string }> {
  const parsed = new URL(url);
  if (!['127.0.0.1', '[::1]'].includes(parsed.hostname) || !['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    return Promise.reject(new Error(options.originError ?? bt('bundle.origin_only')));
  }
  const secure = parsed.protocol === 'https:';
  const get = secure ? httpsGet : httpGet;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (val: { buffer: Buffer; hash: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      resolve(val);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(wallTimer);
      reject(err);
    };
    const request = get(parsed, secure ? { rejectUnauthorized: false, timeout } : { timeout }, response => {
      if (response.statusCode !== 200) {
        response.resume();
        finishReject(new Error(`HTTP ${response.statusCode}`));
        return;
      }
      const chunks: Buffer[] = [];
      const hash = options.withHash ? createHash('sha256') : null;
      let size = 0;
      response.on('error', finishReject);
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 20_000_000) {
          request.destroy(new Error(options.sizeError ?? bt('bundle.size_exceeded')));
          return;
        }
        if (hash) hash.update(chunk);
        chunks.push(chunk);
      });
      response.on('end', () => finishResolve({ buffer: Buffer.concat(chunks), hash: hash ? hash.digest('hex') : '' }));
    });
    const wallTimer = setTimeout(() => {
      const err = new Error(options.timeoutError ?? bt('bundle.timeout'));
      request.destroy(err);
      finishReject(err);
    }, Math.max(1000, timeout));
    wallTimer.unref?.();
    request.on('timeout', () => request.destroy(new Error(options.timeoutError ?? bt('bundle.timeout'))));
    request.on('error', finishReject);
  });
}

/** 取回回环界面服务内容。界面服务是自签名 HTTPS，需要 rejectUnauthorized: false。 */
export async function fetchBuffer(url: string, timeout = 10000): Promise<Buffer> {
  return (await fetchLoopbackBytes(url, timeout)).buffer;
}

export async function fetchBundleFromOrigin(origin: string, timeout = 10000): Promise<string> {
  const bytes = await fetchBuffer(`${origin.replace(/\/+$/, '')}/main.js`, timeout);
  return bytes.toString('utf8');
}

export function computeBundleSha256(source: string): string {
  return createHash('sha256').update(source).digest('hex');
}

/* ------------------------------------------------------------------ 界面串抽取与噪声过滤 */

export const ICON_NAMES = new Set((
  'add,close,check,edit,delete,search,settings,more_vert,more_horiz,arrow_back,arrow_forward,' +
  'arrow_upward,arrow_downward,expand_more,expand_less,chevron_left,chevron_right,cancel,done,' +
  'refresh,download,upload,content_copy,content_paste,visibility,visibility_off,lock,lock_open,' +
  'person,group,home,menu,notifications,history,star,star_border,favorite,info,help,error,warning,' +
  'play_arrow,pause,stop,send,share,link,attach_file,image,code,terminal,build,extension,' +
  'integration_instructions,auto_awesome,rocket_launch,bolt,flash_on,lightbulb,psychology,' +
  'smart_toy,hub,sync,cloud,cloud_off,storage,folder,folder_open,description,insert_drive_file,' +
  'schedule,calendar_today,today,date_range,filter_list,sort,tune,list,grid_view,view_list,' +
  'view_module,refresh_rounded,drag_indicator,drag_handle,open_in_new,launch,exit_to_app,logout,' +
  'login,account_circle,manage_accounts,key,shield,verified,new_releases,push_pin,push_pin_off,' +
  'block,report,flag,label,tag,bookmark,bookmark_border,thumb_up,thumb_down,reply,forward,undo,' +
  'redo,clear,remove,minimize,maximize,fullscreen,crop_square,swap_horiz,compare_arrows,' +
  'trending_up,trending_down,insights,analytics,query_stats,bar_chart,pie_chart,show_chart,' +
  'timeline,functions,calculate,memory,speed,network_check,wifi,bluetooth,usb,battery_full,' +
  'power,restart_alt,update,upgrade,download_for_offline,cloud_download,cloud_upload,file_upload,' +
  'file_download,drive_file_move,create_new_folder,note_add,post_add,add_circle,add_box,' +
  'check_circle,cancel_schedule_send,delete_forever,restore,restore_from_trash,archive,unarchive,' +
  'inventory,shopping_cart,payments,receipt,credit_card,workspace_premium,stars,emoji_events,' +
  'military_tech'
).split(','));

export const UI_PROPERTIES = [
  'label', 'title', 'description', 'placeholder', 'ariaLabel', 'aria-label', 'tooltip',
  'header', 'subheader', 'subtitle', 'confirmLabel', 'cancelLabel', 'emptyText', 'helperText',
  'tooltipText', 'message', 'text', 'heading', 'hint', 'name', 'alt', 'summary'
];

export const GENERIC_PROP_NAMES = new Set([
  'label', 'title', 'description', 'placeholder', 'ariaLabel', 'tooltip', 'header', 'subheader',
  'subtitle', 'confirmLabel', 'cancelLabel', 'emptyText', 'helperText', 'tooltipText', 'message',
  'text', 'heading', 'hint', 'alt', 'summary', 'labelText', 'displayName',
  'errorMessage', 'successMessage', 'warningMessage', 'infoMessage', 'promptText', 'buttonText',
  'primaryLabel', 'secondaryLabel', 'actionLabel', 'screenReaderText', 'caption', 'notice'
]);

export const CODE_ONLY_WORDS = new Set([
  'Apostrophe', 'Quote', 'Tilde', 'Declaration', 'Inv', 'Hub', 'Drawer', 'Exec', 'Fig', 'Semantic',
  'Regular', 'Solid', 'Dashed', 'Dotted', 'Handler', 'Annotation', 'Edition', 'Critique',
  'Visit', 'Removed', 'Toggle', 'Label', 'Right', 'Left', 'Hold', 'For', 'This', 'The', 'Class',
  'Combobox', 'CType', 'JSType', 'Invocation', 'Interpolation'
]);

const CSS_SIGNAL = /(?:^|[;{])\s*(?:--[\w-]+|@media|@keyframes|@supports|from|to|\d+%)\s*[:{]|(?:position|display|transform|transition|animation|background|border|margin|padding|font-size|font-weight|font-family|color|opacity|z-index|flex|grid|width|height|overflow|cursor|content|box-shadow|min-width|max-width|line-height|letter-spacing|text-align|border-radius|white-space|word-break|pointer-events|user-select|aspect-ratio|inset|transform-origin)\s*:/;
const CODE_SIGNAL = /=>|&&|\|\||\$\{|\bfunction\b|\breturn\b|\bvar\b|\bconst\b|\blet\b|\btypeof\b|\bvoid 0\b|\bnew [A-Z]|\.push\(|\.map\(|Object\.|Array\.|JSON\.|Math\.|window\.|document\.|console\./;

export function looksLikeNoise(text: string): boolean {
  if (/^!(?:text|bg|border|p|m|w|h|flex|grid)-|\[&[^\]]*\]:/.test(text)) return true;
  if (!text) return true;
  if (text.length < 2 || text.length > 400) return true;
  if (!/[A-Za-z]/.test(text)) return true;
  if (/^[\d\s.,:%$+\-*/()]+$/.test(text)) return true;
  if (ICON_NAMES.has(text)) return true;
  if (/^(https?:|data:|blob:|mailto:|ws:|wss:|file:)/.test(text)) return true;
  if (/^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/.test(text)) return true;
  if (/^[.#][\w-]/.test(text)) return true;
  if (/^\/\*/.test(text)) return true;
  if (/^\/(?:[\w.-]+\/)*[\w.-]*$/.test(text) || /^~\//.test(text)) return true;
  if (/^[A-Za-z]:\\/.test(text)) return true;
  if (/\.(?:js|mjs|cjs|css|json|png|jpe?g|svg|gif|webp|woff2?|ttf|html|ts|tsx|md|yaml|yml|toml|lock|map)$/i.test(text)) return true;
  if (/^(?:application|text|image|audio|video)\/[\w.+-]+$/.test(text)) return true;
  if (/^(?:true|false|null|undefined|NaN)$/.test(text)) return true;
  if (/^[A-Z_]{2,}$/.test(text)) return true;
  if (/^[a-z][A-Za-z0-9]*$/.test(text)) return true;
  if (/^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/.test(text)) return true;
  if (/^[a-z][a-z0-9]*(?:\.[a-z0-9]+)+$/i.test(text)) return true;
  if (/^[a-z0-9_-]+\s*:/.test(text) && !/^[A-Za-z ]+:\s+[A-Z]/.test(text)) return true;
  if (CSS_SIGNAL.test(text)) return true;
  if (CODE_SIGNAL.test(text)) return true;
  if (/[{}]/.test(text)) return true;
  if (/;\s*$/.test(text)) return true;
  if (!/[A-Za-z]{2}/.test(text)) return true;
  if (!/\s/.test(text.trim()) && text.trim().length > 24) return true;
  if (!/[A-Za-z]{3}/.test(text)) return true;
  if (/^[a-z0-9_.\-/:,]+$/.test(text)) return true;
  /* 1. KaTeX / LaTeX 宏命令：以单或双反斜杠开头，或包含数学符号宏名 */
  if (/^\\+/.test(text)) return true;
  if (/\\+(?:cdleftarrow|cdlongequal|cdrightarrow|globalfuture|globallet|globallong|dots[bi]|fbox|angl|iiint|prime|ldots|Vert|blue)\b/i.test(text)) return true;
  /* 2. HTML 标签残片与属性拼接碎片（如 </span><span style= 等） */
  if (/<\/?(?:span|div|p|a|b|i|u|strong|em|code|pre|table|tr|td|th|ul|ol|li|br|hr|svg|path|g|button|input|label)\b/i.test(text)) return true;
  if (/<[a-zA-Z/][^>]*>/.test(text) || /\b(?:style|class|id|href|src)\s*=\s*['"]/i.test(text)) return true;
  /* 3. 单字符符号、未闭合尾随引号与代码语法碎片 */
  if (text.trim().length <= 1) return true;
  if (/['"]\s*$/.test(text) && !/^['"].*['"]$/.test(text.trim())) return true;
  if (/^Invalid \w+ type\b/i.test(text)) return true;
  if (/^[A-Za-z]+_[A-Z0-9]+$/.test(text)) return true;
  if (/^[A-Z][a-z]+(?:[A-Z][a-z]+)+$/.test(text) && text.length < 26) return true;
  if (/\s/.test(text) && text.trim().split(/\s+/).every(part => /^(?:[a-z0-9-/]+:)*-?[a-z][a-z0-9]*(?:-[a-z0-9./%[\]]+)*$/.test(part) && /-|:/.test(part))) return true;
  if (/^[),;\]]/.test(text) && /[(){}[\]]|\.(?:createElement|push|map)\b/.test(text)) return true;
  if (/createElement\(|\.prototype|\.startsWith\(|\.slice\(/.test(text)) return true;
  if (/^\[[A-Za-z][\w.]*\]$/.test(text)) return true;
  if (/^!?[a-z-]+(?:-[a-z0-9./%[\]]+)*\s/.test(text) && /\s[a-z-]+:/.test(text)) return true;
  if ((/^\./.test(text) || (/^\+/.test(text) && !/^\+\s+[A-Z][A-Za-z0-9]*(?:\s+[A-Za-z][A-Za-z0-9-]*)*$/.test(text))) || /this\.|style\[/.test(text)) return true;
  if (/^(?:solid|dashed|dotted|double|groove|ridge|inset|outset|none|hidden)$/i.test(text)) return true;
  if (/^(?:(?:translate|scale|rotate|skew)(?:[XYZ]|3d)?|matrix(?:3d)?|blur|grayscale|opacity|hue-rotate|rgba?|hsla?|url|linear-gradient|radial-gradient|calc|clamp|min|max|env|var|repeat|drop-shadow)\(/.test(text)) return true;
  if (/^-?\d+(?:\.\d+)?(?:deg|rad|turn|s|ms)?$/.test(text)) return true;
  if (/^[A-Za-z]+\d+[-_][A-Za-z0-9-]+$/.test(text)) return true;
  if (/^\[object [A-Za-z]+\]$/.test(text)) return true;
  if (/^(?:Handler|Sheet|Drawer|Dialog|Panel) #?$/.test(text)) return true;
  if (/^[A-Za-z]+ #$/.test(text)) return true;
  if (/^(?:a|an|and|as|at|by|for|from|in|into|of|on|or|the|to|with|including|class)$/i.test(text)) return true;
  if (/^(?:additions|removals|text|all|polite|assertive|off|none|aria\w*)(?:\s+(?:additions|removals|text|all))?$/i.test(text)) return true;
  if (/^(?:top|bottom|left|right|center)(?:\s+(?:top|bottom|left|right|center))?$/i.test(text)) return true;
  if (/^(?:no arrow|arrow|long equal|left arrow|right arrow)$/i.test(text)) return true;
  if (/[=!?<>]{1,3}[\w.$]*\)|throw new |separator\)|colonOffset/.test(text)) return true;
  /* 4. 扩展 Tailwind 类名、CSS 与内部常量噪声拦截 */
  if (/\[(?:calc|\d+|min|max|var|rgba?)[^\]]*\]/.test(text)) return true;
  if (/^\d+px\s+solid/i.test(text) || /^rgba?\(/i.test(text) || /cubic-bezier/i.test(text)) return true;
  if (/^system-ui,|^ui-monospace,/.test(text)) return true;
  if (/^translate[XY]\(/.test(text)) return true;
  if (/^(?:grid-rows-|opacity-|scale-|max-h-|max-w-|min-w-|h-|w-|p-|bg-|border)/.test(text) && /-|:/.test(text)) return true;
  if (/\b(?:flex|grid|items-center|justify-center|bg-|text-|border-|opacity-|animate-|px-|py-|shrink|grow|sticky|top-0|z-10|object-cover|object-contain)\b/.test(text) && /\s/.test(text)) return true;
  if (/\s/.test(text) && /\b(?:block|inline|inline-block|relative|absolute|fixed|hidden|truncate)\b/.test(text)) {
    const parts = text.trim().split(/\s+/);
    if (
      parts.some(part => /-|:/.test(part)) &&
      parts.every(part => /^(?:[a-z-]+:)*(?:block|inline|inline-block|relative|absolute|fixed|hidden|truncate|[a-z][a-z0-9]*(?:-[a-z0-9./%[\]]+)+)$/.test(part))
    ) {
      return true;
    }
  }
  if (/\bminmax\(/.test(text) || /^page\.(?:reload|goBack|goForward)\(\)$/.test(text)) return true;
  if (/^[A-Z_]+(?:\s+[A-Z_]+)+$/.test(text)) return true;
  if (/^[a-z_]+(?:\s+[a-z_]+){2,}$/.test(text)) return true;
  if (/^[A-Z0-9_]{4,}$/.test(text)) return true;
  if (/^[A-Z]{3,}\d+$/.test(text)) return true;
  if (/^[A-Z][a-z0-9]+[A-Z0-9][a-zA-Z0-9]*$/.test(text) && !/\s/.test(text) && /(?:Validation|Handler|Descriptor|Helper|Schema|Service|Manager|State)$/.test(text)) return true;
  if (/\($/.test(text)) return true;
  if (/^EDITION_\d+_TEST_ONLY$/.test(text)) return true;
  if (/^Optional(?:Double|Int)?\.empty\(\)$/.test(text)) return true;
  if (/^(?:auxPaneV2|sidePanelV2)\//.test(text) || /^code\/timeOrigin$/.test(text) || /^no-cache,/.test(text) || /^(?:X-Frame-Options|Content-Type)$/.test(text)) return true;
  if (/^(?:(?:Alt|Ctrl|Cmd|Shift)\+[\w.]+\s*)+$/i.test(text)) return true;
  /* 5. 快捷键组合（空格写法）、CSS 过渡片段与模型代号：都不是界面文案，不参与翻译与门禁 */
  if (/^(?:Command|Cmd|Ctrl|Control|Option|Alt|Shift)(?:\s+(?:Command|Cmd|Ctrl|Control|Option|Alt|Shift))*\s+[A-Z0-9]$/.test(text)) return true;
  if (/^(?:(?:height|width|min-height|max-height|opacity|transform|filter|all|color|background(?:-color)?|visibility)\s+\d*\.?\d+m?s(?:\s+(?:ease(?:-(?:in|out|in-out))?|linear))?(?:\s+\d*\.?\d+m?s)?(?:\s*,\s*|$))+$/.test(text)) return true;
  if (/^(?:Flash|Gemini|Claude|GPT|Gemma)(?:\s+(?:Lite|Pro|Flash|Max|Ultra|Mini|Nano|Thinking|High|Medium|Low|Argon|Carbon|Neon|Hydrogen|Fable|Mythos|Astra|Sol|Luna)){0,3}$/.test(text)) return true;
  /* 6. 代码示例字面量、过滤语法示例与键值调试前缀：非界面文案 */
  if (/^`[^`]*`$/.test(text.trim())) return true;
  if (/^[a-z_][a-z0-9_]*\s+in\s+\[[^\]]*\]$/.test(text.trim())) return true;
  if (/^,\s*[a-zA-Z_][\w]*=$/.test(text.trim())) return true;
  /* 7. HTML Permissions-Policy / iframe allow 指令串、W3C 标点 KeyboardEvent.code 与 JSX 复数拼接碎片 */
  if (text.includes(';')) {
    const policyParts = text.split(';').map(s => s.trim()).filter(Boolean);
    if (
      policyParts.length >= 3 &&
      policyParts.every(part => /^[a-z][a-z0-9-]*(?:\s+(?:\*|self|none|'self'|'none'|\([^)]*\)))?$/.test(part))
    ) {
      return true;
    }
  }
  if (/^(?:Backquote|Backslash|BracketLeft|BracketRight|Comma|Equal|IntlBackslash|Minus|Period|Quote|Semicolon|Slash)$/.test(text)) return true;
  if (/^s\s+(?:are|is|was|were|have|has|will|can|may|with|in|on|of|for|to)\b/.test(text)) return true;
  return false;
}

export function hasWord(text: string): boolean {
  return /[A-Za-z]{3}/.test(text) || /\b(?:OK|On|Off|ID|AI|UI|OS)\b/.test(text);
}

export function isEnglishSource(text: string): boolean {
  if (looksLikeNoise(text)) return false;
  if (CODE_ONLY_WORDS.has(text)) return false;
  return hasWord(text);
}

export const isFragmentLiteral = (text: string) => /^\s|\s$/.test(text) && text.trim().length > 0;

function decodeLiteral(raw: string): string | null {
  try {
    const value = JSON.parse(raw);
    return typeof value === 'string' ? value : null;
  } catch { return null; }
}

function readLiteral(source: string, quoteIndex: number): { raw: string } | null {
  if (source[quoteIndex] !== '"') return null;
  let i = quoteIndex + 1;
  while (i < source.length) {
    const char = source[i];
    if (char === '\\') { i += 2; continue; }
    if (char === '"') return { raw: source.slice(quoteIndex, i + 1) };
    if (char === '\n') return null;
    i += 1;
  }
  return null;
}

export type ExtractedString = { text: string; kinds: string[]; count: number };

const PROP_PATTERN = new RegExp(String.raw`(?:^|[\s,{;(])(?:${UI_PROPERTIES.map(p => p.replace(/-/g, '\\-')).join('|')}):"`, 'g');

/**
 * 切断 V8 SlicedString 对整份大体积 bundle / catalog 母字符串的隐式 parent 引用，
 * 避免长期缓存几百个小字符串时把 ~15 MB 官方前端源码整块钉死在主线程堆里。
 */
function detachExtractedString(value: string): string {
  return value.length > 0 ? Buffer.from(value, 'utf8').toString('utf8') : '';
}

export function extractUiStrings(source: string, options?: { includeJsxRuntime?: boolean }): ExtractedString[] {
  const found = new Map<string, { text: string; kinds: Set<string>; count: number }>();
  const record = (text: string | null, kind: string) => {
    if (!text || !isEnglishSource(kind === 'template' ? text.replace(/\$\{[^}]+\}/g, 'variable') : text)) return;
    const entry = found.get(text) ?? { text, kinds: new Set(), count: 0 };
    entry.kinds.add(kind);
    if (isFragmentLiteral(text)) entry.kinds.add('fragment');
    entry.count += 1;
    found.set(text, entry);
  };

  // 1) 明确界面属性名
  PROP_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PROP_PATTERN.exec(source))) {
    const start = match.index + match[0].length - 1;
    const literal = readLiteral(source, start);
    if (literal) { const property = match[0].slice(0,-2).match(/([\w-]+)$/)?.[1]; record(decodeLiteral(literal.raw), property ?? 'prop'); }
  }

  // 2) createElement 文本子节点（及可选 React 18/19 jsx/jsxs children 字面量）
  const childPattern = /\.createElement\(\s*(?:"[^"]{1,40}"|[A-Za-z_$][\w$.]*)\s*,\s*(?:\{[^{}]*\}|\([^()]*\)|\[[^[\]]*\]|[^,(){}[\]\n]){0,400}?,\s*("(?:[^"\\\n]|\\.)*")/g;
  while ((match = childPattern.exec(source))) {
    const decoded = decodeLiteral(match[1]!);
    if (decoded) { const tag = match[0].match(/createElement\(\s*"([^"]+)"/)?.[1]; record(decoded, tag === 'button' ? 'button' : /^h[1-6]$/.test(tag ?? '') ? 'heading' : 'text'); }
  }
  if (options?.includeJsxRuntime) {
    const jsxChildPattern = /\b(?:jsx|jsxs|jsxDEV|_jsx|_jsxs)\(\s*(?:"([^"]{1,40})"|[A-Za-z_$][\w$.]*)\s*,\s*\{[^{}]*?\bchildren:\s*("(?:[^"\\\n]|\\.)*")/g;
    while ((match = jsxChildPattern.exec(source))) {
      const decoded = decodeLiteral(match[2]!);
      if (decoded) { const tag = match[1]; record(decoded, tag === 'button' ? 'button' : /^h[1-6]$/.test(tag ?? '') ? 'heading' : 'text'); }
    }
  }

  // 3) 三元/键值对中的界面串
  const pairPattern = /"(?:[^"\\\n]|\\.)*"\s*:\s*("(?:[^"\\\n]|\\.)*")/g;
  while ((match = pairPattern.exec(source))) {
    const decoded = decodeLiteral(match[1]!);
    if (decoded) record(decoded, 'text');
  }

  // 4) 泛化字段
  const genericPattern = /(?:^|[\s,{;(])([A-Za-z_$][\w$]*):\s*"((?:[^"\\\n]|\\.)*)"/g;
  let generic: RegExpExecArray | null;
  while ((generic = genericPattern.exec(source))) {
    const name = generic[1]!;
    if (!GENERIC_PROP_NAMES.has(name)) continue;
    const decoded = decodeLiteral(`"${generic[2]!}"`) ?? generic[2]!;
    record(decoded, name);
  }

  // 5) 模板串
  const templatePattern = /`((?:[^`\\]|\\.)*\$\{[^}]+\}(?:[^`\\]|\\.)*)`/g;
  let template: RegExpExecArray | null;
  while ((template = templatePattern.exec(source))) {
    const raw = template[1]!;
    if (!isEnglishSource(raw.replace(/\$\{[^}]+\}/g, ' '))) continue;
    record(raw, 'template');
  }

  const concatPattern = /"((?:[^"\\\n]|\\.){6,})"\s*\+\s*[A-Za-z_$]/g;
  while ((match = concatPattern.exec(source))) {
    const decoded = decodeLiteral(`"${match[1]}"`);
    if (decoded) record(decoded, 'template');
  }

  return [...found.values()]
    .map(e => ({
      text: detachExtractedString(e.text),
      kinds: [...e.kinds].map(detachExtractedString),
      count: e.count,
    }))
    .sort((a, b) => a.text.localeCompare(b.text));
}

/** 对比提取结果与当前词典，筛选出缺失词条。 */
export function findMissingStrings(extracted: { text: string; kinds?: string[] }[], dictionary: Dictionary): string[] {
  const entries = dictionary.entries;
  const missing: string[] = [];
  const foldedMap = new Set<string>();
  for (const k of Object.keys(entries)) {
    foldedMap.add(foldDictionaryKey(k));
    if (k.startsWith('@ui:')) {
      const parts = k.slice(4).split('|');
      if (parts.length >= 3) {
        foldedMap.add(foldDictionaryKey(parts.slice(2).join('|')));
      }
    }
  }
  for (const item of extracted) {
    if (item.kinds?.includes('template') || item.kinds?.includes('fragment')) continue;
    const key = normalizeText(item.text);
    if (Object.hasOwn(entries, key)) continue;
    if (allowsFoldedDictionaryLookup(key) && foldedMap.has(foldDictionaryKey(key))) continue;
    missing.push(key);
  }
  return [...new Set(missing)].sort((a, b) => a.localeCompare(b));
}

export const ADAPTIVE_FULL_TRANSLATION_MIN_COVERAGE = 0.85;
export const ADAPTIVE_FULL_TRANSLATION_MIN_STRINGS = 10;

export function computeBundleDictionaryCoverage(
  extracted: readonly { text: string; kinds?: string[] }[],
  dictionary: Dictionary
): { total: number; matched: number; missing: string[]; coverage: number } {
  const translatableKeys = new Set<string>();
  for (const item of extracted) {
    if (item.kinds?.includes('template') || item.kinds?.includes('fragment')) continue;
    const key = normalizeText(item.text);
    if (key) translatableKeys.add(key);
  }
  const missing = findMissingStrings(extracted as { text: string; kinds?: string[] }[], dictionary);
  const total = translatableKeys.size;
  const matched = Math.max(0, total - missing.length);
  const coverage = total > 0 ? matched / total : 0;
  return { total, matched, missing, coverage };
}

export type PendingList = {
  schema: 1;
  appVersion: string;
  bundleSha256: string;
  generatedAt: string;
  missingCount: number;
  entries: { key: string; count?: number; kinds?: string[] }[];
};

export function createPendingList(appVersion: string, bundleSha256: string, missing: string[]): PendingList {
  return {
    schema: 1,
    appVersion,
    bundleSha256,
    generatedAt: new Date().toISOString(),
    missingCount: missing.length,
    entries: missing.map(key => ({ key }))
  };
}

/** Hash during download. Only extraction callers need a decoded source string. */
export async function fetchBundleWithHash(origin: string, timeout = 8000): Promise<{ source: string; hash: string; bytes: number }> {
  const url = new URL('/main.js', origin);
  const { buffer, hash } = await fetchLoopbackBytes(url.href, timeout, {
    withHash: true,
    originError: bt('bundle.resource_origin_only'),
    sizeError: bt('bundle.resource_too_large'),
    timeoutError: bt('bundle.resource_timeout'),
  });
  return { source: buffer.toString('utf8'), hash, bytes: buffer.length };
}

/** 通过 CDP Isolated World 同源缓存计算远端 /main.js SHA-256，零重复跨网流量，不传源码回主进程。 */
export async function fetchRemoteBundleHashViaCdp(
  cdp: Pick<CDP, 'evaluate'>,
  contextId: number
): Promise<{ source: string | undefined; hash: string; bytes: number; hasAntigravitySignature?: boolean }> {
  if (!isValidExecutionContextId(contextId)) {
    throw new Error(bt('cdp.eval_failed'));
  }
  const res = await cdp.evaluate(
    `(async () => {
      const ac = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ac ? setTimeout(() => ac.abort(), 16000) : null;
      try {
        const resp = await fetch('/main.js', { cache: 'force-cache', ...(ac ? { signal: ac.signal } : {}) });
        if (!resp.ok) throw new Error('HTTP ' + resp.status);
        const buf = await resp.arrayBuffer();
        if (buf.byteLength > 20000000) throw new Error('bundle_size_exceeded');
        const digest = await crypto.subtle.digest('SHA-256', buf);
        const hash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');
        let hasAntigravitySignature = false;
        if (buf.byteLength >= 100000) {
          try {
            const text = new TextDecoder('utf-8', { fatal: false }).decode(buf);
            hasAntigravitySignature = text.includes('exa.language_server_pb.LanguageServerService');
          } catch {}
        }
        return { hash, bytes: buf.byteLength, hasAntigravitySignature };
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    })()`,
    contextId,
    { timeoutMs: 18_000 }
  );
  if (!res || typeof res.hash !== 'string' || !/^[0-9a-f]{64}$/i.test(res.hash)) {
    throw new Error(bt('bundle.resource_timeout'));
  }
  return {
    source: undefined,
    hash: res.hash.toLowerCase(),
    bytes: Number(res.bytes) || 0,
    hasAntigravitySignature: res.hasAntigravitySignature === true,
  };
}

/** 判断前端界面包是否采用 2.41.1+ 官方 chrome.i18n 数字 ID 消息表架构。 */
export function hasChromeI18nCatalog(source: string): boolean {
  return typeof source === 'string' && source.includes('chrome.i18n.getMessage(');
}

/**
 * 解析 Antigravity 2.41.1+ 官方 /i18n/en.json 消息表为标准 ExtractedString 列表。
 * 含 $PLACEHOLDER$ / $1 的动态消息统一折算为 template，纯静态英文串归为 i18n（片段附带 fragment）。
 */
export function extractUiStringsFromI18nCatalog(catalogJsonText: string): ExtractedString[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(catalogJsonText);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const found = new Map<string, { text: string; kinds: Set<string>; count: number }>();
  for (const rawEntry of Object.values(parsed as Record<string, unknown>)) {
    const rawMsg =
      rawEntry && typeof rawEntry === 'object' && typeof (rawEntry as { message?: unknown }).message === 'string'
        ? (rawEntry as { message: string }).message
        : typeof rawEntry === 'string'
          ? rawEntry
          : '';
    if (!rawMsg) continue;
    const hasPlaceholder = /\$[A-Za-z0-9_]+\$|\$\d+/.test(rawMsg);
    const text = hasPlaceholder
      ? rawMsg.replace(/\$([A-Za-z0-9_]+)\$/g, '${$1}').replace(/\$(\d+)/g, '${$1}')
      : rawMsg;
    const probe = hasPlaceholder ? text.replace(/\$\{[^}]+\}/g, 'variable') : text;
    if (!isEnglishSource(probe)) continue;
    const entry = found.get(text) ?? { text, kinds: new Set<string>(), count: 0 };
    entry.kinds.add(hasPlaceholder ? 'template' : 'catalog');
    if (isFragmentLiteral(text)) entry.kinds.add('fragment');
    entry.count += 1;
    found.set(text, entry);
  }
  return [...found.values()]
    .map(row => ({
      text: detachExtractedString(row.text),
      kinds: [...row.kinds].map(detachExtractedString).sort(),
      count: row.count,
    }))
    .sort((a, b) => a.text.localeCompare(b.text));
}

/** 合并 main.js 与 /i18n/en.json 两路提取结果，按原文精确去重并汇总 kinds 与 count。 */
export function mergeExtractedUiStrings(
  primary: ExtractedString[],
  secondary: ExtractedString[]
): ExtractedString[] {
  const merged = new Map<string, { text: string; kinds: Set<string>; count: number }>();
  for (const list of [primary, secondary]) {
    for (const item of list) {
      const existing = merged.get(item.text);
      if (existing) {
        for (const k of item.kinds) existing.kinds.add(k);
        existing.count += item.count;
      } else {
        merged.set(item.text, { text: item.text, kinds: new Set(item.kinds), count: item.count });
      }
    }
  }
  return [...merged.values()]
    .map(row => ({ text: row.text, kinds: [...row.kinds].sort(), count: row.count }))
    .sort((a, b) => a.text.localeCompare(b.text));
}

/** 从同源本机回环服务拉取 /i18n/<locale>.json；若服务端回退 HTML 或无该文件则返回 undefined。 */
export async function fetchI18nCatalogFromOrigin(
  origin: string,
  locale = 'en',
  timeout = 6000
): Promise<string | undefined> {
  if (!/^[A-Za-z0-9-]+$/.test(locale)) return undefined;
  try {
    const url = new URL(`/i18n/${encodeURIComponent(locale)}.json`, origin);
    const { buffer } = await fetchLoopbackBytes(url.href, timeout, {
      withHash: false,
      originError: bt('bundle.resource_origin_only'),
      sizeError: bt('bundle.resource_too_large'),
      timeoutError: bt('bundle.resource_timeout'),
    });
    const text = buffer.toString('utf8').trimStart();
    if (!text.startsWith('{')) return undefined;
    return buffer.toString('utf8');
  } catch {
    return undefined;
  }
}

/**
 * 从运行中 Antigravity 本机回环提供的 /i18n/en.json 与 /i18n/zh-CN.json 动态配对合成
 * 静态「英文 -> 官方简体中文」映射表（仅在内存中运行期使用，不落盘第三方文案）。
 *
 * 过滤规则：
 * - 仅处理静态消息（跳过含 $PLACEHOLDER$ / $1 占位符的动态模板，交由既有模板规则兜底）；
 * - 跳过官方未译项（译文与英文相同或不含中文字符），保留给 GravityBox 自研词典兜底；
 * - 跳过噪声文本（URL、纯标识符等）；
 * - 同一英文对应多条官方译文时，按出现频次降序（同频次按首次出现顺序）确定性选取。
 */
export function buildUpstreamI18nDictionary(
  enCatalogText: string,
  zhCatalogText: string
): Record<string, string> {
  let enParsed: unknown;
  let zhParsed: unknown;
  try {
    enParsed = JSON.parse(enCatalogText);
    zhParsed = JSON.parse(zhCatalogText);
  } catch {
    return {};
  }
  if (
    !enParsed || typeof enParsed !== 'object' || Array.isArray(enParsed) ||
    !zhParsed || typeof zhParsed !== 'object' || Array.isArray(zhParsed)
  ) {
    return {};
  }
  const enObj = enParsed as Record<string, unknown>;
  const zhObj = zhParsed as Record<string, unknown>;
  const readMsg = (raw: unknown): string =>
    raw && typeof raw === 'object' && typeof (raw as { message?: unknown }).message === 'string'
      ? (raw as { message: string }).message
      : typeof raw === 'string'
        ? raw
        : '';

  const candidates = new Map<string, Map<string, number>>();
  for (const [id, enEntry] of Object.entries(enObj)) {
    const rawEn = readMsg(enEntry);
    const rawZh = readMsg(zhObj[id]);
    if (!rawEn || !rawZh) continue;
    if (/\$[A-Za-z0-9_]+\$|\$\d+/.test(rawEn)) continue;
    const key = normalizeText(rawEn);
    const zh = rawZh.trim();
    if (!key || !zh) continue;
    if (key === zh || !/[\u3400-\u9fff]/.test(zh)) continue;
    if (looksLikeNoise(key) || isFragmentLiteral(key)) continue;
    let counts = candidates.get(key);
    if (!counts) {
      counts = new Map<string, number>();
      candidates.set(key, counts);
    }
    counts.set(zh, (counts.get(zh) ?? 0) + 1);
  }

  const result: Record<string, string> = {};
  for (const [key, counts] of candidates.entries()) {
    let bestZh = '';
    let bestCount = -1;
    for (const [zh, count] of counts.entries()) {
      if (count > bestCount) {
        bestZh = zh;
        bestCount = count;
      }
    }
    if (bestZh) result[key] = bestZh;
  }
  return result;
}

/** 从同源本机回环服务并行拉取 /i18n/en.json 与 /i18n/zh-CN.json 并合成运行期官方中文映射表。 */
export async function fetchUpstreamI18nDictionaryFromOrigin(
  origin: string,
  timeout = 4000
): Promise<Record<string, string> | undefined> {
  const [enText, zhText] = await Promise.all([
    fetchI18nCatalogFromOrigin(origin, 'en', timeout),
    fetchI18nCatalogFromOrigin(origin, 'zh-CN', timeout),
  ]);
  if (!enText || !zhText) return undefined;
  const entries = buildUpstreamI18nDictionary(enText, zhText);
  return Object.keys(entries).length > 0 ? entries : undefined;
}

/** Keep extractor evidence; generic text is a label, never invent a button role. */
export function extractedKind(kinds: string[] = []): string | undefined {
  const mapping: Record<string,string> = {button:'button',buttonText:'button',primaryLabel:'button',secondaryLabel:'button',confirmLabel:'button',cancelLabel:'button',heading:'heading',header:'heading',title:'heading',subtitle:'heading',placeholder:'placeholder',tooltip:'tooltip',tooltipText:'tooltip',hint:'tooltip',label:'label',labelText:'label',ariaLabel:'attribute','aria-label':'attribute',text:'label',catalog:'label',description:'description',message:'toast'};
  for (const kind of kinds) if (mapping[kind]) return mapping[kind]; return undefined;
}
