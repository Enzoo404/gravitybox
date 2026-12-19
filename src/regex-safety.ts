/**
 * 声明式模板规则的 ReDoS 正则安全校验工具。
 * 保持零 Node.js 内置依赖，以便同时供后端 `src/dictionary.ts` 与经典浏览器 IIFE `dist/engine.js` 共享。
 */

export function isRepeatableBraceQuantifier(tail: string): boolean {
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
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === ']' && inCharClass) {
      inCharClass = false;
      continue;
    }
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
        next === '+' || next === '*' || (next === '{' && isRepeatableBraceQuantifier(pattern.slice(i + 1)));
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
      (ch === '+' || ch === '*' || (ch === '{' && isRepeatableBraceQuantifier(pattern.slice(i)))) &&
      groupState.length > 0
    ) {
      groupState[groupState.length - 1]!.quantified = true;
    }
  }
  return false;
}
