import ApplicationServices
import Foundation

struct WindowFailure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

struct WindowInputTarget {
    let identity: WindowIdentity
    var pid: Int32 { identity.pid }
    var window: UInt32 { identity.window }
    var bounds: CGRect { identity.bounds }
    let width: Int
    let height: Int
    let root: AXUIElement
    let elements: [AXUIElement]
    let controlBounds: [CGRect]
    let stateDigest: Data
}

// Session-only coordinates in the window's top-left, unit-square space.
struct WindowPointerPosition: Decodable, Equatable {
    let x: Double
    let y: Double
}

struct WindowCommand: Decodable {
    let bundleId: String?
    let action: String
    let window: UInt32?
    let pid: Int32?
    let frame: String?
    let waitMs: Int?
    let element: Int?
    let x: Int?
    let y: Int?
    let endX: Int?
    let endY: Int?
    let text: String?
    let key: String?
    let deltaX: Int?
    let deltaY: Int?
    var pointer: WindowPointerPosition? = nil

    var scope: String? = nil
    var display: UInt32? = nil
    var state: PointerStatus? = nil
    var width: Int? = nil
    var height: Int? = nil
    var name: String? = nil
    var target: String? = nil
    var button: String? = nil
    /// The input addresses the live stream: coordinates are stream pixels, no observation frame.
    var stream: Bool? = nil

    struct Quiet: Codable {
        var pointer: Int?
        var keyboard: Int?
        var click: Int?
    }
    var quiet: Quiet? = nil

    var holding: Bool { isScreen && (action == "hold" || action == "release") }
    static let streamInputs: Set<String> = ["click", "double_click", "move", "drag", "scroll", "type", "key", "hold", "release"]
    var isScreen: Bool { scope == "screen" }

    static let limit = 64 * 1024

    static func decode(_ data: Data) throws -> WindowCommand {
        guard data.count <= limit else { throw WindowFailure(message: "Window command exceeds 64 KiB.") }
        guard let command = try? JSONDecoder().decode(WindowCommand.self, from: data),
              command.isScreen || command.bundleId != nil else {
            throw WindowFailure(message: "Expected one JSON window command.")
        }
        return command
    }

    func validate() throws {
        guard scope == nil || scope == "window" || isScreen, !action.isEmpty else {
            throw WindowFailure(message: "Invalid application, action or window identity.")
        }
        if let quiet {
            guard isScreen, !["observe", "poll", "status", "begin", "open"].contains(action),
                  [quiet.pointer, quiet.keyboard, quiet.click].allSatisfy({ (0...10_000).contains($0 ?? 0) }) else {
                throw WindowFailure(message: "Invalid quiet period.")
            }
        }
        if let pointer, !(0...1).contains(pointer.x) || !(0...1).contains(pointer.y) {
            throw WindowFailure(message: "Invalid window pointer position.")
        }
        if let frame, frame.utf8.count != 64 || !frame.utf8.allSatisfy({ (48...57).contains($0) || (97...102).contains($0) }) {
            throw WindowFailure(message: "Expected a lowercase SHA-256 frame.")
        }
        guard (0...10_000).contains(waitMs ?? 0) else {
            throw WindowFailure(message: "waitMs must be between 0 and 10000.")
        }
        guard (state != nil) == (isScreen && action == "status") else { throw WindowFailure(message: "Invalid pointer state.") }
        guard target == nil || (isScreen && action == "open") else { throw ScreenOpen.missing }
        guard (width == nil && height == nil) || (isScreen && action == "inspect") else { throw ImageGeometry.invalidRegion }
        guard name == nil || (isScreen && action == "hotkey") else { throw ScreenHotkey.unknown }
        if isScreen {
            guard bundleId == nil, pid == nil || action == "stream", window == nil, element == nil, pointer == nil,
                  display != 0, stream == nil || (stream == true && Self.streamInputs.contains(action)) else {
                throw WindowFailure(message: "Invalid screen target.")
            }
            if action == "stream" || action == "stream_stop" || action == "resume" {
                guard action == "stream" || pid == nil, (pid ?? 1) > 0, display == nil, frame == nil, waitMs == nil,
                      quiet == nil, button == nil, key == nil, text == nil, x == nil, y == nil, endX == nil, endY == nil,
                      deltaX == nil, deltaY == nil else {
                    throw WindowFailure(message: "Unexpected screen arguments.")
                }
                return
            }
            if action == "poll" || action == "status" || action == "begin" {
                guard display == nil, frame == nil, waitMs == nil, button == nil, key == nil, text == nil,
                      x == nil, y == nil, endX == nil, endY == nil, deltaX == nil, deltaY == nil else {
                    throw WindowFailure(message: "Unexpected screen arguments.")
                }
                return
            }
            if action == "inspect" {
                guard display != nil, frame != nil, quiet == nil, waitMs == nil, button == nil,
                      key == nil, text == nil, endX == nil, endY == nil, deltaX == nil, deltaY == nil,
                      x != nil, y != nil, width != nil, height != nil else { throw ImageGeometry.invalidRegion }
                return
            }
            if action == "hotkey" {
                guard let name, ScreenHotkey.shortcuts[name] != nil else { throw ScreenHotkey.unknown }
                guard display == nil, frame == nil, waitMs == nil, button == nil, key == nil, text == nil,
                      x == nil, y == nil, endX == nil, endY == nil, deltaX == nil, deltaY == nil else {
                    throw WindowFailure(message: "Unexpected shortcut arguments.")
                }
                return
            }
            if action == "open" {
                guard target != nil, display == nil, frame == nil, waitMs == nil, button == nil, key == nil, text == nil,
                      x == nil, y == nil, endX == nil, endY == nil, deltaX == nil, deltaY == nil else { throw ScreenOpen.missing }
                return
            }
            if holding {
                guard waitMs == nil, text == nil,
                      endX == nil, endY == nil, deltaX == nil, deltaY == nil,
                      (key != nil && button == nil && x == nil && y == nil && (display == nil) == (frame == nil)) ||
                      (key == nil && ["left", "right", "middle"].contains(button) && x != nil && y != nil && display != nil && frame != nil)
                else { throw WindowFailure(message: "Choose one key or mouse button.") }
                return
            }
            if action != "observe" {
                guard stream == true ? display == nil && frame == nil : display != nil && frame != nil, waitMs == nil,
                      ["click", "double_click", "drag", "move", "scroll", "key", "type"].contains(action),
                      button == nil || (["click", "double_click", "drag"].contains(action) && ["left", "right", "middle"].contains(button)) else {
                    throw WindowFailure(message: "Invalid screen input command.")
                }
                return
            }
            guard button == nil else { throw WindowFailure(message: "Unexpected observation arguments.") }
        } else if bundleId?.isEmpty != false || (pid ?? 1) <= 0 || window == 0 || display != nil || button != nil {
            throw WindowFailure(message: "Invalid application, action or window identity.")
        }
        if action == "observe" {
            guard element == nil, x == nil, y == nil, endX == nil, endY == nil, deltaX == nil, deltaY == nil,
                  key == nil, text == nil, pointer == nil else {
                throw WindowFailure(message: "Window observations do not accept input arguments.")
            }
        } else if pid == nil || window == nil || frame == nil || (waitMs ?? 0) != 0 {
            throw WindowFailure(message: "Input requires pid, window and frame from an observation without a wait.")
        }
    }
}

// The serial I/O queue owns the line buffer and active task. It keeps reading while
// a command runs: EOF must cancel even a suspended animation or a long observation.
final class WindowCommandChannel: @unchecked Sendable {
    private let queue = DispatchQueue(label: "computer-use.commands")
    private let input: FileHandle
    private let output: FileHandle
    var cleanup: () -> Void = {}
    private let execute: @Sendable (WindowCommand) async throws -> [String: Any]
    private var line = Data()
    private var pending: [Data] = []
    private var overflow = 0
    private var active: Task<Void, Never>?
    private var closed = false
    private var first = true
    private var cancellable = false

    init(input: FileHandle, output: FileHandle, execute: @escaping @Sendable (WindowCommand) async throws -> [String: Any]) {
        self.input = input
        self.output = output
        self.execute = execute
    }

    func serve() async {
        let reader = DispatchSource.makeReadSource(fileDescriptor: input.fileDescriptor, queue: queue)
        await withCheckedContinuation { finished in
            reader.setCancelHandler { finished.resume() }
            reader.setEventHandler { [self] in
                // Foundation may try to fill a whole buffer before returning on a pipe.
                var bytes = [UInt8](repeating: 0, count: 8192)
                let count = Darwin.read(input.fileDescriptor, &bytes, bytes.count)
                if count < 0 && (errno == EINTR || errno == EAGAIN) { return }
                if count > 0 {
                    for byte in bytes.prefix(count) {
                        if byte == 10 {
                            enqueue()
                        } else if line.count <= WindowCommand.limit {
                            // Keep one excess byte, then discard through the next newline.
                            line.append(byte)
                        }
                    }
                } else {
                    reader.suspend()
                    closed = true
                    cleanup()
                    if !line.isEmpty { enqueue() }
                    if cancellable { active?.cancel() }
                }
                startNext(reader)
            }
            reader.resume()
        }
    }

    private func enqueue() {
        // The client serializes requests. Bound pipelined data without blocking EOF.
        if pending.count < 8 && overflow == 0 { pending.append(line) } else { overflow += 1 }
        line = Data()
    }

    private func stop(_ reader: DispatchSourceRead) {
        reader.cancel()
        if closed { reader.resume() }
    }

    private func startNext(_ reader: DispatchSourceRead) {
        guard active == nil else { return }
        guard !pending.isEmpty || overflow > 0 else {
            if closed { stop(reader) }
            return
        }
        let command = Result {
            guard !pending.isEmpty else {
                overflow -= 1
                throw WindowFailure(message: "Wait for each window result before sending another command.")
            }
            return try WindowCommand.decode(pending.removeFirst())
        }
        // A single JSON object followed by EOF is a complete, read-only request.
        cancellable = !first || !["observe", "poll"].contains(try? command.get().action)
        first = false
        let cancelled = closed && cancellable
        active = Task { [self] in
            let reply: [String: Any]
            do {
                let request = try command.get()
                if cancelled { throw CancellationError() }
                try Task.checkCancellation()
                reply = try await execute(request)
            } catch let failure as WindowFailure {
                reply = ["error": failure.message]
            } catch {
                reply = ["error": "Window operation could not be completed safely."]
            }
            if reply["error"] != nil { cleanup() }
            var bytes = (try? JSONSerialization.data(withJSONObject: reply, options: .withoutEscapingSlashes))
                ?? Data(#"{"error":"Invalid window response."}"#.utf8)
            bytes.append(10)
            let written = (try? output.write(contentsOf: bytes)) != nil
            queue.async { [self] in
                active = nil
                if written { startNext(reader) } else { stop(reader) }
            }
        }
    }
}
