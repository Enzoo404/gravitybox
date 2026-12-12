import type { PageKey, UiConfig } from './types';

export const NAVIGATION_VERSION = 6;

export const PAGE_INDEX_MAP: readonly PageKey[] = [
  'overview',
  'accounts',
  'usage',
  'insights',
  'settings',
  'about',
];

export function isPageKey(value: unknown): value is PageKey {
  return typeof value === 'string' && (PAGE_INDEX_MAP as readonly string[]).includes(value);
}

export function pageKeyToIndex(page: PageKey): number {
  const idx = PAGE_INDEX_MAP.indexOf(page);
  return idx >= 0 ? idx : 0;
}

export interface MigratedNavigationState {
  page: PageKey;
  lastPage: number;
  lastPageKey: PageKey;
  navigationVersion: number;
  migrated: boolean;
}

/**
 * 将历史 5 页（v1.3.2: 0:overview, 1:accounts, 2:usage, 3:settings, 4:about）配置
 * 平滑迁移到 6 页（v1.4.0: 0:overview, 1:accounts, 2:usage, 3:insights, 4:settings, 5:about），
 * 同时兼容已完成迁移的二次启动（navigationVersion === 6）及已使用过 1.4.0 预览版（lastPage === 5 或含 lastPageKey）的配置。
 */
export function resolveMigratedNavigation(
  cfg: Pick<UiConfig, 'lastPage' | 'lastPageKey' | 'navigationVersion'>,
): MigratedNavigationState {
  const rawLastPage = Number.isInteger(cfg.lastPage) ? cfg.lastPage : 0;
  const rawKey = isPageKey(cfg.lastPageKey) ? cfg.lastPageKey : undefined;
  const navVersion = typeof cfg.navigationVersion === 'number' && Number.isInteger(cfg.navigationVersion)
    ? cfg.navigationVersion
    : undefined;

  if (navVersion === NAVIGATION_VERSION) {
    const resolvedPage: PageKey = rawKey
      ?? (rawLastPage >= 0 && rawLastPage < PAGE_INDEX_MAP.length ? PAGE_INDEX_MAP[rawLastPage]! : 'overview');
    const resolvedIdx = pageKeyToIndex(resolvedPage);
    return {
      page: resolvedPage,
      lastPage: resolvedIdx,
      lastPageKey: resolvedPage,
      navigationVersion: NAVIGATION_VERSION,
      migrated: rawLastPage !== resolvedIdx || cfg.lastPageKey !== resolvedPage,
    };
  }

  // 含有效稳定页面名（如已使用过带 lastPageKey 的新版配置）时直接以此为准
  if (rawKey) {
    const resolvedIdx = pageKeyToIndex(rawKey);
    return {
      page: rawKey,
      lastPage: resolvedIdx,
      lastPageKey: rawKey,
      navigationVersion: NAVIGATION_VERSION,
      migrated: true,
    };
  }

  // 1.4.0 预览版可能写入过 lastPage === 5（About）；1.3.2 五页最大值为 4，不可能出现 5
  if (rawLastPage === 5) {
    return {
      page: 'about',
      lastPage: 5,
      lastPageKey: 'about',
      navigationVersion: NAVIGATION_VERSION,
      migrated: true,
    };
  }

  // 1.3.2 五页（0..4）→ 1.4.0 六页：3(Settings)→4, 4(About)→5；其余 0/1/2 不变，越界回退 0
  const legacyMap: Record<number, number> = { 0: 0, 1: 1, 2: 2, 3: 4, 4: 5 };
  const mappedIdx = Object.prototype.hasOwnProperty.call(legacyMap, rawLastPage) ? legacyMap[rawLastPage]! : 0;
  const mappedPage = PAGE_INDEX_MAP[mappedIdx] ?? 'overview';
  return {
    page: mappedPage,
    lastPage: mappedIdx,
    lastPageKey: mappedPage,
    navigationVersion: NAVIGATION_VERSION,
    migrated: true,
  };
}
