/**
 * Antigravity 运行时动态模板规则分片（Legacy: 2.23.0 - 2.28.0 动态计数、工具调用、Git、工作区与配额提示）。
 * 在经典 IIFE 中位于 engine-template-rules.js 之前加载。
 */

export function createEngineTemplateRulesLegacy({ nestedLabel }) {
  return [
    // 12. 补充多版本 UI 动态计数、状态后缀、工具调用、Git 与配额模板 (2.23.0 - 2.28.0)
    {
      key: "{count} accounts", pattern: /^(\d+)\s+accounts?$/i,
      replace: (_, n) => `${n} 个账号`
    },
    {
      key: "{count} attachments", pattern: /^(\d+)\s+attachments?$/i,
      replace: (_, n) => `${n} 个附件`
    },
    {
      key: "{count} blocked", pattern: /^(\d+)\s+blocked$/i,
      replace: (_, n) => `已阻止 ${n} 项`
    },
    {
      key: "{count} bytes", pattern: /^(\d+)\s+bytes?$/i,
      replace: (_, n) => `${n} 字节`
    },
    {
      key: "{count} chunks", pattern: /^(\d+)\s+chunks?$/i,
      replace: (_, n) => `${n} 个分块`
    },
    {
      key: "{count} comments", pattern: /^(\d+)\s+comments?$/i,
      replace: (_, n) => `${n} 条评论`
    },
    {
      key: "{count} demoted", pattern: /^(\d+)\s+demoted$/i,
      replace: (_, n) => `已降级 ${n} 项`
    },
    {
      key: "{count} excluded", pattern: /^(\d+)\s+excluded$/i,
      replace: (_, n) => `已排除 ${n} 项`
    },
    {
      key: "{count} fields", pattern: /^(\d+)\s+fields?$/i,
      replace: (_, n) => `${n} 个字段`
    },
    {
      key: "{count} Files With Changes", pattern: /^(\d+)\s+Files?\s+With\s+Changes$/i,
      replace: (_, n) => `${n} 个文件有更改`
    },
    {
      key: "{count} questions", pattern: /^(\d+)\s+questions?$/i,
      replace: (_, n) => `${n} 个问题`
    },
    {
      key: "{count} Side Questions", pattern: /^(\d+)\s+Side\s+Questions?$/i,
      replace: (_, n) => `${n} 个侧边提问`
    },
    {
      key: "{count} seconds", pattern: /^(\d+)\s+seconds?$/i,
      replace: (_, n) => `${n} 秒`
    },
    {
      key: "{count} tools", pattern: /^(\d+)\s+tools?$/i,
      replace: (_, n) => `${n} 个工具`
    },
    {
      key: "{count} turns", pattern: /^(\d+)\s+turns?$/i,
      replace: (_, n) => `${n} 轮对话`
    },
    {
      key: "{count} unresolved", pattern: /^(\d+)\s+unresolved$/i,
      replace: (_, n) => `${n} 项未解决`
    },
    {
      key: "{count} Background Processes Running", pattern: /^(\d+)\s+Background\s+Process(?:es)?\s+Running$/i,
      replace: (_, n) => `${n} 个后台进程正在运行`
    },
    {
      key: "(Steps {start}–{end})", pattern: /^\(Steps?\s+(\d+)[–-](\d+)\)$/i,
      replace: (_, a, b) => `(第 ${a}–${b} 步)`
    },
    {
      key: "Turns {start}–{end}", pattern: /^Turns?\s+(\d+)[–-](\d+)$/i,
      replace: (_, a, b) => `第 ${a}–${b} 轮`
    },
    {
      key: "Turn {current} of {total}", pattern: /^Turn\s+(\d+)\s+of\s+(\d+)$/i,
      replace: (_, a, b) => `第 ${a} / ${b} 轮`
    },
    {
      key: "Turn {index}", pattern: /^Turn\s+(\d+)$/i,
      replace: (_, a) => `第 ${a} 轮`
    },
    {
      key: "Question {current} of {total}", pattern: /^Question\s+(\d+)\s+of\s+(\d+)$/i,
      replace: (_, a, b) => `第 ${a} / ${b} 个问题`
    },
    {
      key: "Line {line}", pattern: /^Line\s+(\d+)$/i,
      replace: (_, a) => `第 ${a} 行`
    },
    {
      key: "Chunk {index}", pattern: /^Chunk\s+(\d+)$/i,
      replace: (_, a) => `分块 ${a}`
    },
    {
      key: "Page {page} failed to load", pattern: /^Page\s+(\d+)\s+failed\s+to\s+load$/i,
      replace: (_, a) => `第 ${a} 页加载失败`
    },
    {
      key: "Go to page {page}", pattern: /^Go\s+to\s+page\s+(\d+)$/i,
      replace: (_, a) => `前往第 ${a} 页`
    },
    {
      key: "Go to slide {slide}", pattern: /^Go\s+to\s+slide\s+(\d+)$/i,
      replace: (_, a) => `前往第 ${a} 张幻灯片`
    },
    {
      key: "Go to turn {current} of {total}", pattern: /^Go\s+to\s+turn\s+(\d+)\s+of\s+(\d+)$/i,
      replace: (_, a, b) => `前往第 ${a} / ${b} 轮`
    },
    {
      key: "Playback speed {rate}x", pattern: /^Playback\s+speed\s+([\d.]+)x$/i,
      replace: (_, r) => `播放速度 ${r}x`
    },
    {
      key: "Zoom {percent}%, reset to fit", pattern: /^Zoom\s+(\d+)%,\s*reset\s+to\s+fit$/i,
      replace: (_, p) => `缩放 ${p}%，点击重置为适合窗口`
    },
    {
      key: "Still thinking, {seconds} seconds", pattern: /^Still\s+thinking,\s*(\d+)\s+seconds?$/i,
      replace: (_, s) => `仍在思考，已用时 ${s} 秒`
    },
    {
      key: "Waiting for command completion (up to {seconds} seconds)", pattern: /^Waiting\s+for\s+command\s+completion\s*\(up\s+to\s+(\d+)\s+seconds?\)$/i,
      replace: (_, s) => `正在等待命令完成（最多 ${s} 秒）`
    },
    {
      key: "{name} (Default)", pattern: /^(.+?)\s+\(Default\)$/i,
      replace: (_, name) => `${nestedLabel(name)}（默认）`
    },
    {
      key: "{name} (Archived)", pattern: /^(.+?)\s+\(Archived\)$/i,
      replace: (_, name) => `${nestedLabel(name)}（已归档）`
    },
    {
      key: "{name} (Experimental)", pattern: /^(.+?)\s+\(Experimental\)$/i,
      replace: (_, name) => `${nestedLabel(name)}（实验性）`
    },
    {
      key: "{name} (disabled by admin)", pattern: /^(.+?)\s+\(disabled\s+by\s+admin\)$/i,
      replace: (_, name) => `${nestedLabel(name)}（已被管理员禁用）`
    },
    {
      key: "{name} [Remote]", pattern: /^(.+?)\s+\[Remote\]$/i,
      replace: (_, name) => `${nestedLabel(name)} [远程]`
    },
    {
      key: "{name}, setup required", pattern: /^(.+?),\s*setup\s+required$/i,
      replace: (_, name) => `${nestedLabel(name)}（需要配置）`
    },
    {
      key: "{name} · Context window", pattern: /^(.+?)\s*·\s*Context\s+window$/i,
      replace: (_, name) => `${nestedLabel(name)} · 上下文窗口`
    },
    {
      key: "{name}: Expired", pattern: /^(.+?):\s+Expired$/i,
      replace: (_, name) => `${nestedLabel(name)}：已过期`
    },
    {
      key: "{name}: Invalid", pattern: /^(.+?):\s+Invalid$/i,
      replace: (_, name) => `${nestedLabel(name)}：无效`
    },
    {
      key: "{name}: Unknown", pattern: /^(.+?):\s+Unknown$/i,
      replace: (_, name) => `${nestedLabel(name)}：未知`
    },
    {
      key: "Viewed {file}:{start}-{end}", pattern: /^Viewed\s+(.+?):(\d+)-(\d+)$/i,
      replace: (_, f, a, b) => `已查看 ${f}:${a}-${b}`
    },
    {
      key: "Listed directory {path}", pattern: /^Listed\s+directory\s+(.+)$/i,
      replace: (_, p) => `已列出目录 ${p}`
    },
    {
      key: "Searched for files: {query}", pattern: /^Searched\s+for\s+files:\s*(.+)$/i,
      replace: (_, q) => `已搜索文件：${q}`
    },
    {
      key: "Opened browser: {url}", pattern: /^Opened\s+browser:\s*(.+)$/i,
      replace: (_, u) => `已打开浏览器：${u}`
    },
    {
      key: "Read URL: {url}", pattern: /^Read\s+URL:\s*(.+)$/i,
      replace: (_, u) => `已读取 URL：${u}`
    },
    {
      key: "Typed '{text}' in Browser", pattern: /^Typed\s+'(.+)'\s+in\s+Browser$/i,
      replace: (_, t) => `已在浏览器中输入 '${t}'`
    },
    {
      key: "Typing '{text}' in Browser", pattern: /^Typing\s+'(.+)'\s+in\s+Browser$/i,
      replace: (_, t) => `正在浏览器中输入 '${t}'`
    },
    {
      key: "Ran command: {summary} (`{command}`)", pattern: /^Ran\s+command:\s*(.+?)\s+\(`(.+)`\)$/i,
      replace: (_, s, c) => `已运行命令：${s} (\`${c}\`)`
    },
    {
      key: "Ran command: `{command}`", pattern: /^Ran\s+command:\s*`(.+)`$/i,
      replace: (_, c) => `已运行命令：\`${c}\``
    },
    {
      key: "Used MCP tool: {tool}", pattern: /^Used\s+MCP\s+tool:\s*(.+)$/i,
      replace: (_, t) => `已使用 MCP 工具：${t}`
    },
    {
      key: "Used tool: {tool}", pattern: /^Used\s+tool:\s*(.+)$/i,
      replace: (_, t) => `已使用工具：${t}`
    },
    {
      key: "Invoked subagent: {name}", pattern: /^Invoked\s+subagent:\s*(.+)$/i,
      replace: (_, n) => `已调用子智能体：${n}`
    },
    {
      key: "Open Subagent: {name}", pattern: /^Open\s+Subagent:\s*(.+)$/i,
      replace: (_, n) => `打开子智能体：${n}`
    },
    {
      key: "Sending {input} to command", pattern: /^Sending\s+(.+?)\s+to\s+command$/i,
      replace: (_, x) => `正在向命令发送 ${x}`
    },
    {
      key: "Sent {input} to command", pattern: /^Sent\s+(.+?)\s+to\s+command$/i,
      replace: (_, x) => `已向命令发送 ${x}`
    },
    {
      key: "Suggested sending {input} to command", pattern: /^Suggested\s+sending\s+(.+?)\s+to\s+command$/i,
      replace: (_, x) => `建议向命令发送 ${x}`
    },
    {
      key: "Rejected sending {input} to command", pattern: /^Rejected\s+sending\s+(.+?)\s+to\s+command$/i,
      replace: (_, x) => `已拒绝向命令发送 ${x}`
    },
    {
      key: "Error sending {input} to command", pattern: /^Error\s+sending\s+(.+?)\s+to\s+command$/i,
      replace: (_, x) => `向命令发送 ${x} 时出错`
    },
    {
      key: "Exited with code {code}.", pattern: /^Exited\s+with\s+code\s+(\d+)\.?$/i,
      replace: (_, c) => `已退出，退出码：${c}。`
    },
    {
      key: "Committed to {branch}.", pattern: /^Committed\s+to\s+(.+?)\.?$/i,
      replace: (_, b) => `已提交至 ${b}。`
    },
    {
      key: "Amended commit on {branch}.", pattern: /^Amended\s+commit\s+on\s+(.+?)\.?$/i,
      replace: (_, b) => `已在 ${b} 上修正提交。`
    },
    {
      key: "Push {count} commits to {branch}", pattern: /^Push\s+(\d+)\s+commits?\s+to\s+(.+)$/i,
      replace: (_, n, b) => `推送 ${n} 个提交至 ${b}`
    },
    {
      key: "Pushed {count} commits to {branch}.", pattern: /^Pushed\s+(\d+)\s+commits?\s+to\s+(.+?)\.?$/i,
      replace: (_, n, b) => `已推送 ${n} 个提交至 ${b}。`
    },
    {
      key: "Pushed to {branch}.", pattern: /^Pushed\s+to\s+(.+?)\.?$/i,
      replace: (_, b) => `已推送至 ${b}。`
    },
    {
      key: "Publish {branch} to origin", pattern: /^Publish\s+(.+?)\s+to\s+origin$/i,
      replace: (_, b) => `将 ${b} 发布到远端 origin`
    },
    {
      key: "Published {branch} to origin.", pattern: /^Published\s+(.+?)\s+to\s+origin\.?$/i,
      replace: (_, b) => `已将 ${b} 发布到远端 origin。`
    },
    {
      key: "All changes since {ref}", pattern: /^All\s+changes\s+since\s+([^.?!{}\n]{1,80})$/i,
      replace: (_, r) => `自 ${r} 以来的所有更改`
    },
    {
      key: "Delete workspace {name}", pattern: /^Delete\s+workspace\s+(.+)$/i,
      replace: (_, n) => `删除工作区 ${n}`
    },
    {
      key: "Deleted workspace {name}", pattern: /^Deleted\s+workspace\s+(.+)$/i,
      replace: (_, n) => `已删除工作区 ${n}`
    },
    {
      key: "Remount workspace {name}", pattern: /^Remount\s+workspace\s+(.+)$/i,
      replace: (_, n) => `重新挂载工作区 ${n}`
    },
    {
      key: "Remounted workspace {name}", pattern: /^Remounted\s+workspace\s+(.+)$/i,
      replace: (_, n) => `已重新挂载工作区 ${n}`
    },
    {
      key: "Unmount workspace {name}", pattern: /^Unmount\s+workspace\s+(.+)$/i,
      replace: (_, n) => `卸载工作区 ${n}`
    },
    {
      key: "Unmounted workspace {name}", pattern: /^Unmounted\s+workspace\s+(.+)$/i,
      replace: (_, n) => `已卸载工作区 ${n}`
    },
    {
      key: "Creating workspace \"{name}\"...", pattern: /^Creating\s+workspace\s+"(.+)"\.\.\.$/i,
      replace: (_, n) => `正在创建工作区“${n}”...`
    },
    {
      key: "Creating ABFS workspace {name}...", pattern: /^Creating\s+ABFS\s+workspace\s+(.+)\.\.\.$/i,
      replace: (_, n) => `正在创建 ABFS 工作区 ${n}...`
    },
    {
      key: "ABFS workspace {name} created and selected.", pattern: /^ABFS\s+workspace\s+(.+?)\s+created\s+and\s+selected\.?$/i,
      replace: (_, n) => `已创建并选中 ABFS 工作区 ${n}。`
    },
    {
      key: "Move to Group: {name}", pattern: /^Move\s+to\s+Group:\s*(.+)$/i,
      replace: (_, n) => `移动到分组：${n}`
    },
    {
      key: "Moved conversation {name}", pattern: /^Moved\s+conversation\s+(.+)$/i,
      replace: (_, n) => `已移动对话 ${n}`
    },
    {
      key: "Agent needs permission to execute JavaScript on {host}", pattern: /^Agent\s+needs\s+permission\s+to\s+execute\s+JavaScript\s+on\s+(.+)$/i,
      replace: (_, h) => `智能体需要权限才能在 ${h} 上执行 JavaScript`
    },
    {
      key: "Agent needs permission to act on {host}", pattern: /^Agent\s+needs\s+permission\s+to\s+act\s+on\s+(.+)$/i,
      replace: (_, h) => `智能体需要权限才能在 ${h} 上执行操作`
    },
    {
      key: "Yes, and always allow '{target}' in this conversation", pattern: /^Yes,\s*and\s+always\s+allow\s+'(.+)'\s+in\s+this\s+conversation$/i,
      replace: (_, t) => `是，并在此对话中始终允许 '${t}'`
    },
    {
      key: "Yes, and always allow '{target}' in this workspace", pattern: /^Yes,\s*and\s+always\s+allow\s+'(.+)'\s+in\s+this\s+workspace$/i,
      replace: (_, t) => `是，并在此工作区中始终允许 '${t}'`
    },
    {
      key: "Yes, allow {target} in this conversation", pattern: /^Yes,\s*allow\s+(.+?)\s+in\s+this\s+conversation$/i,
      replace: (_, t) => `是，在此对话中允许 ${t}`
    },
    {
      key: "Yes, always allow {target}", pattern: /^Yes,\s*always\s+allow\s+(.+)$/i,
      replace: (_, t) => `是，始终允许 ${t}`
    },
    {
      key: "Yes, save rule for '{target}' globally", pattern: /^Yes,\s*save\s+rule\s+for\s+'(.+)'\s+globally$/i,
      replace: (_, t) => `是，在全局保存 '${t}' 的规则`
    },
    {
      key: "Yes, save rule for '{target}' in this conversation", pattern: /^Yes,\s*save\s+rule\s+for\s+'(.+)'\s+in\s+this\s+conversation$/i,
      replace: (_, t) => `是，在此对话中保存 '${t}' 的规则`
    },
    {
      key: "Yes, save rule for '{target}' in this workspace", pattern: /^Yes,\s*save\s+rule\s+for\s+'(.+)'\s+in\s+this\s+workspace$/i,
      replace: (_, t) => `是，在此工作区中保存 '${t}' 的规则`
    },
    {
      key: "Save rule to always allow {target}?", pattern: /^Save\s+rule\s+to\s+always\s+allow\s+(.+?)\?$/i,
      replace: (_, t) => `是否保存规则以始终允许 ${t}？`
    },
    {
      key: "Review permissions for {target}", pattern: /^Review\s+permissions\s+for\s+(.+)$/i,
      replace: (_, t) => `审查 ${t} 的权限`
    },
    {
      key: "Requires manual confirmation: {reason}", pattern: /^Requires\s+manual\s+confirmation:\s*(.+)$/i,
      replace: (_, r) => `需要手动确认：${r}`
    },
    {
      key: "Conflicts with your configured Ask permission: {rule}", pattern: /^Conflicts\s+with\s+your\s+configured\s+Ask\s+permission:\s*(.+)$/i,
      replace: (_, r) => `与您配置的“询问”权限冲突：${r}`
    },
    {
      key: "Available AI Credits: {credits}", pattern: /^Available\s+AI\s+Credits:\s*(.+)$/i,
      replace: (_, c) => `可用 AI 额度：${c}`
    },
    {
      key: "Your plan's baseline quota will refresh on {date}.", pattern: /^Your\s+plan's\s+baseline\s+quota\s+will\s+refresh\s+on\s+(.+?)\.?$/i,
      replace: (_, d) => `您套餐的基础配额将于 ${d} 刷新。`
    },
    {
      key: "Your quota for {model} has been reached. Switch to another available model to continue.",
      pattern: /^Your\s+quota\s+for\s+(.+?)\s+has\s+been\s+reached\.\s*Switch\s+to\s+another\s+available\s+model\s+to\s+continue\.?$/i,
      replace: (_, m) => `您的 ${m} 配额已达上限。请切换到其他可用模型以继续。`
    },
    {
      key: "Your quota for {model} will reset on {date}. Switch to another available model to continue.",
      pattern: /^Your\s+quota\s+for\s+(.+?)\s+will\s+reset\s+on\s+(.+?)\.\s*Switch\s+to\s+another\s+available\s+model\s+to\s+continue\.?$/i,
      replace: (_, m, d) => `您的 ${m} 配额将于 ${d} 重置。请切换到其他可用模型以继续。`
    },
    {
      key: "You need {credits} AI Credits to send messages. To continue using {model} now, purchase more AI Credits.",
      pattern: /^You\s+need\s+(.+?)\s+AI\s+Credits\s+to\s+send\s+messages\.\s*To\s+continue\s+using\s+(.+?)\s+now,\s*purchase\s+more\s+AI\s+Credits\.?$/i,
      replace: (_, c, m) => `您需要 ${c} AI 额度才能发送消息。若要立即继续使用 ${m}，请购买更多 AI 额度。`
    },
    {
      key: "Model unavailable, retrying in {seconds}s{dots}", pattern: /^Model\s+unavailable,\s*retrying\s+in\s+(\d+)s(.*)$/i,
      replace: (_, s, rest) => `模型不可用，将在 ${s} 秒后重试${rest}`
    },
    {
      key: "Exceeded the customization token budget ({tokens} tokens) and was excluded from context.",
      pattern: /^Exceeded\s+the\s+customization\s+token\s+budget\s*\((.+?)\s+tokens?\)\s*and\s+was\s+excluded\s+from\s+context\.?$/i,
      replace: (_, t) => `已超出自定义项 Token 预算（${t} 个 Token），已从上下文中排除。`
    },
    {
      key: "Exceeded the rules token budget. Full rule content ({tokens} tokens) was replaced with a lightweight file-path pointer in context.",
      pattern: /^Exceeded\s+the\s+rules\s+token\s+budget\.\s*Full\s+rule\s+content\s*\((.+?)\s+tokens?\)\s*was\s+replaced\s+with\s+a\s+lightweight\s+file-path\s+pointer\s+in\s+context\.?$/i,
      replace: (_, t) => `已超出规则 Token 预算。完整规则内容（${t} 个 Token）在上下文中已替换为轻量级文件路径指针。`
    },
    {
      key: "All tools in this MCP server ({tokens} tokens) exceeded the customization budget and were excluded from context.",
      pattern: /^All\s+tools\s+in\s+this\s+MCP\s+server\s*\((.+?)\s+tokens?\)\s*exceeded\s+the\s+customization\s+budget\s+and\s+were\s+excluded\s+from\s+context\.?$/i,
      replace: (_, t) => `此 MCP 服务器中的所有工具（${t} 个 Token）均已超出自定义项预算，已从上下文中排除。`
    },
    {
      key: "{count} tools in this MCP server ({tokens} tokens) exceeded the customization budget and were excluded from context.",
      pattern: /^(\d+)\s+tools?\s+in\s+this\s+MCP\s+server\s*\((.+?)\s+tokens?\)\s*exceeded\s+the\s+customization\s+budget\s+and\s+were\s+excluded\s+from\s+context\.?$/i,
      replace: (_, n, t) => `此 MCP 服务器中的 ${n} 个工具（${t} 个 Token）已超出自定义项预算，已从上下文中排除。`
    },
    {
      key: "{count} rules exceeded the rules budget and were demoted from full inline content to a file-path pointer.",
      pattern: /^(\d+)\s+rules?\s+exceeded\s+the\s+rules\s+budget\s+and\s+(?:was|were)\s+demoted\s+from\s+full\s+inline\s+content\s+to\s+a\s+file-path\s+pointer\.?$/i,
      replace: (_, n) => `${n} 条规则已超出规则预算，已从完整内联内容降级为文件路径指针。`
    },
    {
      key: "Unused capacity: {tokens} tokens", pattern: /^Unused\s+capacity:\s*(.+?)\s+tokens?$/i,
      replace: (_, t) => `未使用的容量：${t} 个 Token`
    },
    {
      key: "Add ({count})", pattern: /^Add\s+\((\d+)\)$/i,
      replace: (_, n) => `添加 (${n})`
    },
    {
      key: "Add all · {count}", pattern: /^Add\s+all\s*·\s*(\d+)$/i,
      replace: (_, n) => `全部添加 · ${n}`
    },
    {
      key: "Comment ({count})", pattern: /^Comment\s+\((\d+)\)$/i,
      replace: (_, n) => `评论 (${n})`
    },
    {
      key: "Comment on page {page}", pattern: /^Comment\s+on\s+page\s+(\d+)$/i,
      replace: (_, p) => `在第 ${p} 页添加评论`
    },
    {
      key: "See all ({count})", pattern: /^See\s+all\s+\((\d+)\)$/i,
      replace: (_, n) => `查看全部 (${n})`
    },
    {
      key: "Send all ({count})", pattern: /^Send\s+all\s+\((\d+)\)$/i,
      replace: (_, n) => `全部发送 (${n})`
    },
    {
      key: "Reset {count} overrides", pattern: /^Reset\s+(\d+)\s+overrides?$/i,
      replace: (_, n) => `重置 ${n} 项覆盖配置`
    },
    {
      key: "View {count} side questions", pattern: /^View\s+(\d+)\s+side\s+questions?$/i,
      replace: (_, n) => `查看 ${n} 个侧边提问`
    },
    {
      key: "Open {name} skill", pattern: /^Open\s+(.+?)\s+skill$/i,
      replace: (_, n) => `打开 ${n} 技能`
    },
    {
      key: "Open the {name} plugin", pattern: /^Open\s+the\s+(.+?)\s+plugin$/i,
      replace: (_, n) => `打开 ${n} 插件`
    },
    {
      key: "Cancel Questionnaire and Stop the Agent ({shortcut})",
      pattern: /^Cancel\s+Questionnaire\s+and\s+Stop\s+the\s+Agent\s+\(([^)]+)\)$/i,
      replace: (_, s) => `取消问卷并停止智能体 (${s})`
    },
    {
      key: "{additions} lines added, {deletions} lines removed",
      pattern: /^(\d+)\s+lines?\s+added,\s*(\d+)\s+lines?\s+removed$/i,
      replace: (_, a, d) => `新增 ${a} 行，删除 ${d} 行`
    },
    {
      key: "Sign in to {name} ({surface})",
      pattern: /^Sign\s+in\s+to\s+([^?!{}\n]{1,120})\s+\((Remote|Cloud)\)$/i,
      replace: (_, name, surface) => `登录到 ${nestedLabel(name)}（${/^cloud$/i.test(surface) ? '云端' : '远程'}）`
    },
    {
      key: "{name} (Remote)",
      pattern: /^(.+?)\s+\(Remote\)$/i,
      replace: (_, name) => `${nestedLabel(name)}（远程）`
    },
    {
      key: "{name} (Cloud)",
      pattern: /^(.+?)\s+\(Cloud\)$/i,
      replace: (_, name) => `${nestedLabel(name)}（云端）`
    },
    {
      key: "No server is listening on port {port} inside the {surface} workspace. Start it, or ask the agent to, then retry.",
      pattern: /^No\s+server\s+is\s+listening\s+on\s+port\s+(\d+)\s+inside\s+the\s+(remote|cloud)\s+workspace\.\s+Start\s+it,\s+or\s+ask\s+the\s+agent\s+to,\s+then\s+retry\.?$/i,
      replace: (_, port, surface) => `${/^cloud$/i.test(surface) ? '云端' : '远程'}工作区内端口 ${port} 上没有正在监听的服务。请启动服务，或让智能体启动后再重试。`
    },
    {
      key: "No {surface} {kind}",
      pattern: /^No\s+(remote|cloud)\s+(projects|workspaces|conversations|environments|tasks|sessions|hosts)$/i,
      replace: (_, surface, kind) => {
        const s = /^cloud$/i.test(surface) ? '云端' : '远程';
        const map = { projects: '项目', workspaces: '工作区', conversations: '对话', environments: '运行环境', tasks: '任务', sessions: '会话', hosts: '主机' };
        return `暂无${s}${map[kind.toLowerCase()] || kind}`;
      }
    },
    {
      key: "Account this MCP server uses: {name}",
      pattern: /^Account\s+this\s+MCP\s+server\s+uses:\s*(.+)$/i,
      replace: (_, name) => `此 MCP 服务器使用的账号：${name}`
    },
    {
      key: "Detached at {commit}",
      pattern: /^Detached\s+at\s+([0-9a-f]{7,40})$/i,
      replace: (_, commit) => `游离于 ${commit}`
    },
    {
      key: "Unfold lines {start}-{end}",
      pattern: /^Unfold\s+lines\s+(\d+)-(\d+)$/i,
      replace: (_, s, e) => `展开第 ${s}-${e} 行`
    },
    {
      key: "View Diff for {file}",
      pattern: /^View\s+Diff\s+for\s+(.+)$/i,
      replace: (_, f) => `查看 ${f} 的差异`
    },
    {
      key: "Version {version}",
      pattern: /^Version\s+(v?\d+\.\d+(?:\.\d+)*(?:-[\w.]+)?)$/i,
      replace: (_, v) => `版本 ${v}`
    },
    {
      key: "Preview unavailable — {reason}",
      pattern: /^Preview\s+unavailable\s+[—-]\s+(.+)$/i,
      replace: (_, r) => `预览不可用 — ${r}`
    },
    {
      key: "Open URL in system browser: {url}",
      pattern: /^Open\s+URL\s+in\s+system\s+browser:\s*(https?:\/\/.+)$/i,
      replace: (_, u) => `在系统浏览器中打开 URL：${u}`
    },
    {
      key: "Opens external link: {url}",
      pattern: /^Opens\s+external\s+link:\s*(https?:\/\/.+)$/i,
      replace: (_, u) => `打开外部链接：${u}`
    },
    {
      key: 'Created automation "{name}".',
      pattern: /^Created\s+automation\s+"(.+)"\.$/i,
      replace: (_, n) => `已创建自动化“${n}”。`
    },
    {
      key: "The folder “{name}” does not exist. Would you like to create it?",
      pattern: /^The\s+folder\s+[“"](.+?)[”"]\s+does\s+not\s+exist\.\s+Would\s+you\s+like\s+to\s+create\s+it\?$/i,
      replace: (_, n) => `文件夹“${n}”不存在，是否创建？`
    },
    {
      key: "This window's agents, files, and terminals are on {host}.",
      pattern: /^This\s+window's\s+agents,\s+files,\s+and\s+terminals\s+are\s+on\s+(.+?)\.$/i,
      replace: (_, h) => `此窗口的智能体、文件与终端运行于 ${h}。`
    },
    {
      key: "Stop {count} selected",
      pattern: /^Stop\s+(\d+)\s+selected$/i,
      replace: (_, n) => `停止已选中的 ${n} 项`
    },
    {
      key: "⚠️ Failed to render LaTeX: {reason}",
      pattern: /^⚠️\s*Failed\s+to\s+render\s+LaTeX:\s*(.+)$/i,
      replace: (_, r) => `⚠️ LaTeX 渲染失败：${r}`
    },
    {
      key: "⚠️ Failed to render Mermaid diagram: {reason}",
      pattern: /^⚠️\s*Failed\s+to\s+render\s+Mermaid\s+diagram:\s*(.+)$/i,
      replace: (_, r) => `⚠️ Mermaid 图表渲染失败：${r}`
    },
    {
      key: "Agent: {name}",
      pattern: /^Agent:\s*(.+)$/i,
      replace: (_, n) => `智能体：${n}`
    },
    {
      key: "Agent ID: {id}",
      pattern: /^Agent\s+ID:\s*(.+)$/i,
      replace: (_, id) => `智能体 ID：${id}`
    },
    {
      key: "Error: {message}",
      pattern: /^Error:\s*(.+)$/i,
      replace: (_, m) => `错误：${m}`
    },
    {
      key: "Error ID: {id}",
      pattern: /^Error\s+ID:\s*(.+)$/i,
      replace: (_, id) => `错误 ID：${id}`
    },
    {
      key: "Working directory: {path}",
      pattern: /^Working\s+directory:\s*(.+)$/i,
      replace: (_, p) => `工作目录：${p}`
    },
    {
      key: "Side Question: {title}",
      pattern: /^Side\s+Question:\s*(.+)$/i,
      replace: (_, t) => `侧边提问：${t}`
    },
    {
      key: "Delete side question: {title}",
      pattern: /^Delete\s+side\s+question:\s*(.+)$/i,
      replace: (_, t) => `删除侧边提问：${t}`
    },
    {
      key: "Edit side question title: {title}",
      pattern: /^Edit\s+side\s+question\s+title:\s*(.+)$/i,
      replace: (_, t) => `编辑侧边提问标题：${t}`
    },
    {
      key: "Couldn't connect to {target}",
      pattern: /^Couldn['’]t\s+connect\s+to\s+(.+)$/i,
      replace: (_, t) => `无法连接到 ${t}`
    },
    {
      key: "Couldn't switch accounts: {reason}",
      pattern: /^Couldn['’]t\s+switch\s+accounts:\s*(.+)$/i,
      replace: (_, r) => `无法切换账号：${r}`
    },
    {
      key: "Unable to load PDF: {reason}",
      pattern: /^Unable\s+to\s+load\s+PDF:\s*(.+)$/i,
      replace: (_, r) => `无法加载 PDF：${r}`
    },
    {
      key: "List resources: {server}",
      pattern: /^List\s+resources:\s*(.+)$/i,
      replace: (_, s) => `列出资源：${s}`
    },
    {
      key: "Read resource: {uri}",
      pattern: /^Read\s+resource:\s*(.+)$/i,
      replace: (_, u) => `读取资源：${u}`
    },
    {
      key: "Commented on: {target}",
      pattern: /^Commented\s+on:\s*(.+)$/i,
      replace: (_, t) => `已评论：${t}`
    },
    {
      key: "SSH config: {path}",
      pattern: /^SSH\s+config:\s*(.+)$/i,
      replace: (_, p) => `SSH 配置：${p}`
    },
    {
      key: "Domains: {domains}",
      pattern: /^Domains:\s*(.+)$/i,
      replace: (_, d) => `域名：${d}`
    },
    {
      key: "Location: {location}",
      pattern: /^Location:\s*(.+)$/i,
      replace: (_, l) => `位置：${l}`
    },
    {
      key: "Payload: {payload}",
      pattern: /^Payload:\s*(.+)$/i,
      replace: (_, p) => `载荷：${p}`
    },
    {
      key: "Project ID: {id}",
      pattern: /^Project\s+ID:\s*(.+)$/i,
      replace: (_, id) => `项目 ID：${id}`
    },
    {
      key: "Used for: {purpose}",
      pattern: /^Used\s+for:\s*(.+)$/i,
      replace: (_, p) => `用途：${p}`
    },
    {
      key: "Invalid embed: {url}",
      pattern: /^Invalid\s+embed:\s*(.+)$/i,
      replace: (_, u) => `无效的嵌入内容：${u}`
    },
    {
      key: "Blocked: {reason}",
      pattern: /^Blocked:\s*(.+)$/i,
      replace: (_, r) => `已阻止：${r}`
    },
    {
      key: "Your Plan: {plan}",
      pattern: /^Your\s+Plan:\s*(.+)$/i,
      replace: (_, p) => `当前套餐：${nestedLabel(p)}`
    },
  ];
}
