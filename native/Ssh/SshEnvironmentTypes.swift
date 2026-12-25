import Cocoa

enum SshHostState: String {
    case online
    case authExpired = "auth_expired"
    case offlineRecent = "offline_recent"
    case historicalOnly = "historical_only"

    init(rawSessionState: String?) {
        let normalized = (rawSessionState ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        switch normalized {
        case "", "connected", "online":
            self = .online
        case "auth_expired":
            self = .authExpired
        case "disconnected", "offline_recent", "offline":
            self = .offlineRecent
        case "historical_only":
            self = .historicalOnly
        default:
            self = .online
        }
    }

    var sortPriority: Int {
        switch self {
        case .online: return 3
        case .authExpired: return 2
        case .offlineRecent: return 1
        case .historicalOnly: return 0
        }
    }

    var isOnlineOrAuthExpired: Bool {
        self == .online || self == .authExpired
    }

    var isOfflineLike: Bool {
        self == .offlineRecent || self == .historicalOnly
    }

    var isLiveOrRecent: Bool {
        self != .historicalOnly
    }

    var localizedStateLabel: String {
        switch self {
        case .online:
            return L10n.t("ssh.picker.state.online", fallback: "在线")
        case .authExpired:
            return L10n.t("ssh.picker.state.auth_expired", fallback: "授权已过期")
        case .offlineRecent:
            return L10n.t("ssh.picker.state.offline_recent", fallback: "离线快照")
        case .historicalOnly:
            return L10n.t("ssh.picker.state.historical_only", fallback: "历史记录")
        }
    }
}


enum QuotaFreshness: String, Equatable {
    case fresh
    case stale
    case errorFallback = "error_fallback"
    case authExpired = "auth_expired"
    case offlineSnapshot = "offline_snapshot"
    case unknown

    init(rawValueOrNil raw: String?) {
        let normalized = (raw ?? "")
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
        switch normalized {
        case "fresh":
            self = .fresh
        case "stale":
            self = .stale
        case "error_fallback":
            self = .errorFallback
        case "auth_expired":
            self = .authExpired
        case "offline_snapshot":
            self = .offlineSnapshot
        default:
            self = .unknown
        }
    }

    var isStaleOrDegraded: Bool {
        switch self {
        case .fresh, .unknown:
            return false
        case .stale, .errorFallback, .authExpired, .offlineSnapshot:
            return true
        }
    }
}


enum EnvironmentScope: Equatable, Hashable {
    case all
    case local
    case remote(environmentId: String)

    init(rawEnvironmentId: String?) {
        let trimmed = (rawEnvironmentId ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty || trimmed == "all" {
            self = .all
        } else if trimmed == "local" {
            self = .local
        } else if trimmed.hasPrefix("env:") {
            let inner = String(trimmed.dropFirst("env:".count)).trimmingCharacters(in: .whitespacesAndNewlines)
            if inner.isEmpty || inner == "all" {
                self = .all
            } else if inner == "local" {
                self = .local
            } else {
                self = .remote(environmentId: inner)
            }
        } else {
            self = .remote(environmentId: trimmed)
        }
    }

    var rawEnvironmentId: String {
        switch self {
        case .all:
            return "all"
        case .local:
            return "local"
        case .remote(let environmentId):
            return environmentId
        }
    }

    var overviewKey: String {
        switch self {
        case .all:
            return "all"
        case .local:
            return "local"
        case .remote(let environmentId):
            return "env:\(environmentId)"
        }
    }

    var isAll: Bool { self == .all }
    var isLocal: Bool { self == .local }
    var isRemote: Bool {
        if case .remote = self { return true }
        return false
    }

    var remoteEnvironmentId: String? {
        if case .remote(let environmentId) = self { return environmentId }
        return nil
    }
}


struct CanonicalHostEnvironment {
    let environmentId: String
    let hostLabel: String
    let primaryRemoteKey: String
    let windowCount: Int
    let state: SshHostState
    let email: String
    let name: String
    let tier: String
    let matchedLocalAccountId: String?
    let lastError: String
    let quotaLastUpdated: Double
    let observedAt: Double
    let lastFocusedAt: Double
    let rawSession: [String: Any]
    let kind: String
    let focused: Bool
    let probing: Bool
    let quotaFreshness: QuotaFreshness
    let lastUsageSyncedAt: Double
    let machineId: String?
    let usageSharePct: Double?

    init(
        environmentId: String,
        hostLabel: String,
        primaryRemoteKey: String,
        windowCount: Int,
        state: SshHostState,
        email: String,
        name: String,
        tier: String,
        matchedLocalAccountId: String?,
        lastError: String,
        quotaLastUpdated: Double,
        observedAt: Double,
        lastFocusedAt: Double,
        rawSession: [String: Any],
        kind: String = "ssh",
        focused: Bool = false,
        probing: Bool = false,
        quotaFreshness: QuotaFreshness = .unknown,
        lastUsageSyncedAt: Double = 0,
        machineId: String? = nil,
        usageSharePct: Double? = nil
    ) {
        self.environmentId = environmentId
        self.hostLabel = hostLabel
        self.primaryRemoteKey = primaryRemoteKey
        self.windowCount = windowCount
        self.state = state
        self.email = email
        self.name = name
        self.tier = tier
        self.matchedLocalAccountId = matchedLocalAccountId
        self.lastError = lastError
        self.quotaLastUpdated = quotaLastUpdated
        self.observedAt = observedAt
        self.lastFocusedAt = lastFocusedAt
        self.rawSession = rawSession
        self.kind = kind
        self.focused = focused
        self.probing = probing
        self.quotaFreshness = quotaFreshness
        self.lastUsageSyncedAt = lastUsageSyncedAt
        self.machineId = machineId
        self.usageSharePct = usageSharePct
    }

    var isLocal: Bool {
        kind == "local" || environmentId == "local"
    }

    var unmaskedHostLabel: String {
        cleanHostLabel(masked: false)
    }

    func cleanHostLabel(masked: Bool) -> String {
        if isLocal {
            return L10n.t("ssh.scope.local", fallback: "本机")
        }
        return SshEnvironmentResolver.displayHostLabel(
            hostLabel,
            environmentId: environmentId,
            masked: masked
        )
    }

    var cleanHostLabel: String {
        cleanHostLabel(masked: AccountIdentity.isPrivacyMaskEnabled)
    }

    func displayName(masked: Bool) -> String {
        if !email.isEmpty {
            return AccountIdentity.displayName(name: name, email: email, masked: masked)
        }
        return cleanHostLabel(masked: masked)
    }

    var displayName: String {
        displayName(masked: AccountIdentity.isPrivacyMaskEnabled)
    }

    var effectiveQuotaTimestamp: Double {
        if quotaLastUpdated > 0 {
            return quotaLastUpdated > 10_000_000_000 ? quotaLastUpdated / 1000.0 : quotaLastUpdated
        }
        if observedAt > 0 {
            return observedAt > 10_000_000_000 ? observedAt / 1000.0 : observedAt
        }
        return 0
    }
}


struct AccountQuotaDisplayState {
    let timestamp: TimeInterval
    let freshness: QuotaFreshness
    let forceAllStale: Bool
    let sourceHost: CanonicalHostEnvironment?
    let displayRemoteHost: CanonicalHostEnvironment?
    let hasOnlineSshHost: Bool
    let isRemoteActive: Bool
    let standbyMode: String?
    let contract: QuotaPresentation.Contract
}
