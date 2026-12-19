import Cocoa
import QuartzCore
import OSLog

enum PerformanceSignpost {
    static let signposter = OSSignposter(subsystem: "local.gravitybox.app", category: "Performance")
    static func begin(_ name: StaticString) -> OSSignpostIntervalState {
        signposter.beginInterval(name, id: signposter.makeSignpostID())
    }
    static func end(_ name: StaticString, _ state: OSSignpostIntervalState) {
        signposter.endInterval(name, state)
    }
}

// The approved standalone preview is the visual contract. Native system surfaces keep OS behavior.
enum Design {
    /// Density roles, not a mandate to make menu cards and full pages equally spacious.
    enum Spacing {
        static let standard: CGFloat = 12
        static let roomy: CGFloat = 14
        static let page: CGFloat = 10
    }
    enum Radius {
        static let shell: CGFloat = 15
        static let card: CGFloat = 14
        static let medium: CGFloat = 12
        static let popover: CGFloat = 11
        static let navItem: CGFloat = 10
        static let control: CGFloat = 8.0
        static let controlCompact: CGFloat = 7.5
        static let controlInner: CGFloat = 6.0
        static let badge: CGFloat = 5.5
    }
    /// Low-saturation glass-tinted category icon palette (Apple HIG calm restraint).
    enum GlassIconTone {
        case blue
        case teal
        case indigo
        case emerald
        case amber
        case slate

        var color: NSColor {
            switch self {
            case .blue: return Design.color(0x256FE0, 0x5AA9FF)
            case .teal: return Design.color(0x16888A, 0x4CC9C8)
            case .indigo: return Design.color(0x525EE0, 0x8A94FF)
            case .emerald: return Design.color(0x218C5B, 0x4CD495)
            case .amber: return Design.color(0xC07318, 0xF0A94B)
            case .slate: return Design.color(0x636B78, 0x9CA3AF)
            }
        }
    }
    static func shouldAnimate(in view: NSView?) -> Bool {
        DesignMotion.defaultShouldAnimate(in: view)
    }
    static func color(_ light: UInt32, _ dark: UInt32) -> NSColor {
        NSColor(name: nil) { appearance in
            let n = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? dark : light
            return NSColor(srgbRed: CGFloat((n >> 16) & 255)/255, green: CGFloat((n >> 8) & 255)/255, blue: CGFloat(n & 255)/255, alpha: 1)
        }
    }
    static let dangerText = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? .systemRed
            : NSColor(srgbRed: 185.0 / 255.0, green: 28.0 / 255.0, blue: 28.0 / 255.0, alpha: 1.0)
    }
    static let warningText = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? .systemOrange
            : NSColor(srgbRed: 180.0 / 255.0, green: 83.0 / 255.0, blue: 9.0 / 255.0, alpha: 1.0)
    }
    static func dynamicAlpha(_ base: NSColor, _ lightAlpha: CGFloat, _ darkAlpha: CGFloat? = nil) -> NSColor {
        let darkValue = darkAlpha ?? lightAlpha
        return NSColor(name: nil) { appearance in
            var resolved: NSColor = base
            appearance.performAsCurrentDrawingAppearance {
                resolved = base.withAlphaComponent(
                    appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? darkValue : lightAlpha
                )
            }
            return resolved
        }
    }
    static var shouldReduceTransparency: Bool {
        NSWorkspace.shared.accessibilityDisplayShouldReduceTransparency
    }
    static let background = color(0xF3F5F9, 0x1D1E22)
    static let card = NSColor(name: nil) { appearance in
        let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
        if Design.shouldReduceTransparency {
            return isDark
                ? NSColor(srgbRed: 37.0/255.0, green: 38.0/255.0, blue: 44.0/255.0, alpha: 0.96)
                : NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.96)
        }
        return isDark
            ? NSColor(srgbRed: 14.0/255.0, green: 17.0/255.0, blue: 24.0/255.0, alpha: 0.34)
            : NSColor(srgbRed: 1.0, green: 1.0, blue: 1.0, alpha: 0.66)
    }
    static let subcard = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.045)
            : NSColor(srgbRed: 0.06, green: 0.09, blue: 0.16, alpha: 0.042)
    }
    static let track = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.115)
            : NSColor(srgbRed: 0.08, green: 0.12, blue: 0.22, alpha: 0.10)
    }
    static let primary = color(0x1D1D1F, 0xF2F2F7)
    static let text = primary
    static let secondary = color(0x525763, 0xA2A7B5)
    static let border = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor.white.withAlphaComponent(0.085)
            : NSColor(srgbRed: 0.08, green: 0.12, blue: 0.22, alpha: 0.075)
    }
    static func cardShadow() -> NSShadow {
        let shadow = NSShadow()
        shadow.shadowColor = NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.clear
                : NSColor(srgbRed: 0.04, green: 0.08, blue: 0.16, alpha: 0.042)
        }
        shadow.shadowOffset = NSSize(width: 0, height: -1.5)
        shadow.shadowBlurRadius = 6.0
        return shadow
    }
    static func drawCardTopSheen(in rect: NSRect, cornerRadius: CGFloat, isDark: Bool) {
        let innerRect = rect.insetBy(dx: 0.5, dy: 0.5)
        guard innerRect.width > 2 && innerRect.height > 2 else { return }
        let r = max(1, cornerRadius - 0.5)
        guard let gctx = NSGraphicsContext.current else { return }
        let ctx = gctx.cgContext
        ctx.saveGState()
        let cgPath = CGPath(roundedRect: innerRect, cornerWidth: r, cornerHeight: r, transform: nil)
        ctx.addPath(cgPath)
        ctx.setLineWidth(isDark ? 0.5 : 0.75)
        ctx.replacePathWithStrokedPath()
        ctx.clip()

        let topColor = isDark
            ? NSColor.white.withAlphaComponent(0.075)
            : NSColor.white.withAlphaComponent(0.62)
        let fadeColor = NSColor.white.withAlphaComponent(0.0)
        if let grad = NSGradient(colors: [topColor, fadeColor], atLocations: [0.0, 0.28], colorSpace: .sRGB) {
            let isFlipped = gctx.isFlipped
            let startPt = NSPoint(x: innerRect.midX, y: isFlipped ? innerRect.minY : innerRect.maxY)
            let endPt = NSPoint(x: innerRect.midX, y: isFlipped ? innerRect.maxY : innerRect.minY)
            grad.draw(from: startPt, to: endPt, options: [])
        }
        ctx.restoreGState()
    }
    static func floatingShellShadow() -> NSShadow {
        let shadow = NSShadow()
        shadow.shadowColor = NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
                ? NSColor.black.withAlphaComponent(0.42)
                : NSColor(srgbRed: 0.05, green: 0.08, blue: 0.18, alpha: 0.085)
        }
        shadow.shadowOffset = NSSize(width: 0, height: -2.5)
        shadow.shadowBlurRadius = 12.0
        return shadow
    }
    static func drawSpecularBevel(in rect: NSRect, cornerRadius: CGFloat, isDark: Bool) {
        let innerRect = rect.insetBy(dx: 0.5, dy: 0.5)
        guard innerRect.width > 2 && innerRect.height > 2 else { return }
        let r = max(1, cornerRadius - 0.5)
        guard let gctx = NSGraphicsContext.current else { return }
        let ctx = gctx.cgContext
        ctx.saveGState()
        let cgPath = CGPath(roundedRect: innerRect, cornerWidth: r, cornerHeight: r, transform: nil)
        ctx.addPath(cgPath)
        ctx.setLineWidth(isDark ? 0.75 : 0.85)
        ctx.replacePathWithStrokedPath()
        ctx.clip()

        let topColor = isDark
            ? NSColor.white.withAlphaComponent(0.185)
            : NSColor.white.withAlphaComponent(0.92)
        let midColor = isDark
            ? NSColor.white.withAlphaComponent(0.055)
            : NSColor.white.withAlphaComponent(0.40)
        let bottomColor = isDark
            ? NSColor.white.withAlphaComponent(0.02)
            : NSColor.white.withAlphaComponent(0.12)

        if let grad = NSGradient(colors: [topColor, midColor, bottomColor], atLocations: [0.0, 0.42, 1.0], colorSpace: .sRGB) {
            let isFlipped = gctx.isFlipped
            let startPt = NSPoint(x: innerRect.midX, y: isFlipped ? innerRect.minY : innerRect.maxY)
            let endPt = NSPoint(x: innerRect.midX, y: isFlipped ? innerRect.maxY : innerRect.minY)
            grad.draw(from: startPt, to: endPt, options: [])
        }
        ctx.restoreGState()
    }
    static let blue = color(0x0064DC, 0x0A84FF)
    static let activeBlue = NSColor(name: nil) { appearance in
        appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0.38, green: 0.68, blue: 1.0, alpha: 1.0)
            : blue
    }
    static let inactivePill = color(0x4A638C, 0x8CA6D6)
    static let inactivePillFill = NSColor(name: nil) {
        $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0.34, green: 0.52, blue: 0.84, alpha: 0.14)
            : NSColor(srgbRed: 0.918, green: 0.942, blue: 0.982, alpha: 0.95)
    }
    static let inactivePillBorder = NSColor(name: nil) {
        $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            ? NSColor(srgbRed: 0.46, green: 0.66, blue: 0.96, alpha: 0.22)
            : NSColor(srgbRed: 0.24, green: 0.45, blue: 0.78, alpha: 0.18)
    }
    static let popoverCardBackground = NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor.white.withAlphaComponent(0.082) : NSColor.white.withAlphaComponent(0.88) }
    static let popoverCardBorder = NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor.white.withAlphaComponent(0.09) : NSColor.black.withAlphaComponent(0.062) }
    static let popoverFooterBackground = NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor.white.withAlphaComponent(0.025) : NSColor.white.withAlphaComponent(0.38) }
    static let menuSegmentAccent = NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor(srgbRed: 0.44, green: 0.72, blue: 1.0, alpha: 1.0) : Design.blue }
    static let chartTooltipFill = NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor(white: 0.18, alpha: 0.94) : NSColor(white: 0.15, alpha: 0.88) }
    static let chartTooltipBorder = NSColor(name: nil) { $0.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua ? NSColor.white.withAlphaComponent(0.18) : NSColor.black.withAlphaComponent(0.12) }

    static func isInPopover(_ view: NSView?) -> Bool {
        if view?.window?.className.contains("Popover") == true { return true }
        var cur = view?.superview
        while let v = cur {
            if let vev = v as? NSVisualEffectView, vev.material == .popover { return true }
            cur = v.superview
        }
        return false
    }

    private static var cachedAppIcon: NSImage?
    private static var cachedBrandMark: NSImage?
    static func appIconImage() -> NSImage? {
        if let cached = cachedAppIcon { return cached }
        var candidates: [URL] = []
        if let res = Bundle.main.resourceURL {
            candidates.append(res.appendingPathComponent("AppIcon.icns"))
            candidates.append(res.appendingPathComponent("master-1024.png"))
        }
        if let envPath = ProcessInfo.processInfo.environment["GRAVITYBOX_UI_RESOURCES"] {
            let envURL = URL(fileURLWithPath: envPath)
            candidates.append(envURL.appendingPathComponent("AppIcon.icns"))
            candidates.append(envURL.appendingPathComponent("master-1024.png"))
        }
        let cwd = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        candidates.append(cwd.appendingPathComponent("assets/AppIcon.icns"))
        candidates.append(cwd.appendingPathComponent("assets/master-1024.png"))
        for url in candidates {
            if let img = NSImage(contentsOf: url) {
                img.isTemplate = false
                cachedAppIcon = img
                return img
            }
        }
        return NSApp?.applicationIconImage
    }

    /// Extracts the transparent rainbow double-arch mark from AppIcon without the white squircle background or white edge halo.
    static func brandMarkImage() -> NSImage? {
        if let cached = cachedBrandMark { return cached }
        guard let src = appIconImage() else { return nil }
        let dim = 256
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue
        var pixels = [UInt8](repeating: 0, count: dim * dim * 4)
        let rendered: Bool = pixels.withUnsafeMutableBytes { ptr in
            guard let base = ptr.baseAddress,
                  let ctx = CGContext(data: base, width: dim, height: dim, bitsPerComponent: 8, bytesPerRow: dim * 4, space: colorSpace, bitmapInfo: bitmapInfo) else {
                return false
            }
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
            src.draw(in: NSRect(x: 0, y: 0, width: dim, height: dim), from: .zero, operation: .copy, fraction: 1.0)
            NSGraphicsContext.restoreGraphicsState()
            return true
        }
        guard rendered else { return src }

        let minBound = Int(Double(dim) * 0.19)
        let maxBound = Int(Double(dim) * 0.81)
        var cropMinX = dim, cropMinY = dim, cropMaxX = 0, cropMaxY = 0

        for y in 0..<dim {
            for x in 0..<dim {
                let idx = (y * dim + x) * 4
                guard x >= minBound && x <= maxBound && y >= minBound && y <= maxBound, pixels[idx + 3] > 200 else {
                    pixels[idx] = 0; pixels[idx + 1] = 0; pixels[idx + 2] = 0; pixels[idx + 3] = 0
                    continue
                }
                let r = Double(pixels[idx]) / 255.0
                let g = Double(pixels[idx + 1]) / 255.0
                let b = Double(pixels[idx + 2]) / 255.0
                let minC = min(r, min(g, b))
                let maxC = max(r, max(g, b))
                let sat = maxC - minC
                // White squircle background has minC > 0.93 and sat < 0.04; rainbow arch has strong color & lower minC.
                let rawAlpha = max((0.94 - minC) / 0.36, sat * 1.65)
                let alpha = min(1.0, max(0.0, rawAlpha))
                if alpha < 0.04 {
                    pixels[idx] = 0; pixels[idx + 1] = 0; pixels[idx + 2] = 0; pixels[idx + 3] = 0
                } else {
                    // Un-premultiply white background to eliminate any white fringe on dark backgrounds
                    let bgWeight = 1.0 - alpha
                    let pureR = min(1.0, max(0.0, (r - bgWeight) / alpha))
                    let pureG = min(1.0, max(0.0, (g - bgWeight) / alpha))
                    let pureB = min(1.0, max(0.0, (b - bgWeight) / alpha))
                    pixels[idx] = UInt8(round(pureR * alpha * 255.0))
                    pixels[idx + 1] = UInt8(round(pureG * alpha * 255.0))
                    pixels[idx + 2] = UInt8(round(pureB * alpha * 255.0))
                    pixels[idx + 3] = UInt8(round(alpha * 255.0))
                    if alpha > 0.12 {
                        if x < cropMinX { cropMinX = x }
                        if x > cropMaxX { cropMaxX = x }
                        if y < cropMinY { cropMinY = y }
                        if y > cropMaxY { cropMaxY = y }
                    }
                }
            }
        }

        let outImage: CGImage? = pixels.withUnsafeMutableBytes { ptr in
            guard let base = ptr.baseAddress,
                  let ctx = CGContext(data: base, width: dim, height: dim, bitsPerComponent: 8, bytesPerRow: dim * 4, space: colorSpace, bitmapInfo: bitmapInfo) else {
                return nil
            }
            return ctx.makeImage()
        }
        guard let fullCG = outImage else { return src }
        if cropMaxX > cropMinX && cropMaxY > cropMinY {
            let bw = cropMaxX - cropMinX + 1
            let bh = cropMaxY - cropMinY + 1
            let side = max(bw, bh) + 8
            let cx = (cropMinX + cropMaxX) / 2
            let cy = (cropMinY + cropMaxY) / 2
            let rx = max(0, min(dim - side, cx - side / 2))
            // CGImage cropping uses top-left origin whereas CGContext bitmap buffer row 0 is top
            let ry = max(0, min(dim - side, cy - side / 2))
            if let cropped = fullCG.cropping(to: CGRect(x: rx, y: ry, width: side, height: side)) {
                let result = NSImage(cgImage: cropped, size: NSSize(width: 64, height: 64))
                result.isTemplate = false
                cachedBrandMark = result
                return result
            }
        }
        let result = NSImage(cgImage: fullCG, size: NSSize(width: 64, height: 64))
        result.isTemplate = false
        cachedBrandMark = result
        return result
    }
    private static var activePopUpMenuDepth: Int = 0
    static var isTrackingPopUpMenu: Bool { activePopUpMenuDepth > 0 }
    static let popUpMenuDidCloseNotification = Notification.Name("GravityBox.DesignPopUpMenuDidClose")

    static func activateApplicationForcingFront() {
        #if !NATIVE_UI_TEST
        // Intentionally keep forced activation; bare cooperative activation is forbidden by SshWaveAndPrivacySuite
        // so menu bar / accessory activation reliably brings windows to the front across spaces.
        NSApp.activate(ignoringOtherApps: true)
        #endif
    }

    static func popUpOrigin(below anchor: NSView, spacing: CGFloat = 6) -> NSPoint {
        let yOffset = anchor.isFlipped ? (anchor.bounds.maxY + spacing) : (anchor.bounds.minY - spacing)
        return NSPoint(x: 0, y: yOffset)
    }

    static func isTrackedPopUpContainerWindow(_ window: NSWindow, excluding hostWindow: NSWindow) -> Bool {
        guard window.isVisible, window !== hostWindow else { return false }
        guard window.level.rawValue >= NSWindow.Level.popUpMenu.rawValue else { return false }
        let className = window.className
        if className.contains("StatusBar") { return false }
        // Liquid Glass menus render inside a child _NSGlassEffectWindow owned by NSPopupMenuWindow;
        // attach the container window so both move into the host window's space together.
        if className.contains("Glass") && window.parent != nil { return false }
        return className.contains("Popup") || className.contains("Menu") || window.parent == nil
    }

    @discardableResult
    static func anchorTrackedPopUpWindows(
        to hostWindow: NSWindow,
        in windows: [NSWindow] = NSApp.windows,
        alreadyAnchored: inout [NSWindow]
    ) -> [NSWindow] {
        var newlyAnchored: [NSWindow] = []
        for candidate in windows {
            guard isTrackedPopUpContainerWindow(candidate, excluding: hostWindow) else { continue }
            guard !alreadyAnchored.contains(where: { $0 === candidate }) else { continue }
            let targetLevel = NSWindow.Level(rawValue: max(candidate.level.rawValue, NSWindow.Level.popUpMenu.rawValue))
            let childLevels = (candidate.childWindows ?? []).map {
                ($0, NSWindow.Level(rawValue: max($0.level.rawValue, NSWindow.Level.popUpMenu.rawValue)))
            }
            if let existingParent = candidate.parent, existingParent !== hostWindow {
                existingParent.removeChildWindow(candidate)
            }
            if candidate.parent === hostWindow {
                // Re-attach once so WindowServer synchronizes child windows (e.g. _NSGlassEffectWindow) onto hostWindow's active space.
                hostWindow.removeChildWindow(candidate)
            }
            hostWindow.addChildWindow(candidate, ordered: .above)
            if candidate.level != targetLevel {
                candidate.level = targetLevel
            }
            for (child, childLevel) in childLevels where child.level != childLevel {
                child.level = childLevel
            }
            alreadyAnchored.append(candidate)
            newlyAnchored.append(candidate)
        }
        return newlyAnchored
    }

    static func detachTrackedPopUpWindows(_ windows: [NSWindow], from hostWindow: NSWindow?) {
        guard let hostWindow else { return }
        for popupWindow in windows where popupWindow.parent === hostWindow {
            hostWindow.removeChildWindow(popupWindow)
        }
    }

    static func popUpMenu(_ menu: NSMenu, below anchor: NSView, spacing: CGFloat = 6, matchAnchorWidth: Bool = false) {
        if matchAnchorWidth {
            menu.minimumWidth = max(menu.minimumWidth, anchor.bounds.width)
        }
        let hostWindow = anchor.window
        #if !NATIVE_UI_TEST
        if let panel = hostWindow as? MenuFloatingPanel {
            if !panel.isKeyWindow {
                panel.makeKey()
            }
        } else if let hostWindow, hostWindow.canBecomeKey {
            if !NSApp.isActive {
                activateApplicationForcingFront()
            }
            if !hostWindow.isKeyWindow {
                hostWindow.makeKeyAndOrderFront(nil)
            }
        }
        #else
        if let panel = hostWindow as? MenuFloatingPanel, !panel.isKeyWindow {
            panel.makeKey()
        }
        #endif
        var isTrackingThisMenu = true
        var anchoredPopUpWindows: [NSWindow] = []
        var trackingObserver: NSObjectProtocol?
        if let hostWindow {
            trackingObserver = NotificationCenter.default.addObserver(
                forName: NSMenu.didBeginTrackingNotification,
                object: nil,
                queue: .main
            ) { [weak hostWindow] _ in
                DispatchQueue.main.async {
                    guard isTrackingThisMenu, let hostWindow, hostWindow.isVisible else { return }
                    _ = anchorTrackedPopUpWindows(to: hostWindow, alreadyAnchored: &anchoredPopUpWindows)
                }
            }
        }
        activePopUpMenuDepth += 1
        defer {
            isTrackingThisMenu = false
            if let trackingObserver {
                NotificationCenter.default.removeObserver(trackingObserver)
            }
            detachTrackedPopUpWindows(anchoredPopUpWindows, from: hostWindow)
            activePopUpMenuDepth = max(0, activePopUpMenuDepth - 1)
            if let panel = anchor.window as? MenuFloatingPanel, panel.isVisible {
                panel.makeKey()
                DispatchQueue.main.async { [weak panel] in
                    guard let panel, panel.isVisible else { return }
                    panel.makeKey()
                }
            }
            if activePopUpMenuDepth == 0 {
                NotificationCenter.default.post(name: popUpMenuDidCloseNotification, object: nil)
            }
        }
        menu.popUp(positioning: nil, at: popUpOrigin(below: anchor, spacing: spacing), in: anchor)
    }

    static func fittedPopUpWidth(_ popup: NSPopUpButton, minimum: CGFloat? = nil, maxWidth: CGFloat? = nil) -> CGFloat {
        let isSmall = popup.controlSize == .small
        let fontSize: CGFloat = isSmall ? 11.5 : 12
        let drawFont = NSFont.systemFont(ofSize: fontSize, weight: .medium)
        let popUpCell = popup.cell as? DesignPopUpCell
        let fitsSelectedOnly = popUpCell?.fitsSelectedTitleOnly == true
        let itemTitles: [String]
        if popup.pullsDown {
            itemTitles = [popup.title]
        } else if fitsSelectedOnly {
            itemTitles = [popup.selectedItem?.title ?? popup.title]
        } else {
            itemTitles = (popup.menu?.items ?? []).filter { !$0.isSeparatorItem }.map(\.title)
        }
        let candidates = itemTitles.isEmpty ? [popup.title] : itemTitles
        let maxTitleW = candidates.reduce(CGFloat(0)) { acc, item in
            max(acc, ceil((item as NSString).size(withAttributes: [.font: drawFont]).width))
        }
        let hasLeadingIcon = (popUpCell?.leadingImage != nil) || (popUpCell?.leadingSymbolName?.isEmpty == false)
        let iconExtra: CGFloat = hasLeadingIcon ? 18 : 0
        // DesignPopUpCell draws text at x = minX + 11 (small: 9.5) (+ iconExtra) with chevron centered at maxX - 12.5 (small: 11.5).
        let baseChrome: CGFloat = (popUpCell?.visualStyle ?? .form) == .form ? (isSmall ? 34 : 38) : (isSmall ? 35 : 39)
        let chrome: CGFloat = baseChrome + iconExtra
        let floorWidth: CGFloat = minimum ?? (isSmall ? 58 : 64)
        let raw = max(floorWidth, maxTitleW + chrome)
        let bounded = popup.pullsDown ? min(150, raw) : raw
        if let maxWidth {
            return min(maxWidth, bounded)
        }
        return bounded
    }

    @discardableResult
    static func syncPopUpWidth(_ popup: NSPopUpButton, maxWidth: CGFloat? = nil) -> CGFloat {
        let targetWidth = fittedPopUpWidth(popup, maxWidth: maxWidth)
        if let existing = popup.constraints.first(where: { $0.identifier == "design-control-width" }) {
            existing.constant = targetWidth
        } else {
            let width = popup.widthAnchor.constraint(greaterThanOrEqualToConstant: targetWidth)
            width.identifier = "design-control-width"
            width.priority = .required
            width.isActive = true
        }
        if let maxWidth {
            if let existingMax = popup.constraints.first(where: { $0.identifier == "design-control-max-width" }) {
                existingMax.constant = maxWidth
            } else {
                let maxC = popup.widthAnchor.constraint(lessThanOrEqualToConstant: maxWidth)
                maxC.identifier = "design-control-max-width"
                maxC.priority = NSLayoutConstraint.Priority(999)
                maxC.isActive = true
            }
        } else if let existingMax = popup.constraints.first(where: { $0.identifier == "design-control-max-width" }) {
            existingMax.isActive = false
            popup.removeConstraint(existingMax)
        }
        popup.invalidateIntrinsicContentSize()
        return targetWidth
    }

    static func applyControls(_ view: NSView) {
        if let popup = view as? NSPopUpButton {
            let origControlSize = popup.controlSize
            let prevCell = popup.cell as? DesignPopUpCell
            let prevSymbol = prevCell?.leadingSymbolName
            let prevImage = prevCell?.leadingImage
            let prevFitsSelectedOnly = prevCell?.fitsSelectedTitleOnly ?? false
            let prevVisualStyle = prevCell?.visualStyle ?? .form
            let prevCustomHeight = prevCell?.customHeight
            let prevIsActiveState = prevCell?.isActiveState ?? false
            let prevMaxWidth = popup.constraints.first(where: { $0.identifier == "design-control-max-width" })?.constant
            if !(popup.cell is DesignPopUpCell) {
                let menu = popup.menu, selected = popup.indexOfSelectedItem, target = popup.target, action = popup.action, enabled = popup.isEnabled
                let cell = DesignPopUpCell(textCell: "", pullsDown: popup.pullsDown)
                cell.controlSize = origControlSize
                cell.leadingSymbolName = prevSymbol
                cell.leadingImage = prevImage
                cell.fitsSelectedTitleOnly = prevFitsSelectedOnly
                cell.visualStyle = prevVisualStyle
                cell.customHeight = prevCustomHeight
                cell.isActiveState = prevIsActiveState
                cell.menu = menu; popup.cell = cell; popup.selectItem(at: max(0, selected)); popup.target = target; popup.action = action; popup.isEnabled = enabled
                popup.controlSize = origControlSize
                popup.invalidateIntrinsicContentSize()
            } else if let cell = popup.cell as? DesignPopUpCell {
                cell.controlSize = origControlSize
                cell.leadingSymbolName = prevSymbol
                cell.leadingImage = prevImage
                cell.fitsSelectedTitleOnly = prevFitsSelectedOnly
                cell.visualStyle = prevVisualStyle
                cell.customHeight = prevCustomHeight
                cell.isActiveState = prevIsActiveState
            }
            if !popup.subviews.contains(where: { $0 is DesignPopUpHoverOverlay }) {
                let overlay = DesignPopUpHoverOverlay()
                overlay.translatesAutoresizingMaskIntoConstraints = false
                popup.addSubview(overlay)
                NSLayoutConstraint.activate([
                    overlay.leadingAnchor.constraint(equalTo: popup.leadingAnchor),
                    overlay.trailingAnchor.constraint(equalTo: popup.trailingAnchor),
                    overlay.topAnchor.constraint(equalTo: popup.topAnchor),
                    overlay.bottomAnchor.constraint(equalTo: popup.bottomAnchor)
                ])
            }
            let isSmall = origControlSize == .small
            popup.font = .systemFont(ofSize: isSmall ? 11.5 : 12, weight: .medium); popup.isBordered = false
            popup.focusRingType = .none
            popup.cell?.focusRingType = .none
            popup.translatesAutoresizingMaskIntoConstraints = false
            let targetHeight = prevCustomHeight ?? (isSmall ? 26 : 28)
            if let existingH = popup.constraints.first(where: { $0.identifier == "design-control-height" }) {
                existingH.constant = targetHeight
            } else {
                let height = popup.heightAnchor.constraint(equalToConstant: targetHeight); height.identifier = "design-control-height"; height.isActive = true
            }
            syncPopUpWidth(popup, maxWidth: prevMaxWidth)
        } else if let field = view as? NSTextField, field.isEditable {
            if field.identifier?.rawValue == "native-percent-input" { field.font = .systemFont(ofSize:12); return }
            let currentFont = field.font ?? .systemFont(ofSize: 12)
            if !(field is NSSearchField), !(field is NSComboBox), !(field is NSSecureTextField), !(field.cell is DesignTextCell) {
                let value = field.stringValue, placeholder = field.placeholderString, enabled = field.isEnabled
                let alignment = field.alignment, target = field.target, action = field.action
                let cell = DesignTextCell(textCell: value)
                cell.font = currentFont
                cell.alignment = alignment
                cell.placeholderString = placeholder
                cell.isEnabled = enabled
                cell.isEditable = true
                cell.isSelectable = true
                cell.usesSingleLineMode = true
                cell.wraps = false
                cell.isScrollable = true
                cell.sendsActionOnEndEditing = true
                cell.focusRingType = .none
                field.cell = cell
                field.stringValue = value
                field.alignment = alignment
                field.target = target
                field.action = action
                field.isEditable = true
                field.isSelectable = true
            }
            field.font = currentFont
            if !(field is NSSearchField) {
                field.isBezeled = false
                field.drawsBackground = false
                field.focusRingType = .none
                field.cell?.focusRingType = .none
                if !field.constraints.contains(where: { $0.identifier == "design-input-height" }) {
                    let height = field.heightAnchor.constraint(greaterThanOrEqualToConstant: 28); height.identifier = "design-input-height"; height.isActive = true
                }
            }

        }
        for child in view.subviews { applyControls(child) }
    }
}

// DesignMotion is defined in native/DesignMotion.swift

