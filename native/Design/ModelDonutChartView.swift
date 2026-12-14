import Cocoa
final class ModelDonutChartView: NSView {
    struct Slice: Equatable {
        let model: String
        let usd: Double
        let tokens: Int
        let color: NSColor
        static func == (lhs: Slice, rhs: Slice) -> Bool {
            lhs.model == rhs.model && lhs.tokens == rhs.tokens && abs(lhs.usd - rhs.usd) < 1e-9
        }
    }
    private var revealProgress: CGFloat = 1.0
    private let revealMotion = DesignMotion()
    private let hoverMotion = DesignMotion()
    private var hoverTrackingArea: NSTrackingArea?
    private var hoveredSliceIndex: Int? = nil
    private var hoverEmphasis: CGFloat = 0.0
    var slices: [Slice] = [] {
        didSet {
            guard oldValue != slices else { return }
            hoveredSliceIndex = nil
            hoverEmphasis = 0.0
            startRevealAnimation()
        }
    }
    var totalUsd: Double = 0 {
        didSet {
            guard abs(oldValue - totalUsd) > 1e-9 else { return }
            needsDisplay = true
        }
    }

    override init(frame frameRect: NSRect = .zero) {
        super.init(frame: frameRect)
        translatesAutoresizingMaskIntoConstraints = false
        widthAnchor.constraint(equalToConstant: 104).isActive = true
        heightAnchor.constraint(equalToConstant: 104).isActive = true
        setAccessibilityElement(true)
        setAccessibilityRole(.image)
        setAccessibilityLabel(L10n.t("component.donut.a11y", fallback: "模型费用占比环图"))
    }
    required init?(coder: NSCoder) { fatalError() }
    deinit {
        revealMotion.cancel()
        hoverMotion.cancel()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let area = hoverTrackingArea { removeTrackingArea(area) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect], owner: self)
        hoverTrackingArea = area
        addTrackingArea(area)
    }

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        let center = NSPoint(x: bounds.midX, y: bounds.midY)
        let radius = min(bounds.width, bounds.height) / 2 - 8.5
        let dx = pt.x - center.x
        let dy = pt.y - center.y
        let dist = hypot(dx, dy)
        let validSlices = slices.filter { $0.usd > 0 }
        let sumUsd = validSlices.reduce(0.0) { $0 + $1.usd }
        guard sumUsd > 0, dist >= radius - 12 && dist <= radius + 12 else {
            clearHoveredSlice()
            return
        }
        // Convert atan2 angle (CCW from +X) into clockwise degrees starting from 90° (top)
        let degCCW = atan2(dy, dx) * 180.0 / .pi
        var cwFromTop = 90.0 - degCCW
        while cwFromTop < 0 { cwFromTop += 360.0 }
        while cwFromTop >= 360.0 { cwFromTop -= 360.0 }

        let layout = Self.computeSliceAngles(validSlices: validSlices, sumUsd: sumUsd)
        let halfGap: CGFloat = validSlices.count > 1 ? 1.5 : 0.0
        var hitIndex: Int? = nil
        for (idx, item) in layout.enumerated() {
            if cwFromTop >= item.startCW - halfGap && cwFromTop <= item.startCW + item.sweep + halfGap {
                hitIndex = idx
                break
            }
        }
        if let hitIndex {
            if hoveredSliceIndex != hitIndex {
                hoveredSliceIndex = hitIndex
                hoverMotion.animate(in: self, from: hoverEmphasis, to: 1.0, curve: .hover) { [weak self] val in
                    self?.hoverEmphasis = val
                    self?.needsDisplay = true
                }
            }
        } else {
            clearHoveredSlice()
        }
    }

    override func mouseExited(with event: NSEvent) {
        clearHoveredSlice()
    }

    static func computeSliceAngles(validSlices: [Slice], sumUsd: Double) -> [(startCW: CGFloat, sweep: CGFloat)] {
        guard !validSlices.isEmpty, sumUsd > 0 else { return [] }
        if validSlices.count == 1 {
            return [(startCW: 0, sweep: 360.0)]
        }
        let count = validSlices.count
        let gap: CGFloat = 3.0
        let minSweep: CGFloat = 2.0
        let available = max(CGFloat(count) * minSweep, 360.0 - gap * CGFloat(count))
        var sweeps = validSlices.map { CGFloat($0.usd / sumUsd) * available }
        var fixed = Array(repeating: false, count: count)
        while true {
            var deficit: CGFloat = 0
            var flexSum: CGFloat = 0
            for i in 0..<count where !fixed[i] {
                if sweeps[i] < minSweep {
                    deficit += (minSweep - sweeps[i])
                    sweeps[i] = minSweep
                    fixed[i] = true
                } else {
                    flexSum += sweeps[i]
                }
            }
            if deficit <= 0.0001 || flexSum <= 0.0001 { break }
            let scale = max(0, (flexSum - deficit) / flexSum)
            for i in 0..<count where !fixed[i] {
                sweeps[i] *= scale
            }
        }
        var out: [(startCW: CGFloat, sweep: CGFloat)] = []
        var cursorCW: CGFloat = 0
        for s in sweeps {
            out.append((startCW: cursorCW, sweep: s))
            cursorCW += s + gap
        }
        return out
    }

    private func clearHoveredSlice() {
        guard hoveredSliceIndex != nil else { return }
        hoveredSliceIndex = nil
        hoverMotion.animate(in: self, from: hoverEmphasis, to: 0.0, curve: .hover) { [weak self] val in
            self?.hoverEmphasis = val
            self?.needsDisplay = true
        }
    }

    private func startRevealAnimation() {
        revealMotion.cancel()
        guard Design.shouldAnimate(in: self), slices.contains(where: { $0.usd > 0 }) else {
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

    override func viewDidMoveToWindow() {
        super.viewDidMoveToWindow()
        if window == nil {
            revealMotion.cancel()
            hoverMotion.cancel()
            hoveredSliceIndex = nil
            hoverEmphasis = 0.0
            revealProgress = 1.0
            alphaValue = 1.0
        }
    }

    /// 使用最大余额法将各片占比分配为整数百分比，避免独立四舍五入合计出现 101% / 99%。
    /// - 极小非零片（原始占比 < 0.5%）返回 0（由调用方渲染为 `<1%`），其余各片按余额降序分配凑满目标整数和。
    static func allocateRoundedPercentages(values: [Double], total: Double) -> [Int] {
        guard !values.isEmpty, total > 0 else {
            return Array(repeating: 0, count: values.count)
        }
        let raw = values.map { max(0.0, ($0 / total) * 100.0) }
        let rawSum = raw.reduce(0.0, +)
        let targetTotal = min(100, Int(round(rawSum)))
        var floors = raw.map { val -> Int in
            if val > 0 && val < 0.5 { return 0 }
            return Int(floor(val))
        }
        var remainder = targetTotal - floors.reduce(0, +)
        if remainder > 0 {
            let ranked = raw.indices
                .filter { raw[$0] >= 0.5 }
                .sorted { lhs, rhs in
                    let fl = raw[lhs] - floor(raw[lhs])
                    let fr = raw[rhs] - floor(raw[rhs])
                    if abs(fl - fr) > 1e-9 { return fl > fr }
                    return values[lhs] > values[rhs]
                }
            if !ranked.isEmpty {
                var i = 0
                while remainder > 0 && i < ranked.count {
                    floors[ranked[i]] += 1
                    remainder -= 1
                    i += 1
                }
            }
        } else if remainder < 0 {
            let ranked = raw.indices
                .filter { floors[$0] > 1 }
                .sorted { lhs, rhs in
                    let fl = raw[lhs] - floor(raw[lhs])
                    let fr = raw[rhs] - floor(raw[rhs])
                    if abs(fl - fr) > 1e-9 { return fl < fr }
                    return values[lhs] < values[rhs]
                }
            var i = 0
            while remainder < 0 && i < ranked.count {
                floors[ranked[i]] -= 1
                remainder += 1
                i += 1
            }
        }
        return floors
    }

    override func draw(_ dirtyRect: NSRect) {
        let center = NSPoint(x: bounds.midX, y: bounds.midY)
        let radius = min(bounds.width, bounds.height) / 2 - 8.5
        let lineWidth: CGFloat = 8.5

        // Background track ring
        let track = NSBezierPath()
        track.appendArc(withCenter: center, radius: radius, startAngle: 0, endAngle: 360)
        track.lineWidth = lineWidth
        Design.track.setStroke()
        track.stroke()

        let validSlices = slices.filter { $0.usd > 0 }
        let sumUsd = validSlices.reduce(0.0) { $0 + $1.usd }
        let layout = Self.computeSliceAngles(validSlices: validSlices, sumUsd: sumUsd)

        if sumUsd > 0 {
            for (idx, slice) in validSlices.enumerated() where idx < layout.count {
                let isSliceHovered = (hoveredSliceIndex == idx)
                let startAngle: CGFloat = 90.0 - layout[idx].startCW * revealProgress
                let effectiveSweep = layout[idx].sweep * revealProgress
                let endAngle = startAngle - effectiveSweep
                let sliceRadius = isSliceHovered ? (radius + 1.2 * hoverEmphasis) : radius
                let sliceWidth = isSliceHovered ? (lineWidth + 2.2 * hoverEmphasis) : lineWidth
                let arc = NSBezierPath()
                arc.appendArc(withCenter: center, radius: sliceRadius, startAngle: startAngle, endAngle: endAngle, clockwise: true)
                arc.lineWidth = sliceWidth
                arc.lineCapStyle = .butt
                let alpha: CGFloat = (hoveredSliceIndex == nil || isSliceHovered) ? 1.0 : max(0.45, 1.0 - 0.50 * hoverEmphasis)
                slice.color.withAlphaComponent(alpha).setStroke()
                arc.stroke()
            }
        }

        // Center text - optically and mathematically centered vertically
        let activeUsd: Double
        let subLabelString: String
        if let hIdx = hoveredSliceIndex, validSlices.indices.contains(hIdx), sumUsd > 0 {
            let hSlice = validSlices[hIdx]
            activeUsd = hSlice.usd
            let effectiveTotal = max(totalUsd, sumUsd)
            let pcts = Self.allocateRoundedPercentages(values: validSlices.map(\.usd), total: effectiveTotal)
            let pct = pcts.indices.contains(hIdx) ? pcts[hIdx] : Int(round((hSlice.usd / effectiveTotal) * 100.0))
            let pctText = (hSlice.usd > 0 && pct == 0) ? "<1" : "\(pct)"
            subLabelString = L10n.t("component.donut.share_pct", ["pct": pctText], fallback: "占比 \(pctText)%")
        } else {
            activeUsd = totalUsd
            subLabelString = L10n.t("component.donut.equivalent_bill", fallback: "等效账单")
        }

        let usdText = InterfaceText.formatCompactUsd(activeUsd) as NSString
        let maxCenterW = max(40, (radius - lineWidth / 2.0) * 1.46)
        var mainSize: CGFloat = 15.0
        var mainAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedDigitSystemFont(ofSize: mainSize, weight: .bold),
            .foregroundColor: NSColor.labelColor
        ]
        while mainSize > 10.0 && usdText.size(withAttributes: mainAttrs).width > maxCenterW {
            mainSize -= 0.5
            mainAttrs[.font] = NSFont.monospacedDigitSystemFont(ofSize: mainSize, weight: .bold)
        }
        let subText = subLabelString as NSString
        var subSize: CGFloat = 10.0
        var subAttrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.systemFont(ofSize: subSize, weight: .medium),
            .foregroundColor: NSColor.secondaryLabelColor
        ]
        while subSize > 8.0 && subText.size(withAttributes: subAttrs).width > maxCenterW {
            subSize -= 0.5
            subAttrs[.font] = NSFont.systemFont(ofSize: subSize, weight: .medium)
        }
        let mSz = usdText.size(withAttributes: mainAttrs)
        let sSz = subText.size(withAttributes: subAttrs)
        let gapBetween: CGFloat = 3.0
        let totalH = mSz.height + gapBetween + sSz.height
        let bottomY = center.y - (totalH / 2)

        subText.draw(at: NSPoint(x: center.x - sSz.width / 2, y: bottomY), withAttributes: subAttrs)
        usdText.draw(at: NSPoint(x: center.x - mSz.width / 2, y: bottomY + sSz.height + gapBetween), withAttributes: mainAttrs)
    }
}
