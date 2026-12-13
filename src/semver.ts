/**
 * 零依赖版本号解析与比较工具（兼容 2.x.y 语义化版本与 1.0.YYYYMMDD... 日期戳发布号）。
 */
export function parseAppVersionRank(version: string): number[] | null {
  const match = version.trim().match(/^(\d+(?:\.\d+)*)/);
  if (!match) return null;
  const raw = match[1]!;
  const segments = raw.split('.');
  const parts = segments.map(Number);
  if (parts.some(n => !Number.isFinite(n))) return null;
  // Date-stamped releases (e.g. 1.0.20261103010115) rank above 2.x.y semver layers.
  if (parts.length >= 3 && parts[0] === 1 && parts[1] === 0 && (segments[2]?.length ?? 0) >= 8) {
    return [9999, ...parts];
  }
  return parts;
}

export function compareAppVersions(a: string, b: string): number {
  const va = parseAppVersionRank(a);
  const vb = parseAppVersionRank(b);
  if (!va && !vb) return a.localeCompare(b);
  if (!va) return -1;
  if (!vb) return 1;
  for (let i = 0; i < Math.max(va.length, vb.length); i += 1) {
    const diff = (va[i] ?? 0) - (vb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}
