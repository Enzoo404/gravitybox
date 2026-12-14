import {
  formatDuration,
  ENTITY_PROSE_STOP_WORDS,
  isEntityNameSlot,
  translateKeybindingExamples,
} from './engine-template-rules-core.js';

/**
 * Antigravity 运行时动态模板规则分片（Recent: 2.33.0 - 2.36.0 SSH、Screen Recording、遥测、权限与插件规则）。
 * 在经典 IIFE 中位于 engine-template-rules.js 之前加载。
 */

export function createEngineTemplateRulesRecent({ nestedLabel }) {
  return [
    {
      key: "Switch environment ({env})",
      pattern: /^Switch\s+environment\s*\((.+)\)$/i,
      replace: (_, e) => `切换环境 (${e})`
    },
    {
      key: "System default ({name})",
      pattern: /^System\s+default\s*\((.+)\)$/i,
      replace: (_, n) => `系统默认 (${nestedLabel(n)})`
    },
    {
      key: "Cost summary: {summary}",
      pattern: /^Cost\s+summary:\s*(.+)$/i,
      replace: (_, s) => `费用摘要：${s}`
    },
    {
      key: "Sort and filter conversations ({count} active)",
      pattern: /^Sort\s+and\s+filter\s+conversations\s*\((\d+)\s+active\)$/i,
      replace: (_, n) => `排序与筛选对话（${n} 个活跃）`
    },
    {
      key: "Worker sandbox initialization failed: {reason}",
      pattern: /^Worker\s+sandbox\s+initialization\s+failed:\s*(.+)$/i,
      replace: (_, r) => `工作区沙箱初始化失败：${r}`
    },
    {
      key: "Authorization code for {target}",
      pattern: /^Authorization\s+code\s+for\s+(.+)$/i,
      replace: (_, t) => `${t} 的授权码`
    },
    {
      key: "Auth code for {target}",
      pattern: /^Auth\s+code\s+for\s+(.+)$/i,
      replace: (_, t) => `${t} 的授权码`
    },
    {
      key: "Welcome to {name}!",
      pattern: /^Welcome\s+to\s+(.+?)!$/i,
      replace: (_, n) => `欢迎使用 ${n}！`
    },
    {
      key: "Loading {name}...",
      pattern: /^Loading\s+(.+?)(?:\.\.\.|…)$/i,
      replace: (_, n) => `正在加载 ${nestedLabel(n)}...`
    },
    {
      key: 'Restarted "{name}".',
      pattern: /^Restarted\s+"(.+)"\.$/i,
      replace: (_, n) => `已重启“${n}”。`
    },
    {
      key: 'Started "{name}".',
      pattern: /^Started\s+"(.+)"\.$/i,
      replace: (_, n) => `已启动“${n}”。`
    },
    {
      key: 'Enabled "{name}".',
      pattern: /^Enabled\s+"(.+)"\.$/i,
      replace: (_, n) => `已启用“${n}”。`
    },
    {
      key: 'Deleted "{name}".',
      pattern: /^Deleted\s+"(.+)"\.$/i,
      replace: (_, n) => `已删除“${n}”。`
    },
    {
      key: "Using browser · {detail}",
      pattern: /^Using\s+browser\s*·\s*(.+)$/i,
      replace: (_, d) => `使用浏览器 · ${nestedLabel(d)}`
    },
    {
      key: "Running for {duration}",
      pattern: /^Running\s+for\s+(\d+\s*[hms](?:\s+\d+\s*[hms])*|<1s)$/i,
      replace: (_, d) => `已运行 ${formatDuration(d)}`
    },
    {
      key: "Up {duration}",
      pattern: /^Up\s+(\d+\s*[hms](?:\s+\d+\s*[hms])*)$/i,
      replace: (_, d) => `已运行 ${formatDuration(d)}`
    },
    {
      key: "You have {count} conversations in progress. Updating will cancel them and you'll need to manually restart them.",
      pattern: /^You\s+have\s+(\d+)\s+conversations?\s+in\s+progress\.\s*Updating\s+will\s+cancel\s+them\s+and\s+you'll\s+need\s+to\s+manually\s+restart\s+them\.?$/i,
      replace: (_, n) => `您当前有 ${n} 个对话正在进行。更新将取消这些对话，更新后需要手动重新启动。`
    },
    {
      key: "You have {count} conversations in progress. Updating will interrupt them, and they will automatically resume once the update completes.",
      pattern: /^You\s+have\s+(\d+)\s+conversations?\s+in\s+progress\.\s*Updating\s+will\s+interrupt\s+them,\s+and\s+they\s+will\s+automatically\s+resume\s+once\s+the\s+update\s+completes\.?$/i,
      replace: (_, n) => `您当前有 ${n} 个对话正在进行。更新将暂时中断它们，并在更新完成后自动恢复。`
    },
    {
      key: "Hide {host} from this list",
      pattern: /^Hide\s+(.+?)\s+from\s+this\s+list$/i,
      replace: (_, h) => `从列表中隐藏 ${h}`
    },
    {
      key: "Show {host} in the list again",
      pattern: /^Show\s+(.+?)\s+in\s+the\s+list\s+again$/i,
      replace: (_, h) => `在列表中重新显示 ${h}`
    },
    // 13. 2.33.0 新增动态模板规则
    {
      key: "Plan, {done} of {total} steps done",
      pattern: /^Plan,\s*(\d+)\s+of\s+(\d+)\s+steps?\s+done$/i,
      replace: (_, done, total) => `规划进度：已完成 ${done} / ${total} 步`
    },
    {
      key: "Step {current} of {total}",
      pattern: /^Step\s+(\d+)\s+of\s+(\d+)$/i,
      replace: (_, current, total) => `第 ${current} / ${total} 步`
    },
    {
      key: "{count} cookies",
      pattern: /^(\d+)\s+cookies?$/i,
      replace: (_, n) => `${n} 个 Cookie`
    },
    {
      key: "Delete cookies for {site}",
      pattern: /^Delete\s+cookies\s+for\s+(.+)$/i,
      replace: (_, site) => `删除 ${site} 的 Cookie`
    },
    {
      key: "Add bundle {name}",
      pattern: /^Add\s+bundle\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, name) => `添加扩展包 ${name}`
    },
    {
      key: "Adding plugins from {source}",
      pattern: /^Adding\s+plugins\s+from\s+(.+)$/i,
      replace: (_, source) => `正在从 ${source} 添加插件`
    },
    {
      key: "Retrying transcription (attempt {attempt})…",
      pattern: /^Retrying\s+transcription\s*\(attempt\s+(\d+)\)(?:\u2026|\.\.\.)?$/i,
      replace: (_, n) => `正在重试语音转写（第 ${n} 次尝试）…`
    },
    {
      key: "The preview did not respond on port {port}.",
      pattern: /^The\s+preview\s+did\s+not\s+respond\s+on\s+port\s+(\d+)\.?$/i,
      replace: (_, port) => `端口 ${port} 上的预览未响应。`
    },
    {
      key: "These plugins in {source} may have looser code review. Review their contents before adding the bundle.",
      pattern: /^Th(is|ese)\s+plugins?\s+in\s+(.+?)\s+may\s+have\s+looser\s+code\s+review\.\s*Review\s+(?:its|their)\s+contents\s+before\s+adding\s+the\s+bundle\.?$/i,
      replace: (_, kind, source) => `${source} 中的${kind.toLowerCase() === 'is' ? '此' : '这些'}插件可能代码审查较宽松。添加扩展包前请先检查其内容。`
    },
    {
      key: "Low contrast ratio ({ratio}:1). Text may be hard to read.",
      pattern: /^Low\s+contrast\s+ratio\s*\(([\d.]+:1)\)\.\s*Text\s+may\s+be\s+hard\s+to\s+read\.?$/i,
      replace: (_, ratio) => `对比度较低（${ratio}），文字可能不易辨认。`
    },
    {
      key: "Can’t create this path — “{path}” is a file, not a folder.",
      pattern: /^Can['’]t\s+create\s+this\s+path\s+[—-]\s+[“"](.+?)[”"]\s+is\s+a\s+file,\s*not\s+a\s+folder\.?$/i,
      replace: (_, p) => `无法创建此路径 — “${p}”是文件，而非文件夹。`
    },
    {
      key: "You're signing in on {host}. Your sign-in stays on that machine.",
      pattern: /^You['’]re\s+signing\s+in\s+on\s+(.+?)\.\s*Your\s+sign-in\s+stays\s+on\s+that\s+machine\.?$/i,
      replace: (_, host) => `您正在 ${host} 上登录。您的登录状态仅保留在该设备上。`
    },
    {
      key: "{label}, {count} grants",
      pattern: /^(.+?),\s*(\d+)\s+grants?$/i,
      replace: (_, label, n) => `${nestedLabel(label)}，${n} 项授权`
    },
    {
      key: "{count} folders in this project could not be loaded because their locations are invalid.",
      pattern: /^(\d+)\s+folders?\s+in\s+this\s+project\s+could\s+not\s+be\s+loaded\s+because\s+(?:its|their)\s+locations?\s+(?:is|are)\s+invalid\.?$/i,
      replace: (_, n) => `此项目中有 ${n} 个文件夹因其位置无效而无法加载。`
    },
    {
      key: "{error} ({count} folders were cloned before the failure)",
      pattern: /^(.+?)\s*\((\d+)\s+(?:folder\s+was|folders\s+were)\s+cloned\s+before\s+the\s+failure\)\.?$/i,
      replace: (_, err, n) => `${nestedLabel(err)}（失败前已克隆 ${n} 个文件夹）`
    },
    {
      key: "Honors standard VS Code shortcuts without collisions (e.g. {shortcuts}).",
      pattern: /^Honors\s+standard\s+VS\s+Code\s+shortcuts\s+without\s+collisions\s+\(e\.g\.\s+(.+?)\)\.?$/i,
      replace: (_, s) => `遵循标准 VS Code 快捷键且无冲突（例如：${translateKeybindingExamples(s)}）。`
    },
    {
      key: "Uses standalone Antigravity chords (e.g. {shortcuts}). Replaces Go to Symbol ({symbol}) and Trigger Suggest ({suggest}), and rebinds VS Code Settings to {settings}.",
      pattern: /^Uses\s+standalone\s+Antigravity\s+chords\s+\(e\.g\.\s+(.+?)\)\.\s*Replaces\s+Go\s+to\s+Symbol\s+\(([^)]+)\)\s+and\s+Trigger\s+Suggest\s+\(([^)]+)\),\s*and\s+rebinds\s+VS\s+Code\s+Settings\s+to\s+(.+?)\.?$/i,
      replace: (_, s, sym, sug, cfg) =>
        `使用独立 Antigravity 组合快捷键（例如：${translateKeybindingExamples(s)}）。将替代转到符号 (${sym}) 与触发建议 (${sug})，并将 VS Code 设置重新绑定至 ${cfg}。`
    },
    // 14. 2.33.0 SSH 远程主机状态与连接进度动态模板（具体长句须先于泛化 Connecting to）
    {
      key: "Connected to {host}",
      pattern: /^Connected\s+to\s+(.+)$/i,
      replace: (_, h) => `已连接到 ${h}`
    },
    {
      key: "SSH Config ({name})",
      pattern: /^SSH\s+Config\s*\((.+)\)$/i,
      replace: (_, n) => `SSH 配置（${n}）`
    },
    {
      key: "{count} hidden hosts",
      pattern: /^(\d+)\s+hidden\s+hosts?$/i,
      replace: (_, n) => `${n} 个已隐藏主机`
    },
    {
      key: "No hosts in {file} yet. Type one above.",
      pattern: /^No\s+hosts\s+in\s+(.+?)\s+yet\.\s*Type\s+one\s+above\.?$/i,
      replace: (_, f) => `${f} 中暂无主机，请在上方输入。`
    },
    {
      key: "Remove {host} from Recent",
      pattern: /^Remove\s+(.+?)\s+from\s+Recent$/i,
      replace: (_, h) => `从最近项中移除 ${h}`
    },
    {
      key: "Waiting for the sign-in callback on port {port}.",
      pattern: /^Waiting\s+for\s+the\s+sign-in\s+callback\s+on\s+port\s+(\d+)\.?$/i,
      replace: (_, p) => `正在等待端口 ${p} 上的登录回调。`
    },
    {
      key: "Waiting for another window to finish installing on {host}…",
      pattern: /^Waiting\s+for\s+another\s+window\s+to\s+finish\s+installing\s+on\s+(.+?)(?:\u2026|\.\.\.)$/i,
      replace: (_, h) => `正在等待另一窗口完成在 ${h} 上的安装…`
    },
    {
      key: "Downloading the Antigravity server on {host}…",
      pattern: /^Downloading\s+the\s+Antigravity\s+server\s+on\s+(.+?)(?:\u2026|\.\.\.)$/i,
      replace: (_, h) => `正在 ${h} 上下载 Antigravity 服务…`
    },
    {
      key: "Uploading the Antigravity server to {host}…",
      pattern: /^Uploading\s+the\s+Antigravity\s+server\s+to\s+(.+?)(?:\u2026|\.\.\.)$/i,
      replace: (_, h) => `正在向 ${h} 上传 Antigravity 服务…`
    },
    {
      key: "Starting the Antigravity server on {host}…",
      pattern: /^Starting\s+the\s+Antigravity\s+server\s+on\s+(.+?)(?:\u2026|\.\.\.)$/i,
      replace: (_, h) => `正在 ${h} 上启动 Antigravity 服务…`
    },
    {
      key: "Connecting to the running server on {host}…",
      pattern: /^Connecting\s+to\s+the\s+running\s+server\s+on\s+(.+?)(?:\u2026|\.\.\.)$/i,
      replace: (_, h) => `正在连接到 ${h} 上运行中的服务…`
    },
    {
      key: "Restarting the Antigravity server on {host}…",
      pattern: /^Restarting\s+the\s+Antigravity\s+server\s+on\s+(.+?)(?:\u2026|\.\.\.)$/i,
      replace: (_, h) => `正在重启 ${h} 上的 Antigravity 服务…`
    },
    {
      key: "Connecting to the Antigravity server on {host}…",
      pattern: /^Connecting\s+to\s+the\s+Antigravity\s+server\s+on\s+(.+?)(?:\u2026|\.\.\.)$/i,
      replace: (_, h) => `正在连接到 ${h} 上的 Antigravity 服务…`
    },
    {
      key: "Checking {host}…",
      pattern: /^Checking\s+(.+?)(?:\u2026|\.\.\.)$/i,
      replace: (_, h) => `正在检查 ${h}…`
    },
    {
      key: "Connecting to {host}…",
      pattern: /^Connecting\s+to\s+(.+?)(?:\u2026|\.\.\.)$/i,
      replace: (_, h) => `正在连接到 ${h}…`
    },
    // 15. 2.34.0 新增动态模板与内联整句模板（Screen Recording、遥测、子智能体、自动换行、保存报错等）
    {
      key: "In System Settings, turn on {0}. If it isn't in the list, drag it in from the small window next to System Settings. Already on? Select {1}, click {2}, then drag it back in from the small window.",
      pattern: /^In\s+System\s+Settings,\s*turn\s+on\s+\{(\d+)\}\.\s*If\s+it\s+isn['’]t\s+in\s+the\s+list,\s*drag\s+it\s+in\s+from\s+the\s+small\s+window\s+next\s+to\s+System\s+Settings\.\s*Already\s+on\?\s*Select\s+\{(\d+)\},\s*click\s+\{(\d+)\},\s*then\s+drag\s+it\s+back\s+in\s+from\s+the\s+small\s+window\.?$/i,
      replace: (_, a, b, c) => `请在系统设置中开启 {${a}}。如果列表中没有它，请从系统设置旁的小窗口将其拖入。已开启？选中 {${b}}，点击 {${c}}，然后从小窗口将其重新拖入。`
    },
    {
      key: "In System Settings, turn on {0}. If it isn't in the list, drag it in from the small window next to System Settings.",
      pattern: /^In\s+System\s+Settings,\s*turn\s+on\s+\{(\d+)\}\.\s*If\s+it\s+isn['’]t\s+in\s+the\s+list,\s*drag\s+it\s+in\s+from\s+the\s+small\s+window\s+next\s+to\s+System\s+Settings\.?$/i,
      replace: (_, a) => `请在系统设置中开启 {${a}}。如果列表中没有它，请从系统设置旁的小窗口将其拖入。`
    },
    {
      key: "In System Settings, click {0}, choose {1}, then turn it on. Already on? Select {2}, click {3}, then click {4} and add it again.",
      pattern: /^In\s+System\s+Settings,\s*click\s+\{(\d+)\},\s*choose\s+\{(\d+)\},\s*then\s+turn\s+it\s+on\.\s*Already\s+on\?\s*Select\s+\{(\d+)\},\s*click\s+\{(\d+)\},\s*then\s+click\s+\{(\d+)\}\s+and\s+add\s+it\s+again\.?$/i,
      replace: (_, a, b, c, d, e) => `请在系统设置中点击 {${a}}，选择 {${b}}，然后开启它。已开启？选中 {${c}}，点击 {${d}}，然后点击 {${e}} 重新添加。`
    },
    {
      key: "In System Settings, click {0}, choose {1}, then turn it on.",
      pattern: /^In\s+System\s+Settings,\s*click\s+\{(\d+)\},\s*choose\s+\{(\d+)\},\s*then\s+turn\s+it\s+on\.?$/i,
      replace: (_, a, b) => `请在系统设置中点击 {${a}}，选择 {${b}}，然后开启它。`
    },
    {
      key: "Relaunch {app} to finish Screen Recording.",
      pattern: /^Relaunch\s+(.+?)\s+to\s+finish\s+Screen\s+Recording\.?$/i,
      replace: (_, app) => `重新启动 ${app} 以完成屏幕录制配置。`
    },
    {
      key: "Telemetry is turned off for your account. {product} does not collect any of your prompts, content, or model responses but will still collect general usage patterns (e.g., feature adoption, active user counts).",
      pattern: /^Telemetry\s+is\s+turned\s+off\s+for\s+your\s+account\.\s*(?:This\s+means\s+)?(.+?)\s+does\s+not\s+collect\s+any\s+of\s+your\s+prompts,\s*content,\s*or\s+model\s+responses,?\s*but\s+will\s+still\s+collect\s+general\s+usage\s+patterns\s*\(e\.g\.,\s*feature\s+adoption,\s*active\s+user\s+counts\)\.?$/i,
      replace: (_, product) => `您的账号已关闭遥测。${product} 不会收集您的任何提示词、内容或模型回复，但仍会收集常规使用模式（例如功能采用率、活跃用户数）。`
    },
    {
      key: "{product} does not collect any of your prompts, content, or model responses but does collect general usage patterns such as feature adoption and active user counts (“product analytics”). Telemetry data will be handled in accordance with the Google Privacy Policy.",
      pattern: /^(.+?)\s+does\s+not\s+collect\s+any\s+of\s+your\s+prompts,\s*content,\s*or\s+model\s+responses\s+but\s+does\s+collect\s+general\s+usage\s+patterns\s+such\s+as\s+feature\s+adoption\s+and\s+active\s+user\s+counts\s*\([“"]product\s+analytics[”"]\)\.\s*Telemetry\s+data\s+will\s+be\s+handled\s+in\s+accordance\s+with\s+the\s+Google\s+Privacy\s+Policy\.?$/i,
      replace: (_, product) => `${product} 不会收集您的任何提示词、内容或模型回复，但会收集常规使用模式，例如功能采用率与活跃用户数（“产品分析”）。遥测数据将按照 Google 隐私政策处理。`
    },
    {
      key: "When toggled on, {product} collects usage data to help Google enhance performance and features.",
      pattern: /^When\s+toggled\s+on,\s*(.+?)\s+collects\s+usage\s+data\s+to\s+help\s+Google\s+enhance\s+performance\s+and\s+features\.?$/i,
      replace: (_, product) => `开启后，${product} 将收集使用数据，以帮助 Google 提升性能与功能体验。`
    },
    {
      key: "Receive product updates, tips, and promotions from Google {product} via email.",
      pattern: /^Receive\s+product\s+updates,\s*tips,\s*and\s+promotions\s+from\s+Google\s+(.+?)\s+via\s+email\.?$/i,
      replace: (_, product) => `通过电子邮件接收来自 Google ${product} 的产品动态、使用技巧与推广通知。`
    },
    {
      key: "Show {count} more subagents",
      pattern: /^Show\s+(\d+)\s+more\s+subagents?$/i,
      replace: (_, n) => `显示另外 ${n} 个子智能体`
    },
    {
      key: "Enable Word Wrap ({shortcut})",
      pattern: /^Enable\s+Word\s+Wrap(?:\s+(\([^)]+\)))?$/i,
      replace: (_, s) => `开启自动换行${s ? ' ' + s : ''}`
    },
    {
      key: "Disable Word Wrap ({shortcut})",
      pattern: /^Disable\s+Word\s+Wrap(?:\s+(\([^)]+\)))?$/i,
      replace: (_, s) => `关闭自动换行${s ? ' ' + s : ''}`
    },
    {
      key: "Toggle Word Wrap ({shortcut})",
      pattern: /^Toggle\s+Word\s+Wrap(?:\s+(\([^)]+\)))?$/i,
      replace: (_, s) => `切换自动换行${s ? ' ' + s : ''}`
    },
    {
      key: "Failed to save cloud permission settings: {reason}",
      pattern: /^Failed\s+to\s+save\s+cloud\s+permission\s+settings:\s*(.+)$/i,
      replace: (_, r) => `保存云端权限设置失败：${r}`
    },
    {
      key: "Failed to save project Google3 configuration: {reason}",
      pattern: /^Failed\s+to\s+save\s+project\s+Google3\s+configuration:\s*(.+)$/i,
      replace: (_, r) => `保存项目 Google3 配置失败：${r}`
    },
    {
      key: "Failed to save project permissions: {reason}",
      pattern: /^Failed\s+to\s+save\s+project\s+permissions:\s*(.+)$/i,
      replace: (_, r) => `保存项目权限失败：${r}`
    },
    {
      key: "Failed to save project settings: {reason}",
      pattern: /^Failed\s+to\s+save\s+project\s+settings:\s*(.+)$/i,
      replace: (_, r) => `保存项目设置失败：${r}`
    },
    {
      key: "Failed to save project: {reason}",
      pattern: /^Failed\s+to\s+save\s+project:\s*(.+)$/i,
      replace: (_, r) => `保存项目失败：${r}`
    },
    {
      key: "Failed to save settings: {reason}",
      pattern: /^Failed\s+to\s+save\s+settings:\s*(.+)$/i,
      replace: (_, r) => `保存设置失败：${r}`
    },
    {
      key: "Failed to create project: {reason}",
      pattern: /^Failed\s+to\s+create\s+project:\s*(.+)$/i,
      replace: (_, r) => `创建项目失败：${r}`
    },
    {
      key: "Failed to unarchive project: {reason}",
      pattern: /^Failed\s+to\s+unarchive\s+project:\s*(.+)$/i,
      replace: (_, r) => `取消归档项目失败：${r}`
    },
    {
      key: "Failed to delete recordings: {reason}",
      pattern: /^Failed\s+to\s+delete\s+recordings:\s*(.+)$/i,
      replace: (_, r) => `删除录制文件失败：${r}`
    },
    {
      key: "Failed to resolve folder: {path} ({reason})",
      pattern: /^Failed\s+to\s+resolve\s+folder:\s*(.+?)\s+\((.+)\)$/i,
      replace: (_, p, r) => `无法解析文件夹：${p}（${r}）`
    },
    {
      key: "Failed to load page {page}: {reason}",
      pattern: /^Failed\s+to\s+load\s+page\s+(\d+):\s*(.+)$/i,
      replace: (_, p, r) => `加载第 ${p} 页失败：${r}`
    },
    {
      key: 'Cannot add folder: "{path}" is not a valid folder location.',
      pattern: /^Cannot\s+add\s+folder:\s*[“"](.+?)[”"]\s+is\s+not\s+a\s+valid\s+folder\s+location\.?$/i,
      replace: (_, p) => `无法添加文件夹：“${p}”不是有效的文件夹位置。`
    },
    {
      key: "A file already exists at {path}.",
      pattern: /^A\s+file\s+already\s+exists\s+at\s+(.+?)\.?$/i,
      replace: (_, p) => `${p} 处已存在同名文件。`
    },
    {
      key: "Couldn't disconnect {target}: {reason}",
      pattern: /^Couldn['’]t\s+disconnect\s+(.+?):\s*(.+)$/i,
      replace: (_, t, r) => `无法断开 ${t}：${r}`
    },
    {
      key: "Configure {server}",
      pattern: /^Configure\s+([^.!?;:{}\n()]{1,80})$/i,
      guard: (_el, m) => isEntityNameSlot(m[1], 4),
      replace: (_, s) => `配置 ${s}`
    },
    {
      key: "More options for {title}",
      pattern: /^More\s+options\s+for\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, t) => `${t} 的更多选项`
    },
    {
      key: "Forked from {source}",
      pattern: /^Forked\s+from\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, s) => `复刻自 ${s}`
    },
    {
      key: "Make {account} the default {provider} account",
      pattern: /^Make\s+(.+?)\s+the\s+default\s+(.+?)\s+account$/i,
      replace: (_, a, p) => `将 ${a} 设为默认 ${p} 账号`
    },
    {
      key: "Secret for a new {provider} account",
      pattern: /^Secret\s+for\s+a\s+new\s+(.+?)\s+account$/i,
      replace: (_, p) => `新 ${p} 账号的密钥`
    },
    {
      key: "Secret for {provider}",
      pattern: /^Secret\s+for\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, p) => `${p} 的密钥`
    },
    {
      key: "New secret for {account}",
      pattern: /^New\s+secret\s+for\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, a) => `${a} 的新密钥`
    },
    {
      key: "See more in {name}",
      pattern: /^See\s+more\s+in\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, n) => `在 ${nestedLabel(n)} 中查看更多`
    },
    {
      key: "See less in {name}",
      pattern: /^See\s+less\s+in\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, n) => `在 ${nestedLabel(n)} 中收起部分内容`
    },
    {
      key: "Sign in from the {panel} panel.",
      pattern: /^Sign\s+in\s+from\s+the\s+(.+?)\s+panel\.?$/i,
      replace: (_, p) => `请从 ${p} 面板登录。`
    },
    {
      key: "Sign in to use {name}!",
      pattern: /^Sign\s+in\s+to\s+use\s+(.+?)!$/i,
      replace: (_, n) => `登录以使用 ${n}！`
    },
    {
      key: "{label}, error",
      pattern: /^(.+?),\s*error$/i,
      replace: (_, label) => `${nestedLabel(label)}（出错）`
    },
    {
      key: "{name}, voice {current} of {total}",
      pattern: /^(.+?),\s*voice\s+(\d+)\s+of\s+(\d+)$/i,
      replace: (_, n, c, t) => `${n}，第 ${c} / ${t} 个语音`
    },
    {
      key: "Line {from} → {to}",
      pattern: /^Line\s+(\d+)\s*→\s*(\d+)$/i,
      replace: (_, a, b) => `第 ${a} → ${b} 行`
    },
    {
      key: "Image: {name}",
      pattern: /^Image:\s*(.+)$/i,
      replace: (_, n) => `图片：${n}`
    },
    {
      key: "Pin Entire {target}",
      pattern: /^Pin\s+Entire\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, t) => `固定整个 ${nestedLabel(t)}`
    },
    {
      key: "Unpin {target}",
      pattern: /^Unpin\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, t) => `取消固定 ${nestedLabel(t)}`
    },
    {
      key: "Opens the New Conversation screen for this {target}",
      pattern: /^Opens\s+the\s+New\s+Conversation\s+screen\s+for\s+this\s+(.+)$/i,
      replace: (_, t) => `打开此${nestedLabel(t)}的新建对话界面`
    },
    {
      key: "{count} days",
      pattern: /^(\d+)\s+days?$/i,
      replace: (_, n) => `${n} 天`
    },
    {
      key: "{count} CEL values",
      pattern: /^(\d+)\s+CEL\s+values?$/i,
      replace: (_, n) => `${n} 个 CEL 值`
    },
    // 16. 2.35.2 新增动态模板
    {
      key: "All {count} will be revoked. The plugin will ask before doing this again.",
      pattern: /^All\s+(\d+)\s+will\s+be\s+revoked\.\s+The\s+plugin\s+will\s+ask\s+before\s+doing\s+this\s+again\.?$/i,
      replace: (_, n) => `全部 ${n} 项都将被撤销。插件再次执行此类操作前会先询问您。`
    },
    {
      key: 'Move this conversation to "{target}"?',
      pattern: /^Move\s+this\s+conversation\s+to\s+[“"](.+?)[”"]\?$/i,
      replace: (_, t) => `要将此对话移动到“${t}”吗？`
    },
    {
      key: "Remove this conversation from its {target}?",
      pattern: /^Remove\s+this\s+conversation\s+from\s+its\s+(workspace|project)\?$/i,
      replace: (_, k) => `要从此${k.toLowerCase() === 'workspace' ? '工作区' : '项目'}中移除此对话吗？`
    },
    {
      key: "Revoke all: {target}",
      pattern: /^Revoke\s+all:\s*(.+)$/i,
      replace: (_, a) => `全部撤销：${a}`
    },
    {
      key: "Revoke: {target}",
      pattern: /^Revoke:\s*(.+)$/i,
      replace: (_, a) => `撤销：${a}`
    },
    {
      key: 'Resolved "{title}"',
      pattern: /^Resolved\s+[“"](.+?)[”"]$/i,
      replace: (_, t) => `已解决“${t}”`
    },
    {
      key: "{name} (excluded by current filter)",
      pattern: /^(.+?)\s+\(excluded\s+by\s+current\s+filter\)$/i,
      replace: (_, a) => `${nestedLabel(a)}（已被当前筛选条件排除）`
    },
    {
      key: "{name} (incompatible with current filter)",
      pattern: /^(.+?)\s+\(incompatible\s+with\s+current\s+filter\)$/i,
      replace: (_, a) => `${nestedLabel(a)}（与当前筛选条件不兼容）`
    },
    // 17. 2.36.0 新增动态模板
    {
      key: "{count} replies",
      pattern: /^(\d+)\s+replies$/i,
      replace: (_, n) => `${n} 条回复`
    },
    {
      key: "{status} — restore split view",
      pattern: /^(.+?)\s+—\s+restore\s+split\s+view$/i,
      replace: (_, s) => `${nestedLabel(s)} — 恢复分栏视图`
    },
    {
      key: "{name} (Disabled)",
      pattern: /^([^?!{}\n]{1,120})\s+\(Disabled\)$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `${nestedLabel(n)}（已禁用）`
    },
    {
      key: "{count} agents are working quietly in the background. Anything that needs your input will show up here.",
      pattern: /^(\d+)\s+agents?\s+(?:is|are)\s+working\s+quietly\s+in\s+the\s+background\.\s+Anything\s+that\s+needs\s+your\s+input\s+will\s+show\s+up\s+here\.?$/i,
      replace: (_, n) => `${n} 个智能体正在后台静默运行。任何需要您处理的事项都会显示在这里。`
    },
    {
      key: "{count} plugins. Managed by your organization. Disabling the bundle turns off its plugins.",
      pattern: /^(\d+)\s+plugins?\.\s+Managed\s+by\s+your\s+organization\.\s+Disabling\s+the\s+bundle\s+turns\s+off\s+its\s+plugins\.?$/i,
      replace: (_, n) => `${n} 个插件。由您的组织管理。禁用此捆绑包将停用其包含的插件。`
    },
    {
      key: "{count} plugins. Managed by your organization.",
      pattern: /^(\d+)\s+plugins?\.\s+Managed\s+by\s+your\s+organization\.?$/i,
      replace: (_, n) => `${n} 个插件。由您的组织管理。`
    },
    {
      key: "Copied link to {target}",
      pattern: /^Copied\s+link\s+to\s+([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, t) => `已复制 ${t} 的链接`
    },
    {
      key: "Copy link to {target}",
      pattern: /^Copy\s+link\s+to\s+([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, t) => `复制 ${t} 的链接`
    },
    {
      key: "Couldn't load plugin configuration: {error}",
      pattern: /^Couldn['’]t\s+load\s+plugin\s+configuration:\s*(.+)$/i,
      replace: (_, e) => `无法加载插件配置：${e}`
    },
    {
      key: "Show in Sidebar ({shown}/{total})",
      pattern: /^Show\s+in\s+Sidebar\s+\((\d+)\/(\d+)\)$/i,
      replace: (_, a, b) => `在侧边栏中显示 (${a}/${b})`
    },
    {
      key: "Retry loading {name} configuration",
      pattern: /^Retry\s+loading\s+([^?!{}\n]{1,120})\s+configuration$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `重试加载 ${n} 配置`
    },
    {
      key: "Reply in thread to {name}",
      pattern: /^Reply\s+in\s+thread\s+to\s+([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `在话题中回复 ${n}`
    },
    {
      key: "Retry uploading {name}",
      pattern: /^Retry\s+uploading\s+([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `重试上传 ${n}`
    },
    {
      key: "Upload failed for {name}",
      pattern: /^Upload\s+failed\s+for\s+([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `${n} 上传失败`
    },
    {
      key: "Uploading {name}",
      pattern: /^Uploading\s+([^?!{}\n]{1,120}?)(\u2026|\.\.\.)?$/i,
      guard: (_, m) => {
        const v = String(m[1] || '').trim();
        if (!v || /\.\s|\.$/.test(v) || /[;:{}\n()]/.test(v)) return false;
        const firstWord = v.split(/\s+/)[0] || '';
        return !ENTITY_PROSE_STOP_WORDS.test(firstWord) && v.split(/\s+/).length <= 4;
      },
      replace: (_, n, dots) => `正在上传 ${n}${dots || ''}`
    },
    {
      key: "View {name} full screen",
      pattern: /^View\s+([^?!{}\n]{1,120})\s+full\s+screen$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `全屏查看 ${n}`
    },
    {
      key: "Permission: {name}",
      pattern: /^Permission:\s*([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `权限：${nestedLabel(n)}`
    },
    {
      key: "Plugin: {name}",
      pattern: /^Plugin:\s*([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `插件：${n}`
    },
    {
      key: "Project: {name}",
      pattern: /^Project:\s*([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `项目：${n}`
    },
    {
      key: "Thread: {name}",
      pattern: /^Thread:\s*([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `话题：${n}`
    },
    {
      key: "Replace {name}",
      pattern: /^Replace\s+([^?!{}\n]{1,80})$/i,
      guard: (_, m) => {
        const v = String(m[1] || '').trim();
        if (!v || /^(?:Secret|Variable|with(?:\s+New)?)$/i.test(v)) return false;
        if (/[;:{}\n()]|\.\s|\.$/.test(v) || v.includes(', ')) return false;
        const words = v.split(/\s+/);
        return words.length <= 4 && !(words.length >= 2 && ENTITY_PROSE_STOP_WORDS.test(words[0]));
      },
      replace: (_, n) => `替换 ${n}`
    },
    {
      key: "Preview {name}",
      pattern: /^Preview\s+([^?!{}\n]{1,80})$/i,
      guard: (_, m) => {
        const v = String(m[1] || '').trim();
        if (!v || /^(?:unavailable|disabled|is)\b/i.test(v)) return false;
        if (/[;:{}\n()]|\.\s|\.$/.test(v) || v.includes(', ')) return false;
        const words = v.split(/\s+/);
        return words.length <= 4 && !(words.length >= 2 && ENTITY_PROSE_STOP_WORDS.test(words[0]));
      },
      replace: (_, n) => `预览 ${n}`
    },
    {
      key: "Create plugin, {name}",
      pattern: /^Create\s+plugin,\s*([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, n) => `创建插件，${n}`
    },
  ];
}
