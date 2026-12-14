/**
 * 配额规范化 / 窗口融合兼容出口（薄 barrel）。
 *
 * 实际实现按职责拆分至 `src/accounts/quota-{types,normalize,merge,standalone}.ts`。
 */

export * from './accounts/quota-types.js';
export * from './accounts/quota-normalize.js';
export * from './accounts/quota-merge.js';
export * from './accounts/quota-standalone.js';
