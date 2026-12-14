import Cocoa

/// Phase 2B 现代 Swift 6 并发与合批刷新底座。
/// 1) 为 `BackendBridge` 提供结构化 `async/await` 请求接口；
/// 2) 为高频 AppKit 状态回调提供同 RunLoop tick 合批刷新，消除连环全窗布局抖动；
/// 3) 为 `NSStackView` 提供轻量级原地差量更新工具，减少整块 `removeFromSuperview()` 重建。
extension BackendBridge {
    /// 以 Swift 6 `async/await` 方式发送 IPC 命令并在调用方挂起等待结果。
    func sendAsync(_ payload: [String: Any]) async throws -> [String: Any] {
        try await withCheckedThrowingContinuation { continuation in
            self.send(payload) { result in
                continuation.resume(with: result)
            }
        }
    }
}

/// 主线程 RunLoop 合批调度器：同一帧/事件循环周期内多次触发仅合并执行一次刷新闭包。
@MainActor
final class MainActorCoalescer {
    private var scheduled = false
    private let action: @MainActor () -> Void

    init(action: @escaping @MainActor () -> Void) {
        self.action = action
    }

    func setNeedsRun() {
        guard !scheduled else { return }
        scheduled = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.scheduled = false
            self.action()
        }
    }

    func runImmediatelyIfNeeded() {
        scheduled = false
        action()
    }
}

/// `NSStackView` 原地差量协调工具：保留已存在的同序子视图，仅增删变更项。
enum DesignStackDiff {
    @MainActor
    static func syncArrangedSubviews(of stack: NSStackView, to desired: [NSView]) {
        let current = stack.arrangedSubviews
        if current.count == desired.count, zip(current, desired).allSatisfy({ $0 === $1 }) {
            return
        }
        let desiredSet = Set(desired.map(ObjectIdentifier.init))
        for existing in current where !desiredSet.contains(ObjectIdentifier(existing)) {
            stack.removeArrangedSubview(existing)
            existing.removeFromSuperview()
        }
        for (index, view) in desired.enumerated() {
            if let currentIndex = stack.arrangedSubviews.firstIndex(where: { $0 === view }) {
                if currentIndex != index {
                    stack.removeArrangedSubview(view)
                    stack.insertArrangedSubview(view, at: min(index, stack.arrangedSubviews.count))
                }
            } else {
                stack.insertArrangedSubview(view, at: min(index, stack.arrangedSubviews.count))
            }
        }
    }
}
