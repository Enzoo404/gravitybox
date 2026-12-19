/**
 * Node ESM 测试运行时转发层：将正则安全校验工具转发至 ../dist/regex-safety.js；
 * CDP IIFE 产物由 tools/copy-runtime.mjs 直接在顶部内联 dist/regex-safety.js，不收录本文件。
 */
export * from '../dist/regex-safety.js';
