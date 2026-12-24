import CryptoKit
import Foundation
import ScreenCaptureKit

func windowConfiguration(_ geometry: WindowGeometry) -> SCStreamConfiguration {
    captureConfiguration(geometry.image)
}

func captureConfiguration(_ geometry: ImageGeometry) -> SCStreamConfiguration {
    let configuration = SCStreamConfiguration()
    configuration.width = geometry.width
    configuration.height = geometry.height
    configuration.scalesToFit = true
    configuration.preservesAspectRatio = false
    configuration.ignoreShadowsSingleWindow = true
    configuration.shouldBeOpaque = true
    configuration.showsCursor = false
    if #available(macOS 14.2, *) { configuration.includeChildWindows = false }
    return configuration
}

struct WindowInspection<Controls> {
    let controls: Controls
    let snapshot: () async throws -> (WindowFrame, Controls)
}

// Only prepare the filter in advance. Both AX walks still bracket the screenshot.
struct WindowCapture {
    private let command: WindowCommand
    private let filter: SCContentFilter
    private let geometry: WindowGeometry

    init(_ command: WindowCommand, previous: WindowIdentity?) async throws {
        try preflightWindowAccess()
        let (identity, window) = try await selectedWindow(command)
        try identity.verify(command, previous: previous)
        self.command = command
        filter = SCContentFilter(desktopIndependentWindow: window)
        geometry = try WindowGeometry(identity, pixelScale: CGFloat(filter.pointPixelScale))
    }

    func inspect() throws -> WindowInspection<WindowInputTarget> {
        try preflightWindowAccess()
        let before = try AccessibleWindow(geometry)
        let target = try WindowInputTarget(geometry, before)
        return WindowInspection(controls: target) {
            try preflightWindowAccess()
            try target.verifyRoot()
            let image: CGImage
            do {
                image = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: windowConfiguration(geometry))
            } catch {
                throw WindowFailure(message: "Cannot capture the selected window. Check Screen Recording access.")
            }
            try preflightWindowAccess()
            let (current, _) = try await selectedWindow(command)
            guard current == geometry.identity else { throw WindowFailure(message: "Window changed during capture. Observe again.") }
            let after = try AccessibleWindow(geometry)
            guard before.state == after.state else {
                throw WindowFailure(message: "Window controls changed during capture. Observe again.")
            }
            let live = try WindowInputTarget(geometry, after, digest: target.stateDigest)
            try live.verifyTarget(from: target, element: command.element)
            try preflightWindowAccess()
            return (try WindowFrame(geometry: geometry, state: after.state, image: image), live)
        }
    }
}

extension WindowInputTarget {
    // Retain only geometry, handles and a digest between commands, not labels or images.
    init(_ geometry: WindowGeometry, _ controls: AccessibleWindow, digest: Data? = nil) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        let state = try digest ?? Data(SHA256.hash(data: encoder.encode(controls.state)))
        self.init(identity: geometry.identity,
                  width: geometry.width, height: geometry.height, root: controls.root, elements: controls.elements,
                  controlBounds: controls.state.controls.prefix(controls.elements.count).map(\.bounds), stateDigest: state)
    }

    func verifyRoot() throws {
        guard try CFEqual(matchingRoot(identity), root) else {
            throw WindowFailure(message: "The selected window changed. Observe again.")
        }
    }

    // Equal pixels and AX attributes alone cannot detect a replaced AX object.
    func verifyTarget(from source: WindowInputTarget, element: Int?) throws {
        let changed = WindowFailure(message: "Window controls changed. Observe again before input.")
        guard identity == source.identity,
              width == source.width, height == source.height, stateDigest == source.stateDigest,
              CFEqual(source.root, root) else { throw changed }
        if let element {
            guard element > 0, element <= source.elements.count, element <= elements.count,
                  CFEqual(source.elements[element - 1], elements[element - 1]) else { throw changed }
        }
    }
}

// Only a successful observation authorizes the next input. The identity stays
// pinned even when an observation fails, and no captures run between commands.
final class WindowSession<Controls> {
    typealias Inspect = () throws -> WindowInspection<Controls>
    typealias PointerApproach = () async throws -> WindowPointerPosition

    private var identity: WindowIdentity?
    private var observed: (frame: String, controls: Controls)?

    func run(_ command: WindowCommand,
             prepare: (WindowIdentity?) async throws -> Inspect,
             verify: (Controls, Controls) throws -> Void,
             approach: (Controls) throws -> PointerApproach?,
             act: (Controls) throws -> Void) async throws -> [String: Any] {
        let source = observed
        observed = nil
        try Task.checkCancellation()
        try command.validate()
        try command.checkApplication()
        try identity?.verify(command)
        if command.action == "observe" { return try await observe(command, prepare: prepare) }
        guard let source, source.frame == command.frame, let identity else {
            throw WindowFailure(message: "Observe this window before input.")
        }

        func inspect(_ prepared: Inspect) throws -> WindowInspection<Controls> {
            try Task.checkCancellation()
            let inspection = try prepared()
            try verify(source.controls, inspection.controls)
            return inspection
        }
        func checked(_ inspection: WindowInspection<Controls>) async throws -> Controls {
            let (snapshot, controls) = try await inspection.snapshot()
            try Task.checkCancellation()
            try snapshot.geometry.identity.verify(command, previous: identity)
            guard snapshot.frame == source.frame else { throw WindowFailure(message: "Window changed. Observe again before input.") }
            try verify(source.controls, controls)
            return controls
        }

        let first = try await inspect(prepare(identity))
        let target: Controls
        var position = command.pointer
        if let move = try approach(first.controls) {
            // Only the visual approach is speculative. Check the initial image during
            // movement, then take a fresh image after arrival, never before it.
            async let movement = move()
            _ = try await checked(first)
            let arrival = try await prepare(identity)
            position = try await movement
            target = try await checked(inspect(arrival))
        } else {
            target = try await checked(first)
        }
        try Task.checkCancellation()
        try act(target)
        var reply: [String: Any] = ["acted": true]
        if let position { reply["pointer"] = ["x": position.x, "y": position.y] }
        return reply
    }

    private func observe(_ command: WindowCommand,
                         prepare: (WindowIdentity?) async throws -> Inspect) async throws -> [String: Any] {
        let deadline = ContinuousClock.now + .milliseconds(command.waitMs ?? 0)
        var previous = identity
        while true {
            try Task.checkCancellation()
            let inspection = try await prepare(previous)()
            let (snapshot, controls) = try await inspection.snapshot()
            try Task.checkCancellation()
            try snapshot.geometry.identity.verify(command, previous: previous)
            previous = snapshot.geometry.identity
            let now = ContinuousClock.now
            if snapshot.frame != command.frame || now >= deadline {
                let reply = try snapshot.frame == command.frame ? ["unchanged": true, "frame": snapshot.frame] : snapshot.response()
                identity = previous
                observed = (snapshot.frame, controls)
                return reply
            }
            // One-shot screenshots only. Do not sample at the display's refresh rate.
            try await Task.sleep(until: min(deadline, now + .milliseconds(250)), clock: .continuous)
        }
    }
}
