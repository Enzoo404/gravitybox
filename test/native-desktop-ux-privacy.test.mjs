import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { NATIVE_TEST_TIMEOUT_MS } from '../tools/native-target.mjs';
import { compileAgainstSwiftCore } from '../tools/swift-incremental.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));

test('U5 & U7: macOS 定价弹窗竞态防覆盖/fail-closed 与 SSH 隐私显式 masked/稳定排序回归', {
  timeout: NATIVE_TEST_TIMEOUT_MS,
}, async (t) => {
  if (process.platform !== 'darwin') {
    t.skip('仅在 macOS 平台执行 Swift 原生回归测试');
    return;
  }

  const temp = await mkdtemp(join(tmpdir(), 'gb-native-ux-privacy-'));
  t.after(() => rm(temp, { recursive: true, force: true }));

  const driverPath = join(temp, 'DesktopUxPrivacyDriver.swift');
  const binaryPath = join(temp, 'DesktopUxPrivacyDriver');

  const swiftDriver = `
import Cocoa
import Darwin
import Foundation
@testable import GravityBoxCore

@main
struct DesktopUxPrivacyDriver {
    static func check(_ condition: @autoclosure () -> Bool, _ message: String) {
        if !condition() {
            fputs("FAIL: \\(message)\\n", stderr)
            exit(1)
        }
    }

    static func pump(_ seconds: TimeInterval = 0.05) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    static func startPricingRaceServer(stateDir: URL, firstDelayMs: useconds_t) -> (Thread, Int32) {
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
        precondition(Darwin.listen(serverFd, 8) == 0, "listen failed")

        let thread = Thread {
            for _ in 0..<2 {
                let clientFd = Darwin.accept(serverFd, nil, nil)
                guard clientFd >= 0 else { break }
                var buf = [UInt8](repeating: 0, count: 4096)
                let readBytes = Darwin.recv(clientFd, &buf, buf.count, 0)
                let req = readBytes > 0 ? String(bytes: buf[0..<readBytes], encoding: .utf8) ?? "" : ""
                let isApiGet = req.contains("api_pricing_get")
                let worker = Thread {
                    if isApiGet {
                        usleep(firstDelayMs * 1000)
                        let stalePayload = #"{"ok":true,"version":"stale-poll","prices":{"gemini-stale":{"input":1,"output":2,"cached":0.1}},"status":{"lastSyncSuccess":false}}"# + "\\n"
                        let data = Data(stalePayload.utf8)
                        data.withUnsafeBytes { raw in
                            _ = Darwin.send(clientFd, raw.baseAddress!, data.count, 0)
                        }
                    } else {
                        let freshPayload = #"{"ok":true,"synced":true,"version":"fresh-recheck","prices":{"gemini-fresh":{"input":1,"output":2,"cached":0.1}},"status":{"lastSyncSuccess":true}}"# + "\\n"
                        let data = Data(freshPayload.utf8)
                        data.withUnsafeBytes { raw in
                            _ = Darwin.send(clientFd, raw.baseAddress!, data.count, 0)
                        }
                    }
                    Darwin.close(clientFd)
                }
                worker.start()
            }
            usleep((firstDelayMs + 250) * 1000)
            Darwin.close(serverFd)
        }
        thread.start()
        return (thread, serverFd)
    }

    static func makeHost(
        envId: String,
        hostLabel: String,
        email: String = "",
        name: String = ""
    ) -> CanonicalHostEnvironment {
        CanonicalHostEnvironment(
            environmentId: envId,
            hostLabel: hostLabel,
            primaryRemoteKey: "remote:\\(envId)",
            windowCount: 1,
            state: .online,
            email: email,
            name: name,
            tier: "PRO",
            matchedLocalAccountId: nil,
            lastError: "",
            quotaLastUpdated: 0,
            observedAt: 1000,
            lastFocusedAt: 1000,
            rawSession: ["environmentId": envId, "hostLabel": hostLabel, "state": "online"]
        )
    }

    static func main() throws {
        let fm = FileManager.default
        let workRoot = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
        let i18nDir = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
        try fm.createDirectory(at: workRoot, withIntermediateDirectories: true)

        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        L10n.shared.reloadPacks(directory: i18nDir)

        let savedMask = AccountIdentity.isPrivacyMaskEnabled
        defer { AccountIdentity.isPrivacyMaskEnabled = savedMask }

        // ============================================================
        // 1. U5: PricingSyncSheetController fail-closed & generation race
        // ============================================================
        check(
            PricingSyncSheetController.resolveReloadSyncedFlag(payload: [:], previousPayload: nil) == false,
            "U5: missing synced & lastSyncSuccess without previous payload must fail closed to false"
        )
        check(
            PricingSyncSheetController.resolveReloadSyncedFlag(payload: ["status": [:]], previousPayload: [:]) == false,
            "U5: empty status and empty previous payload must fail closed to false"
        )
        check(
            PricingSyncSheetController.resolveReloadSyncedFlag(payload: ["status": ["lastSyncSuccess": false]], previousPayload: ["synced": true]) == false,
            "U5: status.lastSyncSuccess=false must override previous synced=true"
        )
        check(
            PricingSyncSheetController.resolveReloadSyncedFlag(payload: ["status": ["lastSyncSuccess": true]], previousPayload: ["synced": false]) == true,
            "U5: status.lastSyncSuccess=true must resolve true"
        )
        check(
            PricingSyncSheetController.resolveReloadSyncedFlag(payload: ["synced": true, "status": ["lastSyncSuccess": false]], previousPayload: nil) == true,
            "U5: explicit payload synced must take precedence"
        )

        let stateDir = URL(fileURLWithPath: "/tmp/gb-pr-\\(getpid())", isDirectory: true)
        try? fm.removeItem(at: stateDir)
        try fm.createDirectory(at: stateDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: stateDir) }
        let (_, serverFd) = startPricingRaceServer(stateDir: stateDir, firstDelayMs: 180)
        pump(0.05)

        let assistant = Assistant()
        assistant.bridge = BackendBridge(resources: stateDir, state: stateDir)
        assistant.reachable = true
        let pricingSheet = PricingSyncSheetController(app: assistant)
        let hostWin = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 700, height: 560),
            styleMask: [.titled],
            backing: .buffered,
            defer: false
        )
        hostWin.orderFront(nil)

        let genBeforeShow = pricingSheet.requestGeneration
        pricingSheet.show(in: hostWin, payload: ["synced": false, "version": "initial"])
        pump(0.05)
        check(pricingSheet.requestGeneration > genBeforeShow, "U5: show() must advance requestGeneration")

        // Kick off slow background reloadFromBackend(), then trigger fast manual recheck()
        let genAfterShow = pricingSheet.requestGeneration
        pricingSheet.reloadFromBackend()
        check(pricingSheet.requestGeneration > genAfterShow, "U5: reloadFromBackend() must advance requestGeneration")
        let genAfterReload = pricingSheet.requestGeneration
        pricingSheet.recheck()
        check(pricingSheet.requestGeneration > genAfterReload, "U5: recheck() must advance requestGeneration")

        // Wait long enough for both fresh recheck AND delayed stale reloadFromBackend to return
        pump(0.45)
        check(
            (pricingSheet.lastPayload?["version"] as? String) == "fresh-recheck",
            "U5: delayed reloadFromBackend must not overwrite newer manual recheck payload (got \\(String(describing: pricingSheet.lastPayload?["version"])))"
        )
        check(
            (pricingSheet.lastPayload?["synced"] as? Bool) == true,
            "U5: manual recheck synced=true must be preserved"
        )

        let genBeforeClose = pricingSheet.requestGeneration
        pricingSheet.closeSheet()
        check(pricingSheet.requestGeneration > genBeforeClose, "U5: closeSheet() must advance requestGeneration")
        Darwin.close(serverFd)

        // ============================================================
        // 2. U7: CanonicalHostEnvironment explicit masked & stable sort
        // ============================================================
        // Pre-seed masked indices in reverse alphabetical order ("zulu-box" -> 1, "alpha-box" -> 2)
        // so masked labels ("SSH 环境 1" vs "SSH 环境 2") sort opposite to unmasked labels ("alpha-box" vs "zulu-box").
        AccountIdentity.isPrivacyMaskEnabled = true
        _ = SshEnvironmentResolver.displayHostLabel("zulu-box.internal", environmentId: "ssh:zulu-box", masked: true)
        _ = SshEnvironmentResolver.displayHostLabel("alpha-box.internal", environmentId: "ssh:alpha-box", masked: true)

        let zulu = makeHost(envId: "ssh:zulu-box", hostLabel: "zulu-box.internal", email: "zulu@example.com", name: "Zulu Dev")
        let alpha = makeHost(envId: "ssh:alpha-box", hostLabel: "alpha-box.internal", email: "alpha@example.com", name: "Alpha Dev")
        let nameless = makeHost(envId: "ssh:beta-box", hostLabel: "beta-box.internal", email: "", name: "")

        // Explicit masked: false must ignore global AccountIdentity.isPrivacyMaskEnabled == true
        AccountIdentity.isPrivacyMaskEnabled = true
        check(alpha.unmaskedHostLabel == "alpha-box.internal", "U7: unmaskedHostLabel must ignore global privacy mask")
        check(alpha.cleanHostLabel(masked: false) == "alpha-box.internal", "U7: cleanHostLabel(masked: false) must return unmasked label when global mask is true")
        check(alpha.cleanHostLabel(masked: true) != "alpha-box.internal", "U7: cleanHostLabel(masked: true) must mask host label")
        check(alpha.displayName(masked: false) == "Alpha Dev", "U7: displayName(masked: false) must return unmasked name when global mask is true")
        check(alpha.displayName(masked: true) != "Alpha Dev", "U7: displayName(masked: true) must mask name")
        check(nameless.displayName(masked: false) == "beta-box.internal", "U7: nameless host displayName(masked: false) must return unmasked host")
        check(nameless.displayName(masked: true) != "beta-box.internal", "U7: nameless host displayName(masked: true) must return masked host")

        // Explicit masked: true must ignore global AccountIdentity.isPrivacyMaskEnabled == false
        AccountIdentity.isPrivacyMaskEnabled = false
        check(alpha.cleanHostLabel(masked: true) != "alpha-box.internal", "U7: cleanHostLabel(masked: true) must mask even when global mask is false")
        check(alpha.cleanHostLabel == "alpha-box.internal", "U7: parameterless cleanHostLabel must forward to global mask=false")
        check(alpha.displayName(masked: true) != "Alpha Dev", "U7: displayName(masked: true) must mask even when global mask is false")

        // Sort stability under mergeEnvironments: alpha must always precede zulu regardless of global mask
        AccountIdentity.isPrivacyMaskEnabled = false
        let sortedUnmasked = SshEnvironmentResolver.mergeEnvironments(
            primaryNodes: [zulu, alpha],
            legacyRemoteSessions: [],
            availableEnvironments: []
        ).map(\\.environmentId)
        AccountIdentity.isPrivacyMaskEnabled = true
        let sortedMasked = SshEnvironmentResolver.mergeEnvironments(
            primaryNodes: [zulu, alpha],
            legacyRemoteSessions: [],
            availableEnvironments: []
        ).map(\\.environmentId)
        check(sortedUnmasked == ["ssh:alpha-box", "ssh:zulu-box"], "U7: unmasked mergeEnvironments sort order must be alpha then zulu")
        check(sortedMasked == sortedUnmasked, "U7: masked mergeEnvironments sort order must match unmasked order (got \\(sortedMasked))")

        // ============================================================
        // 3. U7: SshHostTagBadge / MenuRemoteHostJumpRow / MenuExpandableAccountCardView explicit masked
        // ============================================================
        AccountIdentity.isPrivacyMaskEnabled = true
        let badge = SshHostTagBadge(
            hostLabel: "alpha-box.internal",
            environmentId: "ssh:alpha-box",
            state: .online,
            windowCount: 1,
            scale: .compact,
            showStatusDot: true,
            masked: false
        )
        check(badge.title == "alpha-box.internal", "U7: SshHostTagBadge init(masked: false) must ignore global mask=true")

        AccountIdentity.isPrivacyMaskEnabled = false
        badge.update(
            hostLabel: "alpha-box.internal",
            environmentId: "ssh:alpha-box",
            state: .online,
            windowCount: 1,
            extraCount: 0,
            showStatusDot: true,
            masked: true
        )
        check(badge.title != "alpha-box.internal", "U7: SshHostTagBadge update(masked: true) must mask even when global mask=false")

        let jumpRow = MenuRemoteHostJumpRow(frame: .zero)
        AccountIdentity.isPrivacyMaskEnabled = true
        jumpRow.apply(host: alpha, masked: false)
        check(jumpRow.summaryLabel.stringValue.contains("alpha@example.com"), "U7: MenuRemoteHostJumpRow(masked: false) must show unmasked email")
        check(!jumpRow.summaryLabel.stringValue.contains("SSH 环境") && !jumpRow.summaryLabel.stringValue.contains("SSH Host"), "U7: MenuRemoteHostJumpRow(masked: false) must not mask host when global mask=true")

        AccountIdentity.isPrivacyMaskEnabled = false
        jumpRow.apply(host: alpha, masked: true)
        check(!jumpRow.summaryLabel.stringValue.contains("alpha-box"), "U7: MenuRemoteHostJumpRow(masked: true) must mask host when global mask=false")
        check(!jumpRow.summaryLabel.stringValue.contains("alpha@example.com"), "U7: MenuRemoteHostJumpRow(masked: true) must mask email when global mask=false")

        let card = MenuExpandableAccountCardView(accountId: "acc-1")
        let accountPayload: [String: Any] = [
            "id": "acc-1",
            "email": "alpha@example.com",
            "name": "Alpha Dev",
            "quota_last_updated": Date().timeIntervalSince1970,
            "quotaSourceEnvironmentId": "ssh:alpha-box",
        ]
        AccountIdentity.isPrivacyMaskEnabled = true
        card.apply(
            account: accountPayload,
            isCurrent: true,
            isLiveVerified: true,
            isRecommended: false,
            isExpanded: true,
            reachable: true,
            switchInFlight: false,
            globalBusy: false,
            singleBusy: false,
            singleError: nil,
            matchingSshHosts: [alpha],
            hasSshHosts: true,
            masked: false,
            sourceEnvironment: alpha
        )
        check(card.sshPresenceBadge.title == "alpha-box.internal", "U7: MenuExpandableAccountCardView(masked: false) sshPresenceBadge must stay unmasked when global mask=true")
        check(card.timestampLabel.stringValue.contains("alpha-box.internal"), "U7: MenuExpandableAccountCardView(masked: false) timestampLabel must stay unmasked when global mask=true")

        AccountIdentity.isPrivacyMaskEnabled = false
        card.apply(
            account: accountPayload,
            isCurrent: true,
            isLiveVerified: true,
            isRecommended: false,
            isExpanded: true,
            reachable: true,
            switchInFlight: false,
            globalBusy: false,
            singleBusy: false,
            singleError: nil,
            matchingSshHosts: [alpha],
            hasSshHosts: true,
            masked: true,
            sourceEnvironment: alpha
        )
        check(card.sshPresenceBadge.title != "alpha-box.internal", "U7: MenuExpandableAccountCardView(masked: true) sshPresenceBadge must mask when global mask=false")
        check(!card.timestampLabel.stringValue.contains("alpha-box.internal"), "U7: MenuExpandableAccountCardView(masked: true) timestampLabel must mask when global mask=false")

        // ============================================================
        // 4. U7(a) & U7(b): SSH privacy eye visibility & AccountsPage error masking
        // ============================================================
        assistant.syncEnvironmentsFromPayload([
            "environments": [
                [
                    "environmentId": "ssh:beta-box",
                    "kind": "ssh",
                    "hostLabel": "beta-box.internal",
                    "lifecycleState": "online",
                    "primaryRemoteKey": "remote:ssh:beta-box",
                    "email": "",
                    "name": "",
                ]
            ]
        ], notifyUI: false, notifyMenuPanel: false)
        assistant.selectMenuQuotaHost("ssh:beta-box", userInitiated: true)

        let menuPanel = MenuPanelController(app: assistant)
        _ = menuPanel.view
        menuPanel.syncQuotaTab()
        check(
            menuPanel.quotaPrivacyEyeButton.isHidden == false,
            "U7(a): MenuPanelQuotaTab must keep privacy eye visible when remote host has no email but has hostLabel"
        )

        let dashboard = DashboardPage(app: assistant)
        dashboard.renderRemoteHeroSection([
            "environmentId": "ssh:beta-box",
            "hostLabel": "beta-box.internal",
            "state": "online",
        ])
        check(
            dashboard.privacyEyeButton.isHidden == false,
            "U7(a): DashboardQuotaRendering must keep privacy eye visible when remote host has no name/email but has hostLabel"
        )

        AccountIdentity.isPrivacyMaskEnabled = true
        assistant.configuration = try ConfigurationStore(state: stateDir)
        assistant.configuration.value.privacyMaskAccounts = true
        let accountsPage = AccountsPage(app: assistant)
        accountsPage.accounts = []
        accountsPage.accountReadError = "Failed on beta-box.internal for dev@example.com"
        accountsPage.rebuildAccountCards()
        func collectLabels(in view: NSView) -> [String] {
            var out: [String] = []
            if let tf = view as? NSTextField, !tf.stringValue.isEmpty {
                out.append(tf.stringValue)
            }
            for sub in view.subviews {
                out.append(contentsOf: collectLabels(in: sub))
            }
            return out
        }
        let errorTexts = collectLabels(in: accountsPage.cardsStack).joined(separator: " | ")
        check(!errorTexts.isEmpty, "U7(b): AccountsPage must render error text")
        check(!errorTexts.contains("dev@example.com"), "U7(b): AccountsPage error must mask email")
        check(!errorTexts.contains("beta-box.internal"), "U7(b): AccountsPage error must mask SSH host via app.maskSensitiveText (got \\(errorTexts))")

        print("desktop ux & privacy native assertions passed")
    }
}
`;

  await writeFile(driverPath, swiftDriver, 'utf8');
  await compileAgainstSwiftCore(repoRoot, {
    sources: [driverPath],
    output: binaryPath,
    extraFrameworks: ['Cocoa', 'QuartzCore'],
  });

  const { stdout } = await execFileAsync(binaryPath, [join(temp, 'work'), join(repoRoot, 'assets', 'i18n')], {
    timeout: NATIVE_TEST_TIMEOUT_MS,
  });
  assert.match(stdout, /desktop ux & privacy native assertions passed/);
});
