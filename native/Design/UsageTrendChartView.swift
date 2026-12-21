import Cocoa
final class UsageTrendChartView: NSView {
    static func todayPoints(_ hourly: [[String: Any]]) -> [Point] {
        hourlyPoints(hourly, isToday: true, datePrefix: nil)
    }

    static func hourlyPoints(_ hourly: [[String: Any]], isToday: Bool, datePrefix: String? = nil) -> [Point] {
        var hourMap: [String: Int] = [:]
        var resolvedDate = (datePrefix ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        for h in hourly {
            if let hourStr = h["hour"] as? String {
                let parts = hourStr.split(separator: " ")
                if resolvedDate.isEmpty, parts.count >= 2 {
                    resolvedDate = String(parts[0])
                }
                if let suffix = parts.last {
                    let timeKey = String(suffix.prefix(5))
                    let t = (h["total_tokens"] as? Int) ?? (h["totalTokens"] as? Int) ?? 0
                    hourMap[timeKey, default: 0] += t
                }
            }
        }
        let currentHour = Calendar.current.component(.hour, from: Date())
        var pts: [Point] = []
        for hr in 0..<24 {
            let lbl = String(format: "%02d:00", locale: Locale(identifier: "en_US_POSIX"), hr)
            let val = hourMap[lbl] ?? 0
            let isFuture = isToday && (val == 0 && hr > currentHour)
            let hourText = L10n.t("menu_panel.trend.hour_label", ["hour": String(format: "%02d", locale: Locale(identifier: "en_US_POSIX"), hr)], fallback: String(format: "%02d时", locale: Locale(identifier: "en_US_POSIX"), hr))
            let tipText = isToday
                ? L10n.t("menu_panel.trend.today_key", ["time": lbl], fallback: "Today \(lbl)")
                : (resolvedDate.isEmpty ? lbl : "\(resolvedDate) \(lbl)")
            pts.append(.init(label: hourText, tokens: val, tooltipLabel: tipText, isFuture: isFuture))
        }
        return pts
    }

    private static let exactHourParser: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = .current
        f.dateFormat = "yyyy-MM-dd HH:mm"
        return f
    }()

    private static let exactHourOffsetParser: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.dateFormat = "yyyy-MM-dd HH:mmxxx"
        return f
    }()

    static func exactHourlyPoints(_ hourly: [[String: Any]], now: Date = Date()) -> [Point] {
        guard !hourly.isEmpty else { return [] }
        let cal = Calendar.current
        let currentHourStart = cal.date(from: cal.dateComponents([.year, .month, .day, .hour], from: now)) ?? now
        var distinctDates = Set<String>()
        var parsed: [(datePart: String, timePart: String, hourNum: Int, tokens: Int, date: Date?)] = []
        for h in hourly {
            guard let raw = (h["hour"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { continue }
            let parts = raw.split(separator: " ")
            let datePart = parts.count >= 2 ? String(parts[0]) : ""
            let timePart = String(parts.last ?? "")
            if !datePart.isEmpty { distinctDates.insert(datePart) }
            let hr = Int(timePart.prefix(2)) ?? 0
            let tokens = max(0, (h["total_tokens"] as? Int) ?? (h["totalTokens"] as? Int) ?? 0)
            let dt = exactHourParser.date(from: raw) ?? exactHourOffsetParser.date(from: raw)
            parsed.append((datePart, timePart, hr, tokens, dt))
        }
        let crossesMidnight = distinctDates.count > 1
        return parsed.map { item in
            let hh = String(format: "%02d", locale: Locale(identifier: "en_US_POSIX"), item.hourNum)
            let label = L10n.t("menu_panel.trend.hour_label", ["hour": hh], fallback: "\(hh)时")
            let shortDate = item.datePart.count >= 10 ? String(item.datePart.suffix(5)) : item.datePart
            let tip = (crossesMidnight && !shortDate.isEmpty) ? "\(shortDate) \(item.timePart)" : (item.datePart.isEmpty ? item.timePart : "\(shortDate) \(item.timePart)")
            let isFuture = item.tokens == 0 && (item.date.map { $0 > currentHourStart } ?? false)
            return .init(label: label, tokens: item.tokens, tooltipLabel: tip, isFuture: isFuture)
        }
    }

    private static let dailyIsoParser: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = TimeZone(secondsFromGMT: 0)
        f.dateFormat = "yyyy-MM-dd"
        return f
    }()

    private static let isoWeekCalendar: Calendar = {
        var cal = Calendar(identifier: .iso8601)
        cal.timeZone = TimeZone(secondsFromGMT: 0)!
        return cal
    }()

    static func dailyPoints(_ daily: [[String: Any]], markFutureAfter todayIso: String? = nil) -> [Point] {
        let parsed: [(date: String, tokens: Int)] = daily.map { d in
            let dateStr = (d["date"] as? String) ?? ""
            let tokens = (d["total_tokens"] as? Int) ?? (d["totalTokens"] as? Int) ?? 0
            return (dateStr, max(0, tokens))
        }
        guard !parsed.isEmpty else { return [] }

        if parsed.count > 270 {
            var monthOrder: [String] = []
            var monthTotals: [String: Int] = [:]
            for item in parsed {
                let key = item.date.count >= 7 ? String(item.date.prefix(7)) : item.date
                if monthTotals[key] == nil { monthOrder.append(key) }
                monthTotals[key, default: 0] += item.tokens
            }
            return monthOrder.map { monthKey in
                let label = monthKey.count >= 7 ? String(monthKey.dropFirst(2)) : monthKey
                return .init(label: label, tokens: monthTotals[monthKey] ?? 0, tooltipLabel: monthKey)
            }
        }

        if parsed.count > 60 {
            var weekOrder: [String] = []
            var weekBuckets: [String: (firstShort: String, lastShort: String, tokens: Int)] = [:]
            for item in parsed {
                let shortDate = item.date.count >= 10 ? String(item.date.suffix(5)) : item.date
                let weekKey: String
                if item.date.count == 10, let dt = dailyIsoParser.date(from: item.date) {
                    let noon = dt.addingTimeInterval(12 * 3600)
                    let yw = isoWeekCalendar.component(.yearForWeekOfYear, from: noon)
                    let w = isoWeekCalendar.component(.weekOfYear, from: noon)
                    weekKey = String(format: "%04d-W%02d", locale: Locale(identifier: "en_US_POSIX"), yw, w)
                } else {
                    weekKey = item.date
                }
                if var existing = weekBuckets[weekKey] {
                    existing.lastShort = shortDate
                    existing.tokens += item.tokens
                    weekBuckets[weekKey] = existing
                } else {
                    weekOrder.append(weekKey)
                    weekBuckets[weekKey] = (shortDate, shortDate, item.tokens)
                }
            }
            return weekOrder.compactMap { key in
                guard let b = weekBuckets[key] else { return nil }
                let tip = b.firstShort == b.lastShort ? b.firstShort : "\(b.firstShort) ~ \(b.lastShort)"
                return .init(label: b.firstShort, tokens: b.tokens, tooltipLabel: tip)
            }
        }

        return parsed.map { item in
            let shortDate = item.date.count >= 10 ? String(item.date.suffix(5)) : item.date
            let isFuture = item.tokens == 0 && (todayIso.map { !item.date.isEmpty && item.date > $0 } ?? false)
            return .init(label: shortDate, tokens: item.tokens, tooltipLabel: item.date, isFuture: isFuture)
        }
    }

    static func capsuleText(for point: Point) -> String {
        let fullLabel = point.tooltipLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallbackLabel = point.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let prefix = fullLabel.isEmpty ? fallbackLabel : fullLabel
        if point.isFuture {
            if prefix.isEmpty {
                return L10n.t("menu_panel.chart.future", fallback: "未到达")
            }
            return L10n.t(
                "menu_panel.hover.future",
                ["label": prefix],
                fallback: "\(prefix) · 尚未到达"
            )
        }
        let tokens = InterfaceText.formatCompactTokens(point.tokens, formatSmallWithLocale: true)
        if prefix.isEmpty {
            return "\(tokens) Token"
        }
        return L10n.t(
            "menu_panel.hover.tokens",
            ["label": prefix, "tokens": tokens],
            fallback: "\(prefix) · \(tokens) Token"
        )
    }

    struct Point: Equatable {
        let label: String
        let tooltipLabel: String
        let tokens: Int
        let isFuture: Bool

        init(label: String, tokens: Int, tooltipLabel: String? = nil, isFuture: Bool = false) {
            self.label = label
            self.tooltipLabel = tooltipLabel ?? label
            self.tokens = tokens
            self.isFuture = isFuture
        }
    }
    private var fixedHeightConstraint: NSLayoutConstraint?
    private var minHeightConstraint: NSLayoutConstraint?
    private var maxHeightConstraint: NSLayoutConstraint?
    private var revealProgress: CGFloat = 1.0
    private let revealMotion = DesignMotion()
    private let hoverMotion = DesignMotion()
    private var animatedHoverX: CGFloat? = nil
    enum EmptyStateReason: Equatable {
        case noSessions
        case readFailed
        case trendUnavailable
    }

    var emptyStateReason: EmptyStateReason = .noSessions {
        didSet {
            if oldValue != emptyStateReason { needsDisplay = true }
        }
    }

    var onHoverPoint: ((Point?) -> Void)?
    var points: [Point] = [] {
        didSet {
            guard oldValue != points else { return }
            hoveredIndex = nil
            animatedHoverX = nil
            hoverMotion.cancel()
            let activeSummary = points.filter { $0.tokens > 0 }.prefix(8).map { "\($0.label): \(compactTokens($0.tokens))" }.joined(separator: ", ")
            let peak = points.map(\.tokens).max() ?? 0
            let peakText = peak > 0 ? L10n.t("component.chart.peak_tokens", ["tokens": compactTokens(peak)], fallback: "峰值 \(compactTokens(peak)) Token") : L10n.t("component.chart.no_usage", fallback: "当前时段无消耗")
            setAccessibilityHelp(activeSummary.isEmpty ? peakText : L10n.t("component.chart.detail_a11y", ["peak": peakText, "summary": activeSummary], fallback: "\(peakText)；时段明细：\(activeSummary)"))
            startRevealAnimation()
        }
    }
    private var hoverTrackingArea: NSTrackingArea?
    private var hoveredIndex: Int? = nil {
        didSet {
            if oldValue != hoveredIndex { needsDisplay = true }
        }
    }

    override init(frame frameRect: NSRect = .zero) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        let fixedH = heightAnchor.constraint(equalToConstant: 96)
        fixedH.isActive = true
        fixedHeightConstraint = fixedH
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
        setAccessibilityLabel(L10n.t("component.chart.bar_a11y", fallback: "Token 用量趋势柱状图"))
    }

    func setFixedHeight(_ height: CGFloat) {
        minHeightConstraint?.isActive = false
        maxHeightConstraint?.isActive = false
        if let fixedHeightConstraint {
            fixedHeightConstraint.constant = height
            fixedHeightConstraint.isActive = true
        } else {
            let fixedH = heightAnchor.constraint(equalToConstant: height)
            fixedH.isActive = true
            fixedHeightConstraint = fixedH
        }
    }

    func useFlexibleHeight(minHeight: CGFloat = 92, maxHeight: CGFloat? = nil) {
        fixedHeightConstraint?.isActive = false
        minHeightConstraint?.isActive = false
        maxHeightConstraint?.isActive = false
        let minH = heightAnchor.constraint(greaterThanOrEqualToConstant: minHeight)
        minH.isActive = true
        minHeightConstraint = minH
        if let maxHeight {
            let maxH = heightAnchor.constraint(lessThanOrEqualToConstant: maxHeight)
            maxH.isActive = true
            maxHeightConstraint = maxH
        }
        setContentHuggingPriority(NSLayoutConstraint.Priority(200), for: .vertical)
    }
    required init?(coder: NSCoder) { fatalError() }
    deinit {
        revealMotion.cancel()
        hoverMotion.cancel()
    }

    private func startRevealAnimation() {
        revealMotion.cancel()
        guard Design.shouldAnimate(in: self), points.contains(where: { $0.tokens > 0 }) else {
            revealProgress = 1.0
            alphaValue = 1.0
            needsDisplay = true
            return
        }
        revealProgress = 0.0
        alphaValue = 1.0
        revealMotion.animate(in: self, from: 0.0, to: 1.0, curve: .sweep, threshold: 0.01) { [weak self] val in
            self?.revealProgress = val
            self?.needsDisplay = true
        }
    }

    func resetHoverState() {
        hoverMotion.cancel()
        animatedHoverX = nil
        if hoveredIndex != nil {
            hoveredIndex = nil
            toolTip = nil
            onHoverPoint?(nil)
        }
    }

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            revealMotion.cancel()
            hoverMotion.cancel()
            revealProgress = 1.0
            resetHoverState()
        }
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = hoverTrackingArea { removeTrackingArea(area) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeAlways, .inVisibleRect], owner: self, userInfo: nil)
        hoverTrackingArea = area
        addTrackingArea(area)
    }

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        guard bounds.contains(pt), !points.isEmpty else {
            resetHoverState()
            return
        }
        let leftPad: CGFloat = axisGutter, rightPad: CGFloat = 6
        let usableWidth = max(40, bounds.width - leftPad - rightPad)
        let slotWidth = usableWidth / CGFloat(points.count)
        let idx = Int(floor((pt.x - leftPad) / slotWidth))
        if points.indices.contains(idx) {
            let targetX = leftPad + (CGFloat(idx) + 0.5) * slotWidth
            if hoveredIndex != idx {
                if let currentX = animatedHoverX, Design.shouldAnimate(in: self) {
                    hoverMotion.animate(in: self, from: currentX, to: targetX, curve: .hover, threshold: 0.5) { [weak self] val in
                        self?.animatedHoverX = val
                        self?.needsDisplay = true
                    }
                } else {
                    hoverMotion.cancel()
                    animatedHoverX = targetX
                }
                hoveredIndex = idx
            } else if animatedHoverX == nil {
                animatedHoverX = targetX
            }
            let item = points[idx]
            toolTip = nil
            onHoverPoint?(item)
        } else {
            resetHoverState()
        }
    }

    override var acceptsFirstResponder: Bool { !points.isEmpty }
    override var focusRingMaskBounds: NSRect { bounds }

    override func drawFocusRingMask() {
        NSBezierPath(roundedRect: bounds.insetBy(dx: 1, dy: 1), xRadius: 6, yRadius: 6).fill()
    }

    private func focusPoint(at index: Int) {
        guard points.indices.contains(index) else { return }
        let leftPad: CGFloat = axisGutter, rightPad: CGFloat = 6
        let usableWidth = max(40, bounds.width - leftPad - rightPad)
        let slotWidth = usableWidth / CGFloat(points.count)
        let targetX = leftPad + (CGFloat(index) + 0.5) * slotWidth
        hoverMotion.cancel()
        animatedHoverX = targetX
        hoveredIndex = index
        let item = points[index]
        let announcement = Self.capsuleText(for: item)
        setAccessibilityValue(announcement)
        NSAccessibility.post(element: self, notification: .valueChanged)
        onHoverPoint?(item)
    }

    override func becomeFirstResponder() -> Bool {
        let ok = super.becomeFirstResponder()
        if ok, !points.isEmpty {
            let initialIdx = points.firstIndex(where: { $0.tokens > 0 }) ?? 0
            focusPoint(at: initialIdx)
        }
        return ok
    }

    override func resignFirstResponder() -> Bool {
        let ok = super.resignFirstResponder()
        if ok {
            resetHoverState()
        }
        return ok
    }

    override func keyDown(with event: NSEvent) {
        guard !points.isEmpty else {
            super.keyDown(with: event)
            return
        }
        switch event.keyCode {
        case 123: // Left arrow
            let next = hoveredIndex.map { max(0, $0 - 1) } ?? (points.count - 1)
            focusPoint(at: next)
        case 124: // Right arrow
            let next = hoveredIndex.map { min(points.count - 1, $0 + 1) } ?? 0
            focusPoint(at: next)
        case 115: // Home
            focusPoint(at: 0)
        case 119: // End
            focusPoint(at: points.count - 1)
        case 53: // Escape
            if hoveredIndex != nil {
                resetHoverState()
            } else {
                super.keyDown(with: event)
            }
        default:
            super.keyDown(with: event)
        }
    }

    override func mouseExited(with event: NSEvent) {
        resetHoverState()
    }

    // F12: 纵轴左侧留白，放 0 / 峰值刻度；数据条整体右移但仍保留原有蓝柱样式与 108pt 高度。
    private let axisGutter: CGFloat = 46

    private func compactTokens(_ value: Int) -> String {
        InterfaceText.formatCompactTokens(value, formatSmallWithLocale: true)
    }

    override func draw(_ dirtyRect: NSRect) {
        let chartBottom: CGFloat = 20
        let chartTop: CGFloat = bounds.height - 6
        let chartHeight = max(20, chartTop - chartBottom)
        let leftPad = axisGutter
        let rightPad: CGFloat = 6
        let usableWidth = max(40, bounds.width - leftPad - rightPad)
        let axisAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .regular),
            .foregroundColor: Design.secondary
        ]

        guard !points.isEmpty else {
            let emptyStr: NSString
            switch emptyStateReason {
            case .readFailed:
                emptyStr = L10n.t("component.chart.read_failed", fallback: "用量数据读取失败，请点击重试") as NSString
            case .trendUnavailable:
                emptyStr = L10n.t("component.chart.trend_unavailable", fallback: "当前汇总暂无可用趋势分布") as NSString
            case .noSessions:
                emptyStr = L10n.t("component.chart.no_sessions", fallback: "暂无该时段会话记录") as NSString
            }
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12),
                .foregroundColor: Design.secondary
            ]
            let sz = emptyStr.size(withAttributes: attrs)
            emptyStr.draw(at: NSPoint(x: (bounds.width - sz.width) / 2, y: (bounds.height - sz.height) / 2), withAttributes: attrs)
            return
        }

        let peakVal = points.map(\.tokens).max() ?? 0
        guard peakVal > 0 else {
            let emptyStr = L10n.t("component.chart.no_distribution", fallback: "当前时段暂无消耗分布") as NSString
            let attrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 12),
                .foregroundColor: Design.secondary
            ]
            let sz = emptyStr.size(withAttributes: attrs)
            emptyStr.draw(at: NSPoint(x: (bounds.width - sz.width) / 2, y: (bounds.height - sz.height) / 2), withAttributes: attrs)
            return
        }

        // Baseline（仅在有真实数据时绘制 X 轴基线，空态保持纯净留白）
        let baseLine = NSBezierPath()
        baseLine.move(to: NSPoint(x: leftPad, y: chartBottom))
        baseLine.line(to: NSPoint(x: bounds.width - rightPad, y: chartBottom))
        designHairline(lightAlpha: 0.14, darkAlpha: 0.15).setStroke()
        baseLine.lineWidth = 0.85
        baseLine.stroke()
        let maxVal = max(peakVal, 1)

        // 纵轴刻度：默认保留 0 与峰值两个刻度；当图表纵向空间充裕（>= 88pt）时补充带明确数值标注的 50% 中位参考线。
        let peakText = compactTokens(maxVal) as NSString
        let peakSize = peakText.size(withAttributes: axisAttrs)
        peakText.draw(at: NSPoint(x: max(2, leftPad - 8 - peakSize.width), y: chartTop - peakSize.height), withAttributes: axisAttrs)

        let zeroText = "0" as NSString
        let zeroSize = zeroText.size(withAttributes: axisAttrs)
        zeroText.draw(at: NSPoint(x: max(2, leftPad - 8 - zeroSize.width), y: chartBottom - zeroSize.height / 2), withAttributes: axisAttrs)

        let peakLine = NSBezierPath()
        peakLine.move(to: NSPoint(x: leftPad, y: chartTop))
        peakLine.line(to: NSPoint(x: bounds.width - rightPad, y: chartTop))
        peakLine.setLineDash([3, 4], count: 2, phase: 0)
        designHairline().setStroke()
        peakLine.lineWidth = 0.8
        peakLine.stroke()

        if chartHeight >= 88 && maxVal >= 2 {
            let midY = round((chartBottom + chartTop) / 2.0)
            let midVal = Int(round(Double(maxVal) / 2.0))
            let midText = compactTokens(midVal) as NSString
            let midSize = midText.size(withAttributes: axisAttrs)
            let midLabelY = midY - midSize.height / 2.0
            if midLabelY > chartBottom + zeroSize.height * 0.6 && midLabelY + midSize.height < chartTop - peakSize.height - 2 {
                midText.draw(at: NSPoint(x: max(2, leftPad - 8 - midSize.width), y: midLabelY), withAttributes: axisAttrs)
                let midLine = NSBezierPath()
                midLine.move(to: NSPoint(x: leftPad, y: midY))
                midLine.line(to: NSPoint(x: bounds.width - rightPad, y: midY))
                midLine.setLineDash([3, 4], count: 2, phase: 0)
                designHairline(lightAlpha: 0.075, darkAlpha: 0.045).setStroke()
                midLine.lineWidth = 0.8
                midLine.stroke()
            }
        }

        let count = points.count
        let slotWidth = usableWidth / CGFloat(count)
        let maxBarW: CGFloat = count <= 8 ? 30 : 22
        let barWidth = min(maxBarW, max(1.0, min(slotWidth * 0.82, max(slotWidth < 4 ? slotWidth * 0.72 : 4, slotWidth * 0.62))))
        let labelAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedDigitSystemFont(ofSize: 9.5, weight: .regular),
            .foregroundColor: Design.secondary
        ]

        // U12: 24 小时图沿用整点步长；多日/周/月图按可用宽度采样并锚定首尾日期，彻底避免日期挤堆或末日缺失
        let minLabelGap: CGFloat = 10.0
        let isHourlySeries = count == 24 && points.allSatisfy { pt in
            pt.label.contains("时") || pt.label.hasSuffix("h") || pt.label.contains(":")
        }
        let hourlyStep: Int
        if usableWidth < 340 {
            hourlyStep = 6
        } else if usableWidth < 460 {
            hourlyStep = 4
        } else {
            hourlyStep = 3
        }

        var tickCandidateIndices = Set<Int>()
        var lastLabelDrawX: CGFloat = 0
        if isHourlySeries {
            for idx in 0..<count {
                let isStepMatch = (idx % hourlyStep == 0)
                let isLastPoint = (idx == count - 1)
                let isNearLast = (count - 1 - idx < hourlyStep / 2)
                if (isStepMatch && !isNearLast) || (isLastPoint && !isStepMatch) {
                    tickCandidateIndices.insert(idx)
                }
            }
        } else if count > 0 {
            let maxTicks = usableWidth < 360 ? 5 : (usableWidth < 520 ? 6 : 7)
            let targetTicks = min(count, maxTicks)
            if targetTicks <= 1 {
                tickCandidateIndices.insert(0)
            } else {
                for tIdx in 0..<targetTicks {
                    let mapped = Int(round(Double(tIdx) * Double(count - 1) / Double(targetTicks - 1)))
                    tickCandidateIndices.insert(max(0, min(count - 1, mapped)))
                }
            }
            let lastIdx = count - 1
            let lastCx = leftPad + (CGFloat(lastIdx) + 0.5) * slotWidth
            let lastNs = points[lastIdx].label as NSString
            let lastSz = lastNs.size(withAttributes: labelAttrs)
            lastLabelDrawX = max(2, min(bounds.width - lastSz.width - 2, lastCx - lastSz.width / 2))
        }

        var lastDrawnRight: CGFloat = -999.0
        let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        let baseSlotFill = NSColor.labelColor.withAlphaComponent(isDark ? 0.12 : 0.08)
        let cursorFill = NSColor.labelColor.withAlphaComponent(isDark ? 0.065 : 0.045)
        let normalGrad = NSGradient(starting: Design.blue.withAlphaComponent(0.72), ending: Design.blue)
        let hoverGrad = NSGradient(starting: Design.blue.withAlphaComponent(0.90), ending: Design.blue)

        for (idx, pt) in points.enumerated() {
            let cx = leftPad + (CGFloat(idx) + 0.5) * slotWidth
            let isHovered = (hoveredIndex == idx)

            // 0 柱位浅灰基槽；5h 精确短周期（桶数 <= 8）下为尚未到来的小时也绘制极浅虚线槽位，直观呈现本轮窗口进度
            if !pt.isFuture {
                let baseH: CGFloat = 2.5
                let baseRect = NSRect(x: cx - barWidth / 2, y: chartBottom + 1, width: barWidth, height: baseH)
                let basePath = NSBezierPath(roundedRect: baseRect, xRadius: min(1.25, barWidth / 2), yRadius: min(1.25, barWidth / 2))
                baseSlotFill.setFill()
                basePath.fill()
            } else if count <= 8 {
                let futureRect = NSRect(x: cx - barWidth / 2, y: chartBottom + 1.5, width: barWidth, height: 2.0)
                let futurePath = NSBezierPath(roundedRect: futureRect, xRadius: 1.0, yRadius: 1.0)
                NSColor.labelColor.withAlphaComponent(isDark ? 0.055 : 0.04).setFill()
                futurePath.fill()
            }

            // 悬停即时跟随微光光标
            if isHovered && !pt.isFuture {
                let cursorCenterX = animatedHoverX ?? cx
                let cursorW = min(max(barWidth + 14, 28), max(barWidth + 4, slotWidth * 0.88))
                let cursorRect = NSRect(x: cursorCenterX - cursorW / 2, y: chartBottom + 1, width: cursorW, height: chartHeight)
                let cursorPath = NSBezierPath(roundedRect: cursorRect, xRadius: 4, yRadius: 4)
                cursorFill.setFill()
                cursorPath.fill()
            }

            if !pt.isFuture && pt.tokens > 0 {
                let ratio = max(0.035, min(1, CGFloat(pt.tokens) / CGFloat(maxVal))) * revealProgress
                let h = chartHeight * ratio
                let r = min(3.0, barWidth / 2)
                let bx = cx - barWidth / 2
                let by = chartBottom + 1
                let bh = max(r, h)

                let barPath = NSBezierPath()
                barPath.move(to: NSPoint(x: bx, y: by))
                barPath.line(to: NSPoint(x: bx, y: by + bh - r))
                barPath.appendArc(withCenter: NSPoint(x: bx + r, y: by + bh - r), radius: r, startAngle: 180, endAngle: 90, clockwise: true)
                barPath.line(to: NSPoint(x: bx + barWidth - r, y: by + bh))
                barPath.appendArc(withCenter: NSPoint(x: bx + barWidth - r, y: by + bh - r), radius: r, startAngle: 90, endAngle: 0, clockwise: true)
                barPath.line(to: NSPoint(x: bx + barWidth, y: by))
                barPath.close()

                (isHovered ? hoverGrad : normalGrad)?.draw(in: barPath, angle: 90)
            }

            if tickCandidateIndices.contains(idx) {
                let ns = pt.label as NSString
                let sz = ns.size(withAttributes: labelAttrs)
                let drawX = max(2, min(bounds.width - sz.width - 2, cx - sz.width / 2))
                let isLastPoint = (idx == count - 1)
                let fitsBeforeLast = isHourlySeries || isLastPoint || (drawX + sz.width + minLabelGap <= lastLabelDrawX)
                if drawX >= lastDrawnRight + minLabelGap && fitsBeforeLast {
                    ns.draw(at: NSPoint(x: drawX, y: 3), withAttributes: labelAttrs)
                    lastDrawnRight = drawX + sz.width
                }
            }
        }

        // 柱体即时跟随数据胶囊（含完整日期与单位，无需外部额外增行导致卡片高度跳动）
        if let hIdx = hoveredIndex, points.indices.contains(hIdx) {
            let pt = points[hIdx]
            let cx = animatedHoverX ?? (leftPad + (CGFloat(hIdx) + 0.5) * slotWidth)
            let ratio = maxVal > 0 ? max(0.035, min(1, CGFloat(pt.tokens) / CGFloat(maxVal))) : 0
            let barH = (!pt.isFuture && pt.tokens > 0) ? chartHeight * ratio : 0
            let capStr = Self.capsuleText(for: pt) as NSString
            let capAttrs: [NSAttributedString.Key: Any] = [
                .font: NSFont.monospacedDigitSystemFont(ofSize: 10, weight: .semibold),
                .foregroundColor: NSColor.white
            ]
            let capSize = capStr.size(withAttributes: capAttrs)
            let capW = capSize.width + 12
            let capH: CGFloat = 18
            let minX = leftPad
            let maxX = max(minX, bounds.width - rightPad - capW)
            let capX = max(minX, min(maxX, cx - capW / 2))
            let capY = min(chartTop - capH, max(chartBottom + barH + 5, chartBottom + 12))
            let capRect = NSRect(x: capX, y: capY, width: capW, height: capH)
            let capPath = NSBezierPath(roundedRect: capRect, xRadius: capH / 2, yRadius: capH / 2)
            let isDark = effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            (isDark ? NSColor(white: 0.18, alpha: 0.94) : NSColor(white: 0.15, alpha: 0.88)).setFill()
            capPath.fill()
            (isDark ? NSColor.white.withAlphaComponent(0.18) : NSColor.black.withAlphaComponent(0.12)).setStroke()
            capPath.lineWidth = 0.5
            capPath.stroke()
            capStr.draw(at: NSPoint(x: capX + (capW - capSize.width) / 2, y: capY + (capH - capSize.height) / 2), withAttributes: capAttrs)
        }
    }
}

// MARK: - ModelDonutChartView (CoreGraphics Multi-Segment Donut Chart for Model Cost Share)
