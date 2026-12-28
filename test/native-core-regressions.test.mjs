import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NATIVE_TEST_TIMEOUT_MS } from '../tools/native-target.mjs';
import { compileAgainstSwiftCore } from '../tools/swift-incremental.mjs';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('macOS 原生核心 22 项修复全量行为回归（Backend/L10n/Presentation/Updater/Assistant/MenuPanel/Design）', { timeout: NATIVE_TEST_TIMEOUT_MS }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'gb-native-core-fixes-'));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const driverPath = join(temp, 'NativeCoreFixesDriver.swift');
  const binaryPath = join(temp, 'NativeCoreFixesDriver');

  const swiftDriver = `
import Cocoa
import CFNetwork
import CryptoKit
import Darwin
import Foundation
@testable import GravityBoxCore

@main
struct NativeCoreFixesDriver {
    static func check(_ condition: @autoclosure () -> Bool, _ message: String) {
        if !condition() {
            fputs("FAIL: \\(message)\\n", stderr)
            exit(1)
        }
    }

    static func pump(_ seconds: TimeInterval = 0.05) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    static func makeMachOHeader(magic: UInt32, word2: UInt32, entries: [(UInt32, Int)] = []) -> Data {
        var data = Data()
        func appendLE(_ v: UInt32) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
        }
        func appendBE(_ v: UInt32) {
            var be = v.bigEndian
            withUnsafeBytes(of: &be) { data.append(contentsOf: $0) }
        }
        if magic == 0xFEEDFACF {
            appendLE(magic)
            appendLE(word2)
            data.append(Data(repeating: 0, count: 32))
        } else {
            appendLE(magic)
            appendBE(word2)
            for (cpu, entrySize) in entries {
                appendBE(cpu)
                data.append(Data(repeating: 0, count: max(0, entrySize - 4)))
            }
        }
        return data
    }

    static func makeFakeUdsServer(stateDir: URL, responsePayload: Data) -> (Thread, Int32) {
        let sockPath = stateDir.appendingPathComponent("control.sock").path
        unlink(sockPath)
        let serverFd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        precondition(serverFd >= 0, "socket create failed")
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        let capacity = MemoryLayout.size(ofValue: addr.sun_path)
        _ = withUnsafeMutablePointer(to: &addr.sun_path) { ptr in
            ptr.withMemoryRebound(to: CChar.self, capacity: capacity) { strncpy($0, sockPath, capacity) }
        }
        let bindRes = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(serverFd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        precondition(bindRes == 0, "bind failed errno=\\(errno)")
        precondition(Darwin.listen(serverFd, 4) == 0, "listen failed")
        let thread = Thread {
            let clientFd = Darwin.accept(serverFd, nil, nil)
            if clientFd >= 0 {
                var buf = [UInt8](repeating: 0, count: 4096)
                _ = Darwin.recv(clientFd, &buf, buf.count, 0)
                responsePayload.withUnsafeBytes { raw in
                    _ = Darwin.send(clientFd, raw.baseAddress!, responsePayload.count, 0)
                }
                Darwin.close(clientFd)
            }
            Darwin.close(serverFd)
        }
        thread.start()
        return (thread, serverFd)
    }

    static func main() throws {
        let fm = FileManager.default
        let workRoot = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let i18nDir = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
        try fm.createDirectory(at: workRoot, withIntermediateDirectories: true)

        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)

        L10n.shared.reloadPacks(directory: i18nDir)

        // 1. VC-P1-01: cleanupStaleBackendIfNeeded --state-dir 精确匹配
        let expectedState = workRoot.appendingPathComponent("state-a", isDirectory: true)
        let otherState = workRoot.appendingPathComponent("state-b", isDirectory: true)
        try fm.createDirectory(at: expectedState, withIntermediateDirectories: true)
        try fm.createDirectory(at: otherState, withIntermediateDirectories: true)
        check(!BackendBridge.isStaleGravityBoxBackend(args: ["node", "/app/dist/main.js"], stateDir: expectedState), "VC-P1-01: missing --state-dir must be rejected")
        check(!BackendBridge.isStaleGravityBoxBackend(args: ["node", "/app/dist/main.js", "--state-dir", otherState.path], stateDir: expectedState), "VC-P1-01: mismatched --state-dir must be rejected")
        check(BackendBridge.isStaleGravityBoxBackend(args: ["node", "/app/core/dist/main.js", "--state-dir", expectedState.path], stateDir: expectedState), "VC-P1-01: exact --state-dir match must succeed")

        // 2. VC-P1-02: urgentControlCommands、fastReadOnly 与重型只读/写命令路由分离
        for cmd in ["stop", "ping", "task_cancel", "usage_cancel"] {
            check(BackendBridge.commandChannel(for: ["command": cmd]) == .urgentControl, "VC-P1-02: \\(cmd) must route to urgentControl")
        }
        for cmd in ["status", "task_list", "account_list", "auto_switch_get"] {
            check(BackendBridge.commandChannel(for: ["command": cmd]) == .fastReadOnly, "VC-P1-02: \\(cmd) must route to fastReadOnly")
        }
        check(BackendBridge.commandChannel(for: ["command": "dashboard_summary"]) == .throttledReadOnly, "VC-P1-02: dashboard_summary must route to throttledReadOnly")
        check(BackendBridge.commandChannel(for: ["command": "usage_summary"]) == .throttledReadOnly, "VC-P1-02: usage_summary must route to throttledReadOnly")
        check(BackendBridge.commandChannel(for: ["command": "auto_switch_best", "execute": false]) == .throttledReadOnly, "VC-P1-02: preview auto_switch_best is readOnly")
        check(BackendBridge.commandChannel(for: ["command": "auto_switch_best", "execute": true]) == .serialWrite, "VC-P1-02: execute auto_switch_best is serialWrite")
        check(BackendBridge.commandChannel(for: ["command": "language_set"]) == .serialWrite, "VC-P1-02: language_set is serialWrite")

        // 3. VC-P2-01 (3): BackendBridge.readReply 首个 0x0A 防粘包
        do {
            let udsDir = workRoot.appendingPathComponent("uds", isDirectory: true)
            try fm.createDirectory(at: udsDir, withIntermediateDirectories: true)
            let stickyData = Data("{\\"ok\\":true,\\"value\\":42}\\nTRAILING_STICKY_FRAME".utf8)
            let (_, _) = makeFakeUdsServer(stateDir: udsDir, responsePayload: stickyData)
            let bridge = BackendBridge(resources: workRoot, state: udsDir)
            let reply = try bridge.request(["command": "ping"])
            check((reply["value"] as? Int) == 42, "VC-P2-01: readReply must slice at first newline to survive sticky frames")
        }

        // 4. VC-P2-01 (2): ConfigurationStore.save 更新 retainedDocument
        do {
            let cfgDir = workRoot.appendingPathComponent("cfg-store", isDirectory: true)
            try fm.createDirectory(at: cfgDir, withIntermediateDirectories: true)
            let cfgFile = cfgDir.appendingPathComponent("config.json")
            try Data("{\\"schema\\":2,\\"externalKeep\\":\\"initial\\",\\"lastPage\\":1}".utf8).write(to: cfgFile)
            let store = try ConfigurationStore(state: cfgDir)
            // Simulate external tool updating disk file before save
            try Data("{\\"schema\\":2,\\"externalKeep\\":\\"updated-by-disk\\",\\"lastPage\\":1}".utf8).write(to: cfgFile)
            store.value.lastPage = 2
            try store.save()
            // Remove disk file temporarily so next save falls back to retainedDocument
            try fm.removeItem(at: cfgFile)
            store.value.lastPage = 3
            try store.save()
            let reloaded = try JSONSerialization.jsonObject(with: Data(contentsOf: cfgFile)) as? [String: Any]
            check(reloaded?["externalKeep"] as? String == "updated-by-disk" && (reloaded?["lastPage"] as? Int) == 3, "VC-P2-01: ConfigurationStore.save must refresh retainedDocument")
        }

        // 5. VC-P2-01 (1) & IT-07: L10n 单遍正则占位符防二次注入 + 非中英回退 en + 线程安全属性读取
        do {
            let injected = L10n.t("nonexistent.placeholder.test", ["a": "{b}", "b": "INJECTED"], fallback: "{a}-{b}")
            check(injected == "{b}-INJECTED", "IT-07: single-pass placeholder replacement must not expand secondary placeholders (got \\(injected))")
            check(L10n.shared.resolveLocale("system", systemLanguages: ["fr-FR"]) == "en", "IT-07: fr-FR must fallback to en")
            check(L10n.shared.resolveLocale("system", systemLanguages: ["ja-JP"]) == "en", "IT-07: ja-JP must fallback to en")
            DispatchQueue.concurrentPerform(iterations: 40) { i in
                _ = L10n.shared.setLanguage(i % 2 == 0 ? "en" : "zh-Hans", notify: false)
                _ = L10n.shared.configuredLanguage
                _ = L10n.shared.currentLocale
            }
            _ = L10n.shared.setLanguage("zh-Hans", notify: false)
        }

        // 6. VC-P2-01 (4), VC-P2-41: Presentation.swift
        do {
            // Multi-row missing priced field consistency
            let unpricedRows: [[String: Any]] = [
                ["model": "custom-model-high", "totalTokens": 1000, "estimatedUsd": 0.0, "unpricedTokens": 0],
                ["model": "custom-model-low", "totalTokens": 500, "estimatedUsd": 0.0, "unpricedTokens": 0]
            ]
            let foldedUnpriced = ModelUsageFold.foldThinkingVariants(unpricedRows)
            check(foldedUnpriced.count == 1 && (foldedUnpriced[0]["priced"] as? Bool) == false, "VC-P2-01: foldThinkingVariants must match isModelRowPriced when priced is absent")

            // VC-P2-41: First row missing speed, second row has speed
            let speedRecoverRows: [[String: Any]] = [
                ["model": "claude-opus-4-6-high", "totalTokens": 100, "estimatedUsd": 0.1, "priced": true],
                ["model": "claude-opus-4-6-low", "totalTokens": 100, "estimatedUsd": 0.1, "priced": true, "medianOutputTps": 44.5, "speedSampleCount": 3]
            ]
            let foldedRecover = ModelUsageFold.foldThinkingVariants(speedRecoverRows)
            check(abs((foldedRecover[0]["medianOutputTps"] as? Double ?? 0) - 44.5) < 0.01, "VC-P2-41: foldThinkingVariants must adopt speed when first row lacks speed")

            // VC-P2-41: 3 variants with samples 4, 5, 6 -> 3rd variant (6 > best=5, even though 6 < sum=9) must win!
            let threeVariants: [[String: Any]] = [
                ["model": "gemini-3-pro-low", "totalTokens": 100, "estimatedUsd": 0.1, "priced": true, "medianOutputTps": 40.0, "speedSampleCount": 4],
                ["model": "gemini-3-pro-medium", "totalTokens": 100, "estimatedUsd": 0.1, "priced": true, "medianOutputTps": 50.0, "speedSampleCount": 5],
                ["model": "gemini-3-pro-high", "totalTokens": 100, "estimatedUsd": 0.1, "priced": true, "medianOutputTps": 60.0, "speedSampleCount": 6]
            ]
            let foldedThree = ModelUsageFold.foldThinkingVariants(threeVariants)
            check(abs((foldedThree[0]["medianOutputTps"] as? Double ?? 0) - 60.0) < 0.01, "VC-P2-41: 3rd variant with highest single sampleCount must win")
            check((foldedThree[0]["speedSampleCount"] as? Int) == 15, "VC-P2-41: total speedSampleCount must sum to 15")

            // Weighted throughput folding when raw speedOutputTokens & speedDurationSeconds are present
            let weightedVariants: [[String: Any]] = [
                ["model": "gemini-4-neon-low", "totalTokens": 500, "estimatedUsd": 0.1, "priced": true, "avgOutputTps": 50.0, "speedSampleCount": 2, "speedOutputTokens": 200, "speedDurationSeconds": 4.0],
                ["model": "gemini-4-neon-high", "totalTokens": 1200, "estimatedUsd": 0.2, "priced": true, "avgOutputTps": 133.3, "speedSampleCount": 4, "speedOutputTokens": 800, "speedDurationSeconds": 6.0]
            ]
            let foldedWeighted = ModelUsageFold.foldThinkingVariants(weightedVariants)
            check(abs((foldedWeighted[0]["avgOutputTps"] as? Double ?? 0) - 100.0) < 0.01, "foldThinkingVariants must combine weighted throughput (200+800)/(4+6) = 100.0")
            check((foldedWeighted[0]["speedSampleCount"] as? Int) == 6, "foldThinkingVariants must sum weighted speedSampleCount to 6")

            // P1-04: Single-row foldThinkingVariants must still compute weighted TPS and normalize pricing state
            let singleVariant: [[String: Any]] = [
                [
                    "model": "claude-sonnet-4-6-high",
                    "totalTokens": 1000,
                    "estimatedUsd": 0.0,
                    "unpricedTokens": 0,
                    "speedSampleCount": 2,
                    "speedOutputTokens": 900,
                    "speedDurationSeconds": 10.0
                ]
            ]
            let foldedSingle = ModelUsageFold.foldThinkingVariants(singleVariant)
            check(foldedSingle.count == 1, "P1-04: foldThinkingVariants single-row count")
            check((foldedSingle[0]["model"] as? String) == "claude-sonnet-4-6", "P1-04: foldThinkingVariants single-row strips thinking suffix")
            check(abs((foldedSingle[0]["avgOutputTps"] as? Double ?? 0) - 90.0) < 0.01, "P1-04: foldThinkingVariants single-row computes weighted avgOutputTps 90.0")
            check((foldedSingle[0]["priced"] as? Bool) == false, "P1-04: foldThinkingVariants single-row normalizes priced state")

            // Compact count & compact USD formatting
            check(InterfaceText.formatCompactCount(999) == "999", "formatCompactCount keeps small numbers exact")
            check(InterfaceText.formatCompactCount(9999) == "9,999", "formatCompactCount keeps 4-digit numbers below 10K threshold")
            check(InterfaceText.formatCompactCount(20681) == "20.7K", "formatCompactCount compacts 20,681 -> 20.7K")
            check(InterfaceText.formatCompactCount(54741, compactThreshold: 100_000) == "54,741", "formatCompactCount keeps 54,741 exact under 100K threshold")
            check(InterfaceText.formatCompactCount(125400, compactThreshold: 100_000) == "125K", "formatCompactCount compacts 125,400 -> 125K")
            check(InterfaceText.formatCompactUsd(23.78) == "$23.78", "formatCompactUsd preserves values under $1,000")
            check(InterfaceText.formatCompactUsd(2057.03) == "$2.06K", "formatCompactUsd compacts 2,057.03 -> $2.06K")
            check(InterfaceText.formatCompactUsd(12480.0) == "$12.5K", "formatCompactUsd compacts 12,480 -> $12.5K")
            check(InterfaceText.formatCompactUsd(-42.5) == "$0.00", "formatCompactUsd clamps negative values by default")
            check(InterfaceText.formatCompactUsd(-42.5, allowNegative: true) == "-$42.50", "formatCompactUsd formats negative values when allowNegative is true")
            check(InterfaceText.formatCompactUsd(-2057.03, allowNegative: true) == "-$2.06K", "formatCompactUsd compacts negative values above $1,000 when allowNegative is true")
            check(InterfaceText.formatCompactTokens(Double.nan) == "0", "formatCompactTokens(Double) handles NaN without trapping")
            check(InterfaceText.formatCompactTokens(Double.infinity) == "0", "formatCompactTokens(Double) handles +Infinity without trapping")
            check(InterfaceText.formatCompactTokens(-50.0) == "0", "formatCompactTokens(Double) clamps negative values")
            check(InterfaceText.formatCompactTokens(1532.4) == "1.53K", "formatCompactTokens(Double) matches canonical compact token formatting")

            // Long-span dailyPoints weekly/monthly bucketing
            let cal = Calendar(identifier: .gregorian)
            let df = DateFormatter()
            df.locale = Locale(identifier: "en_US_POSIX")
            df.dateFormat = "yyyy-MM-dd"
            let baseDay = df.date(from: "2026-06-05")!
            let makeDays: (Int) -> [[String: Any]] = { n in
                (0..<n).map { i in
                    let d = cal.date(byAdding: .day, value: i, to: baseDay)!
                    return ["date": df.string(from: d), "total_tokens": 1000]
                }
            }
            check(UsageTrendChartView.dailyPoints(makeDays(30)).count == 30, "30-day trend remains daily (30 bars)")
            let weeklyPts = UsageTrendChartView.dailyPoints(makeDays(175))
            check(weeklyPts.count >= 24 && weeklyPts.count <= 27, "175-day trend must aggregate into ISO weekly bars (got \\(weeklyPts.count))")
            check(weeklyPts.contains { $0.tooltipLabel.contains("~") }, "Weekly trend tooltipLabel must describe date range with '~'")
            let monthlyPts = UsageTrendChartView.dailyPoints(makeDays(320))
            check(monthlyPts.count >= 10 && monthlyPts.count <= 12, "320-day trend must aggregate into monthly bars (got \\(monthlyPts.count))")
        }

        // 7. VC-P1-04 (PE-09) & VC-P1-05 (PE-10) & VC-P2-07: AppUpdateManager & UpdateInstaller
        do {
            // Proxy dictionary population
            let cfg = URLSessionConfiguration.ephemeral
            AppUpdateManager.applyProxy(.active(httpUrl: "http://127.0.0.1:7890", httpsUrl: "http://127.0.0.1:7891", noProxy: "127.0.0.1", displayUrl: "http://127.0.0.1:7890"), to: cfg)
            let proxyDict = cfg.connectionProxyDictionary ?? [:]
            check((proxyDict[kCFNetworkProxiesHTTPEnable as String] as? Int) == 1, "VC-P1-04: HTTP proxy enabled")
            check((proxyDict[kCFNetworkProxiesHTTPProxy as String] as? String) == "127.0.0.1", "VC-P1-04: HTTP proxy host")
            check((proxyDict[kCFNetworkProxiesHTTPPort as String] as? Int) == 7890, "VC-P1-04: HTTP proxy port")
            check((proxyDict[kCFNetworkProxiesHTTPSEnable as String] as? Int) == 1, "VC-P1-04: HTTPS proxy enabled")
            check((proxyDict[kCFNetworkProxiesHTTPSPort as String] as? Int) == 7891, "VC-P1-04: HTTPS proxy port")

            // HTTPS-only redirect delegate
            let redirectDelegate = AppUpdateManager.HttpsOnlyRedirectDelegate()
            check(
                redirectDelegate.responds(to: #selector(URLSessionTaskDelegate.urlSession(_:task:willPerformHTTPRedirection:newRequest:completionHandler:))),
                "VC-P1-04: delegate must bridge async redirect handler to Obj-C URLSession selector"
            )
            let downgradedReq = redirectDelegate.resolveRedirect(URLRequest(url: URL(string: "http://evil.invalid/a.dmg")!))
            check(downgradedReq == nil, "VC-P1-04: HTTP downgrade redirect must be blocked")
            let thirdPartyHttpsReq = redirectDelegate.resolveRedirect(URLRequest(url: URL(string: "https://ok.invalid/a.dmg")!))
            check(thirdPartyHttpsReq == nil, "P1-12: non-allowlisted third-party HTTPS redirect must be blocked")
            let httpsReq = redirectDelegate.resolveRedirect(URLRequest(url: URL(string: "https://objects.githubusercontent.com/github-production-release-asset/a.dmg")!))
            check(httpsReq?.url?.scheme == "https", "VC-P1-04 & P1-12: allowlisted GitHub HTTPS redirect must be allowed")
            let badPortReq = redirectDelegate.resolveRedirect(URLRequest(url: URL(string: "https://objects.githubusercontent.com:8443/a.dmg")!))
            check(badPortReq == nil, "P1-12: explicit non-443 port redirect must be blocked")
            check(AppUpdateManager.isAllowedInitialReleaseAssetURL(URL(string: "https://github.com/Enzoo404/gravitybox/releases/download/v1.3.2/GravityBox-1.3.2-arm64.dmg")!, expectedTag: "v1.3.2", expectedAssetName: "GravityBox-1.3.2-arm64.dmg"), "P1-12: exact tag + asset URL must be accepted")
            check(!AppUpdateManager.isAllowedInitialReleaseAssetURL(URL(string: "https://github.com/Enzoo404/gravitybox/releases/download/v1.3.1/GravityBox-1.3.2-arm64.dmg")!, expectedTag: "v1.3.2", expectedAssetName: "GravityBox-1.3.2-arm64.dmg"), "P1-12: mismatched tag must be rejected")
            check(!AppUpdateManager.isAllowedInitialReleaseAssetURL(URL(string: "https://github.com:8443/Enzoo404/gravitybox/releases/download/v1.3.2/GravityBox-1.3.2-arm64.dmg")!, expectedTag: "v1.3.2", expectedAssetName: "GravityBox-1.3.2-arm64.dmg"), "P1-12: non-443 port initial asset URL must be rejected")

            // R2-P1-03: ConfigurationStore live PID lock must NOT be reclaimed even when mtime > 15s, and field-level patch save must preserve concurrent backend edits
            let cfgLockDir = workRoot.appendingPathComponent("cfg-lock-r2", isDirectory: true)
            try fm.createDirectory(at: cfgLockDir, withIntermediateDirectories: true)
            let cfgStore = try ConfigurationStore(state: cfgLockDir)
            cfgStore.value.lastPage = 1
            try cfgStore.save()
            // Simulate concurrent backend write to independent key (hudEnabled: false)
            let rawCfg = try Data(contentsOf: cfgStore.file)
            var diskObj = try JSONSerialization.jsonObject(with: rawCfg) as! [String: Any]
            diskObj["hudEnabled"] = false
            let patchedDisk = try JSONSerialization.data(withJSONObject: diskObj, options: [.prettyPrinted, .sortedKeys])
            try patchedDisk.write(to: cfgStore.file, options: .atomic)
            // Now Swift modifies an unrelated key (lastPage = 2) and saves: hudEnabled=false must survive!
            cfgStore.value.lastPage = 2
            try cfgStore.save()
            let afterMergeObj = try JSONSerialization.jsonObject(with: Data(contentsOf: cfgStore.file)) as! [String: Any]
            check((afterMergeObj["lastPage"] as? Int) == 2 && (afterMergeObj["hudEnabled"] as? Bool) == false, "R2-P1-03: Swift field-level save must preserve concurrent external hudEnabled update")
            // Live PID lock with old mtime (> 30s) must NEVER be stolen
            let lockFile = cfgLockDir.appendingPathComponent("config.json.lock")
            try Data("{\\"pid\\":\\(getpid()),\\"nonce\\":\\"live-owner-nonce\\"}".utf8).write(to: lockFile)
            try fm.setAttributes([.modificationDate: Date().addingTimeInterval(-60)], ofItemAtPath: lockFile.path)
            var stoleLiveLock = false
            do {
                _ = try ConfigurationStore.withConfigFileLock(for: cfgStore.file, timeoutSeconds: 0.15) {
                    stoleLiveLock = true
                }
            } catch {
                // Expected timeout error
            }
            check(!stoleLiveLock && fm.fileExists(atPath: lockFile.path), "R2-P1-03: live PID lock must never be reclaimed on old mtime alone")
            // No-op save must skip acquiring the file lock when known fields are unchanged and config.json exists
            try cfgStore.save()
            // force: true must still honor lock contention
            var forcedBlocked = false
            do {
                try cfgStore.save(force: true)
            } catch {
                forcedBlocked = true
            }
            try? fm.removeItem(at: lockFile)
            check(forcedBlocked, "ConfigurationStore.save(force: true) must bypass no-op short-circuit")
            // Changing a known field must bypass short-circuit and write through
            let beforeInode = (try? fm.attributesOfItem(atPath: cfgStore.file.path)[.systemFileNumber] as? NSNumber)?.uint64Value
            cfgStore.value.lastPage = 2
            try cfgStore.save()
            let afterNoopInode = (try? fm.attributesOfItem(atPath: cfgStore.file.path)[.systemFileNumber] as? NSNumber)?.uint64Value
            check(beforeInode != nil && beforeInode == afterNoopInode, "ConfigurationStore.save() must skip atomic rewrite when no known fields changed")
            // Removing config.json must force save even when known fields match lastSyncedFields
            try fm.removeItem(at: cfgStore.file)
            try cfgStore.save()
            check(fm.fileExists(atPath: cfgStore.file.path), "ConfigurationStore.save() must recreate missing config.json even without field changes")

            // Team ID propagation in updater script (outer shellQuote escapes single quotes)
            let scriptWithTeam = AppUpdateManager.buildDetachedUpdaterScript(myPid: 1234, workDirPath: "/tmp/gb-work", i18nDirPath: "/tmp/gb-work/i18n", appLanguage: "en", expectedTeamID: "TEAM123456")
            let expectedTeamToken = ("GRAVITYBOX_EXPECTED_TEAM_ID=" + AppUpdateManager.shellQuote("TEAM123456")).replacingOccurrences(of: "'", with: "'\\"'\\"'")
            check(scriptWithTeam.contains(expectedTeamToken), "VC-P1-05: buildDetachedUpdaterScript must export GRAVITYBOX_EXPECTED_TEAM_ID (got \\(scriptWithTeam))")

            // Mach-O architecture checks (PE-10: MH_MAGIC_64, FAT_CIGAM, FAT_CIGAM_64)
            #if arch(x86_64)
            let goodCpu: UInt32 = 0x01000007
            let badCpu: UInt32 = 0x0100000C
            #else
            let goodCpu: UInt32 = 0x0100000C
            let badCpu: UInt32 = 0x01000007
            #endif
            let machDir = workRoot.appendingPathComponent("macho", isDirectory: true)
            try fm.createDirectory(at: machDir, withIntermediateDirectories: true)
            let thinGood = machDir.appendingPathComponent("thin-good")
            let thinBad = machDir.appendingPathComponent("thin-bad")
            let fat32Good = machDir.appendingPathComponent("fat32-good")
            let fat64Good = machDir.appendingPathComponent("fat64-good")
            let fat64Bad = machDir.appendingPathComponent("fat64-bad")
            try makeMachOHeader(magic: 0xFEEDFACF, word2: goodCpu).write(to: thinGood)
            try makeMachOHeader(magic: 0xFEEDFACF, word2: badCpu).write(to: thinBad)
            try makeMachOHeader(magic: 0xBEBAFECA, word2: 2, entries: [(badCpu, 20), (goodCpu, 20)]).write(to: fat32Good)
            try makeMachOHeader(magic: 0xBFBAFECA, word2: 2, entries: [(badCpu, 32), (goodCpu, 32)]).write(to: fat64Good)
            try makeMachOHeader(magic: 0xBFBAFECA, word2: 1, entries: [(badCpu, 32)]).write(to: fat64Bad)
            check(UpdateInstaller.matchesCurrentArchitecture(thinGood), "PE-10: thin current arch must match")
            check(!UpdateInstaller.matchesCurrentArchitecture(thinBad), "PE-10: thin wrong arch must be rejected")
            check(UpdateInstaller.matchesCurrentArchitecture(fat32Good), "PE-10: FAT_CIGAM universal binary must match")
            check(UpdateInstaller.matchesCurrentArchitecture(fat64Good), "PE-10: FAT_CIGAM_64 universal binary must match")
            check(!UpdateInstaller.matchesCurrentArchitecture(fat64Bad), "PE-10: FAT_CIGAM_64 wrong arch must be rejected")

            // Anti-downgrade & symlink receipt rejection
            check(!UpdateInstaller.isNewerVersion("1.3.0", than: "1.3.0"), "PE-10: same version must not be newer")
            check(!UpdateInstaller.isNewerVersion("1.2.9", than: "1.3.0"), "PE-10: older version must not be newer")
            check(UpdateInstaller.isNewerVersion("1.3.1", than: "1.3.0"), "PE-10: newer version must pass")

            let updTestDir = workRoot.appendingPathComponent("upd-guard", isDirectory: true)
            let appsDir = updTestDir.appendingPathComponent("Apps", isDirectory: true)
            let targetApp = appsDir.appendingPathComponent("GravityBox.app")
            let olderStage = updTestDir.appendingPathComponent("older.app")
            let txWork = updTestDir.appendingPathComponent("work", isDirectory: true)
            let dmgDummy = updTestDir.appendingPathComponent("pkg.dmg")
            try fm.createDirectory(at: appsDir, withIntermediateDirectories: true)
            try fm.createDirectory(at: txWork, withIntermediateDirectories: true)
            try Data("dmg".utf8).write(to: dmgDummy)
            func makeMiniApp(_ url: URL, version: String) throws {
                try fm.createDirectory(at: url.appendingPathComponent("Contents/MacOS"), withIntermediateDirectories: true)
                try fm.createDirectory(at: url.appendingPathComponent("Contents/_CodeSignature"), withIntermediateDirectories: true)
                try Data("bin".utf8).write(to: UpdateInstaller.executable(url))
                try Data("sig".utf8).write(to: url.appendingPathComponent("Contents/_CodeSignature/CodeResources"))
                let plist = ["CFBundleIdentifier": "local.gravitybox.app", "CFBundleShortVersionString": version]
                try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0).write(to: url.appendingPathComponent("Contents/Info.plist"))
            }
            try makeMiniApp(targetApp, version: "1.3.0")
            try makeMiniApp(olderStage, version: "1.2.0")
            var downgradeRejected = false
            do {
                _ = try UpdateInstaller.prepare(stagedApp: olderStage, target: targetApp, work: txWork, version: "1.2.0", dmg: dmgDummy, validate: { _, _, _ in })
            } catch {
                downgradeRejected = true
            }
            check(downgradeRejected, "VC-P1-05: UpdateInstaller.prepare must reject downgrade")

            // Symlink receiptURL rejection
            let realReceipt = txWork.appendingPathComponent("real-receipt.json")
            try Data("{}".utf8).write(to: realReceipt)
            let symlinkReceipt = txWork.appendingPathComponent("link-receipt.json")
            try fm.createSymbolicLink(at: symlinkReceipt, withDestinationURL: realReceipt)
            var symlinkRejected = false
            do {
                try UpdateInstaller.run(receiptURL: symlinkReceipt, validate: { _, _, _ in }, openApp: { _, _, _ in }, awaitReady: { _, _ in true }, stopApp: { _ in })
            } catch {
                symlinkRejected = true
            }
            check(symlinkRejected, "VC-P1-05: UpdateInstaller.run must reject symlink receiptURL")

            // Prepared backup cleanup on failed helper launch
            let newerStage = updTestDir.appendingPathComponent("newer.app")
            try makeMiniApp(newerStage, version: "1.4.0")
            let prepWork = updTestDir.appendingPathComponent("prep-fail-work", isDirectory: true)
            try fm.createDirectory(at: prepWork, withIntermediateDirectories: true)
            let prepReceiptURL = try UpdateInstaller.prepare(stagedApp: newerStage, target: targetApp, work: prepWork, version: "1.4.0", dmg: dmgDummy, validate: { _, _, _ in })
            let prepReceipt = try JSONDecoder().decode(UpdateInstallReceipt.self, from: Data(contentsOf: prepReceiptURL))
            check(fm.fileExists(atPath: prepReceipt.backupPath), "VC-P1-05: prepared backup exists before cleanup")
            AppUpdateManager.cleanupPreparedInstallArtifactsIfUnexchanged(workDir: prepWork)
            check(!fm.fileExists(atPath: prepReceipt.backupPath) && !fm.fileExists(atPath: prepWork.path), "VC-P1-05: prepared backup & workDir must be cleaned when helper launch fails")
        }

        // 8. Assistant PE-08, PE-11, VC-P1-08, VC-P2-02, VC-P2-07 cleanup retention
        do {
            let assistantState = workRoot.appendingPathComponent("assistant-state", isDirectory: true)
            try fm.createDirectory(at: assistantState, withIntermediateDirectories: true)
            let assistant = Assistant(state: assistantState)
            assistant.configuration = try ConfigurationStore(state: assistantState)
            assistant.bridge = BackendBridge(resources: workRoot, state: assistantState)
            assistant.reachable = true
            assistant.cachedAccounts = [["id": "a1", "email": "alice@example.invalid", "name": "Alice"]]
            assistant.remoteSessions = [["remoteKey": "rk1", "email": "remote@example.invalid", "hostLabel": "gpu-1"]]

            // PE-08: quitting in-flight must return .terminateLater, never .terminateNow or .terminateCancel
            assistant.quitting = true
            assistant.backendStopCompleted = false
            let replyInFlight = assistant.applicationShouldTerminate(NSApp)
            check(replyInFlight == .terminateLater && assistant.pendingTerminateReply == true, "PE-08: quitting in-flight must return .terminateLater")
            assistant.backendStopCompleted = true
            let replyDone = assistant.applicationShouldTerminate(NSApp)
            check(replyDone == .terminateNow, "PE-08: completed stop must return .terminateNow")
            assistant.quitting = false
            assistant.backendStopCompleted = false
            assistant.pendingTerminateReply = false

            // PE-11: rawLastOperationError survives mask toggle round-trip + remoteSessions email masking
            assistant.setPrivacyMaskAccounts(false)
            assistant.showMessage("Error for alice@example.invalid and remote@example.invalid", error: true)
            check(assistant.lastOperationError == "Error for alice@example.invalid and remote@example.invalid", "PE-11: unmasked raw error preserved")
            assistant.setPrivacyMaskAccounts(true)
            let maskedErr = assistant.lastOperationError ?? ""
            check(!maskedErr.contains("alice@example.invalid") && !maskedErr.contains("remote@example.invalid"), "PE-11: toggling mask ON must mask lastOperationError including remote emails (got \\(maskedErr))")
            check(assistant.pageHost.accessibilityHelp() == maskedErr, "PE-11: pageHost accessibilityHelp must update on mask ON")
            assistant.setPrivacyMaskAccounts(false)
            check(assistant.lastOperationError == "Error for alice@example.invalid and remote@example.invalid", "PE-11: toggling mask OFF must restore original unmasked error text")
            check(assistant.pageHost.accessibilityHelp() == "Error for alice@example.invalid and remote@example.invalid", "PE-11: pageHost accessibilityHelp must restore on mask OFF")

            // VC-P1-08 (2): mergeStatusSnapshot protects pendingLanguageTarget
            assistant.pendingLanguageTarget = "en"
            let mergedStatus = assistant.mergeStatusSnapshot(["locale": "zh-Hans", "configuredLanguage": "zh-Hans"], previous: assistant.statusValue)
            check(mergedStatus.configuredLanguage == "en" && mergedStatus.locale == "en", "VC-P1-08: mergeStatusSnapshot must protect pendingLanguageTarget")
            assistant.pendingLanguageTarget = nil

            // VC-P1-08 (3): syncUsageEnvironmentsFromReport ignores stale environmentsRevision
            assistant.syncEnvironmentsFromPayload([
                "environmentsRevision": 5,
                "environments": [["environmentId": "ssh:new-host", "hostLabel": "new-host", "lifecycleState": "online"]]
            ], notifyUI: false)
            assistant.syncUsageEnvironmentsFromReport([
                "environmentsRevision": 3,
                "environments": [["environmentId": "ssh:stale-host", "hostLabel": "stale-host", "lifecycleState": "online"]]
            ])
            check(assistant.backendEnvironmentNodes.contains(where: { $0.environmentId == "ssh:new-host" }) && !assistant.backendEnvironmentNodes.contains(where: { $0.environmentId == "ssh:stale-host" }), "VC-P1-08: stale environmentsRevision must not overwrite newer nodes")
            check(assistant.lastEnvironmentsPayloadRevision == 5, "1.3.1: lastEnvironmentsPayloadRevision must track revision of applied environments payload")
            assistant.syncEnvironmentsFromPayload(["environmentsRevision": 6], notifyUI: false)
            check(assistant.environmentsRevision == 6 && assistant.lastEnvironmentsPayloadRevision == 5, "1.3.1: revision-only payload without environments must not advance lastEnvironmentsPayloadRevision")
            check(assistant.backendEnvironmentNodes.contains(where: { $0.environmentId == "ssh:new-host" }), "1.3.1: revision-only payload must keep existing backendEnvironmentNodes")
            assistant.syncEnvironmentsFromPayload([
                "environmentsRevision": 6,
                "environments": [["environmentId": "ssh:new-host-v6", "hostLabel": "new-host-v6", "lifecycleState": "online"]]
            ], notifyUI: false)
            check(assistant.lastEnvironmentsPayloadRevision == 6, "1.3.1: full environments payload must advance lastEnvironmentsPayloadRevision")

            // VC-P1-08 (4): fetchAccountList pending waiter receives fresh refetch snapshot
            var fetchRound = 0
            assistant.bridge.fixtureReply = { payload in
                if (payload["command"] as? String) == "account_list" {
                    fetchRound += 1
                    return ["ok": true, "accounts": [["id": "acc-\\(fetchRound)", "email": "r\\(fetchRound)@example.invalid"]], "activeId": "acc-\\(fetchRound)"]
                }
                return ["ok": true]
            }
            var firstResultId = ""
            var secondResultId = ""
            assistant.fetchAccountList(notifyPage: false) { res in
                if case .success(let val) = res { firstResultId = val["activeId"] as? String ?? "" }
            }
            assistant.fetchAccountList(notifyPage: false) { res in
                if case .success(let val) = res { secondResultId = val["activeId"] as? String ?? "" }
            }
            pump(0.1)
            check(firstResultId == "acc-1" && secondResultId == "acc-2", "VC-P1-08: second waiter queued during in-flight fetch must receive second round snapshot (got \\(firstResultId), \\(secondResultId))")

            // VC-P2-02: custom usage cache pruning keeps 4 core keys + 16 newest extra keys
            let baseDate = Date()
            for core in ["today", "7d", "30d", "all"] {
                assistant.cachedUsageReportsByPeriod[core] = ["period": core]
                assistant.usageLastFetchTimeByPeriod[core] = baseDate.addingTimeInterval(-9999)
            }
            for i in 1...25 {
                let k = "custom:2026-01-\\(String(format: "%02d", i))..2026-01-\\(String(format: "%02d", i))"
                assistant.cachedUsageReportsByPeriod[k] = ["period": "custom"]
                assistant.usageLastFetchTimeByPeriod[k] = baseDate.addingTimeInterval(Double(i))
            }
            assistant.pruneNonDefaultUsageCacheIfNeeded(keeping: 16)
            check(assistant.cachedUsageReportsByPeriod.count == 20, "VC-P2-02: cache must prune to 4 core + 16 extra = 20 (got \\(assistant.cachedUsageReportsByPeriod.count))")
            for core in ["today", "7d", "30d", "all"] {
                check(assistant.cachedUsageReportsByPeriod[core] != nil, "VC-P2-02: core key \\(core) must never be evicted")
            }
            check(assistant.cachedUsageReportsByPeriod["custom:2026-01-01..2026-01-01"] == nil && assistant.cachedUsageReportsByPeriod["custom:2026-01-25..2026-01-25"] != nil, "VC-P2-02: oldest extra keys must be evicted first")

            // VC-P2-07: cleanupObsoleteUpdateArtifacts cleans i18n and keeps only latest 1 confirmed backup
            let txRoot = assistantState.appendingPathComponent("updates/transactions", isDirectory: true)
            let fakeApps = workRoot.appendingPathComponent("FakeApps", isDirectory: true)
            try fm.createDirectory(at: txRoot, withIntermediateDirectories: true)
            try fm.createDirectory(at: fakeApps, withIntermediateDirectories: true)
            let fakeTarget = fakeApps.appendingPathComponent("GravityBox.app")
            try fm.createDirectory(at: fakeTarget, withIntermediateDirectories: true)
            let oldBackup = fakeApps.appendingPathComponent(".GravityBox-backup-old.app")
            let newBackup = fakeApps.appendingPathComponent(".GravityBox-backup-new.app")
            try fm.createDirectory(at: oldBackup, withIntermediateDirectories: true)
            try fm.createDirectory(at: newBackup, withIntermediateDirectories: true)
            let oldTx = txRoot.appendingPathComponent("install-1", isDirectory: true)
            let newTx = txRoot.appendingPathComponent("install-2", isDirectory: true)
            try fm.createDirectory(at: oldTx.appendingPathComponent("i18n"), withIntermediateDirectories: true)
            try fm.createDirectory(at: newTx.appendingPathComponent("i18n"), withIntermediateDirectories: true)
            let rOld = UpdateInstallReceipt(phase: "confirmed", token: "t1", targetPath: fakeTarget.path, backupPath: oldBackup.path, expectedVersion: "1.2.0", newAppHash: "h1", oldAppHash: "h0", dmgPath: "/tmp/a.dmg")
            let rNew = UpdateInstallReceipt(phase: "confirmed", token: "t2", targetPath: fakeTarget.path, backupPath: newBackup.path, expectedVersion: "1.3.0", newAppHash: "h2", oldAppHash: "h1", dmgPath: "/tmp/b.dmg")
            let oldReceiptURL = oldTx.appendingPathComponent(UpdateInstaller.receiptName)
            let newReceiptURL = newTx.appendingPathComponent(UpdateInstaller.receiptName)
            try rOld.save(to: oldReceiptURL)
            try rNew.save(to: newReceiptURL)
            try fm.setAttributes([.modificationDate: Date(timeIntervalSince1970: 1000)], ofItemAtPath: oldReceiptURL.path)
            try fm.setAttributes([.modificationDate: Date(timeIntervalSince1970: 2000)], ofItemAtPath: newReceiptURL.path)
            _ = assistant.updateManager.cleanupObsoleteUpdateArtifacts(successfulLaunchConfirmed: true, currentVersionOverride: "1.3.0")
            check(!fm.fileExists(atPath: newTx.appendingPathComponent("i18n").path), "VC-P1-05/P2-07: confirmed transaction i18n dir must be cleaned")
            check(!fm.fileExists(atPath: oldBackup.path) && !fm.fileExists(atPath: oldTx.path), "VC-P2-07: older confirmed backup must be evicted")
            check(fm.fileExists(atPath: newBackup.path), "VC-P2-07: latest confirmed backup must be retained")

            // 9. UI Controls & MenuPanel checks
            // VC-P1-09: scrollPage recursive page-title detection
            let headerStack = pageStack(title: "Accounts", titleAccessory: NSView(), actions: NSView())
            let scrolled = scrollPage(headerStack)
            check(scrolled is StickyHeaderScrollView, "VC-P1-09: scrollPage with titleAccessory + actions must wrap in StickyHeaderScrollView")

            // VC-P2-05 & VC-P1-06: QuotaRefreshButton .small height 24 & privacy masking accessibilityHelp
            let smallRefresh = QuotaRefreshButton(target: nil, action: #selector(NSApplication.terminate(_:)))
            smallRefresh.controlSize = .small
            check(smallRefresh.intrinsicContentSize.height == 24, "VC-P2-05: small QuotaRefreshButton height must be 24")
            let regRefresh = QuotaRefreshButton(target: nil, action: #selector(NSApplication.terminate(_:)))
            check(regRefresh.intrinsicContentSize.height == 28, "VC-P2-05: regular QuotaRefreshButton height must be 28")
            AccountIdentity.isPrivacyMaskEnabled = true
            smallRefresh.setRefreshState(busy: false, available: true, error: "OAuth expired for secret@example.invalid")
            check(!(smallRefresh.accessibilityHelp() ?? "").contains("secret@example.invalid"), "VC-P1-06: QuotaRefreshButton accessibilityHelp must mask email")
            let inlineBtn = InlineRefreshButton("Refresh", iconOnly: false, target: nil, action: #selector(NSApplication.terminate(_:)))
            inlineBtn.setBusy(false, available: true, error: "Token failed for inline@example.invalid")
            check(!(inlineBtn.accessibilityHelp() ?? "").contains("inline@example.invalid"), "VC-P1-06: InlineRefreshButton accessibilityHelp must mask email")
            AccountIdentity.isPrivacyMaskEnabled = false

            // VC-P2-06: DesignSegmentedControl VoiceOver children exposure
            let seg = DesignSegmentedControl(labels: ["A", "B", "C"])
            check(seg.isAccessibilityElement() == false && (seg.accessibilityChildren()?.count == 3), "VC-P2-06: DesignSegmentedControl must expose segment buttons to VoiceOver")

            // VC-P3-01 (1): DesignMotion single terminal apply & reentrant animate safety
            var nowVal: CFTimeInterval = 0
            let motion = DesignMotion(shouldAnimate: { _ in true }, makeDisplayLink: { _, _, _ in nil }, timeSource: { nowVal })
            var applyCount = 0
            var compCount = 0
            var reentrantFired = false
            motion.animate(in: nil, from: 0, to: 1, curve: .hover, threshold: 0.01, apply: { val in
                applyCount += 1
                if val == 1.0 {
                    // Reentrant start must not be cancelled by outer stepAnimation
                    nowVal = 10.0
                    motion.animate(in: nil, from: 0, to: 2, curve: .hover, threshold: 0.01, apply: { v in
                        if v == 2.0 { reentrantFired = true }
                    })
                }
            }, completion: {
                compCount += 1
            })
            nowVal = 5.0
            pump(0.03)
            check(applyCount == 1 && compCount == 1, "VC-P3-01: terminal frame must invoke apply and completion once (apply=\\(applyCount), comp=\\(compCount))")
            nowVal = 20.0
            pump(0.03)
            check(reentrantFired, "VC-P3-01: reentrant animate inside terminal apply must survive and complete")

            // VC-P1-06 & VC-P2-08: MenuExpandableAccountCardView unnamed fallback & singleNotice mask & truncated timestamp toolTip
            let longSshHost = CanonicalHostEnvironment(
                environmentId: "ssh:prod-gpu-cluster-east-01",
                hostLabel: "prod-gpu-cluster-east-01.internal.invalid",
                primaryRemoteKey: "rk1",
                windowCount: 1,
                state: .online,
                email: "sshuser@example.invalid",
                name: "",
                tier: "",
                matchedLocalAccountId: nil,
                lastError: "",
                quotaLastUpdated: 0,
                observedAt: 0,
                lastFocusedAt: 0,
                rawSession: [:]
            )
            let card = MenuExpandableAccountCardView(accountId: "u1")
            card.apply(
                account: ["id": "u1", "email": "", "quotaSourceEnvironmentId": "ssh:prod-gpu-cluster-east-01", "quota": ["last_updated": Date().timeIntervalSince1970]],
                isCurrent: false, isLiveVerified: false, isRecommended: false, isExpanded: true,
                reachable: true, switchInFlight: false, globalBusy: false, singleBusy: false,
                singleError: nil, singleNotice: "Deferred for notice@example.invalid",
                matchingSshHosts: [longSshHost],
                masked: true
            )
            check(card.emailLabel.stringValue == L10n.t("menu_panel.account_card.unnamed", fallback: "未命名账号"), "VC-P1-06: empty email must not be masked into placeholder dots (got \\(card.emailLabel.stringValue))")
            check(!card.warningLabel.stringValue.contains("notice@example.invalid"), "VC-P1-06: singleNotice must mask email")
            check(!card.timestampLabel.stringValue.contains("prod-gpu-cluster-east-01.internal.invalid"), "U7: masked timestampLabel must not leak raw SSH host")
            check(!(card.timestampLabel.toolTip ?? "").contains("prod-gpu-cluster-east-01.internal.invalid"), "U7: masked timestampLabel toolTip must not leak raw SSH host")

            card.apply(
                account: ["id": "u1", "email": "", "quotaSourceEnvironmentId": "ssh:prod-gpu-cluster-east-01", "quota": ["last_updated": Date().timeIntervalSince1970]],
                isCurrent: false, isLiveVerified: false, isRecommended: false, isExpanded: true,
                reachable: true, switchInFlight: false, globalBusy: false, singleBusy: false,
                singleError: nil, singleNotice: nil,
                matchingSshHosts: [longSshHost],
                masked: false
            )
            check((card.timestampLabel.toolTip ?? "").contains("prod-gpu-cluster-east-01.internal.invalid"), "VC-P2-08: truncated timestampLabel must expose safe toolTip (got \\(card.timestampLabel.toolTip ?? "nil"))")

            // VC-P2-08 & U7: MenuRemoteHostJumpRow safe toolTip (masked hides host & email; unmasked exposes full host)
            let jumpRow = MenuRemoteHostJumpRow()
            let longHost = longSshHost
            func firstButton(in view: NSView) -> NSButton? {
                if let btn = view as? NSButton { return btn }
                for sub in view.subviews {
                    if let found = firstButton(in: sub) { return found }
                }
                return nil
            }
            jumpRow.apply(host: longHost, masked: true)
            let maskedTip = firstButton(in: jumpRow)?.toolTip ?? ""
            check(!jumpRow.summaryLabel.stringValue.contains("prod-gpu-cluster-east-01.internal.invalid") && !jumpRow.summaryLabel.stringValue.contains("sshuser@example.invalid"), "U7: masked remote host row must hide raw host and email")
            check(!maskedTip.contains("prod-gpu-cluster-east-01.internal.invalid") && !maskedTip.contains("sshuser@example.invalid"), "U7: masked remote host row toolTip must not leak raw host or email (got \\(maskedTip))")

            jumpRow.apply(host: longHost, masked: false)
            let unmaskedTip = firstButton(in: jumpRow)?.toolTip ?? ""
            check(unmaskedTip.contains("prod-gpu-cluster-east-01.internal.invalid"), "VC-P2-08: unmasked remote host row toolTip must contain full host (got \\(unmaskedTip))")

            // VC-P2-04: DesignButton .imageTrailing renders cleanly
            let trailingBtn = MenuRemoteMoreHostsButton()
            trailingBtn.frame = NSRect(x: 0, y: 0, width: 90, height: 24)
            trailingBtn.update(extraHosts: [longHost])
            check(trailingBtn.imagePosition == .imageTrailing && !trailingBtn.isHidden, "VC-P2-04: MenuRemoteMoreHostsButton keeps .imageTrailing")
            trailingBtn.displayIfNeeded()

            // VC-P2-02: setAccountSwitchInFlight toggles state cleanly
            assistant.setAccountSwitchInFlight(true)
            check(assistant.accountSwitchInFlight == true, "VC-P2-02: setAccountSwitchInFlight(true) updates flag")
            assistant.setAccountSwitchInFlight(false)
            check(assistant.accountSwitchInFlight == false, "VC-P2-02: setAccountSwitchInFlight(false) resets flag")

            // VC-P2-03 & VC-P3-02: MenuPanelController debugPortBodyLabel 3 lines & offline reconnect enabled
            let mpc = MenuPanelController(app: assistant)
            _ = mpc.view
            check(mpc.debugPortBodyLabel.maximumNumberOfLines == 3, "VC-P2-03: debugPortBodyLabel must allow 3 lines")
            assistant.reachable = false
            mpc.syncHeaderRefreshState()
            check(mpc.headerRefreshButton.isEnabled, "VC-P3-02: offline headerRefreshButton must remain enabled for manual reconnect")
        }

        // 10. M-01: cleanupObsoleteUpdateArtifacts evicts rolled-back backup & txDir while keeping latest confirmed backup
        do {
            let m1State = workRoot.appendingPathComponent("m1-rollback-cleanup", isDirectory: true)
            let m1TxRoot = m1State.appendingPathComponent("updates/transactions", isDirectory: true)
            let m1Apps = workRoot.appendingPathComponent("M1Apps", isDirectory: true)
            try fm.createDirectory(at: m1TxRoot, withIntermediateDirectories: true)
            try fm.createDirectory(at: m1Apps, withIntermediateDirectories: true)
            let m1Target = m1Apps.appendingPathComponent("GravityBox.app")
            try fm.createDirectory(at: m1Target, withIntermediateDirectories: true)
            let confirmedBackup = m1Apps.appendingPathComponent(".GravityBox-backup-confirmed.app")
            let rolledBackBackup = m1Apps.appendingPathComponent(".GravityBox-backup-rolledback.app")
            try fm.createDirectory(at: confirmedBackup, withIntermediateDirectories: true)
            try fm.createDirectory(at: rolledBackBackup, withIntermediateDirectories: true)
            let confirmedTx = m1TxRoot.appendingPathComponent("install-confirmed", isDirectory: true)
            let rolledBackTx = m1TxRoot.appendingPathComponent("install-rolledback", isDirectory: true)
            try fm.createDirectory(at: confirmedTx, withIntermediateDirectories: true)
            try fm.createDirectory(at: rolledBackTx, withIntermediateDirectories: true)
            try UpdateInstallReceipt(
                schema: 1,
                phase: "confirmed",
                token: "tok-conf",
                targetPath: m1Target.path,
                backupPath: confirmedBackup.path,
                expectedVersion: "1.3.0",
                newAppHash: "hash-conf",
                oldAppHash: nil,
                dmgPath: "/tmp/conf.dmg"
            ).save(to: confirmedTx.appendingPathComponent(UpdateInstaller.receiptName))
            try UpdateInstallReceipt(
                schema: 1,
                phase: "rolled-back",
                token: "tok-rb",
                targetPath: m1Target.path,
                backupPath: rolledBackBackup.path,
                expectedVersion: "1.3.1",
                newAppHash: "hash-rb",
                oldAppHash: nil,
                dmgPath: "/tmp/rb.dmg"
            ).save(to: rolledBackTx.appendingPathComponent(UpdateInstaller.receiptName))
            let m1Assistant = Assistant(state: m1State)
            m1Assistant.configuration = try ConfigurationStore(state: m1State)
            m1Assistant.bridge = BackendBridge(resources: workRoot, state: m1State)
            _ = m1Assistant.updateManager.cleanupObsoleteUpdateArtifacts(successfulLaunchConfirmed: true, currentVersionOverride: "1.3.0")
            check(!fm.fileExists(atPath: rolledBackBackup.path), "M-01: rolled-back backup bundle must be cleaned")
            check(!fm.fileExists(atPath: rolledBackTx.path), "M-01: rolled-back transaction directory must be cleaned")
            check(fm.fileExists(atPath: confirmedBackup.path), "M-01: latest confirmed backup must remain protected")
        }

        // 11. M-02: applyLocalizedChrome defers page teardown during active modal sheet and flushes on close
        do {
            final class M2DummyController: NSObject {}
            let m2State = workRoot.appendingPathComponent("m2-sheet-defer", isDirectory: true)
            try fm.createDirectory(at: m2State, withIntermediateDirectories: true)
            let prevLang = L10n.shared.configuredLanguage
            _ = L10n.shared.setLanguage("zh-Hans", notify: false)
            let m2Assistant = Assistant(state: m2State)
            m2Assistant.configuration = try ConfigurationStore(state: m2State)
            m2Assistant.configuration.value.appLanguage = "zh-Hans"
            m2Assistant.bridge = BackendBridge(resources: workRoot, state: m2State)
            m2Assistant.reachable = true
            m2Assistant.statusValue = LiveStatus(["mode": "adaptive", "windows": 0, "entries": 0, "appVersion": "2.35.0", "pid": -1, "configuredLanguage": "zh-Hans", "locale": "zh-Hans", "translationEnabled": true])
            m2Assistant.showPanel(); pump()
            defer {
                m2Assistant.window?.orderOut(nil)
                m2Assistant.window?.close()
                _ = L10n.shared.setLanguage(prevLang, notify: false)
            }
            guard let m2Window = m2Assistant.window else {
                check(false, "M-02: missing Assistant window")
                return
            }
            m2Assistant.selectPage(1); pump()
            let origAccountsPage = m2Assistant.accountsPage
            check(origAccountsPage != nil, "M-02: AccountsPage must be instantiated")
            let modalCtrl = M2DummyController()
            let modalSheet = NSWindow(
                contentRect: NSRect(x: -24000, y: -24000, width: 320, height: 180),
                styleMask: [.titled],
                backing: .buffered,
                defer: false
            )
            m2Assistant.presentRetainedSheet(controller: modalCtrl, sheet: modalSheet, in: m2Window)
            pump()
            check(m2Window.activeSheetWindow === modalSheet, "M-02: modal sheet must be attached")
            _ = L10n.shared.setLanguage("en", notify: false)
            m2Assistant.applyLocalizedChrome(); pump()
            check(m2Assistant.accountsPage === origAccountsPage, "M-02: applyLocalizedChrome must keep AccountsPage alive while sheet is open")
            check(m2Assistant.pendingLocalizedRebuildAfterMaintenance, "M-02: pendingLocalizedRebuildAfterMaintenance must be true during active modal sheet")
            check(m2Window.activeSheetWindow === modalSheet, "M-02: modal sheet must remain open across applyLocalizedChrome")
            m2Window.endSheet(modalSheet, returnCode: .cancel)
            pump(0.12)
            check(m2Window.activeSheetWindow == nil, "M-02: modal sheet must detach cleanly")
            check(!m2Assistant.pendingLocalizedRebuildAfterMaintenance, "M-02: pendingLocalizedRebuildAfterMaintenance must flush after sheet closes")
            check(m2Assistant.accountsPage !== origAccountsPage, "M-02: deferred applyLocalizedChrome must rebuild AccountsPage once sheet closes")
        }

        // 12. M-03: noProxy exceptions list & proxy-only percent-decoded challenge handling
        do {
            final class DummyAuthSender: NSObject, URLAuthenticationChallengeSender {
                func use(_ credential: URLCredential, for challenge: URLAuthenticationChallenge) {}
                func continueWithoutCredential(for challenge: URLAuthenticationChallenge) {}
                func cancel(_ challenge: URLAuthenticationChallenge) {}
            }
            let m3Cfg = URLSessionConfiguration.ephemeral
            AppUpdateManager.applyProxy(
                .active(httpUrl: "http://127.0.0.1:7890", httpsUrl: "http://127.0.0.1:7891", noProxy: "127.0.0.1, .corp.local", displayUrl: "http://127.0.0.1:7890"),
                to: m3Cfg
            )
            let exc = m3Cfg.connectionProxyDictionary?[kCFNetworkProxiesExceptionsList as String] as? [String]
            check(exc == ["127.0.0.1", ".corp.local"], "M-03: applyProxy must write kCFNetworkProxiesExceptionsList")

            let authDelegate = AppUpdateManager.HttpsOnlyRedirectDelegate(
                proxyResolution: .active(
                    httpUrl: "http://alice%40corp:p%40ss%231@example.invalid:7890",
                    httpsUrl: "",
                    noProxy: "",
                    displayUrl: ""
                )
            )
            let dummyTask = URLSession.shared.dataTask(with: URL(string: "https://example.invalid")!)
            let sender = DummyAuthSender()
            let proxySpace = URLProtectionSpace(
                proxyHost: "example.invalid",
                port: 7890,
                type: NSURLProtectionSpaceHTTPProxy,
                realm: nil,
                authenticationMethod: NSURLAuthenticationMethodHTTPBasic
            )
            let proxyChallenge = URLAuthenticationChallenge(
                protectionSpace: proxySpace,
                proposedCredential: nil,
                previousFailureCount: 0,
                failureResponse: nil,
                error: nil,
                sender: sender
            )
            check(
                authDelegate.responds(to: #selector(URLSessionTaskDelegate.urlSession(_:task:didReceive:completionHandler:))),
                "M-03: delegate must bridge async didReceive challenge to Obj-C URLSession selector"
            )
            _ = dummyTask
            let (gotProxyDisp, gotProxyCred) = authDelegate.resolveAuthChallenge(proxyChallenge)
            check(gotProxyDisp == .useCredential && gotProxyCred?.user == "alice@corp" && gotProxyCred?.password == "p@ss#1", "M-03: must provide percent-decoded proxy credentials for matching isProxy challenge")

            let retryChallenge = URLAuthenticationChallenge(
                protectionSpace: proxySpace,
                proposedCredential: nil,
                previousFailureCount: 1,
                failureResponse: nil,
                error: nil,
                sender: sender
            )
            let (gotRetryDisp, gotRetryCred) = authDelegate.resolveAuthChallenge(retryChallenge)
            check(gotRetryDisp == .performDefaultHandling && gotRetryCred == nil, "M-03: must not retry proxy credentials when previousFailureCount > 0")

            let originSpace = URLProtectionSpace(
                host: "example.invalid",
                port: 7890,
                protocol: "https",
                realm: nil,
                authenticationMethod: NSURLAuthenticationMethodHTTPBasic
            )
            let originChallenge = URLAuthenticationChallenge(
                protectionSpace: originSpace,
                proposedCredential: nil,
                previousFailureCount: 0,
                failureResponse: nil,
                error: nil,
                sender: sender
            )
            let (gotOriginDisp, gotOriginCred) = authDelegate.resolveAuthChallenge(originChallenge)
            check(gotOriginDisp == .performDefaultHandling && gotOriginCred == nil, "M-03: must never send proxy credentials to origin server challenges")
        }

        // 13. M-04: DashboardPage error banners & AccountsPage singleNotice mask emails under privacy mode
        do {
            func collectStrings(_ v: NSView) -> [String] {
                var out: [String] = []
                if let tf = v as? NSTextField { out.append(tf.stringValue) }
                for sub in v.subviews { out.append(contentsOf: collectStrings(sub)) }
                return out
            }
            let m4State = workRoot.appendingPathComponent("m4-privacy-mask", isDirectory: true)
            try fm.createDirectory(at: m4State, withIntermediateDirectories: true)
            let m4Assistant = Assistant(state: m4State)
            m4Assistant.configuration = try ConfigurationStore(state: m4State)
            m4Assistant.bridge = BackendBridge(resources: workRoot, state: m4State)
            let prevMask = m4Assistant.privacyMaskAccounts
            m4Assistant.setPrivacyMaskAccounts(true)
            defer { m4Assistant.setPrivacyMaskAccounts(prevMask) }

            let m4Dash = DashboardPage(app: m4Assistant)
            m4Dash.view.frame = NSRect(x: 0, y: 0, width: 920, height: 760)
            m4Dash.renderSummary(
                [
                    "accountsError": "auth failed for leakdash@example.invalid",
                    "usageError": "db error for leakusage@example.invalid"
                ],
                isStaleFallback: false
            )
            m4Dash.view.layoutSubtreeIfNeeded(); pump()
            let dashJoined = collectStrings(m4Dash.view).joined(separator: "\\n")
            check(!dashJoined.contains("leakdash@example.invalid") && !dashJoined.contains("leakusage@example.invalid"), "M-04: DashboardPage error banners must not leak raw emails")
            check(
                dashJoined.contains(m4Assistant.maskSensitiveText("leakdash@example.invalid")) &&
                dashJoined.contains(m4Assistant.maskSensitiveText("leakusage@example.invalid")),
                "M-04: DashboardPage error banners must display masked emails"
            )

            let prevNotices = m4Assistant.singleAccountRefreshNotices
            m4Assistant.singleAccountRefreshNotices["a1"] = "retry queued for alice@example.invalid"
            defer { m4Assistant.singleAccountRefreshNotices = prevNotices }
            let m4Acc = AccountsPage(app: m4Assistant)
            m4Acc.view.frame = NSRect(x: 0, y: 0, width: 920, height: 760)
            m4Acc.fetch([
                "accounts": [["id": "a1", "email": "alice@example.invalid", "name": "Alice", "subscription_tier": "PRO", "revision": "r1"]],
                "activeId": "a1"
            ])
            m4Acc.view.layoutSubtreeIfNeeded(); pump()
            let accJoined = collectStrings(m4Acc.view).joined(separator: "\\n")
            check(!accJoined.contains("alice@example.invalid"), "M-04: AccountsPage singleNotice must mask sensitive emails")
            check(accJoined.contains(m4Assistant.maskSensitiveText("retry queued for alice@example.invalid")), "M-04: AccountsPage singleNotice must display masked text")
        }

        // 14. R2-Regression: PosterExportRenderer.canonicalPath symlink cycle + dangling parent into stateDir, UsageLog Esc binding, and insights clear latch
        do {
            let r2Root = workRoot.appendingPathComponent("r2-regressions", isDirectory: true)
            let r2State = r2Root.appendingPathComponent("state", isDirectory: true)
            try fm.createDirectory(at: r2State, withIntermediateDirectories: true)

            // 14a. 2-hop symlink cycle must terminate safely without stack overflow
            let linkA = r2Root.appendingPathComponent("cycle-a")
            let linkB = r2Root.appendingPathComponent("cycle-b")
            try? fm.removeItem(at: linkA)
            try? fm.removeItem(at: linkB)
            try fm.createSymbolicLink(at: linkA, withDestinationURL: linkB)
            try fm.createSymbolicLink(at: linkB, withDestinationURL: linkA)
            let resolvedCycle = PosterExportRenderer.canonicalPath(linkA)
            check(!resolvedCycle.isEmpty, "R2: 2-hop symlink cycle must resolve without crashing")

            // 14b. Dangling parent symlink pointing into stateDir must be detected as forbidden destination
            let danglingParent = r2Root.appendingPathComponent("dangling-into-state")
            try? fm.removeItem(at: danglingParent)
            try fm.createSymbolicLink(at: danglingParent, withDestinationURL: r2State.appendingPathComponent("nonexistent-sub"))
            let escapedTarget = danglingParent.appendingPathComponent("poster.png")
            check(
                PosterExportRenderer.isForbiddenDestination(escapedTarget, stateDir: r2State),
                "R2: dangling parent symlink pointing into stateDir must be blocked by isForbiddenDestination"
            )

            // 14c. UsageLogController must bind sheet.onCancelOperation for Esc key dismissal
            let r2Assistant = Assistant(state: r2State)
            r2Assistant.configuration = try ConfigurationStore(state: r2State)
            r2Assistant.bridge = BackendBridge(resources: workRoot, state: r2State)
            let r2Log = UsageLogController(app: r2Assistant, period: "today")
            check(r2Log.sheet.onCancelOperation != nil, "R2: UsageLogController must bind sheet.onCancelOperation for Esc")

            // 14d. pendingClearInsightsOnDisk latch must survive subsequent scheduleUIBootstrapSave(clearInsightsOnDisk: false)
            r2Assistant.scheduleUIBootstrapSave(clearInsightsOnDisk: true)
            check(r2Assistant.pendingClearInsightsOnDisk, "R2: clearInsightsOnDisk=true must latch pendingClearInsightsOnDisk")
            r2Assistant.scheduleUIBootstrapSave(clearInsightsOnDisk: false)
            check(r2Assistant.pendingClearInsightsOnDisk, "R2: follow-up save must not clear pendingClearInsightsOnDisk before disk write completes")

            // 14e. mergeInsightsBootstrapEntriesForSave must preserve disk default/other keys when memory only holds active 30d,
            // let memory win on overlap, respect limit priority (active > default > all/all), and drop disk when clearDisk=true.
            let loc = "zh-Hans"
            let k90 = "90d|acc=all|env=all|loc=\\(loc)"
            let k30 = "30d|acc=all|env=all|loc=\\(loc)"
            let k365 = "365d|acc=all|env=all|loc=\\(loc)"
            let kAll = "all|acc=all|env=all|loc=\\(loc)"
            let kCustom = "30d|acc=u1|env=all|loc=\\(loc)"
            let kOtherLoc = "90d|acc=all|env=all|loc=en"
            let diskMap: [String: [String: Any]] = [
                k90: ["cards": ["dev_profile": ["src": "disk-old"]], "ver": "disk"],
                k365: ["cards": ["dev_profile": ["src": "disk"]], "ver": "disk"],
                kAll: ["cards": ["dev_profile": ["src": "disk"]], "ver": "disk"],
                kOtherLoc: ["cards": ["dev_profile": ["src": "disk"]], "ver": "disk"]
            ]
            let mem30Only: [String: [String: Any]] = [
                k30: ["cards": ["dev_profile": ["src": "mem"]], "ver": "mem"],
                kCustom: ["cards": ["dev_profile": ["src": "mem"]], "ver": "mem"]
            ]
            let mergedKeepDefault = Assistant.mergeInsightsBootstrapEntriesForSave(
                memory: mem30Only,
                disk: diskMap,
                activeKey: kCustom,
                defaultKey: k90,
                locale: loc,
                clearDisk: false,
                limit: 4
            )
            check(mergedKeepDefault.count == 4, "R2: merged insights save must cap at limit=4 (actual=\\(mergedKeepDefault.count))")
            check(mergedKeepDefault[kCustom] != nil, "R2: activeKey must survive merge cap")
            check(mergedKeepDefault[k90] != nil, "R2: default 90d disk entry must survive when memory only holds non-default keys")
            check(mergedKeepDefault[k30] != nil, "R2: all/all 30d memory entry must survive merge cap")
            check(mergedKeepDefault[kOtherLoc] == nil, "R2: other-locale disk entries must be filtered out")

            let memOverlap: [String: [String: Any]] = [
                k90: ["cards": ["dev_profile": ["src": "mem-new"]], "ver": "mem"]
            ]
            let mergedOverlap = Assistant.mergeInsightsBootstrapEntriesForSave(
                memory: memOverlap,
                disk: diskMap,
                activeKey: k30,
                defaultKey: k90,
                locale: loc,
                clearDisk: false,
                limit: 4
            )
            check(((mergedOverlap[k90] as? [String: Any])?["ver"] as? String) == "mem", "R2: memory entry must overwrite stale disk entry for the same key")

            let mergedCleared = Assistant.mergeInsightsBootstrapEntriesForSave(
                memory: mem30Only,
                disk: diskMap,
                activeKey: k30,
                defaultKey: k90,
                locale: loc,
                clearDisk: true,
                limit: 4
            )
            check(mergedCleared[k90] == nil && mergedCleared[k365] == nil && mergedCleared[kAll] == nil, "R2: clearDisk=true must drop all disk entries even when memory is non-empty")
            check(mergedCleared[k30] != nil && mergedCleared[kCustom] != nil, "R2: clearDisk=true must still keep fresh memory entries")
        }

        print("NATIVE_CORE_FIXES_ALL_PASSED")
    }
}
`;

  await writeFile(driverPath, swiftDriver, 'utf8');

  await compileAgainstSwiftCore(root, {
    sources: [driverPath],
    output: binaryPath,
    uiTest: true,
    optimize: false,
    timeout: NATIVE_TEST_TIMEOUT_MS,
  });

  const { stdout } = await run(binaryPath, [join(temp, 'work'), join(root, 'assets/i18n')], {
    cwd: root,
    maxBuffer: 4e6,
    env: { ...process.env, GRAVITYBOX_UI_RESOURCES: join(root, 'assets') },
  });
  assert.match(stdout, /NATIVE_CORE_FIXES_ALL_PASSED/);
});

test('F04: scheduleUIBootstrapSave real-disk write failure keeps clear latch, blocks stale merge, and guards generation reset', { timeout: NATIVE_TEST_TIMEOUT_MS }, async (t) => {
  const temp = await mkdtemp(join(tmpdir(), 'gb-f04-disk-clear-'));
  t.after(async () => {
    try {
      await run('chmod', ['-R', 'u+w', temp]);
    } catch {}
    await rm(temp, { recursive: true, force: true });
  });

  const src = await readFile(join(root, 'native/AssistantAccountUsage.swift'), 'utf8');
  const startMarker = '    static let uiBootstrapCacheSchemaVersion = 2';
  const endMarker = '\n    func ingestUsagePeriods(';
  const startIdx = src.indexOf(startMarker);
  const endIdx = src.indexOf(endMarker);
  assert.ok(startIdx >= 0 && endIdx > startIdx, 'must locate bootstrap cache methods in AssistantAccountUsage.swift');
  const extracted = src.slice(startIdx, endIdx);

  const probePath = join(temp, 'InsightsClearProbe.swift');
  const probeBin = join(temp, 'InsightsClearProbe');
  const driver = `
import Foundation

struct L10n { static let shared = L10n(); let currentLocale = "zh-Hans" }
enum InsightsPage { static let ranges = ["30d", "90d"] }
final class Assistant {
    var state = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    var cachedDashboardBootstrapSummary: [String: Any]?
    var cachedAccountsBootstrapPayload: [String: Any]?
    var cachedUsageReportsByPeriod: [String: [String: Any]] = [:]
    var cachedInsightsBootstrapReports: [String: [String: Any]] = [:]
    var bootstrappedUsagePeriods = Set<String>()
    var activeAccountId = ""
    var cachedAccounts: [[String: Any]] = []
    var bootstrappedAccounts = false
    var insightsSelectedRangeIndex = 1
    var insightsSelectedAccount = "all"
    var insightsSelectedEnvironment = "all"
    var pendingClearInsightsOnDisk = false
    var insightsDiskClearGeneration: Int = 0
    var insightsDiskClearRetryCount: Int = 0
    var uiBootstrapSaveWorkItem: DispatchWorkItem?
    let uiBootstrapQueue = DispatchQueue(label: "probe.ui-bootstrap")
}

extension Assistant {
${extracted}
}

func fail(_ msg: String) -> Never {
    fputs("FAIL: \\(msg)\\n", stderr)
    exit(1)
}
func flush(_ a: Assistant, clear: Bool) {
    a.scheduleUIBootstrapSave(clearInsightsOnDisk: clear)
    RunLoop.main.run(until: Date().addingTimeInterval(0.75))
    a.uiBootstrapQueue.sync {}
    RunLoop.main.run(until: Date().addingTimeInterval(0.05))
}

let mode = CommandLine.arguments.count > 2 ? CommandLine.arguments[2] : "inproc"
let a = Assistant()
try FileManager.default.createDirectory(at: a.state, withIntermediateDirectories: true)
let url = a.state.appendingPathComponent("ui-bootstrap-cache-v1.json")
let key = a.defaultInsightsBootstrapCacheKey()

if mode == "store-fail" {
    // Process 1: persist old insights, then fail clear write under 0o500 and exit immediately
    a.activeAccountId = "acc-old"
    a.cachedInsightsBootstrapReports[key] = ["cards": ["old": true]]
    flush(a, clear: false)
    guard FileManager.default.fileExists(atPath: url.path) else { fail("store-fail: initial snapshot missing") }
    a.cachedInsightsBootstrapReports.removeAll()
    chmod(a.state.path, 0o500)
    flush(a, clear: true)
    guard a.pendingClearInsightsOnDisk else { fail("store-fail: pendingClearInsightsOnDisk must remain true") }
    print("F04_PROC1_STORED")
    exit(0)
} else if mode == "read-after-fail" {
    // Process 2: fresh process after chmod 0o700 must NOT load stale old insights from disk
    a.loadUIBootstrapSnapshot()
    guard a.cachedInsightsBootstrapReports[key] == nil else { fail("read-after-fail: stale insights leaked across process restart") }
    guard a.pendingClearInsightsOnDisk else { fail("read-after-fail: pending clear must stay armed until disk scrub succeeds") }
    // Allow deferred scrub to finish, then save fresh account insights and confirm valid reuse
    RunLoop.main.run(until: Date().addingTimeInterval(0.75))
    a.uiBootstrapQueue.sync {}
    RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    guard !a.pendingClearInsightsOnDisk else { fail("read-after-fail: deferred scrub should clear latch") }
    a.activeAccountId = "acc-new"
    a.cachedInsightsBootstrapReports[key] = ["cards": ["fresh": true]]
    flush(a, clear: false)
    print("F04_PROC2_CLEAN")
    exit(0)
} else if mode == "read-same-account" {
    // Process 3: same account restart must load valid cached insights
    a.loadUIBootstrapSnapshot()
    guard let loaded = a.cachedInsightsBootstrapReports[key],
          let cards = loaded["cards"] as? [String: Any],
          (cards["fresh"] as? Bool) == true else {
        fail("read-same-account: valid same-account insights should reload across restart")
    }
    print("F04_PROC3_RELOADED")
    exit(0)
} else if mode == "read-account-mismatch" {
    // Process 4: accounts.json switched to another account -> must refuse old account's cached insights
    a.loadUIBootstrapSnapshot()
    guard a.cachedInsightsBootstrapReports[key] == nil else {
        fail("read-account-mismatch: insights bound to acc-new must not load when accounts.json active is acc-third")
    }
    print("F04_PROC4_MISMATCH_BLOCKED")
    exit(0)
} else if mode == "context-matrix" {
    // Verify independent accounts.json context matrix (A / B / null / missing / malformed) + anonymous cold start
    for scenario in ["A", "B", "null", "missing", "malformed"] {
        let dir = a.state.appendingPathComponent("ctx-\\(scenario)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let writer = Assistant()
        writer.state = dir
        writer.activeAccountId = "A"
        let sk = writer.defaultInsightsBootstrapCacheKey()
        writer.cachedInsightsBootstrapReports[sk] = ["cards": ["old": true]]
        writer.cachedAccountsBootstrapPayload = ["accounts": [["id": "A"]], "activeId": "A"]
        flush(writer, clear: false)

        let idxURL = dir.appendingPathComponent("accounts.json")
        if scenario != "missing" {
            let body: String
            switch scenario {
            case "malformed": body = "{"
            case "null": body = "{\\"accounts\\":[],\\"current_account_id\\":null}"
            default: body = "{\\"current_account_id\\":\\"\\(scenario)\\"}"
            }
            try Data(body.utf8).write(to: idxURL)
        }

        let reader = Assistant()
        reader.state = dir
        reader.loadUIBootstrapSnapshot()
        let loaded = reader.cachedInsightsBootstrapReports[sk] != nil
        let expectedLoaded = (scenario == "A")
        guard loaded == expectedLoaded else {
            fail("context-matrix[\\(scenario)]: expected loaded=\\(expectedLoaded), got \\(loaded)")
        }
    }
    // Legitimate anonymous cold-start (no account bound, no accounts.json) must still reload
    let anonDir = a.state.appendingPathComponent("ctx-anon", isDirectory: true)
    try FileManager.default.createDirectory(at: anonDir, withIntermediateDirectories: true)
    let anonWriter = Assistant()
    anonWriter.state = anonDir
    let ak = anonWriter.defaultInsightsBootstrapCacheKey()
    anonWriter.cachedInsightsBootstrapReports[ak] = ["cards": ["anon": true]]
    flush(anonWriter, clear: false)
    let anonReader = Assistant()
    anonReader.state = anonDir
    anonReader.loadUIBootstrapSnapshot()
    guard anonReader.cachedInsightsBootstrapReports[ak] != nil else {
        fail("context-matrix[anon]: legitimate anonymous cache must reload")
    }
    print("F04_CONTEXT_MATRIX_OK")
    exit(0)
}

// In-process checks (retry latch, normal save merge blocking, generation guard)
a.cachedInsightsBootstrapReports[key] = ["cards": ["old": true]]
flush(a, clear: false)
guard FileManager.default.fileExists(atPath: url.path) else { fail("initial snapshot missing") }

a.cachedInsightsBootstrapReports.removeAll()
chmod(a.state.path, 0o500)
flush(a, clear: true)
guard a.pendingClearInsightsOnDisk else { fail("pendingClearInsightsOnDisk must remain true after write failure") }
guard a.insightsDiskClearRetryCount >= 1 else { fail("retry counter must advance on write failure") }

chmod(a.state.path, 0o700)
flush(a, clear: false)
guard !a.pendingClearInsightsOnDisk else { fail("pendingClearInsightsOnDisk must reset after clear write succeeds") }
guard a.insightsDiskClearRetryCount == 0 else { fail("retry counter must reset after successful clear") }
a.loadUIBootstrapSnapshot()
guard a.cachedInsightsBootstrapReports[key] == nil else { fail("stale insights were resurrected after failed clear") }

a.cachedInsightsBootstrapReports[key] = ["cards": ["v2": true]]
flush(a, clear: false)
a.cachedInsightsBootstrapReports.removeAll()
a.scheduleUIBootstrapSave(clearInsightsOnDisk: true)
let firstGen = a.insightsDiskClearGeneration
a.scheduleUIBootstrapSave(clearInsightsOnDisk: true)
guard a.insightsDiskClearGeneration == firstGen + 1 else { fail("generation must increment on each clear") }
RunLoop.main.run(until: Date().addingTimeInterval(0.75))
a.uiBootstrapQueue.sync {}
RunLoop.main.run(until: Date().addingTimeInterval(0.05))
guard !a.pendingClearInsightsOnDisk else { fail("latest clear write should release latch") }
a.loadUIBootstrapSnapshot()
guard a.cachedInsightsBootstrapReports[key] == nil else { fail("control clear failed") }

print("F04_REAL_DISK_OK")
`;
  await writeFile(probePath, driver, 'utf8');
  await run('/usr/bin/swiftc', ['-warnings-as-errors', probePath, '-o', probeBin], { timeout: NATIVE_TEST_TIMEOUT_MS });

  // Isolated HOME so UserDefaults plist stays inside temp sandbox
  const isolatedHome = join(temp, 'home');
  await mkdir(isolatedHome, { recursive: true });
  const env = { ...process.env, HOME: isolatedHome, CFFIXED_USER_HOME: isolatedHome };

  // 1) In-process verification
  const stateDir = join(temp, 'state');
  const { stdout } = await run(probeBin, [stateDir, 'inproc'], { timeout: NATIVE_TEST_TIMEOUT_MS, env });
  assert.match(stdout, /F04_REAL_DISK_OK/);

  // 2) Cross-process verification (Process 1 fails clear under 0o500 -> Process 2 restarts -> Process 3 reloads valid -> Process 4 blocks account switch)
  const crossState = join(temp, 'cross-state');
  const proc1 = await run(probeBin, [crossState, 'store-fail'], { timeout: NATIVE_TEST_TIMEOUT_MS, env });
  assert.match(proc1.stdout, /F04_PROC1_STORED/);
  await run('chmod', ['0700', crossState]);
  const proc2 = await run(probeBin, [crossState, 'read-after-fail'], { timeout: NATIVE_TEST_TIMEOUT_MS, env });
  assert.match(proc2.stdout, /F04_PROC2_CLEAN/);
  await writeFile(join(crossState, 'accounts.json'), JSON.stringify({ current_account_id: 'acc-new', accounts: [{ id: 'acc-new' }] }), 'utf8');
  const proc3 = await run(probeBin, [crossState, 'read-same-account'], { timeout: NATIVE_TEST_TIMEOUT_MS, env });
  assert.match(proc3.stdout, /F04_PROC3_RELOADED/);
  await writeFile(join(crossState, 'accounts.json'), JSON.stringify({ current_account_id: 'acc-third', accounts: [] }), 'utf8');
  const proc4 = await run(probeBin, [crossState, 'read-account-mismatch'], { timeout: NATIVE_TEST_TIMEOUT_MS, env });
  assert.match(proc4.stdout, /F04_PROC4_MISMATCH_BLOCKED/);

  // 3) Independent account context matrix (A / B / null / missing / malformed + anonymous)
  const matrixState = join(temp, 'context-matrix');
  const proc5 = await run(probeBin, [matrixState, 'context-matrix'], { timeout: NATIVE_TEST_TIMEOUT_MS, env });
  assert.match(proc5.stdout, /F04_CONTEXT_MATRIX_OK/);
});
