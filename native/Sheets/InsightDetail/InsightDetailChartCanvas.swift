import Cocoa
import UniformTypeIdentifiers


// MARK: - Apple Stocks / Health Precision Interactive Chart View
final class InsightDetailChartCanvasView: NSView {

    struct CachedActivityCalendarData {
        let dayMap: [String: (requests: Int, tokens: Double)]
        let minDate: Date
        let maxDate: Date
        let rawSpanDays: Int
        let thresholds: [Double]
    }

    static let isoDayCalendar: Calendar = {
        var cal = Calendar(identifier: .gregorian)
        cal.firstWeekday = 2 // Monday
        return cal
    }()

    static let isoDayFormatter: DateFormatter = {
        let fmt = DateFormatter()
        fmt.calendar = isoDayCalendar
        fmt.locale = Locale(identifier: "en_US_POSIX")
        fmt.dateFormat = "yyyy-MM-dd"
        return fmt
    }()

    var cachedActivityCalendar: CachedActivityCalendarData?
    var cachedHeatmapThresholds: [Double] = [1, 2, 3, 4]

    var mode: Mode = .empty(message: "") {
        didSet {
            hoveredIndex = nil
            targetHighlightRect = nil
            animatedHighlightRect = nil
            targetCrosshairX = nil
            animatedCrosshairX = nil
            animatedHighlightAlpha = 0
            stopMotionTimer()
            rebuildModeCaches()
            onHoverChanged?(nil)
            needsDisplay = true
        }
    }

    private func rebuildModeCaches() {
        cachedActivityCalendar = nil
        cachedHeatmapThresholds = [1, 2, 3, 4]
        switch mode {
        case .heatmap(let matrix, _):
            cachedHeatmapThresholds = Self.quantileThresholds(positiveValues: matrix.flatMap { $0 })
        case .activityCalendar(let days, _):
            guard !days.isEmpty else { return }
            let fmt = Self.isoDayFormatter
            let cal = Self.isoDayCalendar
            var dayMap: [String: (requests: Int, tokens: Double)] = [:]
            dayMap.reserveCapacity(days.count)
            var minDate: Date?
            var maxDate: Date?
            for d in days {
                dayMap[d.date] = (d.requests, d.tokens)
                if let dt = fmt.date(from: d.date) {
                    if let curMin = minDate {
                        if dt < curMin { minDate = dt }
                    } else {
                        minDate = dt
                    }
                    if let curMax = maxDate {
                        if dt > curMax { maxDate = dt }
                    } else {
                        maxDate = dt
                    }
                }
            }
            guard let resolvedMin = minDate, let resolvedMax = maxDate else { return }
            let rawSpanDays = max(1, cal.dateComponents([.day], from: resolvedMin, to: resolvedMax).day ?? 1)
            let thresholds = Self.quantileThresholds(positiveValues: days.map(\.requests))
            cachedActivityCalendar = CachedActivityCalendarData(
                dayMap: dayMap,
                minDate: resolvedMin,
                maxDate: resolvedMax,
                rawSpanDays: rawSpanDays,
                thresholds: thresholds
            )
        default:
            break
        }
    }
    var onHoverChanged: ((InsightChartHoverPayload?) -> Void)?

    var hoveredIndex: Int? {
        didSet {
            if oldValue != hoveredIndex { needsDisplay = true }
        }
    }
    var hitTargets: [HitTarget] = []
    var lineSnapBounds: NSRect?
    var trackingArea: NSTrackingArea?

    // Subtle 120Hz Apple-style damped hover motion state (strictly respects Reduce Motion)
    var targetHighlightRect: NSRect?
    var animatedHighlightRect: NSRect?
    var targetCrosshairX: CGFloat?
    var animatedCrosshairX: CGFloat?
    var animatedHighlightAlpha: CGFloat = 0
    var targetHighlightAlpha: CGFloat = 0
    var motionTimer: Timer?
    var lastMotionTick: CFTimeInterval = 0

    override var isOpaque: Bool { false }
    override func viewDidChangeEffectiveAppearance() {
        super.viewDidChangeEffectiveAppearance()
        needsDisplay = true
    }

    deinit {
        motionTimer?.invalidate()
    }

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let trackingArea { removeTrackingArea(trackingArea) }
        let area = NSTrackingArea(
            rect: .zero,
            options: [.mouseMoved, .mouseEnteredAndExited, .activeInKeyWindow, .inVisibleRect],
            owner: self
        )
        trackingArea = area
        addTrackingArea(area)
    }

    override func mouseMoved(with event: NSEvent) {
        let pt = convert(event.locationInWindow, from: nil)
        if let found = resolveHit(at: pt) {
            hoveredIndex = found.itemIndex
            if let hr = found.highlightRect {
                targetHighlightRect = hr
                if animatedHighlightRect == nil { animatedHighlightRect = hr }
            } else {
                targetHighlightRect = nil
            }
            if let cx = found.crosshairX {
                targetCrosshairX = cx
                if animatedCrosshairX == nil { animatedCrosshairX = cx }
            } else {
                targetCrosshairX = nil
            }
            targetHighlightAlpha = 1.0
            startMotionTimerIfNeeded()
            onHoverChanged?(found.hover)
        } else {
            hoveredIndex = nil
            targetHighlightAlpha = 0.0
            startMotionTimerIfNeeded()
            onHoverChanged?(nil)
        }
    }

    override func mouseExited(with event: NSEvent) {
        hoveredIndex = nil
        targetHighlightAlpha = 0.0
        startMotionTimerIfNeeded()
        onHoverChanged?(nil)
    }

    override func draw(_ dirtyRect: NSRect) {
        hitTargets = []
        lineSnapBounds = nil
        guard bounds.width > 40, bounds.height > 40 else { return }

        if drawChartGroup1() { return }
        if drawChartGroup2() { return }
        if drawChartGroup3() { return }
        if drawChartGroup4() { return }
    }
}
