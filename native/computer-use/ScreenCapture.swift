import AppKit
import ScreenCaptureKit

let screenChanged = WindowFailure(message: "The screen target changed. Observe again before input.")

struct ScreenWindow: Equatable {
    let number: UInt32
    let pid: Int32
    let bounds: CGRect
    var isPrivate = false
    var normal = true
    /// A display-sized shell window, such as the Dock's, that only its own controls make clickable.
    var passThrough = false

    static let unavailable = WindowFailure(message: "Private browsing windows are not available to Computer Use.")
    private static let browsers: Set<String> = [
        "com.apple.safari", "com.apple.safaritechnologypreview", "com.google.chrome", "com.google.chrome.beta",
        "com.google.chrome.canary", "org.mozilla.firefox", "org.mozilla.firefoxdeveloperedition", "com.microsoft.edgemac",
        "com.brave.browser", "com.operasoftware.opera", "com.vivaldi.vivaldi", "org.chromium.chromium", "company.thebrowser.browser"
    ]
    private static let markers = ["private browsing", "incognito", "inprivate", "private window", "navegação privada",
                                  "anônima", "janela anônima", "janela privada", "navegação anônima"]

    static func privateBrowsing(_ bundle: String?, _ title: String?) -> Bool {
        guard let bundle, browsers.contains(bundle.lowercased()), let title else { return false }
        let text = title.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        let separators = CharacterSet(charactersIn: " -–—:|•()[]")
        return markers.contains { marker in
            if text == marker { return true }
            if text.hasPrefix(marker), let next = text.dropFirst(marker.count).unicodeScalars.first,
               separators.contains(next) { return true }
            if text.hasSuffix(marker), let prior = text.dropLast(marker.count).unicodeScalars.last,
               separators.contains(prior) { return true }
            return ["(" + marker + ")", "[" + marker + "]"].contains { text.hasPrefix($0) || text.hasSuffix($0) }
        }
    }

    static func frontPrivate(_ pid: Int32, in windows: [Self]) -> Bool {
        windows.first { $0.pid == pid && $0.normal }?.isPrivate == true
    }

    // System shells keep a display-sized transparent window above every app. A click through
    // it reaches the window below, so it is the target only where no other window is.
    static func isPassThroughOverlay(layer: Int, bounds: CGRect, displays: [CGRect]) -> Bool {
        layer != 0 && displays.contains(bounds)
    }
    // The pointer itself is a window at the cursor level that changes size with its shape.
    private static let cursorLevel = Int(CGWindowLevelForKey(.cursorWindow))

    /// The window a click at `point` reaches: the topmost ordinary window there, else a shell window.
    static func reached(at point: CGPoint, in windows: [Self]) -> Self? {
        windows.first { !$0.passThrough && $0.bounds.contains(point) } ??
            windows.first { $0.passThrough && $0.bounds.contains(point) }
    }

    static func snapshot() throws -> [Self] {
        var ids = [CGDirectDisplayID](repeating: 0, count: 16)
        var count: UInt32 = 0
        guard CGGetActiveDisplayList(UInt32(ids.count), &ids, &count) == .success else { throw screenChanged }
        let displays = ids.prefix(Int(count)).map(CGDisplayBounds)
        guard let rows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] else {
            throw screenChanged
        }
        return try rows.compactMap { row in
            guard let pid = row[kCGWindowOwnerPID as String] as? Int32,
                  let number = row[kCGWindowNumber as String] as? UInt32,
                  let rect = row[kCGWindowBounds as String] as? NSDictionary,
                  let bounds = CGRect(dictionaryRepresentation: rect) else { throw screenChanged }
            if pid == getpid() || row[kCGWindowAlpha as String] as? Double == 0 || bounds.isEmpty { return nil }
            let layer = row[kCGWindowLayer as String] as? Int ?? 0
            if layer >= cursorLevel { return nil }
            let title = row[kCGWindowName as String] as? String
            let bundle = NSRunningApplication(processIdentifier: pid)?.bundleIdentifier
            return Self(number: number, pid: pid, bounds: bounds, isPrivate: privateBrowsing(bundle, title), normal: layer == 0,
                        passThrough: isPassThroughOverlay(layer: layer, bounds: bounds, displays: displays))
        }
    }
}

extension ImageGeometry {
    static let invalidRegion = WindowFailure(message: "Choose a rectangle inside the picture at least 8 pixels on each side.")

    func region(_ command: WindowCommand, pixelScale: CGFloat) throws -> ImageGeometry {
        guard let x = command.x, let y = command.y, let w = command.width, let h = command.height,
              x >= 0, y >= 0, w >= 8, h >= 8, w <= width - x, h <= height - y else { throw Self.invalidRegion }
        let dx = bounds.width / CGFloat(width), dy = bounds.height / CGFloat(height)
        let rect = CGRect(x: bounds.minX + CGFloat(x) * dx, y: bounds.minY + CGFloat(y) * dy,
                          width: CGFloat(w) * dx, height: CGFloat(h) * dy)
        return try ImageGeometry(bounds: rect, pixelScale: pixelScale)
    }
}

struct ScreenDisplay: Encodable {
    let id: UInt32
    let geometry: ImageGeometry

    static func preferred(_ displays: [UInt32: CGRect], window: CGRect?, main: UInt32) -> UInt32 {
        guard let window else { return main }
        var best = main, area: CGFloat = 0
        for (id, bounds) in displays {
            let overlap = bounds.intersection(window)
            if !overlap.isNull, overlap.width * overlap.height > area {
                best = id
                area = overlap.width * overlap.height
            }
        }
        return best
    }
}

struct ScreenObservation {
    let display: ScreenDisplay
    let frame: String
    let frontmost: Int32
    let windows: [ScreenWindow]

    func target(at point: CGPoint, current: [ScreenWindow]) throws -> ScreenWindow {
        let now = ScreenWindow.reached(at: point, in: current)
        if now?.isPrivate == true || ScreenWindow.reached(at: point, in: windows)?.isPrivate == true {
            throw ScreenWindow.unavailable
        }
        guard let expected = ScreenWindow.reached(at: point, in: windows), expected == now else { throw screenChanged }
        return expected
    }
}

final class ScreenSession {
    let inputs = ScreenInputs()
    private(set) var observed: ScreenObservation?
    var clicked: Int32?
    let streamOutput: ScreenStreamOutput?
    var stream: ScreenStream?

    init(streamOutput: ScreenStreamOutput? = nil) { self.streamOutput = streamOutput }

    func record(_ observation: ScreenObservation) { observed = observation }

    func authorized(_ command: WindowCommand, bounds: CGRect) throws -> ScreenObservation {
        guard let observed, (command.holding && command.key != nil && command.display == nil) ||
              (observed.frame == command.frame && observed.display.id == command.display),
              observed.display.geometry.bounds == bounds else { throw screenChanged }
        return observed
    }

    func observe(_ command: WindowCommand) async throws -> [String: Any] {
        let deadline = ContinuousClock.now + .milliseconds(command.waitMs ?? 0)
        while true {
            try Task.checkCancellation()
            guard WindowPermission.screenRecording.granted else {
                throw WindowFailure(message: "Screen Recording permission is required.")
            }
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let app = NSWorkspace.shared.frontmostApplication
            let pid = app?.processIdentifier ?? 0
            let windows = try ScreenWindow.snapshot()
            let hidden = Set(windows.filter(\.isPrivate).map(\.number))
            let hints = ScreenHints(pid: ScreenWindow.frontPrivate(pid, in: windows) ? 0 : pid)
            let displays = Dictionary(uniqueKeysWithValues: content.displays.map { ($0.displayID, CGDisplayBounds($0.displayID)) })
            let id = command.display ?? ScreenDisplay.preferred(displays, window: hints.window, main: CGMainDisplayID())
            guard let display = content.displays.first(where: { $0.displayID == id }), let bounds = displays[id] else {
                throw WindowFailure(message: "The selected display is unavailable.")
            }
            let overlays = content.windows.filter { $0.owningApplication?.processID == getpid() }
            let excluded = content.windows.filter { hidden.contains($0.windowID) && $0.frame.intersects(bounds) }
            let filter = SCContentFilter(display: display, excludingWindows: overlays + excluded)
            let geometry = try ImageGeometry(bounds: bounds, pixelScale: CGFloat(filter.pointPixelScale))
            let identity = ScreenDisplay(id: id, geometry: geometry)
            if command.action == "inspect" {
                let previous = try authorized(command, bounds: bounds)
                let region = try previous.display.geometry.region(command, pixelScale: CGFloat(filter.pointPixelScale))
                let configuration = captureConfiguration(region)
                configuration.sourceRect = region.bounds.offsetBy(dx: -bounds.minX, dy: -bounds.minY)
                let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration)
                try Task.checkCancellation()
                guard CGDisplayIsActive(id) != 0, CGDisplayBounds(id) == bounds else { throw screenChanged }
                let rendered = try RenderedFrame(region, image: image, identity: identity)
                return ["width": region.width, "height": region.height, "jpeg": try rendered.jpeg()]
            }
            let elements = hints.elements(in: geometry)
            let image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: captureConfiguration(geometry))
            try Task.checkCancellation()
            let rendered = try RenderedFrame(geometry, image: image, identity: identity)
            let now = ContinuousClock.now
            if rendered.frame == command.frame, now < deadline {
                try await Task.sleep(until: min(deadline, now + .milliseconds(250)), clock: .continuous)
                continue
            }
            var reply: [String: Any] = ["frame": rendered.frame]
            if !excluded.isEmpty { reply["excluded"] = excluded.count }
            reply.merge(hints.context) { current, _ in current }
            if rendered.frame == command.frame {
                reply["unchanged"] = true
            } else {
                reply["display"] = id
                reply["width"] = geometry.width
                reply["height"] = geometry.height
                reply["jpeg"] = try rendered.jpeg()
                reply["elements"] = elements
                reply["app"] = ["bundleId": app?.bundleIdentifier ?? "", "name": app?.localizedName ?? "", "pid": pid] as [String: Any]
            }
            record(ScreenObservation(display: identity, frame: rendered.frame, frontmost: pid, windows: windows))
            return reply
        }
    }
}
