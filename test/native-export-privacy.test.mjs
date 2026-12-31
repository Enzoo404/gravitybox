import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { nativeBuildArgs } from '../tools/native-build.mjs';
import { compileAgainstSwiftCore } from '../tools/swift-incremental.mjs';
import { NATIVE_TEST_TIMEOUT_MS, nativeTargetTriple } from '../tools/native-target.mjs';

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL('../', import.meta.url));

test('[02][03][05] macOS 导出最终字节隐私、受保护目录拒绝与双端 RFC 4180 CSV 对账', { timeout: NATIVE_TEST_TIMEOUT_MS }, async t => {
  if (process.platform !== 'darwin') {
    t.skip('仅在 macOS 平台执行 Swift 原生契约测试');
    return;
  }
  const swiftSrc = `
import Foundation
@testable import GravityBoxCore
@main struct Runner {
  static func main() throws {
    // 1. CSV 公式注入防护与 RFC 4180 转义
    assert(UsageCsvExporter.escapeCell("=CMD|' /C calc'!A0") == "'=CMD|' /C calc'!A0")
    assert(UsageCsvExporter.escapeCell("+1+2") == "'+1+2")
    assert(UsageCsvExporter.escapeCell("-2+3") == "'-2+3")
    assert(UsageCsvExporter.escapeCell("@SUM(A1:A2)") == "'@SUM(A1:A2)")
    assert(UsageCsvExporter.escapeCell("a,b\\"c") == "\\"a,b\\"\\"c\\"")
    assert(UsageCsvExporter.escapeCell("123.4", numeric: true) == "123.4")

    // 2. 用量汇总 CSV 含 UTF-8 BOM、byModelEffort 拆分与隐私邮箱遮挡
    let report: [String: Any] = [
      "summary": [
        "requestCount": 3,
        "promptTokens": 1000,
        "cachedTokens": 500,
        "cacheWriteTokens": 100,
        "candidatesTokens": 400,
        "totalTokens": 2000,
        "avgOutputTps": 42.5,
        "estimatedUsd": 0.123456,
        "availability": "ready"
      ],
      "byModelEffort": [
        [
          "modelId": "gemini-4-neon",
          "model": "Gemini 4 Neon",
          "thinkingEffort": "High",
          "requestCount": 3,
          "promptTokens": 1000,
          "cachedTokens": 500,
          "cacheWriteTokens": 100,
          "candidatesTokens": 400,
          "totalTokens": 2000,
          "avgOutputTps": 42.5,
          "estimatedUsd": 0.123456,
          "priced": true
        ]
      ]
    ]
    let csv = UsageCsvExporter.buildUsageSummaryCsv(
      report: report,
      period: "custom",
      startDate: "2026-11-01",
      endDate: "2026-11-30",
      environmentId: "local",
      accountId: "alice@example.invalid",
      effortSplit: true,
      maskPrivacy: true
    )
    assert(csv.hasPrefix("\\u{FEFF}period,start_date,end_date,"))
    assert(csv.contains(",by_effort,gemini-4-neon,Gemini 4 Neon,High,3,1000,500,100,400,2000,31.2,42.5,0.123456,priced"))
    assert(csv.contains(",TOTAL,TOTAL,,3,1000,500,100,400,2000,31.2,42.5,0.123456,ready"))
    assert(!csv.contains("alice@example.invalid"), "隐私遮挡开启时 CSV 不得明文包含邮箱")

    // 3. 自定义日期快捷预设（固定日期 2026-03-15 周日验证本周/上周中英首日、本月、上月闰平年、今年）
    var cal = Calendar(identifier: .gregorian)
    cal.timeZone = .current
    let refDate = cal.date(from: DateComponents(year: 2026, month: 3, day: 15, hour: 12))!
    let thisWZh = UsagePage.presetDateRange(.thisWeek, now: refDate, firstWeekday: 2)
    assert(thisWZh.start == "2026-03-09" && thisWZh.end == "2026-03-15")
    let lastWZh = UsagePage.presetDateRange(.lastWeek, now: refDate, firstWeekday: 2)
    assert(lastWZh.start == "2026-03-02" && lastWZh.end == "2026-03-08")
    let thisWEn = UsagePage.presetDateRange(.thisWeek, now: refDate, firstWeekday: 1)
    assert(thisWEn.start == "2026-03-15" && thisWEn.end == "2026-03-15")
    let lastWEn = UsagePage.presetDateRange(.lastWeek, now: refDate, firstWeekday: 1)
    assert(lastWEn.start == "2026-03-08" && lastWEn.end == "2026-03-14")
    let thisM = UsagePage.presetDateRange(.thisMonth, now: refDate)
    assert(thisM.start == "2026-03-01" && thisM.end == "2026-03-15")
    let lastM = UsagePage.presetDateRange(.lastMonth, now: refDate)
    assert(lastM.start == "2026-02-01" && lastM.end == "2026-02-28")
    let thisY = UsagePage.presetDateRange(.thisYear, now: refDate)
    assert(thisY.start == "2026-01-01" && thisY.end == "2026-03-15")
    let fm = FileManager.default
    let fixture = URL(fileURLWithPath: CommandLine.arguments[1], isDirectory: true)
    let state = fixture.appendingPathComponent("state")
    let outside = fixture.appendingPathComponent("exports")
    try fm.createDirectory(at: state, withIntermediateDirectories: true)
    try fm.createDirectory(at: outside, withIntermediateDirectories: true)
    let alias = fixture.appendingPathComponent("alias")
    try fm.createSymbolicLink(at: alias, withDestinationURL: state)
    let existing = state.appendingPathComponent("fixture.json")
    try Data("original".utf8).write(to: existing)
    for unsafeURL in [existing, alias.appendingPathComponent("new.json")] {
      do {
        _ = try UsageStreamingExportWriter(targetURL: unsafeURL, format: .json, protectedDirectories: [state])
        preconditionFailure("protected destination was accepted")
      } catch {
        assert((error as NSError).code == 3)
      }
    }
    try fm.removeItem(at: alias)
    try fm.createSymbolicLink(at: alias, withDestinationURL: outside)
    let redirected = try UsageStreamingExportWriter(targetURL: alias.appendingPathComponent("new.json"), format: .json, protectedDirectories: [state])
    try redirected.writeHeaderIfNeeded(period: "all", startDate: nil, endDate: nil, query: "", environmentId: "", accountId: "", scope: "", generatedAt: 1, snapshotId: "fixture", total: 0)
    try fm.removeItem(at: alias)
    try fm.createSymbolicLink(at: alias, withDestinationURL: state)
    do {
      try redirected.commit()
      preconditionFailure("the replacement must revalidate the directory")
    } catch {
      assert((error as NSError).code == 3)
      assert(!fm.fileExists(atPath: redirected.tempURL.path))
      assert(!fm.fileExists(atPath: state.appendingPathComponent("new.json").path))
    }

    let cancelled = outside.appendingPathComponent("cancelled.json")
    try Data("unchanged".utf8).write(to: cancelled)
    let blocked = try UsageStreamingExportWriter(targetURL: cancelled, format: .json, protectedDirectories: [state])
    let publishReached = DispatchSemaphore(value: 0)
    let cancellationDone = DispatchSemaphore(value: 0)
    let cancelledQueue = DispatchQueue(label: "test.native.export-cancel")
    cancelledQueue.async {
      guard publishReached.wait(timeout: .now() + 5) == .success else { return }
      blocked.requestCancel()
      cancellationDone.signal()
    }
    do {
      try blocked.commit {
        publishReached.signal()
        assert(cancellationDone.wait(timeout: .now() + 5) == .success)
      }
      preconditionFailure("the cancelled stream reached file replacement")
    } catch {
      assert((error as NSError).code == 2)
    }
    let cancelledContents = try String(contentsOf: cancelled, encoding: .utf8)
    assert(cancelledContents == "unchanged")
    assert(!fm.fileExists(atPath: blocked.tempURL.path))

    let email = "private-fixture@example.invalid"
    for masked in [true, false] {
      let target = outside.appendingPathComponent(masked ? "masked.json" : "raw.json")
      let writer = try UsageStreamingExportWriter(targetURL: target, format: .json, protectedDirectories: [state])
      try writer.writeHeaderIfNeeded(period: "all", startDate: nil, endDate: nil, query: "", environmentId: "", accountId: "", scope: "", generatedAt: 1, snapshotId: "fixture", total: 1)
      try writer.appendRows([["account_email": email, "nested": ["email": email], "total_tokens": 1]], period: "all", environmentId: "", accountId: "", maskPrivacy: masked)
      try writer.commit()
      let data = try Data(contentsOf: target)
      let doc = try JSONSerialization.jsonObject(with: data) as! [String: Any]
      let row = (doc["rows"] as! [[String: Any]])[0]
      assert((row["account_email"] as? String == email) == !masked)
      assert(((row["nested"] as? [String: String])?["email"] == email) == !masked)
      let attrs = try fm.attributesOfItem(atPath: target.path)
      assert((attrs[.posixPermissions] as? NSNumber)?.intValue == 0o600)
      assert(!fm.fileExists(atPath: writer.tempURL.path))
    }

    let nickname = "Fixture Private Nickname"
    let opaqueId = "private-fixture-id"
    let identity: [String: Any] = ["id": opaqueId, "email": email, "name": nickname]
    let privacy = UsageExportPrivacy(accounts: [identity], accountId: opaqueId)
    let privateReport: [String: Any] = [
      "availableAccounts": [identity],
      "selected_account_id": opaqueId,
      "accountId": email,
      "summary": ["scanScopeDescription": "Scope " + email + " " + nickname, "totalTokens": 12],
      "offlineSshHosts": [nickname + " " + email],
      "byModel": [["model": "Model " + nickname, "total_tokens": 12]]
    ]
    let summaryJSON = outside.appendingPathComponent("summary-safe.json")
    try saveUsageJSON(privacy.record(privateReport), to: summaryJSON, protectedDirectories: [state])
    let summaryCSV = outside.appendingPathComponent("summary-safe.csv")
    try saveUsageCSV(UsageCsvExporter.buildUsageSummaryCsv(report: privateReport, period: "all", startDate: "", endDate: "", environmentId: nickname, accountId: opaqueId, effortSplit: false, maskPrivacy: true, privacy: privacy), to: summaryCSV, protectedDirectories: [state])
    var safeFiles = [summaryJSON, summaryCSV]
    for (name, format) in [("detail-safe.json", UsageExportFormat.json), ("detail-safe.csv", UsageExportFormat.csv)] {
      let target = outside.appendingPathComponent(name)
      let writer = try UsageStreamingExportWriter(targetURL: target, format: format, protectedDirectories: [state])
      try writer.writeHeaderIfNeeded(period: "all", startDate: nil, endDate: nil, query: nickname + email, environmentId: nickname, accountId: opaqueId, scope: "scope " + email, generatedAt: 1, snapshotId: "fixture", total: 1, privacy: privacy)
      try writer.appendRows([["account_email": email, "accountName": nickname, "environment_label": nickname + email, "model": nickname + email]], period: "all", environmentId: "local", accountId: opaqueId, maskPrivacy: true, privacy: privacy)
      try writer.commit()
      safeFiles.append(target)
    }
    for url in safeFiles {
      let content = try String(contentsOf: url, encoding: .utf8)
      for raw in [email, nickname, opaqueId] {
        assert(!content.contains(raw), "export must redact every original identity")
      }
    }

    let shortPrivacy = UsageExportPrivacy(accounts: [["id": "1", "email": email, "name": "Pro", "label": "张三"]], accountId: "1")
    let shortReport: [String: Any] = [
      "availableAccounts": [["id": "1", "email": email, "name": "Pro", "label": "张三"]],
      "selected_account_id": "1",
      "timestamp": "2026-12-01T12:00:00Z",
      "byModel": [["model": "gemini-3-pro", "total_tokens": 5]],
      "summary": ["scanScopeDescription": "User 张三 (Pro)"]
    ]
    let shortRedacted = shortPrivacy.record(shortReport)
    let shortData = try JSONSerialization.data(withJSONObject: shortRedacted, options: [.sortedKeys])
    let shortText = String(decoding: shortData, as: UTF8.self)
    assert(shortText.contains("gemini-3-pro"))
    assert(shortText.contains("2026-12-01T12:00:00Z"))
    assert(!shortText.contains(email))
    assert(!shortText.contains("张三"))
    assert(!shortText.contains("\\"Pro\\""))
    assert(!shortText.contains("\\"1\\""))

    // Regression: formatUsageEventCsvRow must not double-redact SSH aliases (must emit ssh-1 / SSH Remote 1, not ssh-2 / SSH Remote 3)
    let sshCsvPrivacy = UsageExportPrivacy(accounts: [], accountId: "all")
    let isoFmt = ISO8601DateFormatter()
    let sshRow1: [String: Any] = [
      "timestamp": "2026-12-01T12:00:00Z",
      "environment_id": "ssh:prod-gpu-01",
      "environment_label": "prod-gpu-01.example.invalid",
      "account_email": email,
      "model": "gemini-3-pro",
      "total_tokens": 100
    ]
    let sshRow2: [String: Any] = [
      "timestamp": "2026-12-01T12:01:00Z",
      "environment_id": "ssh:prod-gpu-02",
      "environment_label": "prod-gpu-02.example.invalid",
      "account_email": email,
      "model": "gemini-3-pro",
      "total_tokens": 200
    ]
    let csvLine1 = UsageCsvExporter.formatUsageEventCsvRow(sshRow1, period: "today", environmentId: "all", accountId: "all", maskPrivacy: true, isoFormatter: isoFmt, privacy: sshCsvPrivacy)
    let csvLine2 = UsageCsvExporter.formatUsageEventCsvRow(sshRow2, period: "today", environmentId: "all", accountId: "all", maskPrivacy: true, isoFormatter: isoFmt, privacy: sshCsvPrivacy)
    assert(csvLine1.contains(",ssh-1,SSH Remote 1,"), "First SSH host must keep aligned alias ssh-1 / SSH Remote 1, got: \\(csvLine1)")
    assert(csvLine2.contains(",ssh-2,SSH Remote 2,"), "Second SSH host must keep aligned alias ssh-2 / SSH Remote 2, got: \\(csvLine2)")
    assert(!csvLine1.contains("prod-gpu-01") && !csvLine2.contains("prod-gpu-02"))

    // B04-02 + B04-10: Redacted export strips offline SSH hostnames & private model paths, and preserves exact cycle bounds
    let offlineHost = "offline-secret-prod.internal"
    let privateModelPath = "/Users/alice/private-models/client-alpha"
    let b04Start = 1775001234
    let b04End = 1775019234
    for (name, format) in [("b04-detail.json", UsageExportFormat.json), ("b04-detail.csv", UsageExportFormat.csv)] {
      let target = outside.appendingPathComponent(name)
      let writer = try UsageStreamingExportWriter(targetURL: target, format: format, protectedDirectories: [state])
      try writer.writeHeaderIfNeeded(
        period: "custom",
        startDate: "2026-04-01",
        endDate: "2026-04-01",
        query: "",
        environmentId: "ssh:host-1",
        accountId: opaqueId,
        scope: "/Users/alice/workspace/secret-repo",
        generatedAt: 1,
        snapshotId: "snap-b04",
        total: 2,
        privacy: privacy,
        startSec: b04Start,
        endExclusiveSec: b04End,
        cycleWindow: "5h"
      )
      try writer.appendRows(
        [
          [
            "account_email": email,
            "accountName": nickname,
            "environment_id": "ssh:offline-1",
            "environment_label": offlineHost,
            "model": privateModelPath,
            "source_id": "/var/folders/private/src-1.db",
            "db_file": "/Users/alice/secret.sqlite",
            "total_tokens": 100
          ],
          [
            "account_email": email,
            "environment_id": "local",
            "environment_label": "local",
            "model": "Secret Internal Alpha",
            "total_tokens": 80
          ],
          [
            "account_email": email,
            "environment_id": "local",
            "environment_label": "local",
            "model": "gemini-3-pro",
            "total_tokens": 50
          ]
        ],
        period: "custom",
        environmentId: "all",
        accountId: opaqueId,
        maskPrivacy: true,
        privacy: privacy,
        startSec: b04Start,
        endExclusiveSec: b04End,
        cycleWindow: "5h"
      )
      try writer.commit()
      let b04Content = try String(contentsOf: target, encoding: .utf8)
      assert(!b04Content.contains(offlineHost), "redacted export must strip offline SSH hostname")
      assert(!b04Content.contains("private-models"), "redacted export must strip private model path")
      assert(!b04Content.contains("Secret Internal Alpha"), "redacted export must strip free-text private model label")
      assert(!b04Content.contains("/Users/alice"), "redacted export must strip user home paths")
      assert(b04Content.contains("gemini-3-pro"), "public allowlisted model should remain readable")
      assert(b04Content.contains("1775001234") || b04Content.contains("2026-03-31T23:53:54Z"), "exact start bound must be preserved")
      assert(b04Content.contains("1775019234") || b04Content.contains("2026-04-01T04:53:54Z"), "exact end bound must be preserved")
      if name.hasSuffix(".json") {
        assert(b04Content.contains("\\"cycleWindow\\":\\"5h\\"") || b04Content.contains("\\"cycleWindow\\" : \\"5h\\""))
      } else {
        assert(b04Content.contains("custom:2026-03-31T23:53:54Z..2026-04-01T04:53:54Z|5h"))
      }
    }

    try fm.removeItem(at: alias)
    try fm.createSymbolicLink(at: alias, withDestinationURL: state)
    let existingCSV = state.appendingPathComponent("fixture.csv")
    try Data("original".utf8).write(to: existingCSV)
    for url in [state.appendingPathComponent("direct.json"), alias.appendingPathComponent("alias.json"), existing] {
      do {
        try saveUsageJSON(privateReport, to: url, protectedDirectories: [state])
        preconditionFailure("summary JSON wrote to a protected directory")
      } catch { assert((error as NSError).code == 3) }
    }
    for url in [state.appendingPathComponent("direct.csv"), alias.appendingPathComponent("alias.csv"), existingCSV] {
      do {
        try saveUsageCSV("replacement", to: url, protectedDirectories: [state])
        preconditionFailure("summary CSV wrote to a protected directory")
      } catch { assert((error as NSError).code == 3) }
    }
    for url in [existing, existingCSV] {
      let saved = try String(contentsOf: url, encoding: .utf8)
      assert(saved == "original")
    }
    let crlf = String(UnicodeScalar(13)!) + String(UnicodeScalar(10)!)
    let csvInputs: [(String, Bool)] = [("a" + crlf + "b", false), (crlf + "=1+1", false), ("  =SUM(A1)", false), ("-0.12", true), ("-0.12", false)]
    let encodedCells = try JSONEncoder().encode(csvInputs.map { UsageCsvExporter.escapeCell($0.0, numeric: $0.1) })
    print("CSV_V131 " + String(decoding: encodedCells, as: UTF8.self))
    print("OK_02_NATIVE_PRIVACY")
    print("OK_03_NATIVE_PROTECTED_PATHS")
    print("OK_V131_NATIVE")
  }
}
`;
  const dir = await mkdtemp(join(tmpdir(), 'gb-v131-swift-'));
  try {
    const runnerFile = join(dir, 'Runner.swift');
    const outBin = join(dir, 'v131-runner');
    await writeFile(runnerFile, swiftSrc, 'utf8');
    const baseArgs = await nativeBuildArgs(repoRoot, outBin, { optimize: false });
    const targetTriple = nativeTargetTriple();
    assert.ok(baseArgs.includes(targetTriple), `nativeBuildArgs 必须包含当前架构目标三元组 ${targetTriple}`);
    const hasMainGuard = (await readFile(join(repoRoot, 'native/Assistant.swift'), 'utf8')).includes('#if !NATIVE_UI_TEST');
    assert.ok(hasMainGuard, 'native/Assistant.swift 必须包含 #if !NATIVE_UI_TEST 守卫以便运行原生脱敏契约测试');
    await compileAgainstSwiftCore(repoRoot, {
      sources: [runnerFile],
      output: outBin,
      uiTest: true,
      optimize: false,
      timeout: NATIVE_TEST_TIMEOUT_MS,
    });
    const { stdout } = await execFileAsync(outBin, [dir], { timeout: 10000, maxBuffer: 2e6 });
    assert.match(stdout, /OK_V131_NATIVE/);
    assert.match(stdout, /OK_02_NATIVE_PRIVACY/);
    assert.match(stdout, /OK_03_NATIVE_PROTECTED_PATHS/);
    const nativeCells = JSON.parse(stdout.split('\n').find(line => line.startsWith('CSV_V131 ')).slice(9));
    const csv = await import(new URL('../windows/app/src/lib/csv.ts', import.meta.url));
    const inputs = [['a\r\nb', false], ['\r\n=1+1', false], ['  =SUM(A1)', false], ['-0.12', true], ['-0.12', false]];
    assert.deepEqual(nativeCells, inputs.map(([value, numeric]) => csv.escapeCsvCell(value, numeric)));
    const encoded = nativeCells.join(',') + '\r\n';
    const { stdout: parsed } = await execFileAsync('python3', ['-c',
      'import csv, io, json, sys; print(json.dumps(list(csv.reader(io.StringIO(sys.argv[1], newline=""), strict=True))))',
      encoded], { timeout: 10000 });
    assert.deepEqual(JSON.parse(parsed), [['a\r\nb', "'\r\n=1+1", "'  =SUM(A1)", '-0.12', "'-0.12"]]);
    t.diagnostic('OK_02_NATIVE_PRIVACY · OK_03_NATIVE_PROTECTED_PATHS · OK_05_CSV_RFC4180_PARITY');
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
