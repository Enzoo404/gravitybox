/**
 * Antigravity 运行时动态模板规则核心工具、正则安全校验、基础规则分片与保序分桶索引。
 * 在经典 IIFE 中位于 engine-template-rules.js 之前加载。
 */

import { hasNestedQuantifiedGroup } from './engine-regex-safety.js';

export { isRepeatableBraceQuantifier, hasNestedQuantifiedGroup } from './engine-regex-safety.js';

export function compileDeclarativeTemplateRules(rawRules) {
  if (!Array.isArray(rawRules) || rawRules.length === 0) return [];
  const compiled = [];
  for (const item of rawRules) {
    if (!item || typeof item !== 'object') continue;
    const key = typeof item.key === 'string' ? item.key.trim() : '';
    const patternSrc = typeof item.pattern === 'string' ? item.pattern : '';
    const flags = typeof item.flags === 'string' ? item.flags : 'i';
    const replacement = typeof item.replacement === 'string' ? item.replacement : '';
    if (!key || key.length > 240 || !patternSrc || patternSrc.length > 320 || !patternSrc.startsWith('^') || !replacement || replacement.length > 400) continue;
    if (!/^[iu]*$/.test(flags)) continue;
    if (hasNestedQuantifiedGroup(patternSrc) || /(\([^)]*[+*][^)]*\))[+*?]/.test(patternSrc)) continue;
    try {
      const pattern = new RegExp(patternSrc, flags);
      compiled.push({
        key,
        pattern,
        inlineOnly: item.inlineOnly === true || /\{\d+\}/.test(key),
        replace: (...args) => {
          const groups = args.slice(1, -2);
          return replacement.replace(/\$([1-9]\d?|\$)/g, (_, token) => {
            if (token === '$') return '$';
            const idx = Number(token) - 1;
            return groups[idx] !== undefined ? String(groups[idx]) : '';
          });
        },
      });
      if (compiled.length >= 256) break;
    } catch {}
  }
  return compiled;
}

export const RE_DUR_D = /(\d+)\s*d\b/gi;
export const RE_DUR_H = /(\d+)\s*h\b/gi;
export const RE_DUR_M = /(\d+)\s*m\b/gi;
export const RE_DUR_S = /(\d+)\s*s\b/gi;
export const RE_DUR_MS = /(\d+)\s*ms\b/gi;
export const RE_WHITESPACE = /\s+/g;

export function formatDuration(d) {
  return d
    .replace(RE_DUR_D, '$1天')
    .replace(RE_DUR_H, '$1小时')
    .replace(RE_DUR_M, '$1分')
    .replace(RE_DUR_S, '$1秒')
    .replace(RE_DUR_MS, '$1毫秒')
    .replace(RE_WHITESPACE, '');
}

export const ENTITY_PROSE_STOP_WORDS = /^(?:a|an|the|your|our|my|this|that|these|those|what|when|where|how|why|which|who|all|any|some|each|every|more|most|allowed|denied|default|global|local|remote|external|workspace|editor|built-in|tab|link|hooks|new|other|in|on|at|to|for|from|with|by|of|as|if|or|and)\b/i;

export function isEntityNameSlot(value, maxWords = 4) {
  const v = String(value || '').trim();
  if (!v || v.length > 80) return false;
  if (/[.?!;:{}\n()]/.test(v)) return false;
  if (v.includes(', ')) return false;
  const words = v.split(/\s+/);
  if (words.length > maxWords) return false;
  if (words.length >= 2 && ENTITY_PROSE_STOP_WORDS.test(words[0])) return false;
  return true;
}

export const PERMISSION_PRESET_LABELS = {
  'request review': '每次询问',
  default: '按需询问',
  auto: '自动审批',
  turbo: '跳过审批',
  autonomous: '自主模式',
};

export const PERMISSION_PRESET_ARIA_LABELS = {
  'request review': '每次询问',
  default: '按需询问',
  auto: '自动审批',
  turbo: '跳过审批 (Turbo)',
  autonomous: '自主模式',
};

export const PERMISSION_PRESET_SUBTITLES = [
  'Every command requires approval',
  '每条命令均需批准',
  'Ask before sensitive operations',
  '在执行敏感操作前询问',
  '仅在执行敏感操作前询问',
  'Automatically decide if commands run',
  '自动决定是否运行命令',
  '自动判断是否直接运行命令',
  'Run all commands without restriction',
  '无限制运行所有命令',
  '无限制地运行所有命令',
  '免审批无限制运行所有命令',
];

export function translateKeybindingExamples(text) {
  return String(text || '')
    .replace(/\bFocus Input\b/g, '聚焦输入框')
    .replace(/\bNew Conversation\b/g, '新建对话')
    .replace(/\bPicker in chat\b/g, '对话内选择器')
    .replace(/\bPicker\b/g, '选择器')
    .replace(/\bSettings\b/g, '设置')
    .replace(/\bHistory\b/g, '历史记录')
    .replace(/,\s+/g, '，');
}

/**
 * 基础动态模板规则分片（第 0–7 节：模型配额头、执行时长、折叠分页、计数标签、权限预设、相对时间与筛选）。
 */
export function createEngineTemplateRulesCore({
  nestedLabel,
  entryFor,
  normalize,
  MODEL_GROUP_LABEL,
  isRelativeTimeBadge = (_el) => false,
  isElapsedDurationNode = (_el) => false,
}) {
  return [
    { key: "{model} Weekly Limit", pattern: /^(Gemini(?:\s+\d+(?:\.\d+)?)?(?:\s+[A-Za-z][\w-]{0,48}){1,3})\s+Weekly\s+Limit$/i, replace: (_, model) => `${model} 每周限额` },
    { key: "{model} Daily Limit", pattern: /^(Gemini(?:\s+\d+(?:\.\d+)?)?(?:\s+[A-Za-z][\w-]{0,48}){1,3})\s+Daily\s+Limit$/i, replace: (_, model) => `${model} 每日限额` },
    { key: "{model} Five Hour Limit", pattern: /^(Gemini(?:\s+\d+(?:\.\d+)?)?(?:\s+[A-Za-z][\w-]{0,48}){1,3})\s+Five\s+Hour\s+Limit$/i, replace: (_, model) => `${model} 5小时限额` },
    { key: "Models within this group: {models}", pattern: MODEL_GROUP_LABEL, replace: (_, models) => `此组包含的模型：${models}` },
    { key: "Load older messages, showing {shown} of {total}", pattern: /^Load older messages, showing (\d+) of (\d+)$/i, replace: (_,shown,total) => `加载更早消息（已显示 ${shown} / ${total} 条）` },
    {
      key: "Resets in {duration}", pattern: /^Resets in (<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i,
      replace: (_, time) => time === '<1m' ? '将在 1 分钟内重置' : `${time.replace(/(\d+)d/g, '$1天').replace(/(\d+)h/g, '$1小时').replace(/(\d+)m/g, '$1分钟').replace(/(\d+)s/g, '$1秒')}后重置`
    },
    {
      key: "{window} limit, resets in {duration}",
      pattern: /^((?:\d+[smhd]|Weekly|Daily))\s+limit,\s*resets\s+in\s+(<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i,
      replace: (_, window, time) => {
        let winText = window;
        const wLower = window.toLowerCase();
        if (wLower === 'weekly') winText = '每周';
        else if (wLower === 'daily') winText = '每日';
        else {
          const m = window.match(/^(\d+)([smhd])$/i);
          if (m) winText = `${m[1]}${{ s: '秒', m: '分钟', h: '小时', d: '天' }[m[2].toLowerCase()] || m[2]}`;
        }
        const timeText = time === '<1m' ? '将在 1 分钟内重置' : `${time.replace(/(\d+)d/g, '$1天').replace(/(\d+)h/g, '$1小时').replace(/(\d+)m/g, '$1分钟').replace(/(\d+)s/g, '$1秒')}后重置`;
        return `${winText}限额，${timeText}`;
      }
    },
    {
      key: "{window} limit",
      pattern: /^(\d+)([smhd])\s+limit$/i,
      replace: (_, count, unit) => `${count}${{ s: '秒', m: '分钟', h: '小时', d: '天' }[unit.toLowerCase()] || unit}限额`
    },
    {
      key: "{percent}% left",
      pattern: /^(\d+)%\s+left$/i,
      replace: (_, p) => `${p}% 剩余`
    },
    {
      key: "Send feedback as {email}",
      pattern: /^Send feedback as\s+(.+)$/i,
      replace: (_, email) => `以 ${email} 身份发送反馈`
    },
    // 1. Agent 执行时长与阶段状态 (如 Worked for 49s / Stopped after 12s / 42s / 1m 12s)
    {
      key: "Worked for {duration}", pattern: /^Worked for\s+(\d+.*)$/i,
      replace: (_, d) => `已用时 ${formatDuration(d)}`
    },
    {
      key: "Stopped after {duration}", pattern: /^Stopped after\s+(\d+.*)$/i,
      replace: (_, d) => `在 ${formatDuration(d)} 后停止`
    },
    {
      key: "Thinking duration: {duration}", pattern: /^Thinking duration:\s*(\d+.*)$/i,
      replace: (_, d) => `思考时长：${formatDuration(d)}`
    },
    {
      key: "Thinking for {duration}", pattern: /^(?:Thought|Thinking)\s+for\s+(\d+.*)$/i,
      replace: (_, d) => `已思考 ${formatDuration(d)}`
    },
    {
      key: "{duration}",
      pattern: /^(?:\d+\s*d\s+)?(?:\d+\s*h\s+)?\d+\s*m\s+\d+\s*s$|^(?:\d+\s*d\s+)?\d+\s*h\s+\d+\s*m$|^\d+\s*(?:ms|s)$/i,
      replace: (d) => formatDuration(d)
    },

    // 2. 列表折叠展开与分页 (如 See 6 more / See 5 more plugins)
    {
      key: "See {count} more {category}", pattern: /^See\s+(\d+)\s+more\s+(.+)$/i,
      replace: (_, n, type) => {
        const typeMap = {
          plugins: '个插件',
          skills: '个技能',
          bundles: '个扩展包',
          items: '项',
          widgets: '个小部件',
          tools: '个工具',
          models: '个模型',
          options: '个选项'
        };
        const mapped = typeMap[type.toLowerCase().trim()];
        return mapped ? `查看另外 ${n} ${mapped}` : `查看另外 ${n} 个${type}`;
      }
    },
    {
      key: "See {count} more", pattern: /^See\s+(\d+)\s+more$/i,
      replace: (_, n) => `查看另外 ${n} 项`
    },
    {
      key: "Show {count} more", pattern: /^Show\s+(\d+)\s+more$/i,
      replace: (_, n) => `显示另外 ${n} 项`
    },
    {
      key: "Page {page} of {total}", pattern: /^Page\s+(\d+)\s+of\s+(\d+)$/i,
      replace: (_, p, total) => `第 ${p} 页，共 ${total} 页`
    },
    {
      key: "Showing {count} of {total}", pattern: /^Showing\s+(\d+)\s+of\s+(\d+)(?:\s+(.+))?$/i,
      replace: (_, a, b, rest) => {
        if (!rest) return `显示第 ${a} / ${b} 项`;
        const restLower = rest.toLowerCase().trim();
        if (restLower === 'results') return `显示第 ${a} / ${b} 个结果`;
        if (restLower === 'messages') return `显示第 ${a} / ${b} 条消息`;
        if (restLower === 'items') return `显示第 ${a} / ${b} 项`;
        return `显示第 ${a} / ${b} 项（${rest}）`;
      }
    },
    {
      key: "No more older messages, showing {count} of {total}", pattern: /^No more older messages,\s*showing\s+(\d+)\s+of\s+(\d+)$/i,
      replace: (_, a, b) => `没有更早的消息了，当前显示第 ${a} / ${b} 条`
    },

    // 3. 针对特定目标的动态操作 (如 More actions for Google Drive)
    {
      key: "More actions for {name}", pattern: /^More actions for\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, name) => `${name} 的更多操作`
    },

    // 4. 计数类动态标签 (tools / plugins / steps / comments / results)
    {
      key: "{count} tools enabled", pattern: /^(\d+)\s+tools?\s+enabled$/i,
      replace: (_, n) => `已启用 ${n} 个工具`
    },
    {
      key: "{count} plugins enabled", pattern: /^(\d+)\s+plugins?\s+enabled$/i,
      replace: (_, n) => `已启用 ${n} 个插件`
    },
    {
      key: "{count} skills enabled", pattern: /^(\d+)\s+skills?\s+enabled$/i,
      replace: (_, n) => `已启用 ${n} 个技能`
    },
    {
      key: "{count} rules enabled", pattern: /^(\d+)\s+rules?\s+enabled$/i,
      replace: (_, n) => `已启用 ${n} 条规则`
    },
    {
      key: "{count} hooks enabled", pattern: /^(\d+)\s+hooks?\s+enabled$/i,
      replace: (_, n) => `已启用 ${n} 个钩子`
    },
    {
      key: "({count} steps)", pattern: /^\((\d+)\s+steps?\)$/i,
      replace: (_, n) => `(${n} 步)`
    },
    {
      key: "({count} comments)", pattern: /^\((\d+)\s+comments?\)$/i,
      replace: (_, n) => `(${n} 条评论)`
    },
    {
      key: "{count} results", pattern: /^(\d+)\s+results?$/i,
      replace: (_, n) => `${n} 个结果`
    },
    {
      key: "{count} files", pattern: /^(\d+)\s+files?$/i,
      replace: (_, n) => `${n} 个文件`
    },
    {
      key: "{count} conversations", pattern: /^(\d+)\s+conversations?$/i,
      replace: (_, n) => `${n} 个对话`
    },
    {
      key: "{count} changes", pattern: /^(\d+)\s+changes?$/i,
      replace: (_, n) => `${n} 处更改`
    },
    {
      key: "{count} errors", pattern: /^(\d+)\s+errors?$/i,
      replace: (_, n) => `${n} 个错误`
    },
    {
      key: "{count} warnings", pattern: /^(\d+)\s+warnings?$/i,
      replace: (_, n) => `${n} 个警告`
    },
    {
      key: "{count} items", pattern: /^(\d+)\s+items?$/i,
      replace: (_, n) => `${n} 项`
    },
    {
      key: "{count} selected", pattern: /^(\d+)\s+selected$/i,
      replace: (_, n) => `已选择 ${n} 项`
    },
    {
      key: "Retry ({count})", pattern: /^Retry\s+\((\d+)\)$/i,
      replace: (_, n) => `重试 (${n})`
    },
    {
      key: "{count} files changed", pattern: /^(\d+)\s+files?\s+changed$/i,
      replace: (_, n) => `已更改 ${n} 个文件`
    },
    {
      key: "Select model, current: {model}", pattern: /^Select model,\s*current:\s*(.+)$/i,
      replace: (_, m) => `选择模型，当前：${m}`
    },

    // 5. 权限预设动态选择器 (如 Agent permissions preset selector, current: Turbo)
    {
      key: "Agent permissions preset selector, current: {preset}", pattern: /^Agent permissions preset selector,\s*current:\s*(.+)$/i,
      replace: (_, preset) => {
        const clean = preset.trim();
        return `智能体权限预设选择器，当前：${PERMISSION_PRESET_ARIA_LABELS[clean.toLowerCase()] || clean}`;
      }
    },
    {
      key: "Agent permissions preset: {preset}, {detail}", pattern: /^Agent permissions preset:\s*([^,]+),\s*(.+)$/i,
      replace: (_, preset, detail) => {
        const cleanPreset = preset.trim();
        const presetLabel = PERMISSION_PRESET_ARIA_LABELS[cleanPreset.toLowerCase()] || cleanPreset;
        const detailNorm = normalize(detail);
        const detailLabel = entryFor(detailNorm) || detail.trim();
        return `智能体权限预设：${presetLabel}，${detailLabel}`;
      }
    },

    // 6. 侧边栏相对时间徽章 (如 13m、5d、1mo、13m ago)
    {
      key: "{count}{timeUnit} ago", pattern: /^(\d+)\s*(s|m|h|d|w|mo|y)\s+ago$/i,
      replace: (_, n, u) => {
        const uMap = { s: '秒前', m: '分钟前', h: '小时前', d: '天前', w: '周前', mo: '个月前', y: '年前' };
        return `${n}${uMap[u.toLowerCase()] || u}`;
      }
    },
    {
      key: "Running {count} tasks", pattern: /^Running\s+(\d+)\s+tasks?$/i,
      replace: (_, n) => `正在运行 ${n} 个任务`
    },
    {
      key: "Completed {count} tasks", pattern: /^Completed\s+(\d+)\s+tasks?$/i,
      replace: (_, n) => `已完成 ${n} 个任务`
    },
    {
      key: "{count}{timeUnit}", pattern: /^(\d+)(m|h|d|w|mo|y)$/,
      guard: (el) =>
        (isRelativeTimeBadge(el) || Boolean(el?.closest?.('[data-gravitybox-ui]'))) &&
        !isElapsedDurationNode(el) &&
        !el?.closest?.('[data-testid*="model"],[data-testid*="quota"],[role="menu"]'),
      replace: (_, n, u) => {
        const uMap = { m: '分钟前', h: '小时前', d: '天前', w: '周前', mo: '个月前', y: '年前' };
        return `${n}${uMap[u] || u}`;
      }
    },

    // 7. 过滤项与全局安装路径
    {
      key: "Filter skills and rules: {filter}",
      pattern: /^Filter\s+skills\s+and\s+rules:\s*(.+)$/i,
      replace: (_, filter) => `筛选技能与规则：${nestedLabel(filter)}`
    },
    {
      key: "Filter {category}: All", pattern: /^Filter\s+(.+):\s+All$/i,
      replace: (_, cat) => `筛选 ${entryFor(cat) || cat}：全部`
    },
    {
      key: "Global: Installed in {path}", pattern: /^Global:\s+Installed in\s+(.+)$/i,
      replace: (_, p) => `全局：已安装于 ${p}`
    },
  ];
}

/**
 * 在尊重转义字符、字符类 `[...]` 与圆括号嵌套的前提下，按顶层 `|` 拆分正则源码。
 * @param {string} str
 * @returns {string[]}
 */
function splitTopLevelAlternatives(str) {
  const parts = [];
  let depth = 0;
  let inClass = false;
  let start = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      if (depth > 0) depth--;
    } else if (ch === '|' && depth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

/**
 * 找到位于 `openIdx` 处的 `(` 对应的闭合 `)` 下标，若不匹配返回 -1。
 * @param {string} str
 * @param {number} openIdx
 * @returns {number}
 */
function findMatchingParen(str, openIdx) {
  let depth = 0;
  let inClass = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

const LEADING_WORD_BOUNDARY_RE = /^([A-Za-z]+)(?:\\s|[\s:,\-!.'’"(]|\[['’]+\]|\\b|\(\?:\\s|$)/;
const LEADING_OPT_PLURAL_RE = /^([A-Za-z]{2,})\?(?:\\s|[\s:,\-!.'’"(]|\\b|$)/;
const LEADING_WORD_ALT_RE = /^([A-Za-z]+)\((?:\?:)?([A-Za-z|]+)\)(?:\\s|[\s:,\-!.'’"(]|\\b|$)/;
const OPTIONAL_DIGIT_PREFIX_RE = /^(?:\(\?:\\d[^()]*\)\?)+/;
const REGEX_META_CHARS = new Set(['\\', '(', ')', '[', ']', '{', '}', '.', '^', '$', '|', '*', '+', '?']);

/**
 * 从已去掉前导 `^` 的单条锚定分支中保守提取前导索引目标（数字、首词集合或首字符集合）。
 * 只要无法严格证明必走该分桶，即返回 null 交给后缀索引或兜底桶，保证与线性扫描 100% 等价。
 * @param {string} body
 * @param {number} depth
 * @returns {{ digits: boolean, words: Set<string>, chars: Set<string> } | null}
 */
function extractBranchLeadingTargets(body, depth) {
  if (!body || depth > 4) return null;
  const digitsOnly = body.replace(OPTIONAL_DIGIT_PREFIX_RE, '');
  if (/^\(?\\d/.test(digitsOnly)) {
    return { digits: true, words: new Set(), chars: new Set() };
  }
  if (body.startsWith('(')) {
    const closeIdx = findMatchingParen(body, 0);
    if (closeIdx < 0) return null;
    const afterChar = body[closeIdx + 1];
    if (afterChar === '?' || afterChar === '*') return null;
    let inner = body.slice(1, closeIdx);
    if (inner.startsWith('?:')) {
      inner = inner.slice(2);
    } else if (inner.startsWith('?')) {
      return null;
    }
    const alts = splitTopLevelAlternatives(inner);
    if (alts.length === 0) return null;
    let digits = false;
    const words = new Set();
    const chars = new Set();
    for (const alt of alts) {
      const sub = extractBranchLeadingTargets(alt, depth + 1);
      if (!sub) return null;
      if (sub.digits) digits = true;
      for (const w of sub.words) words.add(w);
      for (const c of sub.chars) chars.add(c);
    }
    return { digits, words, chars };
  }
  const altMatch = LEADING_WORD_ALT_RE.exec(body);
  if (altMatch) {
    const prefix = altMatch[1].toLowerCase();
    const suffixes = altMatch[2].split('|');
    if (suffixes.every((s) => s.length > 0)) {
      const words = new Set();
      for (const s of suffixes) words.add(prefix + s.toLowerCase());
      return { digits: false, words, chars: new Set() };
    }
  }
  const optPlural = LEADING_OPT_PLURAL_RE.exec(body);
  if (optPlural) {
    const full = optPlural[1].toLowerCase();
    return { digits: false, words: new Set([full, full.slice(0, -1)]), chars: new Set() };
  }
  const wordMatch = LEADING_WORD_BOUNDARY_RE.exec(body);
  if (wordMatch) {
    return { digits: false, words: new Set([wordMatch[1].toLowerCase()]), chars: new Set() };
  }
  if (body.startsWith('\\(') && body[2] !== '?' && body[2] !== '*') {
    return { digits: false, words: new Set(), chars: new Set(['(']) };
  }
  const first = body[0];
  if (
    first &&
    !REGEX_META_CHARS.has(first) &&
    !/[A-Za-z0-9]/.test(first) &&
    body[1] !== '?' &&
    body[1] !== '*'
  ) {
    return { digits: false, words: new Set(), chars: new Set([first]) };
  }
  return null;
}

/**
 * 针对完整正则源码提取前导分桶目标；若存在顶层 `|`，所有分支均须以 `^` 锚定且可证明。
 * @param {string} src
 */
function extractLeadingTargets(src) {
  if (!src || !src.startsWith('^')) return null;
  const alts = splitTopLevelAlternatives(src);
  let digits = false;
  const words = new Set();
  const chars = new Set();
  for (const alt of alts) {
    if (!alt.startsWith('^')) return null;
    const sub = extractBranchLeadingTargets(alt.slice(1), 0);
    if (!sub) return null;
    if (sub.digits) digits = true;
    for (const w of sub.words) words.add(w);
    for (const c of sub.chars) chars.add(c);
  }
  if (!digits && words.size === 0 && chars.size === 0) return null;
  return { digits, words, chars };
}

/**
 * 对无法按前导词/符号分桶的通配前缀规则，保守提取尾字符分桶集合（大小写折叠）。
 * @param {string} src
 * @returns {Set<string> | null}
 */
function extractTrailingChars(src) {
  if (!src || !src.endsWith('$')) return null;
  if (splitTopLevelAlternatives(src).length !== 1) return null;
  let core = src.slice(0, -1);
  const chars = new Set();
  if (core.endsWith('\\.?' )) {
    chars.add('.');
    core = core.slice(0, -3);
  }
  if (core.endsWith('\\)')) {
    chars.add(')');
    return chars;
  }
  if (core.endsWith('\\]')) {
    chars.add(']');
    return chars;
  }
  const optChar = /([A-Za-z])([A-Za-z])\?$/.exec(core);
  if (optChar && core[optChar.index - 1] !== '\\') {
    chars.add(optChar[1].toLowerCase());
    chars.add(optChar[2].toLowerCase());
    return chars;
  }
  if (/(?:\(\\d\+\)|\\d\+)$/.test(core)) {
    for (let d = 0; d <= 9; d++) chars.add(String(d));
    return chars;
  }
  const last = core[core.length - 1];
  const prev = core[core.length - 2];
  if (last && /[A-Za-z]/.test(last) && prev !== '\\') {
    chars.add(last.toLowerCase());
    return chars;
  }
  return null;
}

/**
 * @param {Map<string, Array<{ idx: number, rule: any }>>} map
 * @param {string} key
 * @param {{ idx: number, rule: any }} entry
 */
function pushBucketEntry(map, key, entry) {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(entry);
}

// 按 inlineOnly 与锚定首词 / 数字 / 首字符 / 尾字符建多路保序索引，同时保留原始规则索引以严格保序归并遍历，
// 将单次未命中正则测试从 ~445 条（含 52+ 条兜底扫描）降至极低候选数，结果与全量线性扫描 100% 等价。
export function buildTemplateIndex(rules) {
  const createIndex = () => ({
    wordBuckets: new Map(),
    digitRules: [],
    charBuckets: new Map(),
    suffixCharBuckets: new Map(),
    fallbackRules: [],
  });
  const nonInline = createIndex();
  const inline = createIndex();
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    const bucket = rule.inlineOnly ? inline : nonInline;
    const src = rule.pattern?.source || '';
    const entry = { idx: i, rule };
    const leading = extractLeadingTargets(src);
    if (leading) {
      if (leading.digits) bucket.digitRules.push(entry);
      for (const w of leading.words) pushBucketEntry(bucket.wordBuckets, w, entry);
      for (const c of leading.chars) pushBucketEntry(bucket.charBuckets, c, entry);
      continue;
    }
    const trailing = extractTrailingChars(src);
    if (trailing && trailing.size > 0) {
      for (const c of trailing) pushBucketEntry(bucket.suffixCharBuckets, c, entry);
      continue;
    }
    bucket.fallbackRules.push(entry);
  }
  return { nonInline, inline };
}
