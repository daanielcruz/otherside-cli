import AppKit

extension WindowPointerPosition {
    init(_ point: CGPoint, in bounds: CGRect) {
        x = (point.x - bounds.minX) / bounds.width
        y = (point.y - bounds.minY) / bounds.height
    }

    func point(in bounds: CGRect) -> CGPoint {
        CGPoint(x: bounds.minX + x * bounds.width, y: bounds.minY + y * bounds.height)
    }
}

enum PointerStyle {
    enum Ink: CaseIterable {
        case black, white, graphite, shadow

        var color: CGColor {
            switch self {
            case .black: return .black
            case .white: return .white
            case .graphite: return CGColor(gray: 0.15, alpha: 0.9)
            case .shadow: return CGColor(gray: 0, alpha: 0.25)
            }
        }
    }

    enum Effect: CaseIterable {
        case body, outline, shadow, trail, rippleEdge, ripple

        var ink: Ink {
            switch self {
            case .body: return .black
            case .outline, .ripple: return .white
            case .shadow: return .shadow
            case .trail, .rippleEdge: return .graphite
            }
        }
    }

    static let outlineWidth: CGFloat = 1.5
    static let contrastWidth: CGFloat = 2
    static let rippleWidth: CGFloat = 1.2
    static let edgeWidth: CGFloat = 2.6
    static let outlineOpacity: CGFloat = 0.9
    static let pressed: CGFloat = 0.88
    static let lean = CGFloat.pi / 10
    static let damping: CGFloat = 3
    static let cycle = 2 * CGFloat.pi
    static let wave: TimeInterval = 0.22
    static let repeatDelay: TimeInterval = 0.10
    static let scroll: TimeInterval = 0.16
    static let shake: TimeInterval = 0.18
    static let breathe: TimeInterval = 2.4
    static let fade: TimeInterval = 0.16
    static let appear: TimeInterval = 0.06
    static let trailLifetime: TimeInterval = 0.12
    static let sampleInterval: TimeInterval = 0.016
    static let tick = Duration.seconds(sampleInterval)

    static func ease(_ t: CGFloat) -> CGFloat {
        1 - (1 + damping * t) * pow(1 - t, damping)
    }
}

struct WindowPointerGesture {
    enum Feedback: Equatable {
        case pulse, doublePulse, drag(CGPoint), scroll(CGVector)
    }

    let target: CGPoint
    var feedback: Feedback = .pulse

    static func control(_ rect: CGRect, in bounds: CGRect) throws -> Self {
        let visible = rect.intersection(bounds)
        guard !visible.isEmpty else { throw WindowFailure(message: "Control is outside the selected window.") }
        return Self(target: CGPoint(x: visible.midX, y: visible.midY))
    }

    var arrival: CGPoint {
        if case let .drag(end) = feedback { return end }
        return target
    }

    var feedbackDuration: TimeInterval {
        switch feedback {
        case .doublePulse: return PointerStyle.wave + PointerStyle.repeatDelay
        case .scroll: return PointerStyle.scroll
        default: return PointerStyle.wave
        }
    }

    func confirmation(_ progress: CGFloat, reduced: Bool = false) -> WindowPointerFrame {
        var frame = WindowPointerFrame(point: arrival)
        if case let .scroll(vector) = feedback {
            let length = hypot(vector.dx, vector.dy)
            if !reduced, length > 0, progress < 1 {
                // Wheel deltas have the opposite sign to screen displacement.
                let nudge = 6 * sin(.pi * progress) / length
                frame = WindowPointerFrame(point: CGPoint(x: arrival.x - vector.dx * nudge,
                                                          y: arrival.y - vector.dy * nudge))
            }
        } else {
            let time = progress * feedbackDuration
            let delays = feedback == .doublePulse ? [0, PointerStyle.repeatDelay] : [0]
            for delay in delays where time >= delay && time < delay + PointerStyle.wave {
                if case .drag = feedback { break }
                frame.waves.append((time - delay) / PointerStyle.wave)
            }
            if !reduced {
                let phase = (time - (delays.last { $0 <= time } ?? 0)) / PointerStyle.wave
                frame.scale = 1 - (1 - PointerStyle.pressed) * pow(1 - phase, PointerStyle.damping)
                    * cos(PointerStyle.cycle * phase)
            }
        }
        frame.reduced = reduced
        return frame
    }
}

struct WindowPointerMotion {
    static let minimumDuration: TimeInterval = 0.12
    static let maximumDuration: TimeInterval = 0.32
    let start: CGPoint
    let end: CGPoint
    let duration: TimeInterval
    private let bend: CGVector

    init(from previous: CGPoint?, to end: CGPoint, in bounds: CGRect) {
        let start = previous ?? CGPoint(
            x: end.x + (end.x < bounds.midX ? 1 : -1) * min(124, bounds.width * 0.38),
            y: end.y + (end.y < bounds.midY ? 1 : -1) * min(76, bounds.height * 0.32)
        )
        let dx = end.x - start.x, dy = end.y - start.y
        let distance = hypot(dx, dy)
        // Offset the quadratic control point along the upward normal, never outside the window.
        let lift = min(0.14, 80 / max(distance, 1))
        let midX = (start.x + end.x) / 2, midY = (start.y + end.y) / 2
        bend = CGVector(dx: min(bounds.maxX - midX, max(bounds.minX - midX, (dx < 0 ? -dy : dy) * lift)),
                        dy: max(bounds.minY - midY, -abs(dx) * lift))
        // Reprojecting a normalized pixel center can introduce floating-point noise.
        duration = distance < 1e-6 ? 0 : min(Self.maximumDuration, max(Self.minimumDuration, distance / 2500))
        self.start = start
        self.end = end
    }

    static func eased(_ progress: CGFloat) -> CGFloat {
        let t = min(progress, 1 - progress)
        let edge = 4 * t * t * t
        return progress < 0.5 ? edge : 1 - edge
    }

    func point(_ progress: CGFloat) -> CGPoint {
        if progress >= 1 || duration == 0 { return end }
        if progress <= 0 { return start }
        // Critically damped arrival with a short acceleration out of rest.
        let t = PointerStyle.ease(progress)
        let arc = 2 * t * (1 - t)
        return CGPoint(x: start.x + (end.x - start.x) * t + bend.dx * arc,
                       y: start.y + (end.y - start.y) * t + bend.dy * arc)
    }

    func frame(_ progress: CGFloat) -> WindowPointerFrame {
        var frame = WindowPointerFrame(point: point(progress))
        guard progress > 0, progress < 1, duration > 0 else { return frame }
        let dx = end.x - start.x, dy = end.y - start.y
        let distance = hypot(dx, dy)
        let weight = sin(.pi * progress) * (1 - progress)
        frame.tilt = PointerStyle.lean * weight * dx / distance
        let speed = distance * 12 * progress * pow(1 - progress, 2) / duration
        guard speed > 700 else { return frame }
        // Limit both the age and spacing of samples on long jumps.
        let interval = min(PointerStyle.trailLifetime / 6, 5 / speed)
        for index in 1...6 {
            let past = progress - CGFloat(index) * interval / duration
            if past < 0 { break }
            frame.trail.append(point(past))
        }
        return frame
    }
}

// Drag posts can arrive in a single display frame. Pace their presentation independently,
// never interpolating beyond the latest delivered point or delaying mouse-up.
struct WindowPointerDrag {
    private let start: CGPoint
    private let distance: CGFloat
    let duration: TimeInterval
    private var began: TimeInterval
    private var available: CGFloat = 0
    private(set) var delivered: CGPoint
    var confirmed = false

    init(from start: CGPoint, to end: CGPoint, at time: TimeInterval) {
        self.start = start
        delivered = start
        distance = hypot(end.x - start.x, end.y - start.y)
        duration = min(WindowPointerMotion.maximumDuration, max(WindowPointerMotion.minimumDuration, distance / 1000))
        began = time
    }

    mutating func append(_ point: CGPoint, at time: TimeInterval) {
        // Invert the easing curve to exclude time spent waiting at a delivery boundary.
        let edge = cbrt(min(available, 1 - available) / 4)
        let phase = available < 0.5 ? edge : 1 - edge
        began = max(began, time - phase * duration)
        delivered = point
        available = distance > 0 ? min(1, hypot(point.x - start.x, point.y - start.y) / distance) : 1
    }

    func point(at time: TimeInterval) -> CGPoint {
        let progress = min(1, max(0, (time - began) / duration))
        let fraction = WindowPointerMotion.eased(progress)
        guard fraction < available else { return delivered }
        // All planned drag steps are collinear; project only onto the delivered segment.
        let t = fraction / available
        return CGPoint(x: start.x + (delivered.x - start.x) * t, y: start.y + (delivered.y - start.y) * t)
    }
}

enum PointerStatus: String, Decodable {
    case idle, thinking, working, paused, error

    func frame(at point: CGPoint, progress: CGFloat = 0, reduced: Bool = false) -> WindowPointerFrame? {
        let phase = reduced ? 0 : progress * PointerStyle.cycle
        switch self {
        case .idle: return nil
        case .thinking:
            return WindowPointerFrame(point: point, scale: 1 + 0.005 * sin(phase),
                                      outlineOpacity: 0.75 + 0.15 * cos(phase))
        case .working: return WindowPointerFrame(point: point)
        case .paused: return WindowPointerFrame(point: point, paused: true, opacity: 0.5)
        case .error:
            let offset = progress >= 1 ? 0 : 4 * sin(phase)
            return WindowPointerFrame(point: CGPoint(x: point.x + offset, y: point.y), rejected: true)
        }
    }
}

// Quartz screen coordinates; local drawing origin is the exact input point.
struct WindowPointerFrame {
    let point: CGPoint
    var trail: [CGPoint] = []
    var tilt: CGFloat = 0
    var scale: CGFloat = 1
    var waves: [CGFloat] = []
    var outlineOpacity = PointerStyle.outlineOpacity
    var reduced = false
    var paused = false
    var rejected = false
    var opacity: CGFloat = 1

    private static let margin: CGFloat = 52

    // Only the primary display defines the flip, including for negative screen origins.
    static func panelFrame(in bounds: CGRect, primaryTop: CGFloat) -> CGRect {
        let area = bounds.insetBy(dx: -margin, dy: -margin).integral
        return CGRect(x: area.minX, y: primaryTop - area.maxY, width: area.width, height: area.height)
    }

    var dirtyRect: CGRect {
        var rect = CGRect(origin: point, size: .zero).insetBy(dx: -Self.margin, dy: -Self.margin)
        for dot in trail { rect = rect.union(CGRect(x: dot.x - 5, y: dot.y - 5, width: 10, height: 10)) }
        return rect.integral
    }

    static let outline: CGPath = {
        // The rounded tip sits at the local origin, also the pivot for lean and press.
        let path = CGMutablePath()
        path.move(to: .zero)
        path.addQuadCurve(to: CGPoint(x: 2, y: 0), control: CGPoint(x: 0.6, y: -0.6))
        path.addLine(to: CGPoint(x: 19, y: 7))
        path.addQuadCurve(to: CGPoint(x: 19, y: 10), control: CGPoint(x: 22.5, y: 8.5))
        path.addQuadCurve(to: CGPoint(x: 10, y: 19), control: CGPoint(x: 12, y: 12))
        path.addQuadCurve(to: CGPoint(x: 7, y: 19), control: CGPoint(x: 8.5, y: 22.5))
        path.addLine(to: CGPoint(x: 0, y: 2))
        path.addQuadCurve(to: .zero, control: CGPoint(x: -0.6, y: 0.6))
        path.closeSubpath()
        return path
    }()

    func draw(in context: CGContext, contrast: Bool = false) {
        context.saveGState()
        defer { context.restoreGState() }
        context.setLineJoin(.round)
        context.setLineCap(.round)
        typealias Effect = PointerStyle.Effect
        func stroke(_ path: CGPath, _ color: CGColor, _ width: CGFloat) {
            context.addPath(path)
            context.setStrokeColor(color)
            context.setLineWidth(width)
            context.strokePath()
        }
        context.setFillColor(Effect.trail.ink.color)
        for (index, dot) in trail.enumerated() {
            let strength = 1 - CGFloat(index) / 6
            let radius = 1 + 2 * strength
            context.setAlpha(0.18 * strength)
            context.fillEllipse(in: CGRect(x: dot.x - point.x - radius, y: dot.y - point.y - radius,
                                           width: 2 * radius, height: 2 * radius))
        }
        for wave in waves {
            let radius = reduced ? 13 : 4 + 26 * PointerStyle.ease(wave)
            let circle = CGPath(ellipseIn: CGRect(x: -radius, y: -radius, width: 2 * radius, height: 2 * radius),
                                transform: nil)
            context.setAlpha((contrast ? 1 : 0.7) * (1 - wave))
            stroke(circle, Effect.rippleEdge.ink.color, PointerStyle.edgeWidth)
            stroke(circle, Effect.ripple.ink.color, PointerStyle.rippleWidth)
        }
        context.setAlpha(1)
        // Quartz shadows use device units, independent of the drawing transform.
        let density = hypot(context.ctm.a, context.ctm.b)
        context.rotate(by: tilt)
        context.scaleBy(x: scale, y: scale)
        context.saveGState()
        context.setShadow(offset: CGSize(width: 0, height: -density), blur: 2 * density,
                          color: Effect.shadow.ink.color)
        context.setFillColor(Effect.body.ink.color)
        context.addPath(Self.outline)
        context.fillPath()
        context.restoreGState()
        context.setAlpha(outlineOpacity)
        stroke(Self.outline, Effect.outline.ink.color, contrast ? PointerStyle.contrastWidth : PointerStyle.outlineWidth)
    }
}

@MainActor
protocol WindowPointerSurface: AnyObject {
    var sample: WindowPointerFrame? { get }
    var reducedMotion: Bool { get }
    var increasedContrast: Bool { get }
    func prepare(in bounds: CGRect) throws
    func show(_ frame: WindowPointerFrame)
    func park()
    func close()
}

private final class PointerPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect { frameRect }
}

// Keep the transparent surface stationary across actions, including long trails at peak speed.
private final class PointerView: NSView, WindowPointerSurface {
    private var panel: PointerPanel?
    private(set) var sample: WindowPointerFrame?
    private var origin = CGPoint.zero
    override var isFlipped: Bool { true }
    var reducedMotion: Bool { NSWorkspace.shared.accessibilityDisplayShouldReduceMotion }
    var increasedContrast: Bool { NSWorkspace.shared.accessibilityDisplayShouldIncreaseContrast }

    func prepare(in bounds: CGRect) throws {
        if panel == nil {
            guard NSApplication.shared.setActivationPolicy(.accessory) else {
                throw WindowFailure(message: "Cannot display the computer use pointer.")
            }
            let panel = PointerPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                     backing: .buffered, defer: false)
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.hasShadow = false
            panel.ignoresMouseEvents = true
            panel.hidesOnDeactivate = false
            panel.isReleasedWhenClosed = false
            panel.isExcludedFromWindowsMenu = true
            panel.animationBehavior = .none
            panel.level = .statusBar
            panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle, .stationary]
            panel.contentView = self
            self.panel = panel
        }
        guard let primary = NSScreen.screens.first else {
            throw WindowFailure(message: "Cannot display the computer use pointer.")
        }
        let top = primary.frame.maxY
        let frame = WindowPointerFrame.panelFrame(in: bounds, primaryTop: top)
        let corner = CGPoint(x: frame.minX, y: top - frame.maxY)
        if panel?.frame != frame || origin != corner {
            origin = corner
            panel?.setFrame(frame, display: false)
            needsDisplay = true
        }
    }

    func show(_ frame: WindowPointerFrame) {
        guard let panel else { return }
        let dirty = frame.dirtyRect.union(sample?.dirtyRect ?? .null)
        sample = frame
        if panel.alphaValue != frame.opacity { panel.alphaValue = frame.opacity }
        setNeedsDisplay(dirty.offsetBy(dx: -origin.x, dy: -origin.y))
        displayIfNeeded()
        if !panel.isVisible { panel.orderFrontRegardless() }
        CATransaction.flush()
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let context = NSGraphicsContext.current?.cgContext else { return }
        context.clear(dirtyRect)
        guard let sample else { return }
        context.translateBy(x: sample.point.x - origin.x, y: sample.point.y - origin.y)
        sample.draw(in: context, contrast: increasedContrast)
    }

    func park() {
        panel?.orderOut(nil)
        sample = nil
        needsDisplay = true
    }

    func close() {
        panel?.contentView = nil
        panel?.close()
        panel = nil
    }
}

@MainActor
final class WindowPointer {
    private let surface: WindowPointerSurface
    private let idleTimeout: Duration
    private var feedback: Task<Void, Error>?
    private var pending: WindowPointerGesture?
    private var drag: WindowPointerDrag?
    private var bounds = CGRect.zero
    private var position: WindowPointerPosition?
    private var sequence = 0

    init(surface: WindowPointerSurface? = nil, idleTimeout: Duration = .seconds(8)) {
        self.surface = surface ?? PointerView(frame: .zero)
        self.idleTimeout = idleTimeout
    }

    private func interrupt() {
        sequence += 1
        feedback?.cancel()
        feedback = nil
        drag = nil
        pending = nil
    }

    func approach(_ gesture: WindowPointerGesture, in bounds: CGRect,
                  previous: WindowPointerPosition?) async throws -> WindowPointerPosition {
        try Task.checkCancellation()
        interrupt()
        do { try surface.prepare(in: bounds) } catch {
            park()
            throw error
        }
        self.bounds = bounds
        pending = gesture
        let action = sequence
        let motion = WindowPointerMotion(from: (position ?? previous)?.point(in: bounds), to: gesture.target, in: bounds)
        if motion.duration > 0 && !surface.reducedMotion {
            let appearing = surface.sample == nil
            try await Self.animate(motion.duration) { progress in
                guard action == self.sequence else { throw CancellationError() }
                var frame = motion.frame(progress)
                if appearing { frame.opacity = min(1, progress * motion.duration / PointerStyle.appear) }
                self.position = WindowPointerPosition(frame.point, in: bounds)
                self.surface.show(frame)
            }
            guard action == sequence else { throw CancellationError() }
        }
        if case .scroll = gesture.feedback {
            surface.show(WindowPointerFrame(point: gesture.target))
        } else {
            let scale = surface.reducedMotion ? 1 : PointerStyle.pressed
            surface.show(WindowPointerFrame(point: gesture.target, scale: scale))
        }
        position = WindowPointerPosition(gesture.target, in: bounds)
        return WindowPointerPosition(gesture.arrival, in: bounds)
    }

    func dragged(to point: CGPoint) {
        guard let pending, case let .drag(end) = pending.feedback, bounds.contains(point) else { return }
        let now = CACurrentMediaTime()
        if drag == nil { drag = WindowPointerDrag(from: pending.target, to: end, at: now) }
        drag?.append(point, at: now)
        if surface.reducedMotion {
            position = WindowPointerPosition(point, in: bounds)
            if point == end { surface.show(WindowPointerFrame(point: end)) }
            return
        }
        guard feedback == nil else { return }
        feedback = Task { [weak self] in
            while !Task.isCancelled, self?.advanceDrag() == true {
                try await Task.sleep(for: PointerStyle.tick)
            }
        }
    }

    private func advanceDrag() -> Bool {
        guard let drag, let pending else { return false }
        let now = CACurrentMediaTime()
        let point = drag.point(at: now)
        position = WindowPointerPosition(point, in: bounds)
        var frame = WindowPointerFrame(point: point, scale: PointerStyle.pressed)
        let past = drag.point(at: now - PointerStyle.sampleInterval)
        let dx = past.x - point.x, dy = past.y - point.y
        let distance = hypot(dx, dy)
        if distance > 11, point != drag.delivered {
            for index in 1...6 {
                let t = CGFloat(index) * min(5 / distance, 1 / 6)
                frame.trail.append(CGPoint(x: point.x + t * dx, y: point.y + t * dy))
            }
        }
        surface.show(frame)
        guard point == drag.delivered else { return true }
        // Pause without a timer if delivery stalls, or wait for the actual release.
        feedback = nil
        if drag.confirmed { finish(pending, rejected: false) }
        return false
    }

    func confirm() async {
        guard let pending else { return }
        guard !Task.isCancelled else { reject(); return }
        if case let .drag(end) = pending.feedback {
            guard drag?.delivered == end else { reject(); return }
            if feedback != nil {
                drag?.confirmed = true
                return
            }
        }
        position = WindowPointerPosition(pending.arrival, in: bounds)
        finish(pending, rejected: false)
    }

    func status(_ state: PointerStatus) throws {
        interrupt()
        if state == .idle, var last = surface.sample {
            let opacity = last.opacity
            feedback = Task { [surface] in
                try await Self.animate(PointerStyle.fade) { progress in
                    last.opacity = opacity * (1 - PointerStyle.ease(progress))
                    surface.show(last)
                }
                try Task.checkCancellation()
                surface.park()
            }
            return
        }
        guard let point = position?.point(in: bounds), let frame = state.frame(at: point) else {
            surface.park()
            return
        }
        try surface.prepare(in: bounds)
        surface.show(frame)
        guard !surface.reducedMotion, state == .thinking || state == .error else { return }
        feedback = Task { [surface] in
            repeat {
                try await Self.animate(state == .thinking ? PointerStyle.breathe : PointerStyle.shake) { progress in
                    if let frame = state.frame(at: point, progress: progress) { surface.show(frame) }
                }
            } while state == .thinking && !Task.isCancelled
        }
    }

    func stop() {
        if let pending { finish(pending, rejected: true) }
        else if let position { finish(WindowPointerGesture(target: position.point(in: bounds), feedback: .pulse), rejected: true) }
        else { park() }
    }

    func reject() {
        guard let pending else { return }
        finish(pending, rejected: true)
    }

    private func finish(_ gesture: WindowPointerGesture, rejected: Bool) {
        interrupt()
        let reduced = surface.reducedMotion
        let resting = rejected ? position?.point(in: bounds) ?? gesture.target : gesture.arrival
        let frame = WindowPointerFrame(point: resting, rejected: rejected)
        if rejected { surface.show(frame) }
        feedback = Task { [weak self, surface, idleTimeout] in
            defer { if !Task.isCancelled { self?.feedback = nil } }
            try Task.checkCancellation()
            var last = frame
            if rejected {
                try await Self.animate(PointerStyle.shake) { progress in
                    surface.show(PointerStatus.error.frame(at: resting, progress: progress, reduced: reduced)!)
                }
            } else {
                let hideAt = ContinuousClock.now + idleTimeout
                try await Self.animate(gesture.feedbackDuration) {
                    surface.show(gesture.confirmation($0, reduced: reduced))
                }
                try await Task.sleep(until: hideAt, clock: .continuous)
            }
            let opacity = last.opacity
            try await Self.animate(PointerStyle.fade) { progress in
                last.opacity = opacity * (1 - PointerStyle.ease(progress))
                surface.show(last)
            }
            try Task.checkCancellation()
            // Hide only the presentation; the next approach starts at the last position.
            surface.park()
        }
    }

    private static func animate(_ duration: TimeInterval, _ draw: (CGFloat) throws -> Void) async throws {
        let start = CACurrentMediaTime()
        while true {
            try Task.checkCancellation()
            let progress = min(1, (CACurrentMediaTime() - start) / duration)
            try draw(progress)
            if progress >= 1 { return }
            try await Task.sleep(for: PointerStyle.tick)
        }
    }

    func park() {
        interrupt()
        position = nil
        surface.park()
    }

    func close() {
        park()
        surface.close()
    }
}
