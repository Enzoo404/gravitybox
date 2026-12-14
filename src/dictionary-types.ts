/**
 * 词典纯数据结构定义（零业务依赖叶模块）。
 * 供 bundle 与 dictionary 单向共享，消除双边循环依赖。
 */

export type DeclarativeTemplateRule = {
  key: string;
  pattern: string;
  flags?: string;
  replacement: string;
  inlineOnly?: boolean;
};

export type Dictionary = {
  schema: 1;
  version: string;
  entries: Record<string, string>;
  templateRules?: DeclarativeTemplateRule[];
};
