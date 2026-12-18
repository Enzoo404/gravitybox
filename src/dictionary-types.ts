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
  /** 用户层（增量补全 + 个人覆盖）只读快照，确保官方实时 zh-CN 叠层绝不反向覆盖用户自定义译文 */
  userOverrideEntries?: Record<string, string>;
  /** 个人覆盖.json 中声明的全局键（小写），用于叠加官中层后仍保持清除同键 @ui: 场景覆盖 */
  personalGlobalKeys?: string[];
};
