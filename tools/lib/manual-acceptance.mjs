function isPlainRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const MANUAL_EVIDENCE_SLOTS = ['liveAcceptance', 'preservation', 'rollback'];
const MANUAL_PASSING_STATUSES = new Set(['passed', 'pass', 'verified', 'ok', 'completed', 'succeeded', 'accepted']);
const MANUAL_EXPLICIT_FAIL_STRINGS = new Set([
  'failed',
  'fail',
  'rejected',
  'error',
  'aborted',
  'pending',
  'skipped',
  'skip',
  'unverified',
  'incomplete',
  'blocked',
  'cancelled',
  'canceled',
  'stale',
  'unknown',
  'todo',
  'false',
]);
const MANUAL_PASS_BOOL_KEYS = new Set(['passed', 'ok', 'verified', 'accepted', 'success', 'succeeded']);
const MANUAL_COMPLETION_BOOL_KEYS = new Set(['completed']);
const MANUAL_LEGACY_CONFIRM_BOOL_KEYS = new Set(['tested', 'restored', 'preserved', 'confirmed', 'upgraded']);
const MANUAL_EXIT_CODE_KEYS = new Set(['exitCode', 'code', 'returnCode']);
const MANUAL_FAIL_BOOL_KEYS = new Set([
  'failed',
  'fail',
  'aborted',
  'skipped',
  'skip',
  'blocked',
  'rejected',
  'cancelled',
  'canceled',
  'pending',
  'incomplete',
  'stale',
  'unverified',
]);
const MANUAL_ERROR_KEYS = new Set(['error', 'errors', 'failure', 'failures', 'failedSteps', 'failedCount']);
const MANUAL_STATUS_KEYS = new Set(['status', 'outcome', 'state', 'verdict']);
const MANUAL_STEP_LIST_KEYS = new Set(['steps', 'checks', 'cases', 'items']);
const MANUAL_EVIDENCE_MAX_DEPTH = 16;

function isErrorValuePresent(value) {
  if (value === null || value === undefined || value === false || value === 0) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return !Number.isFinite(value) || value !== 0;
  if (typeof value === 'boolean') return value === true;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
}

function isNonEmptyStringArray(value) {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((item) => typeof item === 'string' && item.trim().length > 0)
  );
}

function validatePassingStatusString(value, fieldPath, out) {
  const normalized = value.trim().toLowerCase();
  if (!normalized) {
    out.push(`${fieldPath}=(empty)`);
  } else if (!MANUAL_PASSING_STATUSES.has(normalized)) {
    out.push(`${fieldPath}=${normalized}`);
  }
}

function hasExplicitPassSignal(node, ancestors = new Set(), depth = 0) {
  if (depth > MANUAL_EVIDENCE_MAX_DEPTH || !isPlainRecord(node) || ancestors.has(node)) return false;
  ancestors.add(node);
  try {
    for (const [k, v] of Object.entries(node)) {
      if (MANUAL_PASS_BOOL_KEYS.has(k) && v === true) return true;
      if (MANUAL_STATUS_KEYS.has(k)) {
        if (typeof v === 'string' && MANUAL_PASSING_STATUSES.has(v.trim().toLowerCase())) return true;
        if (isPlainRecord(v) && hasExplicitPassSignal(v, ancestors, depth + 1)) return true;
      }
      if (k === 'result') {
        if (v === true) return true;
        if (typeof v === 'string' && MANUAL_PASSING_STATUSES.has(v.trim().toLowerCase())) return true;
        if (isPlainRecord(v) && hasExplicitPassSignal(v, ancestors, depth + 1)) return true;
        if (
          Array.isArray(v) &&
          v.length > 0 &&
          v.every((item) => isPlainRecord(item) && hasExplicitPassSignal(item, ancestors, depth + 1))
        ) {
          return true;
        }
      }
      if (
        !MANUAL_STEP_LIST_KEYS.has(k) &&
        !MANUAL_STATUS_KEYS.has(k) &&
        k !== 'result' &&
        isPlainRecord(v) &&
        hasExplicitPassSignal(v, ancestors, depth + 1)
      ) {
        return true;
      }
    }
    return false;
  } finally {
    ancestors.delete(node);
  }
}

function hasExplicitLegacyManualEvidence(block) {
  if (isNonEmptyStringArray(block.screenshots)) return true;
  for (const key of MANUAL_LEGACY_CONFIRM_BOOL_KEYS) {
    if (block[key] === true) return true;
  }
  return false;
}

function inspectOutcomeContainerPayload(obj, path, out) {
  for (const [k, v] of Object.entries(obj)) {
    const fieldPath = `${path}.${k}`;
    if (typeof v === 'string' && MANUAL_EXPLICIT_FAIL_STRINGS.has(v.trim().toLowerCase())) {
      out.push(`${fieldPath}=${v.trim().toLowerCase()}`);
    }
  }
}

function collectManualEvidenceContradictions(node, path, out, ancestors, depth = 0) {
  if (depth > MANUAL_EVIDENCE_MAX_DEPTH) {
    out.push(`${path} 嵌套深度超过上限 (${MANUAL_EVIDENCE_MAX_DEPTH})`);
    return;
  }
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    if (ancestors.has(node)) {
      out.push(`${path} 存在循环引用`);
      return;
    }
    ancestors.add(node);
    for (let i = 0; i < node.length; i += 1) {
      const item = node[i];
      if (item !== null && typeof item === 'object') {
        collectManualEvidenceContradictions(item, `${path}[${i}]`, out, ancestors, depth + 1);
      }
    }
    ancestors.delete(node);
    return;
  }
  if (!isPlainRecord(node)) return;
  if (ancestors.has(node)) {
    out.push(`${path} 存在循环引用`);
    return;
  }
  ancestors.add(node);

  for (const [k, v] of Object.entries(node)) {
    const fieldPath = `${path}.${k}`;
    if (MANUAL_EXIT_CODE_KEYS.has(k)) {
      if (typeof v === 'number') {
        if (!Number.isFinite(v) || v !== 0) {
          out.push(`${fieldPath}=${String(v)}`);
        }
      } else if (typeof v === 'string') {
        if (v.trim() !== '0') {
          out.push(`${fieldPath}=${v.trim() || '(empty)'}`);
        }
      } else if (v !== null && v !== undefined) {
        out.push(`${fieldPath} 类型无效（期望退出码 0）`);
      }
      continue;
    }
    if (MANUAL_PASS_BOOL_KEYS.has(k) || MANUAL_COMPLETION_BOOL_KEYS.has(k) || MANUAL_LEGACY_CONFIRM_BOOL_KEYS.has(k)) {
      if (typeof v !== 'boolean') {
        out.push(`${fieldPath} 必须为布尔值（实际 ${v === null ? 'null' : typeof v}）`);
      } else if (v === false) {
        out.push(`${fieldPath}=false`);
      }
      continue;
    }
    if (MANUAL_FAIL_BOOL_KEYS.has(k)) {
      if (typeof v !== 'boolean') {
        out.push(`${fieldPath} 必须为布尔值（实际 ${v === null ? 'null' : typeof v}）`);
      } else if (v === true) {
        out.push(`${fieldPath}=true`);
      }
      continue;
    }
    if (MANUAL_ERROR_KEYS.has(k)) {
      if (isErrorValuePresent(v)) {
        out.push(`${fieldPath} 存在失败或错误记录`);
      }
      continue;
    }
    if (MANUAL_STATUS_KEYS.has(k)) {
      if (typeof v === 'string') {
        validatePassingStatusString(v, fieldPath, out);
      } else if (isPlainRecord(v)) {
        if (Object.keys(v).length === 0) {
          out.push(`${fieldPath} 不能为空对象`);
        } else {
          const before = out.length;
          inspectOutcomeContainerPayload(v, fieldPath, out);
          collectManualEvidenceContradictions(v, fieldPath, out, ancestors, depth + 1);
          if (out.length === before && !hasExplicitPassSignal(v)) {
            out.push(`${fieldPath} 缺少明确的通过结论`);
          }
        }
      } else {
        out.push(`${fieldPath} 类型无效（期望通过状态字符串）`);
      }
      continue;
    }
    if (k === 'result') {
      if (typeof v === 'string') {
        validatePassingStatusString(v, fieldPath, out);
      } else if (typeof v === 'boolean') {
        if (v === false) out.push(`${fieldPath}=false`);
      } else if (isPlainRecord(v)) {
        if (Object.keys(v).length === 0) {
          out.push(`${fieldPath} 不能为空对象`);
        } else {
          const before = out.length;
          inspectOutcomeContainerPayload(v, fieldPath, out);
          collectManualEvidenceContradictions(v, fieldPath, out, ancestors, depth + 1);
          if (out.length === before && !hasExplicitPassSignal(v)) {
            out.push(`${fieldPath} 缺少明确的通过结论`);
          }
        }
      } else if (Array.isArray(v)) {
        if (v.length === 0) {
          out.push(`${fieldPath} 不能为空数组`);
        } else {
          collectManualEvidenceContradictions(v, fieldPath, out, ancestors, depth + 1);
          for (let i = 0; i < v.length; i += 1) {
            const item = v[i];
            if (!isPlainRecord(item) || !hasExplicitPassSignal(item)) {
              out.push(`${fieldPath}[${i}] 缺少明确的通过结论`);
            }
          }
        }
      } else {
        out.push(`${fieldPath} 类型无效（实际 ${v === null ? 'null' : typeof v}）`);
      }
      continue;
    }
    if (MANUAL_STEP_LIST_KEYS.has(k)) {
      if (!Array.isArray(v) || v.length === 0) {
        out.push(`${fieldPath} 必须为非空数组`);
        continue;
      }
      if (ancestors.has(v)) {
        out.push(`${fieldPath} 存在循环引用`);
        continue;
      }
      ancestors.add(v);
      for (let i = 0; i < v.length; i += 1) {
        const item = v[i];
        const itemPath = `${fieldPath}[${i}]`;
        if (!isPlainRecord(item) || Object.keys(item).length === 0) {
          out.push(`${itemPath} 必须为非空对象`);
        } else {
          const before = out.length;
          collectManualEvidenceContradictions(item, itemPath, out, ancestors, depth + 1);
          if (out.length === before && !hasExplicitPassSignal(item)) {
            out.push(`${itemPath} 缺少明确的通过结论`);
          }
        }
      }
      ancestors.delete(v);
      continue;
    }
    if (v !== null && typeof v === 'object') {
      collectManualEvidenceContradictions(v, fieldPath, out, ancestors, depth + 1);
    }
  }

  ancestors.delete(node);
}

/**
 * 校验人工实机验收证据块（liveAcceptance / preservation / rollback）：
 * - 空对象 `{}` 或仅含 `notes`/负向键不计为有效证据；
 * - 每个必测步骤对象（steps/checks/cases/items）以及对象型 status/outcome/state/verdict/result
 *   必须拥有明确且类型正确的通过结论，缺失结论、未知失败值、非零错误码、深度越界或循环引用均阻断并输出字段路径；
 * - 显式兼容合法旧格式（非空 screenshots 字符串数组或历史布尔确认键为 true），绝不放行无明确成功证明的任意非空对象。
 */
export function evaluateManualAcceptanceEvidence(record) {
  if (!isPlainRecord(record)) {
    return { hasEvidence: false, failed: false, validSlots: [], failedReasons: [] };
  }
  const validSlots = [];
  const failedReasons = [];
  for (const slot of MANUAL_EVIDENCE_SLOTS) {
    const block = record[slot];
    if (block === undefined || block === null) continue;
    if (!isPlainRecord(block)) {
      failedReasons.push(`${slot} 必须为非空对象`);
      continue;
    }
    const entries = Object.entries(block);
    if (entries.length === 0) {
      continue;
    }
    const contradictions = [];
    collectManualEvidenceContradictions(block, slot, contradictions, new Set(), 0);
    if (contradictions.length > 0) {
      failedReasons.push(...contradictions);
      continue;
    }
    const hasVerifiedSteps = [...MANUAL_STEP_LIST_KEYS].some((k) => Array.isArray(block[k]) && block[k].length > 0);
    const hasExplicitSuccess =
      hasExplicitPassSignal(block) || hasVerifiedSteps || hasExplicitLegacyManualEvidence(block);
    if (hasExplicitSuccess) {
      validSlots.push(slot);
    }
  }
  return {
    hasEvidence: validSlots.length > 0,
    failed: failedReasons.length > 0,
    validSlots,
    failedReasons,
  };
}
