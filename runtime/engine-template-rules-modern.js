import { formatDuration } from './engine-template-rules-core.js';

/**
 * Antigravity 运行时动态模板规则分片（Modern: 2.42.0+ 配额、权限、市场、媒体与工作区动态模板）。
 * 在经典 IIFE 中位于 engine-template-rules.js 之前加载。
 */

export function createEngineTemplateRulesModern({ nestedLabel, translateQuotaDuration }) {
  /** @type {Record<string, string>} */
  const countSectionKindMap = {
    'chat sessions': '对话会话',
    commands: '命令',
    'mcp servers': 'MCP 服务器',
    plugins: '插件',
    prompts: '提示词',
    rules: '规则',
    skills: '技能',
    subagents: '子智能体',
    'tools & setup': '工具与配置',
  };

  /** @type {Record<string, string>} */
  const mediaKindMap = {
    audio: '音频',
    image: '图片',
    video: '视频',
  };

  /** @type {Record<string, string>} */
  const labelStateMap = {
    closed: '已关闭',
    loaded: '已加载',
    paused: '已暂停',
    stopped: '已停止',
    'failed to load': '加载失败',
  };

  const v242Rules = [
    // 19. 2.42.0 配额、权限、电脑操作、环境、Cookie、语音与上传限制动态模板
    {
      key: 'Out of quota · resets in {duration}',
      pattern: /^Out\s+of\s+quota\s*·\s*resets\s+in\s+(<1m|\d+[dhms](?:\s+\d+[dhms])*|[^?!{}\n]{1,40})$/i,
      replace: (_, d) => {
        const clean = d.trim();
        const durZh = /^(?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i.test(clean)
          ? formatDuration(clean)
          : translateQuotaDuration(clean);
        return `配额已用完 · ${durZh}后重置`;
      },
    },
    {
      key: 'Your quota for {model} has been reached.',
      pattern: /^Your\s+quota\s+for\s+([^?!{}\n]{1,120})\s+has\s+been\s+reached\.?$/i,
      guard: (_, m) => !/^this\s+model$/i.test(m[1].trim()) && !/\.\s|\.$/.test(m[1]),
      replace: (_, model) => `您使用 ${model} 的配额已用完。`,
    },
    {
      key: 'Your quota for {model} resets at {time}.',
      pattern: /^Your\s+quota\s+for\s+([^?!{}\n]{1,120})\s+resets\s+(?:at|on)\s+([^?!{}\n]{1,80}?)\.?$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, model, time) => {
        const target = /^this\s+model$/i.test(model.trim()) ? '此模型' : model.trim();
        return `您使用${target === '此模型' ? '此模型' : ` ${target} `}的配额将于 ${time} 重置。`;
      },
    },
    {
      key: 'Your 5-hour usage limit has been reached. It will refresh on {time}.',
      pattern:
        /^Your\s+5-hour\s+usage\s+limit\s+has\s+been\s+reached\.\s*It\s+will\s+refresh\s+(?:on|at)\s+([^?!{}\n]{1,80}?)\.?$/i,
      replace: (_, time) => `您已达到 5 小时用量限额。限额将于 ${time} 刷新。`,
    },
    {
      key: '{count} banked resets available',
      pattern: /^(\d+)\s+banked\s+resets?\s+available$/i,
      replace: (_, n) => `${n} 次备用重置可用`,
    },
    {
      key: 'You have {name} — use it now to restore 100%.',
      pattern: /^You\s+have\s+([^?!{}\n]{1,80})\s+—\s+use\s+it\s+now\s+to\s+restore\s+100%\.?$/i,
      replace: (_, name) => `您有 ${name}，立即使用即可恢复至 100%。`,
    },
    {
      key: 'Redeemed {label}! {coverage} is back to 100%.',
      pattern: /^Redeemed\s+([^?!{}\n]{1,80})!\s*([^?!{}\n]{1,80})\s+(?:is|are)\s+back\s+to\s+100%\.?$/i,
      replace: (_, label, coverage) => `已兑换 ${label}！${coverage} 已恢复至 100%。`,
    },
    {
      key: "Always isn't offered for {app}: it runs as a standalone executable without an app bundle.",
      pattern:
        /^Always\s+isn['’]t\s+offered\s+for\s+([^?!{}\n]{1,120}):\s+it\s+runs\s+as\s+a\s+standalone\s+executable\s+without\s+an\s+app\s+bundle\.?$/i,
      replace: (_, app) => `不支持对 ${app} 设为“始终”：它以独立可执行文件运行，不包含应用包。`,
    },
    {
      key: 'Allow for {count} minutes',
      pattern: /^Allow\s+for\s+(\d+)\s+(minutes?|hours?)$/i,
      replace: (_, n, unit) => `允许 ${n} ${/hour/i.test(unit) ? '小时' : '分钟'}`,
    },
    {
      key: 'Remote active ({count})',
      pattern: /^Remote\s+active\s+\((\d+)\)$/i,
      replace: (_, n) => `远程已连接 (${n})`,
    },
    {
      key: 'Using computer ({seconds}s)',
      pattern: /^Using\s+computer\s+\((\d+)s\)$/i,
      replace: (_, s) => `正在操作电脑 (${s}秒)`,
    },
    {
      key: 'Using computer · Thinking ({seconds}s)…',
      pattern: /^Using\s+computer\s*·\s*Thinking\s+\((\d+)s\)(?:…|\.\.\.)$/i,
      replace: (_, s) => `正在操作电脑 · 思考中 (${s}秒)…`,
    },
    {
      key: 'Using computer · {apps} · Thinking…',
      pattern: /^Using\s+computer\s*·\s*([^?!{}\n·]{1,80})\s*·\s*Thinking(?:\s+\((\d+)s\))?(?:…|\.\.\.)$/i,
      replace: (_, apps, s) =>
        s ? `正在操作电脑 · ${apps.trim()} · 思考中 (${s}秒)…` : `正在操作电脑 · ${apps.trim()} · 思考中…`,
    },
    {
      key: 'Using computer · {apps} ({seconds}s)',
      pattern: /^Using\s+computer\s*·\s*([^?!{}\n·]{1,80})\s+\((\d+)s\)$/i,
      replace: (_, apps, s) => `正在操作电脑 · ${apps.trim()} (${s}秒)`,
    },
    {
      key: 'Expires in {time}',
      pattern: /^Expires\s+in\s+(<1m|\d+[dhms](?:\s+\d+[dhms])*|[^?!{}\n]{1,40})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, time) => {
        const clean = time.trim();
        const durZh = /^(?:<1m|\d+[dhms](?:\s+\d+[dhms])*)$/i.test(clean)
          ? formatDuration(clean)
          : translateQuotaDuration(clean);
        return `${durZh}后过期`;
      },
    },
    {
      key: 'Signed by {authority}',
      pattern: /^Signed\s+by\s+([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, authority) => `由 ${authority} 签名`,
    },
    {
      key: 'Resuming environment to load {item}',
      pattern: /^(Resuming|Resume)\s+environment\s+to\s+load\s+([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[2]),
      replace: (_, verb, item) => `${/Resuming/i.test(verb) ? '正在恢复' : '恢复'}环境以加载 ${item}`,
    },
    {
      key: 'Environment: {name}',
      pattern: /^Environment:\s*([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, name) => `运行环境：${name}`,
    },
    {
      key: 'Managed by {name}',
      pattern:
        /^Managed\s+by\s+(?:(the)\s+([^?!{}\n]{1,100})\s+(automation|plugin)|(plugin)\s+([^?!{}\n]{1,100})|([^?!{}\n]{1,100}))$/i,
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
      },
    },
    {
      key: 'Choose model for {mode}',
      pattern: /^Choose\s+model\s+for\s+([^?!{}\n]{1,80})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, mode) => `为“${nestedLabel(mode.trim())}”选择模型`,
    },
    {
      key: 'Imported {count} cookies from Chrome',
      pattern:
        /^Imported\s+(\d+)\s+cookies?(?:\s+for\s+([^;?!{}\n]{1,120}?))?(?:\s+from\s+Chrome(?:\s+([^;?!{}\n]{1,80}?))?)?(?:\s+and\s+reloaded\s+([^;?!{}\n]{1,120}?))?(?:\.\s*No\s+cookies\s+found\s+for\s+([^;?!{}\n]{1,120}?)\s+in\s+Chrome|;\s*couldn['’]t\s+import\s+([^;?!{}\n]{1,120}?))?\.?$/i,
      replace: (full, count, site, profile, reloadedHost, emptySites, failedSites) => {
        const fromZh = profile ? `从 Chrome（${profile.trim()}）` : '';
        let out = site
          ? `已${fromZh}为 ${site.trim()} 导入 ${count} 个 Cookie`
          : fromZh
            ? `已${fromZh}导入 ${count} 个 Cookie`
            : `已导入 ${count} 个 Cookie`;
        if (!profile && /\bfrom\s+Chrome\b/i.test(full)) {
          out = site ? `已从 Chrome 为 ${site.trim()} 导入 ${count} 个 Cookie` : `已从 Chrome 导入 ${count} 个 Cookie`;
        }
        if (reloadedHost) out += `，并重新加载了 ${reloadedHost.trim()}`;
        if (emptySites) return `${out}。未在 Chrome 中找到 ${emptySites.trim()} 的 Cookie。`;
        if (failedSites) return `${out}；无法导入 ${failedSites.trim()}。`;
        return `${out}。`;
      },
    },
    {
      key: "Couldn't import cookies for {site}. Try again.",
      pattern: /^Couldn['’]t\s+import\s+cookies\s+for\s+(?:(\d+)\s+sites?|([^;?!{}\n]{1,120}?))\.\s*Try\s+again\.?$/i,
      replace: (_, count, site) =>
        count ? `无法为 ${count} 个站点导入 Cookie，请重试。` : `无法为 ${site.trim()} 导入 Cookie，请重试。`,
    },
    {
      key: 'Updated {count} sites.',
      pattern:
        /^Updated\s+(\d+)\s+sites?(?:\.\s*No\s+cookies\s+found\s+for\s+([^;?!{}\n]{1,120}?)\s+in\s+Chrome|;\s*couldn['’]t\s+import\s+([^;?!{}\n]{1,120}?))?\.?$/i,
      replace: (_, count, emptySites, failedSites) => {
        if (emptySites) return `已更新 ${count} 个站点。未在 Chrome 中找到 ${emptySites.trim()} 的 Cookie。`;
        if (failedSites) return `已更新 ${count} 个站点；无法导入 ${failedSites.trim()}。`;
        return `已更新 ${count} 个站点。`;
      },
    },
    {
      key: 'Your network blocked voice dictation. Ask your admin to allow {host}.',
      pattern:
        /^Your\s+network(?:'s\s+proxy)?\s+blocked\s+voice\s+dictation\.\s*Ask\s+your\s+admin\s+to\s+(exempt\s+([^?!{}\n]{1,120})\s+from\s+TLS\s+inspection|allow\s+connections\s+to\s+([^?!{}\n]{1,120})|allow\s+HTTP\/2\s+to\s+([^?!{}\n]{1,120})\s+and\s+exempt\s+it\s+from\s+TLS\s+inspection|allow\s+HTTP\/2\s+to\s+([^?!{}\n]{1,120}))\.?$/i,
      replace: (full, _clause, exemptHost, connHost, h2AndTlsHost, h2Host) => {
        const prefix = /proxy/i.test(full) ? '您的网络代理阻止了语音听写。' : '您的网络阻止了语音听写。';
        if (exemptHost) return `${prefix}请联系管理员将 ${exemptHost.trim()} 从 TLS 检测中豁免。`;
        if (connHost) return `${prefix}请联系管理员允许连接到 ${connHost.trim()}。`;
        if (h2AndTlsHost)
          return `${prefix}请联系管理员允许向 ${h2AndTlsHost.trim()} 使用 HTTP/2 并将其从 TLS 检测中豁免。`;
        return `${prefix}请联系管理员允许向 ${h2Host.trim()} 使用 HTTP/2。`;
      },
    },
    {
      key: 'File size exceeds {max}MB limit',
      pattern:
        /^(File|Text\s+file|Audio\s+file|Document\s+file|PDF\s+file|Zip\s+file|Total\s+media)\s+size\s+exceeds\s+(\d+(?:\.\d+)?)\s*MB\s+limit$/i,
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
      },
    },
    {
      key: 'This file exceeds the {size} upload limit.',
      pattern:
        /^(?:This\s+file|The\s+folder\s+"([^"\n]{1,120})")\s+exceeds\s+the\s+([^?!{}\n]{1,40})\s+upload\s+limit\.?$/i,
      replace: (_, folder, size) =>
        folder ? `文件夹“${folder}”超过 ${size.trim()} 的上传上限。` : `此文件超过 ${size.trim()} 的上传上限。`,
    },
    {
      key: "File exceeds the {limit}MB display limit ({size}MB), so it can't be opened or downloaded here.",
      pattern:
        /^File\s+exceeds\s+the\s+(\d+(?:\.\d+)?)MB\s+display\s+limit\s+\((\d+(?:\.\d+)?)MB\),\s*so\s+it\s+can['’]t\s+be\s+opened\s+or\s+downloaded\s+here\.?$/i,
      replace: (_, limit, size) => `文件超过了 ${limit} MB 的显示上限（${size} MB），因此无法在此处打开或下载。`,
    },
  ];

  const v243Rules = [
    // 20. 2.43.0 插件市场、设备/远程权限、外部媒体、导入、自动语言、工作区删除与计数动态模板
    {
      key: '{marketplace} has not synced yet. Its plugins show up here once it has.',
      pattern:
        /^([^?!{}\n]{1,120})\s+has\s+not\s+synced\s+yet\.\s*Its\s+plugins\s+show\s+up\s+here\s+once\s+it\s+has\.?$/i,
      replace: (_, name) => `${name.trim()} 尚未同步。同步后，其中的插件会显示在此处。`,
    },
    {
      key: 'Marketplace: {label}',
      pattern: /^Marketplace:\s*([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, label) => `插件市场：${label.trim()}`,
    },
    {
      key: 'Could not add marketplace: {error}',
      pattern: /^Could\s+not\s+add\s+marketplace:\s*([^?!{}\n]{1,240})$/i,
      replace: (_, err) => `无法添加插件市场：${err.trim()}`,
    },
    {
      key: 'Synced {time}',
      pattern: /^Synced\s+([^?!{}\n]{1,60})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, time) => `上次同步：${time.trim()}`,
    },
    {
      key: '{left} · Maintained by {owner}',
      pattern:
        /^(?:(\d+)\s+plugins?(?:\s*·\s*Synced\s+([^·?!{}\n]{1,60}))?|Synced\s+([^·?!{}\n]{1,60})|(Not\s+synced(?:\s+yet)?|Never\s+synced))\s*·\s*Maintained\s+by\s+([^?!{}\n]{1,120})$/i,
      replace: (_, pluginCount, syncedTime1, syncedTime2, notSynced, owner) => {
        let leftZh;
        if (pluginCount !== undefined) {
          leftZh = syncedTime1 ? `${pluginCount} 个插件 · 上次同步：${syncedTime1.trim()}` : `${pluginCount} 个插件`;
        } else if (syncedTime2) {
          leftZh = `上次同步：${syncedTime2.trim()}`;
        } else {
          leftZh = nestedLabel((notSynced || '').trim());
        }
        return `${leftZh} · 由 ${owner.trim()} 维护`;
      },
    },
    {
      key: '{plugins} · Synced {time}',
      pattern: /^(\d+)\s+plugins?\s*·\s*Synced\s+([^?!{}\n]{1,80})$/i,
      replace: (_, pluginCount, time) => `${pluginCount} 个插件 · 上次同步：${time.trim()}`,
    },
    {
      key: 'Click to load {media} from {host}',
      pattern: /^Click\s+to\s+load(?:\s+(audio|image|video))?\s+from\s+([^?!{}\n]{1,120})$/i,
      replace: (_, media, host) =>
        media
          ? `点击从 ${host.trim()} 加载${mediaKindMap[media.toLowerCase()] || media}`
          : `点击从 ${host.trim()} 加载`,
    },
    {
      key: 'Loaded {media} from {host}',
      pattern: /^Loaded\s+(audio|image|video)\s+from\s+([^?!{}\n]{1,120})$/i,
      replace: (_, media, host) => `已从 ${host.trim()} 加载${mediaKindMap[media.toLowerCase()] || media}`,
    },
    {
      key: 'Playback speed {rate}',
      pattern: /^Playback\s+speed\s+([^?!{}\n]{1,32})$/i,
      replace: (_, rate) => `播放速度 ${rate.trim()}`,
    },
    {
      key: 'Display language was automatically set to {locale} based on your system settings.',
      pattern:
        /^Display\s+language\s+was\s+automatically\s+set\s+to\s+([^?!{}\n]{1,80})\s+based\s+on\s+your\s+system\s+settings\.?$/i,
      replace: (_, locale) => `已根据您的系统设置将显示语言自动设为 ${locale.trim()}。`,
    },
    {
      key: 'Allowed host "{host}" must be an exact DNS hostname (for example, api.example.com).',
      pattern:
        /^Allowed\s+host\s+"([^"\n]{1,120})"\s+must\s+be\s+an\s+exact\s+DNS\s+hostname\s+\(for\s+example,\s*api\.example\.com\)\.?$/i,
      replace: (_, host) => `允许的主机“${host}”必须是确切的 DNS 主机名（例如 api.example.com）。`,
    },
    {
      key: 'Wildcard host "{host}" is not supported. Enter exact DNS hostnames (for example, api.example.com).',
      pattern:
        /^Wildcard\s+host\s+"([^"\n]{1,120})"\s+is\s+not\s+supported\.\s*Enter\s+exact\s+DNS\s+hostnames\s+\(for\s+example,\s*api\.example\.com\)\.?$/i,
      replace: (_, host) => `不支持通配符主机“${host}”。请输入确切的 DNS 主机名（例如 api.example.com）。`,
    },
    {
      key: 'Billing is not enabled for your organization. Please ask your administrator to review billing in the Gemini Admin Console at {url}.',
      pattern:
        /^Billing\s+is\s+not\s+enabled\s+for\s+your\s+organization\.\s*Please\s+ask\s+your\s+administrator\s+to\s+review\s+billing\s+in\s+the\s+Gemini\s+Admin\s+Console\s+at\s+([^?!{}\s]{4,240})\.?$/i,
      replace: (_, url) => `您的组织尚未启用结算功能。请联系管理员在 Gemini Admin Console (${url}) 中检查结算设置。`,
    },
    {
      key: 'Import from {app}',
      pattern: /^Import\s+from\s+([^?!{}\n]{1,80})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, app) => `从 ${app.trim()} 导入`,
    },
    {
      key: 'Authorize in {app}',
      pattern: /^Authorize\s+in\s+([^?!{}\n]{1,80})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, app) => `在 ${app.trim()} 中授权`,
    },
    {
      key: "Choose what to bring over from {app}. Your existing setup won't be affected.",
      pattern:
        /^Choose\s+what\s+to\s+bring\s+over\s+from\s+([^?!{}\n]{1,80})\.\s*Your\s+existing\s+setup\s+won['’]t\s+be\s+affected\.?$/i,
      replace: (_, app) => `请选择要从 ${app.trim()} 导入的内容。您现有的配置不会受到影响。`,
    },
    {
      key: 'Detected setup that can be added to {product}',
      pattern: /^Detected\s+setup\s+that\s+can\s+be\s+added\s+to\s+([^?!{}\n]{1,80})$/i,
      replace: (_, product) => `检测到可添加到 ${product.trim()} 的配置`,
    },
    {
      key: '{machine} Permissions',
      pattern: /^([^?!{}\n]{1,80})\s+Permissions$/i,
      guard: (_, m) =>
        !/^(?:Default|Local|Agent|Workspace|Project|File|Tool|Terminal|Browser|Command|MCP|Custom|Your)\b/i.test(
          m[1].trim(),
        ) && !/\.\s|\.$/.test(m[1]),
      replace: (_, machine) => `${machine.trim()} 权限`,
    },
    {
      key: 'Loading {machine} permissions…',
      pattern: /^Loading\s+([^?!{}\n]{1,80})\s+permissions(?:…|\.\.\.)$/i,
      replace: (_, machine) => `正在加载 ${machine.trim()} 的权限…`,
    },
    {
      key: 'Change permissions on {machine}',
      pattern: /^Change\s+permissions\s+on\s+([^?!{}\n]{1,80})$/i,
      replace: (_, machine) => `更改 ${machine.trim()} 上的权限`,
    },
    {
      key: 'Available to your cloud conversations as {name}',
      pattern: /^Available\s+to\s+your\s+cloud\s+conversations\s+as\s+([^?!{}\n]{1,120})$/i,
      replace: (_, name) => `可供云端对话使用（显示为“${name.trim()}”）`,
    },
    {
      key: 'Subagent: {name}',
      pattern: /^Subagent:\s*([^?!{}\n]{1,120})$/i,
      guard: (_, m) => !/\.\s|\.$/.test(m[1]),
      replace: (_, name) => `子智能体：${name.trim()}`,
    },
    {
      key: 'Agent note (unverified): {summary}',
      pattern: /^Agent\s+note\s+\(unverified\):\s*([^?!{}\n]{1,240})$/i,
      replace: (_, summary) => `智能体备注（未验证）：${summary.trim()}`,
    },
    {
      key: 'Run of "{name}" failed.',
      pattern: /^Run\s+of\s+"([^"\n]{1,120})"\s+failed\.?$/i,
      replace: (_, name) => `“${name}”运行失败。`,
    },
    {
      key: 'Select workspace, current: {name}',
      pattern: /^Select\s+workspace,\s*current:\s*([^?!{}\n]{1,120}?)(?:\s+\(([^)\n]{1,80})\))?$/i,
      replace: (_, name, badge) =>
        badge ? `选择工作区，当前：${name.trim()}（${nestedLabel(badge.trim())}）` : `选择工作区，当前：${name.trim()}`,
    },
    {
      key: 'New {surface} Workspace',
      pattern: /^New\s+([^?!{}\n]{1,40})\s+Workspace$/i,
      guard: (_, m) => !/^Custom$/i.test(m[1].trim()) && !/\.\s|\.$/.test(m[1]),
      replace: (_, surface) => `新建 ${surface.trim()} 工作区`,
    },
    {
      key: 'This {kind} is managed by the {name} automation and can only be deleted by deleting that automation.',
      pattern:
        /^This\s+(project|workspace)\s+is\s+managed\s+by\s+the\s+([^?!{}\n]{1,120})\s+automation\s+and\s+can\s+only\s+be\s+deleted\s+by\s+deleting\s+that\s+automation\.?$/i,
      replace: (_, kind, name) =>
        `此${/workspace/i.test(kind) ? '工作区' : '项目'}由自动化任务“${name.trim()}”管理，只能通过删除该自动化任务来将其删除。`,
    },
    {
      key: 'Permanently delete {0} including {summary}.',
      pattern: /^Permanently\s+delete\s+(\{\d+\})\s+including\s+([^?!{}\n]{1,120}?)\.?$/i,
      replace: (_, slot, summary) => `永久删除 ${slot}，包括其中的 ${nestedLabel(summary.trim())}。`,
    },
    {
      key: 'Permanently delete {0}.',
      pattern: /^Permanently\s+delete\s+(\{\d+\})\.?$/i,
      replace: (_, slot) => `永久删除 ${slot}。`,
    },
    {
      key: 'Permanently delete {project} including {summary}.',
      pattern: /^Permanently\s+delete\s+([^?!{}\n]{1,120}?)(?:\s+including\s+([^?!{}\n]{1,120}?))?\.$/i,
      guard: (_, m) => !/^(?:this\s+(?:project|workspace)|all\s+)/i.test(m[1].trim()) && !/\.\s|\.$/.test(m[1]),
      replace: (_, name, summary) =>
        summary
          ? `永久删除“${name.trim()}”，包括其中的 ${nestedLabel(summary.trim())}。`
          : `永久删除“${name.trim()}”。`,
    },
    {
      key: '{count} folders in this project could not be loaded because their locations are invalid.',
      pattern:
        /^(\d+)\s+folders?\s+in\s+this\s+project\s+could\s+not\s+be\s+loaded\s+because\s+their\s+locations?\s+(?:are|is)\s+invalid\.?$/i,
      replace: (_, n) => `此项目中有 ${n} 个文件夹因位置无效而无法加载。`,
    },
    {
      key: 'Up to {max} characters (for example, Dutch (Nederlands) or concise Formal Japanese).',
      pattern:
        /^Up\s+to\s+(\d+)\s+characters\s+\(for\s+example,\s*Dutch\s+\(Nederlands\)\s+or\s+concise\s+Formal\s+Japanese\)\.?$/i,
      replace: (_, n) => `最多 ${n} 个字符（例如：简体中文、Dutch (Nederlands) 或简洁的日语敬语）。`,
    },
    {
      key: '{kind} ({count})',
      pattern:
        /^(Chat\s+sessions|Commands|MCP\s+servers|Plugins|Prompts|Rules|Skills|Subagents|Tools\s*&\s*setup)\s*\((\d+)\)$/i,
      replace: (_, kind, n) => `${countSectionKindMap[kind.toLowerCase().replace(/\s+/g, ' ')] || kind}（${n}）`,
    },
    {
      key: 'Point at a {0} on any HTTPS server, or at a git remote that contains one.',
      pattern:
        /^Point\s+at\s+a\s+\{(\d+)\}\s+on\s+any\s+HTTPS\s+server,\s*or\s+at\s+a\s+git\s+remote\s+that\s+contains\s+one\.?$/i,
      replace: (_, idx) => `指定任意 HTTPS 服务器上的 {${idx}} 文件，或包含该文件的 Git 远程仓库。`,
    },
    {
      key: '{label} {state}',
      pattern: /^([^?!{}\n]{1,80})\s+(close|loade|pause|stoppe|failed\s+to\s+loa)d$/i,
      guard: (el, m) =>
        Boolean(
          el?.closest?.(
            '[role="status"],[aria-live],[data-testid*="audio"],[data-testid*="video"],[data-testid*="pdf"]',
          ),
        ) && !/\.\s|\.$/.test(m[1]),
      replace: (_, label, stem) => {
        const state = `${stem.toLowerCase().replace(/\s+/g, ' ')}d`;
        return `“${nestedLabel(label.trim())}”${labelStateMap[state] || state}`;
      },
    },
  ];

  return [...v242Rules, ...v243Rules];
}
