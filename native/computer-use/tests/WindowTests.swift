import CoreGraphics
import Foundation
import ImageIO
import os

// Compile with Window*.swift, excluding the executable entry point and input implementation.
@main
struct WindowTests {
    static let bundle = "org.example.Fixture"
    static let bounds = CGRect(x: -20, y: 12, width: 32, height: 16)

    static func identity(bundleId: String = bundle, pid: Int32 = 7, window: UInt32 = 9,
                         rect: CGRect = bounds) -> WindowIdentity {
        WindowIdentity(bundleId: bundleId, pid: pid, window: window, bounds: rect)
    }

    static func command(_ fields: [String: Any] = [:]) throws -> WindowCommand {
        let object = fields.merging(["bundleId": bundle, "action": "observe"]) { supplied, _ in supplied }
        return try WindowCommand.decode(JSONSerialization.data(withJSONObject: object))
    }

    static func refuses(_ block: () throws -> Void) throws {
        do { try block() } catch is WindowFailure { return }
        preconditionFailure("Expected a refusal")
    }

    static func fixture(_ id: WindowIdentity = identity(), color: CGFloat = 1, focused: Bool = false) throws -> WindowFrame {
        let geometry = try WindowGeometry(id, pixelScale: 1)
        let control = WindowControl(role: "AXButton", subrole: nil, label: "Open\nfixture", bounds: bounds,
                                    focused: focused, enabled: true)
        let state = WindowState(geometry: geometry, controls: [control])
        let bitmap = CGContext(data: nil, width: geometry.width, height: geometry.height, bitsPerComponent: 8,
                               bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                               bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        bitmap.setFillColor(red: color, green: 0, blue: 0, alpha: 1)
        bitmap.fill(CGRect(x: 0, y: 0, width: geometry.width, height: geometry.height))
        return try WindowFrame(geometry: geometry, state: state, image: bitmap.makeImage()!)
    }

    static func permissionsAndPrivacy() throws {
        try requireWindowAccess(screen: true, accessibility: true, secureInput: false)
        try refuses { try requireWindowAccess(screen: false, accessibility: true, secureInput: false) }
        try refuses { try requireWindowAccess(screen: true, accessibility: false, secureInput: false) }
        try refuses { try requireWindowAccess(screen: true, accessibility: true, secureInput: true) }
        for name in ["org.example.otherside", "com.apple.loginwindow", "com.apple.SecurityAgent", "com.apple.tccd",
                     "com.apple.keychainaccess", "com.apple.Passwords", "com.apple.systempreferences"] {
            try refuses { try command(["bundleId": name]).checkApplication() }
        }
        try refuses { try checkWindowProtection(role: "AXTextField", subrole: "AXSecureTextField", protected: false) }
        try refuses { try checkWindowProtection(role: "AXGroup", subrole: nil, protected: true) }
        try refuses { try checkWindowProtection(role: "AXSheet", subrole: nil, protected: false) }
        try refuses { try checkWindowProtection(role: "AXTextField", subrole: nil, protected: false, label: "Password") }
        print("PASS permissions, secure input, protected apps, prompts and fields")
    }

    static func permissionCommands() throws {
        var requests: [WindowPermission] = [], opened: [String] = []
        func handle(_ args: [String], allowed: Set<WindowPermission> = []) throws -> Data {
            try WindowPermission.handle(args, granted: allowed.contains, request: { requests.append($0) }, open: {
                opened.append($0.absoluteString)
                return true
            })
        }
        let status = try handle(["--check-access"], allowed: [.screenRecording])
        let result = try JSONSerialization.jsonObject(with: status) as? [String: Bool]
        precondition(result == ["accessibility": false, "screenRecording": true])
        for args in [["--check-access", "accessibility"], ["--open-settings"], ["--open-settings", "other"],
                     ["--open-settings", "screenRecording", "extra"], ["unknown"]] {
            try refuses { _ = try handle(args) }
        }
        precondition(requests.isEmpty && opened.isEmpty)
        for (permission, pane) in [(WindowPermission.accessibility, "Privacy_Accessibility"),
                                   (.screenRecording, "Privacy_ScreenCapture")] {
            requests = []; opened = []
            let args = ["--open-settings", permission.rawValue]
            let output = try handle(args, allowed: [permission])
            precondition(output.isEmpty && requests.isEmpty)
            _ = try handle(args)
            precondition(requests == [permission])
            let url = "x-apple.systempreferences:com.apple.preference.security?" + pane
            precondition(opened == [url, url])
            try refuses {
                _ = try WindowPermission.handle(args, granted: { _ in true }, request: { _ in preconditionFailure() },
                                                open: { _ in false })
            }
        }
        print("PASS passive checks, explicit permission requests and fixed settings panes")
    }

    static func windowTree() throws {
        let root = try WindowNodeScope(role: "AXWindow", isRoot: true, windowMatches: nil)
        let group = try WindowNodeScope(role: "AXGroup", isRoot: false, windowMatches: nil)
        let button = try WindowNodeScope(role: "AXButton", isRoot: false, windowMatches: true)
        let unbound = try WindowNodeScope(role: "AXTextField", isRoot: false, windowMatches: nil)
        precondition(root == .container && group == .container)
        precondition(button == .listedControl && unbound == .unlistedControl)
        for role in ["AXGroup", "AXButton"] {
            try refuses { _ = try WindowNodeScope(role: role, isRoot: false, windowMatches: false) }
        }
        try refuses { _ = try WindowNodeScope(role: "AXWindow", isRoot: false, windowMatches: true) }
        try refuses { _ = try WindowNodeScope(role: "AXGroup", isRoot: true, windowMatches: nil) }
        print("PASS rooted containers, unlisted controls and explicit window mismatches")
    }

    static func selection() throws {
        let request = try command(["pid": 7, "window": 9])
        let other = identity(bundleId: bundle.lowercased())
        let selected = try request.select(pids: [7], windows: [identity(), other], ownProcesses: [8])
        precondition(selected == identity())
        for pids: Set<Int32> in [[], [8], [7, 8]] {
            try refuses { _ = try request.select(pids: pids, windows: [identity()], ownProcesses: []) }
        }
        for windows in [[], [other], [identity(window: 8)], [identity(), identity(window: 8)]] {
            try refuses { _ = try request.select(pids: [7], windows: windows, ownProcesses: []) }
        }
        try refuses { _ = try request.select(pids: [7], windows: [identity()], ownProcesses: [7]) }
        try refuses { _ = try request.select(pids: [8], windows: [identity(pid: 8)], ownProcesses: []) }
        print("PASS exact bundle, unique instance and window, caller exclusion, pinned IDs")
    }

    static func multipleWindows() throws {
        let unbound = try command(), pinned = try command(["pid": 7, "window": 9])
        let first = identity(window: 8), second = identity()
        for candidates in [[first, second], [second, first]] {
            let selected = try unbound.select(pids: [7], windows: candidates, ownProcesses: []) { owner in
                precondition(owner == 7)
                return 9
            }
            precondition(selected == second)
            try refuses { _ = try unbound.select(pids: [7], windows: candidates, ownProcesses: []) { _ in nil } }
            try refuses { _ = try unbound.select(pids: [7], windows: candidates, ownProcesses: []) { _ in 10 } }
            try refuses { _ = try pinned.select(pids: [7], windows: candidates, ownProcesses: []) { _ in 8 } }
        }
        let a = NSNumber(value: 8), b = NSNumber(value: 9)
        let unique = try second.resolveRoot([b], preferred: nil, visible: 1) { _ in preconditionFailure() }
        precondition(unique == b)
        for preferred in try [preferredRoot(focused: b, main: b), preferredRoot(focused: b, main: nil),
                              preferredRoot(focused: nil, main: b)] {
            let root = try second.resolveRoot([a, b], preferred: preferred, visible: 2) { $0.uint32Value }
            precondition(root == b)
        }
        try refuses { _ = try preferredRoot(focused: a, main: b) }
        try refuses { _ = try second.resolveRoot([a, b], preferred: nil, visible: 2) { $0.uint32Value } }
        try refuses { _ = try second.resolveRoot([a, b], preferred: a, visible: 1) { $0.uint32Value } }
        try refuses { _ = try second.resolveRoot([a], preferred: a, visible: 2) { $0.uint32Value } }
        try refuses { _ = try second.resolveRoot([b, b], preferred: b, visible: 2) { $0.uint32Value } }
        try refuses { _ = try second.resolveRoot([a, b], preferred: b, visible: 2) { _ in throw WindowFailure(message: "Unavailable") } }
        print("PASS main and focused selection, exact AX identity, ambiguity and missing window support")
    }

    static func windowStack() throws {
        func row(_ id: UInt32, owner: Int32 = 7, layer: Int = 0, frame: CGRect = bounds) -> [String: Any] {
            [kCGWindowNumber as String: id, kCGWindowOwnerPID as String: owner, kCGWindowLayer as String: layer,
             kCGWindowIsOnscreen as String: true, kCGWindowBounds as String: frame.dictionaryRepresentation]
        }
        let target = row(9), sibling = row(8), moved = bounds.offsetBy(dx: 100, dy: 0)
        let count = try identity().verifyStack([row(5, owner: 11), row(3, frame: moved), target, sibling])
        precondition(count == 3)
        for rows in [[target, target], [sibling, target], [row(6, layer: 1), target], [row(9, frame: moved)],
                     [row(9, layer: 1)], [row(9, owner: 8)], [sibling], [[:], target]] {
            try refuses { _ = try identity().verifyStack(rows) }
        }
        for (subrole, modal, sheets) in [("AXDialog", false, false), ("AXStandardWindow", true, false),
                                         ("AXStandardWindow", false, true)] {
            try refuses { try checkWindowRoot(role: "AXWindow", subrole: subrole, modal: modal, sheets: sheets) }
        }
        print("PASS covered windows, moved or missing targets, modal windows and sheets")
    }

    static func coordinates() throws {
        let geometry = try WindowGeometry(identity(rect: CGRect(x: -100, y: 10, width: 1600, height: 800)), pixelScale: 2)
        precondition(geometry.width == 1280 && geometry.height == 640)
        let rect = geometry.pixels(CGRect(x: -105, y: 20, width: 25, height: 30))
        precondition(rect == CGRect(x: 0, y: 8, width: 16, height: 24))
        precondition(geometry.pixels(CGRect(x: 2000, y: 0, width: 50, height: 50)) == nil)
        let tall = try WindowGeometry(identity(rect: CGRect(x: 0, y: 0, width: 400, height: 800)), pixelScale: 2)
        precondition(tall.width == 640 && tall.height == 1280)
        try refuses { _ = try WindowGeometry(identity(rect: .zero), pixelScale: 1) }
        let settings = windowConfiguration(geometry)
        precondition(settings.ignoreShadowsSingleWindow && !settings.showsCursor && !settings.preservesAspectRatio)
        if #available(macOS 14.2, *) { precondition(!settings.includeChildWindows) }
        let control = WindowControl(role: "AXButton", subrole: nil, label: String(repeating: "X", count: 200),
                                    bounds: bounds, focused: false, enabled: true)
        let state = WindowState(geometry: geometry, controls: Array(repeating: control, count: 256))
        precondition(state.elements.utf8.count <= 12 * 1024 && state.listed > 0 && state.listed <= 128)
        precondition(state.elements.split(separator: "\n").count == state.listed)
        print("PASS scaled and clipped coordinates, capture configuration and bounded element map")
    }

    static func frames() throws {
        let snapshot = try fixture()
        let repeatFrame = try fixture()
        precondition(snapshot.frame == repeatFrame.frame && snapshot.frame.utf8.count == 64)
        precondition(snapshot.frame.allSatisfy { "0123456789abcdef".contains($0) })
        let moved = identity(rect: bounds.offsetBy(dx: 1, dy: 0))
        for other in try [fixture(color: 0), fixture(focused: true), fixture(identity(pid: 8)), fixture(identity(window: 8)),
                          fixture(identity(bundleId: "org.example.Other")), fixture(moved)] {
            precondition(snapshot.frame != other.frame)
        }
        let reply = try snapshot.response()
        precondition(reply.count == 7 && reply["elements"] as? String == "1 AXButton [0,0,32,16] Open fixture\n")
        let jpeg = Data(base64Encoded: reply["jpeg"] as! String)!
        let source = CGImageSourceCreateWithData(jpeg as CFData, nil)!
        let decoded = CGImageSourceCreateImageAtIndex(source, 0, nil)!
        precondition(jpeg.starts(with: [0xff, 0xd8]) && decoded.width == 32 && decoded.height == 16)
        print("PASS frame stability, pixel, AX, identity and geometry invalidation, JPEG round-trip")
    }

    static func actions() async throws {
        let snapshot = try fixture()
        let fields: [String: Any] = ["action": "click", "pid": 7, "window": 9, "frame": snapshot.frame]
        for missing in ["window", "pid", "frame"] {
            try refuses { try command(fields.filter { $0.key != missing }).validate() }
        }
        try refuses { try command(["frame": String(repeating: "A", count: 64)]).validate() }
        for wait in [-1, 10_001] { try refuses { try command(["waitMs": wait]).validate() } }
        let request = try command(fields)
        var inputs = 0
        let session = WindowSession<Int>()
        func run(_ request: WindowCommand, _ frame: WindowFrame) async throws -> [String: Any] {
            try await session.run(request, prepare: { _ in
                { WindowInspection(controls: 42, snapshot: { (frame, 42) }) }
            }, verify: { precondition($0 == $1) }, approach: { _ in nil }) { controls in
                precondition(frame.geometry.identity == identity() && controls == 42)
                inputs += 1
            }
        }
        for stale in try [fixture(color: 0), fixture(focused: true), fixture(identity(window: 10)), fixture(identity(pid: 9))] {
            _ = try await run(command(), snapshot)
            do {
                _ = try await run(request, stale)
                preconditionFailure("Changed window accepted")
            } catch is WindowFailure {}
        }
        precondition(inputs == 0)
        _ = try await run(command(), snapshot)
        let reply = try await run(request, snapshot)
        precondition(inputs == 1 && reply.count == 1 && reply["acted"] as? Bool == true)
        print("PASS validation, refusal on stale input and one action on identical frame")
    }

    static func polling() async throws {
        let snapshot = try fixture()
        let changed = try fixture(focused: true)
        let request = try command(["frame": snapshot.frame, "waitMs": 500])
        var count = 0
        func observe(_ request: WindowCommand, next: WindowFrame) async throws -> [String: Any] {
            count = 0
            return try await WindowSession<Void>().run(request, prepare: { previous in
                precondition(count == 0 ? previous == nil : previous == identity())
                count += 1
                return { WindowInspection(controls: (), snapshot: { (count == 1 ? snapshot : next, ()) }) }
            }, verify: { _, _ in preconditionFailure("Observation verified input") },
               approach: { _ in preconditionFailure("Observation moved") },
               act: { _ in preconditionFailure("Observation acted") })
        }
        try refuses { try identity(window: 10).verify(request, previous: identity()) }
        let reply = try await observe(request, next: changed)
        precondition(count == 2 && reply["frame"] as? String == changed.frame && reply["jpeg"] != nil)
        let same = try await observe(command(["frame": snapshot.frame, "waitMs": 5]), next: snapshot)
        precondition(same.count == 2 && same["unchanged"] as? Bool == true && same["frame"] as? String == snapshot.frame)
        let task = Task { try await observe(request, next: snapshot) }
        task.cancel()
        do { _ = try await task.value; preconditionFailure("Cancellation ignored") } catch is CancellationError {}
        print("PASS bounded polling, early change, unchanged without image and cancellation")
    }

    static func session() async throws {
        let session = WindowSession<Int>()
        let snapshot = try fixture()
        let observe = try command(["window": 9, "pid": 7, "frame": snapshot.frame])
        let input = try command(["action": "key", "key": "a", "window": 9, "pid": 7, "frame": snapshot.frame])
        var captures = 0, inputs = 0
        func run(_ request: WindowCommand, frame: WindowFrame = snapshot, handle: Int = 1) async throws -> [String: Any] {
            try await session.run(request, prepare: { previous in
                precondition(previous == (captures == 0 ? nil : identity()))
                captures += 1
                return { WindowInspection(controls: handle, snapshot: { (frame, handle) }) }
            }, verify: { source, current in
                guard source == current else { throw WindowFailure(message: "Replaced control.") }
            }, approach: { _ in
                precondition(request.action == "key" && handle == 1)
                return nil
            }, act: { _ in inputs += 1 })
        }
        func denied(_ request: WindowCommand, frame: WindowFrame = snapshot, handle: Int = 1) async throws {
            do {
                _ = try await run(request, frame: frame, handle: handle)
                preconditionFailure("Unexpected session command acceptance")
            } catch is WindowFailure {}
        }
        try await denied(input)
        for field in [["text": "fixture"], ["key": "a"], ["element": 1], ["x": 0], ["endY": 0],
                      ["deltaX": 1], ["pointer": ["x": 0, "y": 0]]] as [[String: Any]] {
            try await denied(command(field))
        }
        precondition(captures == 0)
        let unchanged = try await run(observe)
        precondition(unchanged["unchanged"] as? Bool == true)
        let acted = try await run(input)
        precondition(acted.count == 1 && acted["acted"] as? Bool == true)
        try await denied(input)
        for field in [["bundleId": "org.example.Other"], ["pid": 8], ["window": 10]] as [[String: Any]] {
            try await denied(command(field))
        }
        precondition(captures == 2 && inputs == 1)
        try await denied(command(), frame: fixture(identity(window: 10)))
        try await denied(command(), frame: fixture(identity(pid: 8)))
        _ = try await run(command())
        try await denied(input, handle: 2)
        try await denied(input)
        _ = try await run(observe)
        try await denied(input, frame: fixture(color: 0))
        _ = try await run(observe)
        try await denied(command(), frame: fixture(identity(window: 10)))
        try await denied(input)
        precondition(inputs == 1 && captures == 10)
        print("PASS initial observe, pinned session, unchanged authorization, consumed input and replaced controls")
    }

    static func arrival() async throws {
        let session = WindowSession<Int>()
        let snapshot = try fixture()
        let input = try command(["action": "press", "element": 1, "pid": 7, "window": 9, "frame": snapshot.frame])
        var inputs = 0
        let changed = try fixture(color: 0)
        let changes = try [snapshot, changed, fixture(focused: true), fixture(identity(window: 10)), snapshot, snapshot]
        for (index, final) in changes.enumerated() {
            var count = 0
            let (started, signal) = AsyncStream<Void>.makeStream()
            let (ready, prepared) = AsyncStream<Void>.makeStream()
            let stopped = OSAllocatedUnfairLock(initialState: false)
            func run(_ request: WindowCommand) async throws {
                _ = try await session.run(request, prepare: { _ in
                    count += 1
                    switch count {
                    case 1: return { WindowInspection(controls: 1, snapshot: { (snapshot, 1) }) }
                    case 2:
                        // The initial image is taken during motion. A mismatch
                        // must cancel motion even if the final image would match.
                        return { WindowInspection(controls: 1) {
                            for await _ in started { break }
                            return (index == 0 ? changed : snapshot, 1)
                        } }
                    default:
                        prepared.yield()
                        return {
                            precondition(stopped.withLock { $0 })
                            return WindowInspection(controls: 1, snapshot: { (final, index == 4 ? 2 : 1) })
                        }
                    }
                }, verify: { source, current in
                    guard source == current else { throw WindowFailure(message: "Replaced target.") }
                }, approach: { _ in
                    return {
                        defer { stopped.withLock { $0 = true } }
                        signal.yield()
                        for await _ in ready { break }
                        try Task.checkCancellation()
                        return WindowPointerPosition(x: 0.5, y: 0.5)
                    }
                }, act: { handle in
                    precondition(handle == 1 && index == 5)
                    inputs += 1
                })
            }
            try await run(command())
            do {
                try await run(input)
                precondition(index == 5)
            } catch is WindowFailure { precondition(index != 5) }
            precondition(count == (index == 0 ? 2 : 3) && stopped.withLock { $0 })
        }
        precondition(inputs == 1)
        print("PASS concurrent movement, cancellation, exact arrival pixels, AX, identity and handle checks")
    }

    static func jsonLines() async throws {
        let input = Pipe(), output = Pipe()
        let observe = Data(#"{"bundleId":"org.example.Fixture","action":"observe"}"#.utf8)
        let line = observe + Data([10])
        let writer = input.fileHandleForWriting
        let (started, signal) = AsyncStream<Void>.makeStream()
        let channel = WindowCommandChannel(input: input.fileHandleForReading, output: output.fileHandleForWriting) { request in
            if request.action == "observe" { return ["unchanged": true, "frame": String(repeating: "0", count: 64)] }
            signal.yield()
            try await Task.sleep(for: .seconds(10))
            preconditionFailure("EOF failed to cancel pending input")
        }
        let serving = Task { await channel.serve() }
        func readReply() throws -> [String: Any] {
            let reader = output.fileHandleForReading
            var event = pollfd(fd: reader.fileDescriptor, events: Int16(POLLIN), revents: 0)
            precondition(poll(&event, 1, 2000) == 1, "Missing reply on an open pipe")
            let bytes = reader.availableData
            precondition(bytes.last == 10 && bytes.filter { $0 == 10 }.count == 1)
            return try JSONSerialization.jsonObject(with: bytes) as! [String: Any]
        }
        try writer.write(contentsOf: Data("private-fixture\n".utf8))
        let malformed = try readReply()
        precondition(malformed.count == 1 && malformed["error"] as? String == "Expected one JSON window command.")
        let padding = Data(repeating: 32, count: WindowCommand.limit - observe.count)
        try writer.write(contentsOf: padding)
        try writer.write(contentsOf: line)
        let boundary = try readReply()
        precondition(boundary.count == 2 && boundary["unchanged"] as? Bool == true)
        try writer.write(contentsOf: padding + Data([32]) + line)
        let excess = try readReply()
        precondition(excess["error"] as? String == "Window command exceeds 64 KiB.")
        try writer.write(contentsOf: line)
        let next = try readReply()
        precondition(next["unchanged"] as? Bool == true)
        try writer.write(contentsOf: Data("{\"bundleId\":\"org.example.Fixture\",\"action\":\"press\"}\n".utf8))
        for await _ in started { break }
        try writer.close()
        await serving.value
        let cancelled = try readReply()
        precondition(cancelled.count == 1 && cancelled["error"] != nil)

        for payload in [Data(), observe, line, line + line] {
            let source = Pipe(), sink = Pipe()
            try source.fileHandleForWriting.write(contentsOf: payload)
            try source.fileHandleForWriting.close()
            let once = WindowCommandChannel(input: source.fileHandleForReading, output: sink.fileHandleForWriting) { request in
                precondition(request.action == "observe")
                return ["unchanged": true, "frame": String(repeating: "0", count: 64)]
            }
            await once.serve()
            try sink.fileHandleForWriting.close()
            let bytes = try sink.fileHandleForReading.readToEnd() ?? Data()
            let replies = bytes.split(separator: 10)
            precondition(replies.count == (payload.isEmpty ? 0 : payload == line + line ? 2 : 1))
            if let first = replies.first {
                let reply = try JSONSerialization.jsonObject(with: first) as! [String: Any]
                precondition(reply["unchanged"] as? Bool == true && bytes.last == 10)
            }
        }
        print("PASS interactive JSONL, fragmented 64 KiB, overflow recovery, redaction, EOF and cancellation")
    }

    static func main() async throws {
        try permissionsAndPrivacy()
        try permissionCommands()
        try windowTree()
        try selection()
        try multipleWindows()
        try windowStack()
        try coordinates()
        try frames()
        try await actions()
        try await polling()
        try await session()
        try await arrival()
        try await jsonLines()
        print("13 fixture suites passed")
    }
}
