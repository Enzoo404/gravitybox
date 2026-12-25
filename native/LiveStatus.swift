import Cocoa

struct LiveStatus {
    var connectionError = ""
    var working = false
    var taskRevision = 0
    var locale = "zh-Hans"
    var configuredLanguage = "zh-Hans"
    var mode = "starting"
    var connectionState = ""
    var hudState = ""
    var hudEnabled: Bool? = nil
    var appVersion = ""
    var windows = 0
    var message = L10n.t("assistant.starting_service", fallback: "正在连接本机服务…")
    var rss: Double = 0
    var updatedAt = ""
    var activeAccountEmail = ""
    var activeFiveHourQuota: Int? = nil
    var activeSubscriptionTier = ""
    var accountsRevision = ""
    var pricingRevision = ""
    var liveAccountEmail = ""
    var oauthClientConfigured = false
    var sshWindowsCount = 0
    var activeSshHosts: [String] = []
    var focusedContextKey = "local"
    var remoteObservedVersion = 0
    var remoteSyncRevision = 0
    var remoteSessions: [[String: Any]] = []

    init(_ raw: [String: Any] = [:]) {
        working = (raw["healing"] as? Bool == true) || (raw["runningTasks"] as? Int ?? 0) > 0
        taskRevision = raw["taskRevision"] as? Int ?? 0
        locale = raw["locale"] as? String ?? "zh-Hans"
        configuredLanguage = raw["configuredLanguage"] as? String ?? locale
        mode = raw["mode"] as? String ?? "starting"
        connectionState = raw["connectionState"] as? String ?? ""
        hudState = raw["hudState"] as? String ?? ""
        hudEnabled = raw["hudEnabled"] as? Bool
        appVersion = raw["appVersion"] as? String ?? ""
        windows = raw["windows"] as? Int ?? 0
        message = raw["message"] as? String ?? L10n.t("assistant.starting_service", fallback: "正在连接本机服务…")
        rss = (raw["rssMB"] as? NSNumber)?.doubleValue ?? 0
        updatedAt = raw["updatedAt"] as? String ?? ""
        activeAccountEmail = raw["activeAccountEmail"] as? String ?? ""
        activeFiveHourQuota = raw["activeFiveHourQuota"] as? Int
        activeSubscriptionTier = raw["activeSubscriptionTier"] as? String ?? ""
        accountsRevision = (raw["accountsRevision"] as? String) ?? "\(raw["accountsRevision"] ?? "")"
        pricingRevision = raw["pricingRevision"] as? String ?? ""
        liveAccountEmail = raw["liveAccountEmail"] as? String ?? ""
        oauthClientConfigured = raw["oauthClientConfigured"] as? Bool ?? false
        sshWindowsCount = (raw["sshWindowsCount"] as? Int) ?? (raw["sshWindows"] as? Int) ?? 0
        activeSshHosts = raw["activeSshHosts"] as? [String] ?? []
        focusedContextKey = raw["focusedContextKey"] as? String ?? "local"
        remoteObservedVersion = raw["remoteObservedVersion"] as? Int ?? 0
        remoteSyncRevision = (raw["remoteSyncRevision"] as? NSNumber)?.intValue ?? (raw["remoteSyncRevision"] as? Int) ?? 0
        remoteSessions = raw["remoteSessions"] as? [[String: Any]] ?? []
        if let errors = raw["errors"] as? [String], !errors.isEmpty {
            connectionError = errors.joined(separator: L10n.shared.isEnglish ? "; " : "；")
        }
    }

    var isConnected: Bool {
        if !connectionState.isEmpty {
            return connectionState == "connected"
        }
        return mode == "connected" || windows > 0
    }

    var title: String {
        if !connectionError.isEmpty { return L10n.t("status.check_partial", fallback: "部分界面需要检查") }
        if working { return L10n.t("status.running_tasks", fallback: "正在处理任务") }
        switch mode {
        case "connected": return L10n.t("status.connected", fallback: "已连接")
        case "debug-port-missing": return L10n.t("status.debug_port_missing", fallback: "未开启调试端口")
        case "error": return L10n.t("status.error", fallback: "连接需要处理")
        case "stopped": return L10n.t("status.stopped", fallback: "服务已停止")
        case "waiting-window": return L10n.t("status.waiting_window", fallback: "等待可连接窗口")
        case "waiting": return L10n.t("status.waiting", fallback: "等待目标界面")
        default: return L10n.t("status.waiting_app", fallback: "等待 Antigravity")
        }
    }

    var color: NSColor {
        if !connectionError.isEmpty { return .systemOrange }
        if working { return .systemBlue }
        switch mode {
        case "connected": return .systemGreen
        case "debug-port-missing": return .systemOrange
        case "error": return .systemRed
        default: return .secondaryLabelColor
        }
    }
}
