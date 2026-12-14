/**
 * Node ESM 测试运行时转发层：将格式化工具转发至 ../dist/metric-format.js；
 * CDP IIFE 产物由 tools/copy-runtime.mjs 直接在顶部内联 dist/metric-format.js，不收录本文件。
 */
export * from '../dist/metric-format.js';
