import {
  createEngineTemplateRulesCore,
  formatDuration,
} from './engine-template-rules-core.js';
import { createEngineTemplateRulesLegacy } from './engine-template-rules-legacy.js';
import { createEngineTemplateRulesRecent } from './engine-template-rules-recent.js';

export {
  isRepeatableBraceQuantifier,
  hasNestedQuantifiedGroup,
  compileDeclarativeTemplateRules,
  RE_DUR_D,
  RE_DUR_H,
  RE_DUR_M,
  RE_DUR_S,
  RE_DUR_MS,
  RE_WHITESPACE,
  formatDuration,
  ENTITY_PROSE_STOP_WORDS,
  isEntityNameSlot,
  PERMISSION_PRESET_LABELS,
  PERMISSION_PRESET_ARIA_LABELS,
  PERMISSION_PRESET_SUBTITLES,
  translateKeybindingExamples,
  buildTemplateIndex,
} from './engine-template-rules-core.js';

/**
 * Antigravity 运行时动态模板规则入口与装配器 (Engine Template Rules & Index)。
 *
 * 合并 core / legacy / recent 三个规则分片，并在本文件保留配额限额、内联整句与最新版本
 * (2.38.0+) 动态规则，确保全部规则遍历优先级与原单体文件 100% 等价。
 */

export function createEngineTemplateRules({
  nestedLabel,
  entryFor,
  normalize,
  MODEL_GROUP_LABEL,
  isRelativeTimeBadge = (_el) => false,
  isElapsedDurationNode = (_el) => false,
}) {
  const coreRules = createEngineTemplateRulesCore({
    nestedLabel,
    entryFor,
    normalize,
    MODEL_GROUP_LABEL,
    isRelativeTimeBadge,
    isElapsedDurationNode,
  });

  /** @param {string} period */
  const translateQuotaPeriod = (period) => {
    const normP = period.toLowerCase().replace(/\s+/g, ' ');
    /** @type {Record<string, string>} */
    const pMap = { weekly: '每周', daily: '每日', '5-hour': '5小时', 'five-hour': '5小时', 'five hour': '5小时' };
    return pMap[normP] || period;
  };
  /** @param {string} time */
  const translateQuotaDuration = (time) =>
    time
      .replace(/(\d+)\s*days?/gi, '$1天')
      .replace(/(\d+)\s*hours?/gi, '$1小时')
      .replace(/(\d+)\s*minutes?/gi, '$1分钟')
      .replace(/(\d+)\s*seconds?/gi, '$1秒')
      .replace(/,\s*/g, ' ')
      .trim();

  const quotaAndInlineRules = [
    // 8. 模型配额与刷新限额动态提示 (如 You have used some of your weekly limit, it will fully refresh in 20 hours, 52 minutes.)
    {
      key: "You have used some of your {period} limit, it will fully refresh in {duration}.",
      pattern: /^You have (used some of|hit) your (weekly|daily|5-hour|five[- ]hour|\d+[- ]?(?:hour|day|minute)|\w+) limit, it (will fully refresh|will refresh|refreshes) in ([^.]+?)(?:\.\s*(If on a supported paid plan, you can use AI credits in the interim or upgrade to a higher tier))?\.?$/i,
      replace: (_, action, period, refreshVerb, time, paidHint) => {
        const actZh = /hit/i.test(action) ? '已达到' : '已使用了部分';
        const pZh = translateQuotaPeriod(period);
        const verbZh = /fully/i.test(refreshVerb) ? '完全刷新' : '刷新';
        const timeZh = translateQuotaDuration(time);
        const tailZh = paidHint
          ? '如果您使用的是支持的付费套餐，在此期间可以使用 AI 额度，或升级至更高层级。'
          : '';
        return `您${actZh}${pZh}限额，将在 ${timeZh} 后${verbZh}。${tailZh}`;
      }
    },
    {
      key: "You have hit your {period} limit, the {otherPeriod} limit does not currently apply. Your {refreshPeriod} limit will fully refresh in {duration}.",
      pattern: /^You have hit your (weekly|daily|5-hour|five[- ]hour|\d+[- ]?(?:hour|day|minute)|\w+) limit, the (weekly|daily|5-hour|five[- ]hour|\d+[- ]?(?:hour|day|minute)|\w+) limit does not currently apply(?:\.\s*Your (weekly|daily|5-hour|five[- ]hour|\d+[- ]?(?:hour|day|minute)|\w+) limit (will fully refresh|will refresh|refreshes) in ([^.]+?))?\.?$/i,
      replace: (_, hitPeriod, otherPeriod, refreshPeriod, refreshVerb, time) => {
        const hitZh = translateQuotaPeriod(hitPeriod);
        const otherZh = translateQuotaPeriod(otherPeriod);
        if (refreshPeriod && time) {
          const refZh = translateQuotaPeriod(refreshPeriod);
          const verbZh = /fully/i.test(refreshVerb) ? '完全刷新' : '刷新';
          const timeZh = translateQuotaDuration(time);
          return `您已达到${hitZh}限额，${otherZh}限额当前不适用。您的${refZh}限额将在 ${timeZh} 后${verbZh}。`;
        }
        return `您已达到${hitZh}限额，${otherZh}限额当前不适用。`;
      }
    },
    {
      key: "Your {period} limit will fully refresh in {duration}.",
      pattern: /^Your (weekly|daily|5-hour|five[- ]hour|\d+[- ]?(?:hour|day|minute)|\w+) limit (will fully refresh|will refresh|refreshes) in ([^.]+?)\.?$/i,
      replace: (_, period, refreshVerb, time) => {
        const pZh = translateQuotaPeriod(period);
        const verbZh = /fully/i.test(refreshVerb) ? '完全刷新' : '刷新';
        const timeZh = translateQuotaDuration(time);
        return `您的${pZh}限额将在 ${timeZh} 后${verbZh}。`;
      }
    },
    {
      key: "It will fully refresh in {duration}.",
      pattern: /^It (will fully refresh|will refresh|refreshes) in ([^.]+?)\.?$/i,
      replace: (_, refreshVerb, time) => {
        const verbZh = /fully/i.test(refreshVerb) ? '完全刷新' : '刷新';
        const timeZh = translateQuotaDuration(time);
        return `将在 ${timeZh} 后${verbZh}。`;
      }
    },
    {
      key: "{provider} models", pattern: /^(Gemini|Claude and GPT)\s+models$/i,
      replace: (_, brand) => `${brand.toLowerCase() === 'claude and gpt' ? 'Claude 与 GPT' : brand} 系列模型`
    },

    // 9. 界面复合前缀与截断片段 (消除拼接断裂感)
    {
      key: "{category} (", pattern: /^(Child Subagents|Generation Steps|Tools|Subagents|Workspaces|Plugins|Skills|Rules|Hooks|Mcp|Sessions)\s*\($/i,
      replace: (_, name) => {
        const nMap = {
          'child subagents': '子智能体',
          'generation steps': '生成步骤',
          'tools': '工具',
          'subagents': '子智能体',
          'workspaces': '工作区',
          'plugins': '插件',
          'skills': '技能',
          'rules': '规则',
          'hooks': '钩子',
          'mcp': 'MCP',
          'sessions': '会话'
        };
        const zh = nMap[name.toLowerCase().trim()] || name;
        return `${zh} (`;
      }
    },
    // 10. 复合内联容器整句模板 (Inline-Group Contextual Translation)
    {
      key: "Are you sure you want to delete {0}?", pattern: /^Are you sure you want to delete\s+(?:the\s+)?\{(\d+)\}\??$/i,
      replace: (_, idx) => `您确定要删除 {${idx}} 吗？`
    },
    {
      key: "AI Credits are used when you've exceeded your model quota. Keep track of your current AI Credits in the {0}.", pattern: /^AI Credits are used when you've exceeded your model quota\. Keep track of your current AI Credits in the \{(\d+)\}\.?$/i,
      replace: (_, idx) => `AI 额度会在超出模型配额时使用。请在 {${idx}} 中查看您当前的 AI 额度。`
    },
    {
      key: "ABFS is required to create ABFS workspaces. Please visit {0}.", pattern: /^ABFS is required to create ABFS workspaces\.\s*Please visit \{(\d+)\}\.?$/i,
      replace: (_, idx) => `创建 ABFS 工作区需要 ABFS。请访问 {${idx}}。`
    },
    {
      key: "Please verify your account, then sign in again to continue. Learn more by visiting our {0}.", pattern: /^Please verify your account,\s*then sign in again to continue\.\s*Learn more by visiting our \{(\d+)\}\.?$/i,
      replace: (_, idx) => `请验证您的账号后重新登录以继续。访问我们的 {${idx}} 了解更多信息。`
    },
    {
      key: "For a full list of available locations and deployment endpoints, please refer to the {0}.", pattern: /^For a full list of available locations and deployment endpoints,\s*please refer to the \{(\d+)\}\.?$/i,
      replace: (_, idx) => `如需查看可用区域与部署端点的完整列表，请参阅{${idx}}。`
    },
    {
      key: "Remote Control isn't active on this instance. Enable it in {0}.", pattern: /^Remote Control isn't active on this instance\.\s*Enable it in \{(\d+)\}\.?$/i,
      replace: (_, idx) => `当前实例未启用远程控制，请在{${idx}}中开启。`
    },
    {
      key: "Need help? Reach out in the {0}.", pattern: /^Need help\?\s*Reach out in the \{(\d+)\}\.?$/i,
      replace: (_, idx) => `需要帮助？前往 {${idx}} 联系我们。`
    },
    {
      key: "Sharing is a preview feature. It exports this conversation's history to your {0}.", pattern: /^Sharing is a preview feature\.\s*It exports this conversation's history to your \{(\d+)\}\.?$/i,
      replace: (_, idx) => `共享为预览功能，会将当前对话历史导出至您的 {${idx}}。`
    },
    {
      key: "This will permanently delete {0}.", pattern: /^This will permanently delete \{(\d+)\}\.?$/i,
      replace: (_, idx) => `这将永久删除 {${idx}}。`
    },
    {
      key: "Your existing conversations in CitC are grouped under a {0}.", pattern: /^Your existing conversations in CitC are grouped under a \{(\d+)\}\.?$/i,
      replace: (_, idx) => `您在 CitC 中的现有对话已归组至 {${idx}} 下。`
    },
    {
      key: "This project was created for {0}.", pattern: /^This project was created for \{(\d+)\}\.?$/i,
      replace: (_, idx) => `此项目专为 {${idx}} 创建。`
    },
    {
      key: "You can opt-out temporarily using {0}.", pattern: /^You can opt-out temporarily using \{(\d+)\}\.?$/i,
      replace: (_, idx) => `您可以使用 {${idx}} 暂时停用此功能。`
    },
    {
      key: "cogfsd and cidermux are required to create Cog workspaces. Please visit {0}.", pattern: /^cogfsd and cidermux are required to create Cog workspaces\.\s*Please visit \{(\d+)\}\.?$/i,
      replace: (_, idx) => `创建 Cog 工作区需要 cogfsd 和 cidermux。请访问 {${idx}}。`
    },
    {
      key: "Validated with GitHub and stored in {0}.", pattern: /^Validated with GitHub and stored in \{(\d+)\}\.?$/i,
      replace: (_, idx) => `已通过 GitHub 验证并存储于 {${idx}}。`
    },
    {
      key: "View archived conversations in {0}.", pattern: /^View archived conversations in \{(\d+)\}\.?$/i,
      replace: (_, idx) => `请在 {${idx}} 中查看已归档对话。`
    },
    {
      key: "Please verify your account to continue using {0}.", pattern: /^Please verify your account to continue using \{(\d+)\}\.?$/i,
      replace: (_, idx) => `请验证您的账号以继续使用 {${idx}}。`
    },
    {
      key: "Are you sure you want to delete the", pattern: /^Are you sure you want to delete the\s*$/i,
      replace: () => '您确定要删除该'
    },
    {
      key: "Are you sure you want to delete {name}?", pattern: /^Are you sure you want to delete\s+(?:the\s+)?(.+?)\?$/i,
      replace: (_, target) => `您确定要删除 ${target} 吗？`
    },
    {
      key: "ABFS is required to create ABFS workspaces. Please visit", pattern: /^ABFS is required to create ABFS workspaces\.\s*Please visit\s*$/i,
      replace: () => '创建 ABFS 工作区需要 ABFS，请访问'
    },
    // 11. 补充复合内联容器整句模板 (Inline-Group {0}/{1})
    {
      key: "Avoid uploading highly sensitive data and verify actions taken by your agent. Make sure you have the {0} to share data.",
      pattern: /^Avoid uploading highly sensitive data and verify actions taken by your agent\.\s*Make sure you have the \{(\d+)\} to share data\.?$/i,
      replace: (_, idx) => `请避免上传高度敏感数据，并核实智能体执行的操作。请确保您拥有 {${idx}} 以共享数据。`
    },
    {
      key: "Avoid uploading highly sensitive data and verify actions taken by your agent. Make sure you have the {0}.",
      pattern: /^Avoid uploading highly sensitive data and verify actions taken by your agent\.\s*Make sure you have the \{(\d+)\}\.?$/i,
      replace: (_, idx) => `请避免上传高度敏感数据，并核实智能体执行的操作。请确保您拥有 {${idx}}。`
    },
    {
      key: "By using this app, you agree to its {0} and {1}.",
      pattern: /^By using this app,\s*you agree to its \{(\d+)\} and \{(\d+)\}\.?$/i,
      replace: (_, a, b) => `使用此应用即表示您同意其 {${a}} 和 {${b}}。`
    },
    {
      key: "By using this app, you agree to its {0}.",
      pattern: /^By using this app,\s*you agree to its \{(\d+)\}\.?$/i,
      replace: (_, a) => `使用此应用即表示您同意其 {${a}}。`
    },
    {
      key: "Long pages like this one will be broken down into outlines and read as needed. Read more at our {0}.",
      pattern: /^Long pages like this one will be broken down into outlines and read as needed\.\s*Read more at our \{(\d+)\}\.?$/i,
      replace: (_, idx) => `像这样的长页面会被拆分为大纲并按需读取。详情请参阅我们的 {${idx}}。`
    },
    {
      key: "Many external websites (such as Google Search, GitHub, or Wikipedia) restrict iframe embedding via {0} or {1}.",
      pattern: /^Many external websites \(such as Google Search, GitHub, or Wikipedia\) restrict iframe embedding via \{(\d+)\} or \{(\d+)\}\.?$/i,
      replace: (_, a, b) => `许多外部网站（例如 Google 搜索、GitHub 或 Wikipedia）会通过 {${a}} 或 {${b}} 限制 iframe 嵌入。`
    },
    {
      key: "Many external websites (such as Google Search, GitHub, or Wikipedia) restrict iframe embedding via {0}.",
      pattern: /^Many external websites \(such as Google Search, GitHub, or Wikipedia\) restrict iframe embedding via \{(\d+)\}\.?$/i,
      replace: (_, a) => `许多外部网站（例如 Google 搜索、GitHub 或 Wikipedia）会通过 {${a}} 限制 iframe 嵌入。`
    },
    {
      key: "Your feedback directly improves Gemini. See {0}.",
      pattern: /^Your feedback directly improves Gemini\.\s*See \{(\d+)\}\.?$/i,
      replace: (_, idx) => `您的反馈将直接帮助改进 Gemini。请参阅 {${idx}}。`
    },
    {
      key: "For Antigravity Business consumption options, see {0}.",
      pattern: /^For Antigravity Business consumption options,\s*see \{(\d+)\}\.?$/i,
      replace: (_, idx) => `有关 Antigravity 商业版消费选项，请参阅 {${idx}}。`
    },
    {
      key: "To switch accounts, sign out in the {0}.",
      pattern: /^To switch accounts,\s*sign out in the \{(\d+)\}\.?$/i,
      replace: (_, idx) => `若要切换账号，请在 {${idx}} 中退出登录。`
    },
    {
      key: "Shared conversations live in your x20 user directory, so readers need {0} to view them.",
      pattern: /^Shared conversations live in your x20 user directory,\s*so readers need \{(\d+)\} to view them\.?$/i,
      replace: (_, idx) => `共享对话保存在您的 x20 用户目录中，因此读者需要 {${idx}} 权限才能查看。`
    },
    {
      key: "Scan the code to open this device in Remote Control, or {0}.",
      pattern: /^Scan the code to open this device in Remote Control,\s*or \{(\d+)\}\.?$/i,
      replace: (_, idx) => `扫描二维码以在远程控制中打开此设备，或 {${idx}}。`
    },
    {
      key: "Project {0} already exists for this folder. Would you like to continue using it or make a new one?",
      pattern: /^Project\s+\{(\d+)\}\s+already\s+exists\s+for\s+this\s+folder\.\s*Would\s+you\s+like\s+to\s+continue\s+using\s+it\s+or\s+make\s+a\s+new\s+one\??$/i,
      replace: (_, idx) => `此文件夹已存在项目 {${idx}}。您想继续使用它，还是新建一个？`
    },
    {
      key: "Project {0} already exists for this combination of folders. Would you like to continue using it or make a new one?",
      pattern: /^Project\s+\{(\d+)\}\s+already\s+exists\s+for\s+this\s+combination\s+of\s+folders\.\s*Would\s+you\s+like\s+to\s+continue\s+using\s+it\s+or\s+make\s+a\s+new\s+one\??$/i,
      replace: (_, idx) => `此文件夹组合已存在项目 {${idx}}。您想继续使用它，还是新建一个？`
    },
    {
      key: "A {0} with the same folder exists",
      pattern: /^A\s+\{(\d+)\}\s+with\s+the\s+same\s+folders?\s+exists\.?$/i,
      replace: (_, idx) => `已存在使用相同文件夹的{${idx}}`
    },
    {
      key: "A similar {0} exists",
      pattern: /^A\s+similar\s+\{(\d+)\}\s+exists\.?$/i,
      replace: (_, idx) => `已存在类似的{${idx}}`
    },
    {
      key: "View archived in the sidebar ({0} menu).",
      pattern: /^View\s+archived\s+in\s+the\s+sidebar\s+\(\{(\d+)\}\s+menu\)\.?$/i,
      replace: (_, idx) => `可在侧边栏（{${idx}}菜单）中查看已归档项。`
    },
    {
      key: "({0} menu)",
      pattern: /^\(\{(\d+)\}\s+menu\)$/i,
      replace: (_, idx) => `（{${idx}}菜单）`
    },
    {
      key: "View archived in the sidebar {0}.",
      pattern: /^View\s+archived\s+in\s+the\s+sidebar\s+\{(\d+)\}\.?$/i,
      replace: (_, idx) => `可在侧边栏{${idx}}中查看已归档项。`
    },
    {
      key: "Search conversations with {0} in the top left.",
      pattern: /^Search\s+conversations\s+with\s+\{(\d+)\}\s+in\s+the\s+top\s+left\.?$/i,
      replace: (_, idx) => `使用左上角的{${idx}}搜索对话。`
    },
    {
      key: "Allow, ask, or block websites the agent can visit in the browser or read directly (same list as Permissions). Browser subagent requires {0}.",
      pattern: /^Allow,\s*ask,\s*or\s+block\s+websites\s+the\s+agent\s+can\s+visit\s+in\s+the\s+browser\s+or\s+read\s+directly\s+\(same\s+list\s+as\s+Permissions\)\.\s*Browser\s+subagent\s+requires\s+\{(\d+)\}\.?$/i,
      replace: (_, idx) => `允许、询问或阻止智能体在浏览器中访问或直接读取的网站（与权限共用同一列表）。浏览器子智能体需要安装 {${idx}}。`
    },
    {
      key: "To switch accounts, sign out in the {0} and sign in again.",
      pattern: /^To\s+switch\s+accounts,\s*sign\s+out\s+in\s+the\s+\{(\d+)\}\s+and\s+sign\s+in\s+again\.?$/i,
      replace: (_, idx) => `若要切换账号，请在 {${idx}} 中退出登录并重新登录。`
    },
    {
      key: "Remote Control isn't active on this instance. Enable it in {0}, then reopen this dialog.",
      pattern: /^Remote\s+Control\s+isn['’]t\s+active\s+on\s+this\s+instance\.\s*Enable\s+it\s+in\s+\{(\d+)\},\s*then\s+reopen\s+this\s+dialog\.?$/i,
      replace: (_, idx) => `当前实例未启用远程控制，请在 {${idx}} 中开启后重新打开此对话框。`
    },
    {
      key: "Also includes {0} when working in this project.",
      pattern: /^Also\s+includes\s+\{(\d+)\}\s+when\s+working\s+in\s+(this\s+project|these\s+conversations)\.?$/i,
      replace: (_, idx, scope) =>
        /project/i.test(scope)
          ? `在此项目中工作时也会包含 {${idx}}。`
          : `在这些对话中工作时也会包含 {${idx}}。`
    },
    {
      key: "Powered by Gemini Live · You can change this in {0} later.",
      pattern: /^Powered\s+by\s+Gemini\s+Live\s*·\s*You\s+can\s+change\s+this\s+in\s+\{(\d+)\}\s+later\.?$/i,
      replace: (_, idx) => `由 Gemini Live 提供支持 · 您稍后可在 {${idx}} 中更改。`
    },
    {
      key: "Messages now send immediately. Configure in {0}.",
      pattern: /^Messages\s+now\s+send\s+immediately\.\s*Configure\s+in\s+\{(\d+)\}\.?$/i,
      replace: (_, idx) => `消息现在将立即发送。可在 {${idx}} 中配置。`
    },
    {
      key: "Learn more by visiting our {0}.",
      pattern: /^Learn\s+more\s+by\s+visiting\s+our\s+\{(\d+)\}\.?$/i,
      replace: (_, idx) => `访问我们的 {${idx}} 了解更多信息。`
    },
    {
      key: "Use this option if your administrator has provided you with a Google Cloud {0} URL",
      pattern: /^Use\s+this\s+option\s+if\s+your\s+administrator\s+has\s+provided\s+you\s+with\s+a\s+Google\s+Cloud\s+\{(\d+)\}\s+URL\.?$/i,
      replace: (_, idx) => `如果管理员为您提供了 Google Cloud {${idx}} URL，请使用此选项`
    },
  ];

  const legacyRules = createEngineTemplateRulesLegacy({ nestedLabel });
  const recentRules = createEngineTemplateRulesRecent({ nestedLabel });

  const v238Rules = [
    // 18. 2.38.0 新增动态模板
    {
      key: "{count}% used",
      pattern: /^(\d+(?:\.\d+)?)%\s+used$/i,
      replace: (_, n) => `已用 ${n}%`
    },
    {
      key: "{count}% of the context window used",
      pattern: /^(\d+(?:\.\d+)?)%\s+of\s+the\s+context\s+window\s+used$/i,
      replace: (_, n) => `已使用 ${n}% 的上下文窗口`
    },
    {
      key: "Context window {count}% full",
      pattern: /^Context\s+window\s+(\d+(?:\.\d+)?)%\s+full$/i,
      replace: (_, n) => `上下文窗口已用 ${n}%`
    },
    {
      key: "Context window about {count}% full, compacted since the last response",
      pattern: /^Context\s+window\s+about\s+(\d+(?:\.\d+)?)%\s+full,\s+compacted\s+since\s+the\s+last\s+response$/i,
      replace: (_, n) => `上下文窗口约已用 ${n}%，自上次回复后已压缩`
    },
    {
      key: "Use banked reset ({count} left)",
      pattern: /^Use\s+banked\s+reset\s+\((\d+)\s+left\)$/i,
      replace: (_, n) => `使用备用重置（剩余 ${n} 次）`
    },
    {
      key: "{count} banked resets",
      pattern: /^(\d+)\s+banked\s+resets?$/i,
      replace: (_, n) => `${n} 次备用重置`
    },
    {
      key: "Saved Gemini API key ending in {suffix}",
      pattern: /^Saved\s+Gemini\s+API\s+key\s+ending\s+in\s+([^\s?!{}\n]{1,32})$/i,
      replace: (_, s) => `已保存尾号为 ${s} 的 Gemini API 密钥`
    },
    {
      key: "Trust folders in {name}?",
      pattern: /^Trust\s+folders\s+in\s+([^?!{}\n]{1,120})\?$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `是否信任 ${n} 中的文件夹？`
    },
    {
      key: "Always allow {app} (still asks before deleting or sending)",
      pattern: /^Always\s+allow\s+([^?!{}\n]{1,120})\s+\(still\s+asks\s+before\s+deleting\s+or\s+sending\)$/i,
      replace: (_, n) => `始终允许 ${n}（删除或发送前仍会询问）`
    },
    {
      key: "Always isn't offered for {app}: it can reach your messages, files or the web.",
      pattern: /^Always\s+isn['’]t\s+offered\s+for\s+([^?!{}\n]{1,120}):\s+it\s+can\s+reach\s+your\s+messages,\s+files\s+or\s+the\s+web\.?$/i,
      replace: (_, n) => `不支持对 ${n} 设为“始终”：它可访问您的消息、文件或网络。`
    },
    {
      key: "You're in control — the agent has stopped. Finish in {app}, then message the agent if you want it to continue.",
      pattern: /^You['’]re\s+in\s+control\s+—\s+the\s+agent\s+has\s+stopped\.\s+Finish\s+in\s+([^?!{}\n]{1,120}),\s+then\s+message\s+the\s+agent\s+if\s+you\s+want\s+it\s+to\s+continue\.?$/i,
      replace: (_, n) => `已由您接管 — 智能体已停止。请在 ${n} 中完成操作，如需智能体继续请再向其发消息。`
    },
    {
      key: "· verified by {name}",
      pattern: /^·\s+verified\s+by\s+([^?!{}\n]{1,120})$/i,
      replace: (_, n) => `· 已由 ${n} 验证`
    },
    {
      key: "Verified by {name}",
      pattern: /^Verified\s+by\s+([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `已由 ${n} 验证`
    },
    {
      key: "Upload all local ({count})",
      pattern: /^Upload\s+all\s+local\s+\((\d+)\)$/i,
      replace: (_, n) => `上传全部本地技能 (${n})`
    },
    {
      key: "Upload {name} to Remote",
      pattern: /^Upload\s+([^?!{}\n]{1,120})\s+to\s+Remote$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `将 ${n} 上传至远程`
    },
    {
      key: "No cookies found for {site} in Chrome.",
      pattern: /^No\s+cookies\s+found\s+for\s+([^?!{}\n]{1,120})\s+in\s+Chrome\.?$/i,
      guard: (_, m) => !/^the\s+selected\s+sites$/i.test(m[1].trim()) && !/\.\s|\.$/.test(m[1]),
      replace: (_, s) => `未在 Chrome 中找到 ${s} 的 Cookie。`
    },
    {
      key: "No sites match “{query}”.",
      pattern: /^No\s+sites\s+match\s+[“"](.+?)[”"]\.?$/i,
      replace: (_, q) => `没有匹配“${q}”的站点。`
    },
    {
      key: "Marked {count} conversations as read",
      pattern: /^Marked\s+(\d+)\s+conversations?\s+as\s+read$/i,
      replace: (_, n) => `已将 ${n} 个对话标记为已读`
    },
    {
      key: "Edit {name} in chat",
      pattern: /^Edit\s+([^?!{}\n]{1,120})\s+in\s+chat$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `在对话中编辑 ${n}`
    },
    {
      key: "Show {count} more ({remaining} remaining)",
      pattern: /^Show\s+(\d+)\s+more\s+\(([\d,]+)\s+remaining\)$/i,
      replace: (_, n, r) => `再显示 ${n} 项（剩余 ${r} 项）`
    },
    {
      key: "Changes take effect after restarting {app}.",
      pattern: /^Changes\s+take\s+effect\s+after\s+restarting\s+([^?!{}\n]{1,80}?)\.?$/i,
      replace: (_, a) => `重启 ${a} 后更改生效。`
    },
    {
      key: "Chrome: {profile}",
      pattern: /^Chrome:\s*([^?!{}\n]{1,120})$/i,
      replace: (_, p) => `Chrome：${p}`
    },
    {
      key: "{name} has stopped; other agents keep working. The tab is yours until you select Done.",
      pattern: /^([^?!{}\n]{1,120})\s+has\s+stopped;\s+other\s+agents\s+keep\s+working\.\s+The\s+tab\s+is\s+yours\s+until\s+you\s+select\s+Done\.?$/i,
      replace: (_, a) => `${a} 已停止，其他智能体仍在继续工作。在选择“完成”前，此标签页归您控制。`
    },
    {
      key: "{name} waits while you use its tab; other agents keep working. Select Done to hand the tab back.",
      pattern: /^([^?!{}\n]{1,120})\s+waits\s+while\s+you\s+use\s+its\s+tab;\s+other\s+agents\s+keep\s+working\.\s+Select\s+Done\s+to\s+hand\s+the\s+tab\s+back\.?$/i,
      replace: (_, a) => `在您操作此标签页期间，${a} 将暂停等待，其他智能体继续工作。选择“完成”即可交还控制权。`
    },
    {
      key: "Keyboard input for {name}",
      pattern: /^Keyboard\s+input\s+for\s+([^?!{}\n]{1,120})$/i,
      replace: (_, n) => `${n} 的键盘输入`
    },
    {
      key: "Live tab of {name}",
      pattern: /^Live\s+tab\s+of\s+([^?!{}\n]{1,120})$/i,
      replace: (_, n) => `${n} 的实时标签页`
    },
    {
      key: ", expires {date}",
      pattern: /^,\s+expires\s+([^?!{}\n]{1,80})$/i,
      replace: (_, d) => `，到期时间 ${d}`
    }
  ];

  const v242Rules = [
    // 19. 2.42.0 配额、权限、电脑操作、环境、Cookie、语音与上传限制动态模板
    {
      key: "Out of quota · resets in {duration}",
      pattern: /^Out\s+of\s+quota\s*·\s*resets\s+in\s+(<1m|\d+[dhms](?:\s+\d+[dhms])*|[^?!{}\n]{1,40})$/i,
      replace: (_, d) => {
        const clean = d.trim();
        const durZh = /^(?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i.test(clean)
          ? formatDuration(clean)
          : translateQuotaDuration(clean);
        return `配额已用完 · ${durZh}后重置`;
      }
    },
    {
      key: "Your quota for {model} has been reached.",
      pattern: /^Your\s+quota\s+for\s+([^?!{}\n]{1,120})\s+has\s+been\s+reached\.?$/i,
      guard: (_, m) => !/^this\s+model$/i.test(m[1].trim()) && !/\.\s|\.$/.test(m[1]),
      replace: (_, model) => `您使用 ${model} 的配额已用完。`
    },
    {
      key: "Your quota for {model} resets at {time}.",
      pattern: /^Your\s+quota\s+for\s+([^?!{}\n]{1,120})\s+resets\s+(?:at|on)\s+([^?!{}\n]{1,80}?)\.?$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, model, time) => {
        const target = /^this\s+model$/i.test(model.trim()) ? '此模型' : model.trim();
        return `您使用${target === '此模型' ? '此模型' : ` ${target} `}的配额将于 ${time} 重置。`;
      }
    },
    {
      key: "Your 5-hour usage limit has been reached. It will refresh on {time}.",
      pattern: /^Your\s+5-hour\s+usage\s+limit\s+has\s+been\s+reached\.\s*It\s+will\s+refresh\s+(?:on|at)\s+([^?!{}\n]{1,80}?)\.?$/i,
      replace: (_, time) => `您已达到 5 小时用量限额。限额将于 ${time} 刷新。`
    },
    {
      key: "{count} banked resets available",
      pattern: /^(\d+)\s+banked\s+resets?\s+available$/i,
      replace: (_, n) => `${n} 次备用重置可用`
    },
    {
      key: "You have {name} — use it now to restore 100%.",
      pattern: /^You\s+have\s+([^?!{}\n]{1,80})\s+—\s+use\s+it\s+now\s+to\s+restore\s+100%\.?$/i,
      replace: (_, name) => `您有 ${name}，立即使用即可恢复至 100%。`
    },
    {
      key: "Redeemed {label}! {coverage} is back to 100%.",
      pattern: /^Redeemed\s+([^?!{}\n]{1,80})!\s*([^?!{}\n]{1,80})\s+(?:is|are)\s+back\s+to\s+100%\.?$/i,
      replace: (_, label, coverage) => `已兑换 ${label}！${coverage} 已恢复至 100%。`
    },
    {
      key: "Always isn't offered for {app}: it runs as a standalone executable without an app bundle.",
      pattern: /^Always\s+isn['’]t\s+offered\s+for\s+([^?!{}\n]{1,120}):\s+it\s+runs\s+as\s+a\s+standalone\s+executable\s+without\s+an\s+app\s+bundle\.?$/i,
      replace: (_, app) => `不支持对 ${app} 设为“始终”：它以独立可执行文件运行，不包含应用包。`
    },
    {
      key: "Allow for {count} minutes",
      pattern: /^Allow\s+for\s+(\d+)\s+(minutes?|hours?)$/i,
      replace: (_, n, unit) => `允许 ${n} ${/hour/i.test(unit) ? '小时' : '分钟'}`
    },
    {
      key: "Remote active ({count})",
      pattern: /^Remote\s+active\s+\((\d+)\)$/i,
      replace: (_, n) => `远程已连接 (${n})`
    },
    {
      key: "Using computer ({seconds}s)",
      pattern: /^Using\s+computer\s+\((\d+)s\)$/i,
      replace: (_, s) => `正在操作电脑 (${s}秒)`
    },
    {
      key: "Using computer · Thinking ({seconds}s)…",
      pattern: /^Using\s+computer\s*·\s*Thinking\s+\((\d+)s\)(?:…|\.\.\.)$/i,
      replace: (_, s) => `正在操作电脑 · 思考中 (${s}秒)…`
    },
    {
      key: "Using computer · {apps} · Thinking…",
      pattern: /^Using\s+computer\s*·\s*([^?!{}\n·]{1,80})\s*·\s*Thinking(?:\s+\((\d+)s\))?(?:…|\.\.\.)$/i,
      replace: (_, apps, s) =>
        s ? `正在操作电脑 · ${apps.trim()} · 思考中 (${s}秒)…` : `正在操作电脑 · ${apps.trim()} · 思考中…`
    },
    {
      key: "Using computer · {apps} ({seconds}s)",
      pattern: /^Using\s+computer\s*·\s*([^?!{}\n·]{1,80})\s+\((\d+)s\)$/i,
      replace: (_, apps, s) => `正在操作电脑 · ${apps.trim()} (${s}秒)`
    },
    {
      key: "Expires in {time}",
      pattern: /^Expires\s+in\s+(<1m|\d+[dhms](?:\s+\d+[dhms])*|[^?!{}\n]{1,40})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, time) => {
        const clean = time.trim();
        const durZh = /^(?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i.test(clean)
          ? formatDuration(clean)
          : translateQuotaDuration(clean);
        return `${durZh}后过期`;
      }
    },
    {
      key: "Signed by {authority}",
      pattern: /^Signed\s+by\s+([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, authority) => `由 ${authority} 签名`
    },
    {
      key: "Resuming environment to load {item}",
      pattern: /^(Resuming|Resume)\s+environment\s+to\s+load\s+([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[2]),
      replace: (_, verb, item) => `${/Resuming/i.test(verb) ? '正在恢复' : '恢复'}环境以加载 ${item}`
    },
    {
      key: "Environment: {name}",
      pattern: /^Environment:\s*([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, name) => `运行环境：${name}`
    },
    {
      key: "Managed by {name}",
      pattern: /^Managed\s+by\s+(?:(the)\s+([^?!{}\n]{1,100})\s+(automation|plugin)|(plugin)\s+([^?!{}\n]{1,100})|([^?!{}\n]{1,100}))$/i,
      guard: (_, m) => {
        const val = (m[2] || m[5] || m[6] || '').trim();
        return Boolean(val) && !/^your\s+organization$/i.test(val) && !/\.\s|\.$/.test(val);
      },
      replace: (_, _the, sidecarName, sidecarKind, _pluginKw, pluginName, orgName) => {
        if (sidecarName && sidecarKind) {
          return /automation/i.test(sidecarKind)
            ? `由自动化任务“${sidecarName.trim()}”管理`
            : `由“${sidecarName.trim()}”插件管理`;
        }
        if (pluginName) return `由“${pluginName.trim()}”插件管理`;
        return `由 ${orgName.trim()} 管理`;
      }
    },
    {
      key: "Choose model for {mode}",
      pattern: /^Choose\s+model\s+for\s+([^?!{}\n]{1,80})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, mode) => `为“${nestedLabel(mode.trim())}”选择模型`
    },
    {
      key: "Imported {count} cookies from Chrome",
      pattern: /^Imported\s+(\d+)\s+cookies?(?:\s+for\s+([^;?!{}\n]{1,120}?))?(?:\s+from\s+Chrome(?:\s+([^;?!{}\n]{1,80}?))?)?(?:\s+and\s+reloaded\s+([^;?!{}\n]{1,120}?))?(?:\.\s*No\s+cookies\s+found\s+for\s+([^;?!{}\n]{1,120}?)\s+in\s+Chrome|;\s*couldn['’]t\s+import\s+([^;?!{}\n]{1,120}?))?\.?$/i,
      replace: (_, count, site, profile, reloadedHost, emptySites, failedSites) => {
        const fromZh = profile ? `从 Chrome（${profile.trim()}）` : '';
        let out = site
          ? `已${fromZh}为 ${site.trim()} 导入 ${count} 个 Cookie`
          : fromZh
            ? `已${fromZh}导入 ${count} 个 Cookie`
            : `已导入 ${count} 个 Cookie`;
        if (!profile && /\bfrom\s+Chrome\b/i.test(_)) {
          out = site
            ? `已从 Chrome 为 ${site.trim()} 导入 ${count} 个 Cookie`
            : `已从 Chrome 导入 ${count} 个 Cookie`;
        }
        if (reloadedHost) out += `，并重新加载了 ${reloadedHost.trim()}`;
        if (emptySites) return `${out}。未在 Chrome 中找到 ${emptySites.trim()} 的 Cookie。`;
        if (failedSites) return `${out}；无法导入 ${failedSites.trim()}。`;
        return `${out}。`;
      }
    },
    {
      key: "Couldn't import cookies for {site}. Try again.",
      pattern: /^Couldn['’]t\s+import\s+cookies\s+for\s+(?:(\d+)\s+sites?|([^;?!{}\n]{1,120}?))\.\s*Try\s+again\.?$/i,
      replace: (_, count, site) =>
        count ? `无法为 ${count} 个站点导入 Cookie，请重试。` : `无法为 ${site.trim()} 导入 Cookie，请重试。`
    },
    {
      key: "Updated {count} sites.",
      pattern: /^Updated\s+(\d+)\s+sites?(?:\.\s*No\s+cookies\s+found\s+for\s+([^;?!{}\n]{1,120}?)\s+in\s+Chrome|;\s*couldn['’]t\s+import\s+([^;?!{}\n]{1,120}?))?\.?$/i,
      replace: (_, count, emptySites, failedSites) => {
        if (emptySites) return `已更新 ${count} 个站点。未在 Chrome 中找到 ${emptySites.trim()} 的 Cookie。`;
        if (failedSites) return `已更新 ${count} 个站点；无法导入 ${failedSites.trim()}。`;
        return `已更新 ${count} 个站点。`;
      }
    },
    {
      key: "Your network blocked voice dictation. Ask your admin to allow {host}.",
      pattern: /^Your\s+network(?:'s\s+proxy)?\s+blocked\s+voice\s+dictation\.\s*Ask\s+your\s+admin\s+to\s+(exempt\s+([^?!{}\n]{1,120})\s+from\s+TLS\s+inspection|allow\s+connections\s+to\s+([^?!{}\n]{1,120})|allow\s+HTTP\/2\s+to\s+([^?!{}\n]{1,120})\s+and\s+exempt\s+it\s+from\s+TLS\s+inspection|allow\s+HTTP\/2\s+to\s+([^?!{}\n]{1,120}))\.?$/i,
      replace: (full, _clause, exemptHost, connHost, h2AndTlsHost, h2Host) => {
        const prefix = /proxy/i.test(full) ? '您的网络代理阻止了语音听写。' : '您的网络阻止了语音听写。';
        if (exemptHost) return `${prefix}请联系管理员将 ${exemptHost.trim()} 从 TLS 检测中豁免。`;
        if (connHost) return `${prefix}请联系管理员允许连接到 ${connHost.trim()}。`;
        if (h2AndTlsHost) return `${prefix}请联系管理员允许向 ${h2AndTlsHost.trim()} 使用 HTTP/2 并将其从 TLS 检测中豁免。`;
        return `${prefix}请联系管理员允许向 ${h2Host.trim()} 使用 HTTP/2。`;
      }
    },
    {
      key: "File size exceeds {max}MB limit",
      pattern: /^(File|Text\s+file|Audio\s+file|Document\s+file|PDF\s+file|Zip\s+file|Total\s+media)\s+size\s+exceeds\s+(\d+(?:\.\d+)?)\s*MB\s+limit$/i,
      replace: (_, kind, mb) => {
        /** @type {Record<string, string>} */
        const kindMap = {
          file: '文件',
          'text file': '文本文件',
          'audio file': '音频文件',
          'document file': '文档文件',
          'pdf file': 'PDF 文件',
          'zip file': 'Zip 文件',
          'total media': '媒体总',
        };
        const label = kindMap[kind.toLowerCase().replace(/\s+/g, ' ')] || '文件';
        return `${label}大小超过 ${mb} MB 上限`;
      }
    },
    {
      key: "This file exceeds the {size} upload limit.",
      pattern: /^(?:This\s+file|The\s+folder\s+"([^"\n]{1,120})")\s+exceeds\s+the\s+([^?!{}\n]{1,40})\s+upload\s+limit\.?$/i,
      replace: (_, folder, size) =>
        folder ? `文件夹“${folder}”超过 ${size.trim()} 的上传上限。` : `此文件超过 ${size.trim()} 的上传上限。`
    },
    {
      key: "File exceeds the {limit}MB display limit ({size}MB), so it can't be opened or downloaded here.",
      pattern: /^File\s+exceeds\s+the\s+(\d+(?:\.\d+)?)MB\s+display\s+limit\s+\((\d+(?:\.\d+)?)MB\),\s*so\s+it\s+can['’]t\s+be\s+opened\s+or\s+downloaded\s+here\.?$/i,
      replace: (_, limit, size) => `文件超过了 ${limit} MB 的显示上限（${size} MB），因此无法在此处打开或下载。`
    }
  ];

  const rules = [
    ...coreRules,
    ...quotaAndInlineRules,
    ...legacyRules,
    ...recentRules,
    ...v238Rules,
    ...v242Rules,
  ];
  for (const rule of rules) {
    rule.inlineOnly = /\{\d+\}/.test(rule.key);
  }
  return rules;
}
