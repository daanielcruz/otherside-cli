import AppKit
import Carbon.HIToolbox

enum ScreenKeyboard {
    typealias Layout = [Character: (CGKeyCode, CGEventFlags)]

    static func current() -> Layout {
        let source = TISCopyCurrentKeyboardLayoutInputSource().takeRetainedValue()
        return withExtendedLifetime(source) {
            guard let property = TISGetInputSourceProperty(source, kTISPropertyUnicodeKeyLayoutData) else { return [:] }
            let data = Unmanaged<CFData>.fromOpaque(property).takeUnretainedValue()
            guard let bytes = CFDataGetBytePtr(data) else { return [:] }
            let layout = UnsafeRawPointer(bytes).assumingMemoryBound(to: UCKeyboardLayout.self)
            let keyboard = UInt32(LMGetKbdType())
            return lookup { code, flags in
                var state: UInt32 = 0
                var length = 0
                var units = [UniChar](repeating: 0, count: 16)
                let status = UCKeyTranslate(layout, code, UInt16(kUCKeyActionDown), UInt32(flags.rawValue >> 16),
                                            keyboard, 0, &state, units.count, &length, &units)
                guard status == noErr, state == 0, length > 0 else { return nil }
                return String(decoding: units.prefix(length), as: UTF16.self)
            }
        }
    }

    static func lookup(_ translate: (CGKeyCode, CGEventFlags) -> String?) -> Layout {
        var result = Layout()
        let modifiers: [CGEventFlags] = [[], .maskShift, .maskAlternate, [.maskShift, .maskAlternate]]
        for flags in modifiers {
            for code in CGKeyCode(0)...127 {
                guard let text = translate(code, flags), text.count == 1, let character = text.first,
                      result[character] == nil else { continue }
                result[character] = (code, flags)
            }
        }
        return result
    }
}

enum ScreenHotkey {
    static let unknown = WindowFailure(message: "Unknown system shortcut.")
    static let shortcuts: [String: (id: String, code: CGKeyCode, flags: CGEventFlags)] = [
        "spotlight": ("64", 49, .maskCommand),
        "spotlight_window": ("65", 49, [.maskAlternate, .maskCommand]),
        "mission_control": ("32", 126, .maskControl),
        "application_windows": ("33", 125, .maskControl),
        "show_desktop": ("36", 103, .maskSecondaryFn),
        "focus_menu_bar": ("7", 120, [.maskControl, .maskSecondaryFn]),
        "focus_dock": ("8", 99, [.maskControl, .maskSecondaryFn]),
        "focus_next_window": ("9", 118, [.maskControl, .maskSecondaryFn]),
        "focus_application_window": ("27", 50, .maskCommand),
        "next_input_source": ("61", 49, [.maskControl, .maskAlternate]),
        "previous_input_source": ("60", 49, .maskControl),
        "screenshot": ("28", 20, [.maskCommand, .maskShift]),
        "screenshot_region": ("30", 21, [.maskCommand, .maskShift]),
        "screenshot_to_clipboard": ("29", 20, [.maskCommand, .maskShift, .maskControl]),
        "screenshot_region_to_clipboard": ("31", 21, [.maskCommand, .maskShift, .maskControl]),
        "space_left": ("79", 123, .maskControl),
        "space_right": ("81", 124, .maskControl),
        "zoom_in": ("17", 24, [.maskCommand, .maskAlternate]),
        "zoom_out": ("19", 27, [.maskCommand, .maskAlternate]),
        "look_up_word": ("70", 2, [.maskCommand, .maskControl])
    ]

    static func resolve(_ name: String, in preferences: [String: Any]) throws -> (CGKeyCode, CGEventFlags) {
        guard let shortcut = shortcuts[name] else { throw unknown }
        guard let entry = preferences[shortcut.id] else { return (shortcut.code, shortcut.flags) }
        let invalid = WindowFailure(message: "Cannot read that system shortcut.")
        guard let settings = entry as? [String: Any], let enabled = settings["enabled"] as? Bool else { throw invalid }
        guard enabled else { throw WindowFailure(message: "That system shortcut is turned off in System Settings.") }
        guard let value = settings["value"] as? [String: Any], let values = value["parameters"] as? [NSNumber],
              values.count == 3, values.allSatisfy({ CFGetTypeID($0) != CFBooleanGetTypeID() }),
              let parameters = values as? [Int], UInt16(exactly: parameters[0]) != nil,
              (0...127).contains(parameters[1]), let flags = UInt32(exactly: parameters[2]) else { throw invalid }
        let modifiers: CGEventFlags = [.maskCommand, .maskControl, .maskAlternate, .maskShift, .maskSecondaryFn, .maskNumericPad]
        return (CGKeyCode(parameters[1]), CGEventFlags(rawValue: UInt64(flags)).intersection(modifiers))
    }
}

struct ScreenControl {
    enum Input { case escape, user, own, pointer, click, stop }

    static func key(_ code: Int64, flags: CGEventFlags, repeating: Bool) -> Input {
        if repeating { return .user }
        if code == 53 { return .escape }
        return code == 47 && flags.contains([.maskCommand, .maskShift]) ? .stop : .user
    }
    private var pointer = -TimeInterval.infinity
    private var keyboard = -TimeInterval.infinity
    private var click = -TimeInterval.infinity
    static let busy = WindowFailure(message: "Paused: the user is using the Mac.")

    func remaining(_ action: String, at now: TimeInterval, quiet: WindowCommand.Quiet? = nil) -> TimeInterval {
        let move = pointer + Double(quiet?.pointer ?? 0) / 1000
        let press = click + Double(quiet?.click ?? 0) / 1000
        let key = keyboard + Double(quiet?.keyboard ?? 0) / 1000
        switch action {
        case "key", "type", "hotkey": return max(0, key - now)
        case "scroll": return max(0, press - now)
        case "click", "double_click", "drag": return max(0, max(move, press) - now)
        default: return 0
        }
    }

    func quietMs(at now: TimeInterval) -> Int {
        let seconds = max(remaining("click", at: now), remaining("key", at: now))
        return Int((seconds * 1000 - 0.000001).rounded(.up))
    }

    func delay(_ action: String, quiet: WindowCommand.Quiet?, start: TimeInterval, now: TimeInterval) throws -> TimeInterval {
        try check()
        let wait = remaining(action, at: now, quiet: quiet)
        if wait == 0 { return 0 }
        guard now < start + 5 else { throw Self.busy }
        return min(wait, start + 5 - now)
    }

    private var escape: TimeInterval?
    private(set) var stopped = false
    private(set) var paused = false

    mutating func receive(_ input: Input, at time: TimeInterval, targeted: Bool = false) {
        guard input != .own, !stopped else { return }
        switch input {
        case .pointer: pointer = time
        case .click: click = time
        default: keyboard = time
        }
        if input == .stop { stopped = true }
        if input == .escape {
            if let escape, (0...1).contains(time - escape) { stopped = true }
            escape = time
        }
        paused = !stopped && (paused || targeted)
    }

    mutating func observed() { paused = false }

    // A stop or takeover ends the task it happened in; the next task starts without it.
    mutating func restart() {
        stopped = false
        paused = false
        escape = nil
    }

    func check() throws {
        if stopped { throw WindowFailure(message: "Stopped by the user.") }
        if paused { throw WindowFailure(message: "Paused: the user took over.") }
    }
}

struct HeldInputs {
    struct Entry {
        let name: String
        let pid: Int32
        let flags: CGEventFlags
        let release: (CGEventFlags) -> Void
    }
    private var entries: [Entry] = []

    var active: Bool { !entries.isEmpty }

    mutating func change(_ entry: Entry, down: Bool) throws {
        let index = entries.firstIndex { $0.name == entry.name }
        if down, index == nil { entries.append(entry) }
        else if !down, let index, entries[index].pid == entry.pid {
            entries.remove(at: index)
        } else { throw WindowFailure(message: "That input is not in the expected state.") }
    }

    func flags(_ pid: Int32) -> CGEventFlags {
        entries.filter { $0.pid == pid }.reduce([]) { $0.union($1.flags) }
    }

    mutating func clear() {
        while let entry = entries.popLast() { entry.release(flags(entry.pid)) }
    }
}

final class ScreenInputs {
    private let lock = NSLock()
    private var targetPID: Int32?
    private var held = HeldInputs()
    private var control = ScreenControl()
    private static let marker = Int64.random(in: 1...Int64.max)
    private var tap: CFMachPort?
    private var onStop: (() -> Void)?
    var monitoring: Bool { tap != nil }
    var state: ScreenControl { lock.withLock { control } }

    static func mark(_ event: CGEvent) {
        event.setIntegerValueField(.eventSourceUserData, value: marker)
    }

    func begin() throws {
        try lock.withLock { try control.check() }
    }

    func observed() {
        lock.withLock { control.observed() }
    }

    func restart() { lock.withLock { control.restart() } }

    func listen(onStop: @escaping () -> Void) {
        guard CGPreflightListenEventAccess() else { return }
        let types: [CGEventType] = [.keyDown, .keyUp, .leftMouseUp, .rightMouseUp, .otherMouseUp, .flagsChanged, .mouseMoved, .leftMouseDown, .rightMouseDown,
                                    .otherMouseDown, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel]
        let mask = types.reduce(CGEventMask(0)) { $0 | (1 << $1.rawValue) }
        guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .listenOnly,
                                           eventsOfInterest: mask, callback: { _, type, event, context in
            if let context {
                let inputs = Unmanaged<ScreenInputs>.fromOpaque(context).takeUnretainedValue()
                inputs.receive(type, event)
            }
            return Unmanaged.passUnretained(event)
        }, userInfo: Unmanaged.passUnretained(self).toOpaque()),
              let source = CFMachPortCreateRunLoopSource(nil, port, 0) else { return }
        tap = port
        self.onStop = onStop
        Thread.detachNewThread {
            CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .defaultMode)
            CFRunLoopRun()
        }
    }

    private func receive(_ type: CGEventType, _ event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
            return
        }
        guard event.getIntegerValueField(.eventSourceUserData) != Self.marker else { return }
        let input: ScreenControl.Input
        switch type {
        case .keyDown:
            input = ScreenControl.key(event.getIntegerValueField(.keyboardEventKeycode), flags: event.flags,
                                      repeating: event.getIntegerValueField(.keyboardEventAutorepeat) != 0)
        case .keyUp, .flagsChanged: input = .user
        case .mouseMoved: input = .pointer
        default: input = .click
        }
        let stopped = lock.withLock {
            guard !control.stopped else { return false }
            let pid = Int32(exactly: event.getIntegerValueField(.eventTargetUnixProcessID))
            let targeted = targetPID != nil && pid == targetPID && input != .pointer
            control.receive(input, at: ProcessInfo.processInfo.systemUptime, targeted: targeted)
            if control.stopped || control.paused {
                held.clear()
            }
            return control.stopped
        }
        if stopped { onStop?() }
    }

    func wait(_ command: WindowCommand) async throws {
        let start = ProcessInfo.processInfo.systemUptime
        while true {
            try Task.checkCancellation()
            let delay = try state.delay(command.quietAction, quiet: command.quiet, start: start, now: ProcessInfo.processInfo.systemUptime)
            if delay == 0 { return }
            try await Task.sleep(for: .seconds(min(delay, 0.05)))
        }
    }

    func releaseAll() { lock.withLock { held.clear() } }

    func send(_ command: WindowCommand, _ event: CGEvent, pid: Int32) throws {
        func post(_ event: CGEvent) {
            Self.mark(event)
            // A system shortcut belongs to the session, not to one application.
            if command.action == "hotkey" { event.post(tap: .cgSessionEventTap) } else { event.postToPid(pid) }
        }
        try lock.withLock {
            try Task.checkCancellation()
            try control.check()
            guard control.remaining(command.quietAction, at: ProcessInfo.processInfo.systemUptime, quiet: command.quiet) == 0
            else { throw ScreenControl.busy }
            let down = event.type == .keyDown || event.type == .leftMouseDown || event.type == .rightMouseDown || event.type == .otherMouseDown
            let key = event.type == .keyDown || event.type == .keyUp || event.type == .flagsChanged
            if down || key || event.type == .leftMouseUp || event.type == .rightMouseUp || event.type == .otherMouseUp {
                guard let up = event.copy() else { throw screenChanged }
                let name = key ? "key-\(event.getIntegerValueField(.keyboardEventKeycode))" : "mouse-" + (command.button ?? "left")
                let flags: CGEventFlags = command.holding ? event.flags : []
                if !flags.isEmpty { event.type = .flagsChanged; up.type = .flagsChanged }
                else if key { up.type = .keyUp }
                else { up.type = command.button == "right" ? .rightMouseUp : command.button == "middle" ? .otherMouseUp : .leftMouseUp }
                try held.change(.init(name: name, pid: pid, flags: flags) { remaining in
                    up.flags = remaining
                    post(up)
                }, down: command.holding ? command.action == "hold" : down)
                if command.holding { event.flags = [] }
            }
            targetPID = pid
            event.flags.formUnion(held.flags(pid))
            post(event)
        }
    }
}

// A click delivered to an inactive application lands, but its field never becomes the key focus and
// draws no focus ring, so the agent cannot see that it may type. A real click activates the
// application; a background click does the same through Accessibility, leaving the pointer alone.
enum ScreenFocus {
    static let settleTimeout: Duration = .milliseconds(300)

    static func bringForward(_ pid: Int32) async {
        guard NSWorkspace.shared.frontmostApplication?.processIdentifier != pid else { return }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.15)
        guard AXUIElementSetAttributeValue(app, kAXFrontmostAttribute as CFString, kCFBooleanTrue) == .success else { return }
        let deadline = ContinuousClock.now + settleTimeout
        while NSWorkspace.shared.frontmostApplication?.processIdentifier != pid, ContinuousClock.now < deadline {
            try? await Task.sleep(for: .milliseconds(20))
        }
    }
}

enum ScreenSafety {
    static func check(pid: Int32, bundle: String?, own: Set<Int32>) throws {
        guard !own.contains(pid) else {
            throw WindowFailure(message: "Computer use cannot target its own application or terminal.")
        }
        guard pid > 0, let bundle, !bundle.isEmpty else { throw screenChanged }
        try WindowCommand.checkApplication(bundle)
    }

    static func checkKeyboard(secureInput: Bool, secureField: Bool) throws {
        guard !secureInput else { throw WindowFailure(message: "Secure keyboard input is active.") }
        guard !secureField else { throw WindowFailure(message: "Cannot type into a secure text field.") }
    }

    static func verify(_ pid: Int32) throws {
        let app = NSRunningApplication(processIdentifier: pid)
        try check(pid: pid, bundle: app?.bundleIdentifier, own: ownProcessChain())
        guard app?.isTerminated == false else { throw screenChanged }
    }

    // Many apps expose no focused element. The system secure-input flag still covers their
    // password fields, so an unreadable focus is not a reason to refuse ordinary typing.
    static func secureFocus(_ pid: Int32) -> Bool {
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.15)
        guard let focus = try? relatedElement(app, kAXFocusedUIElementAttribute) else { return false }
        AXUIElementSetMessagingTimeout(focus, 0.15)
        let secureRole = ["AXRole", "AXSubrole"].contains { (try? attribute(focus, $0)) as? String == "AXSecureTextField" }
        let secureFlag = ["AXSecure", "AXSecureTextEntry", "AXProtected", "AXProtectedContent"].contains {
            (try? attribute(focus, $0)) as? Bool == true
        }
        return secureRole || secureFlag
    }
}

private extension WindowCommand {
    var quietAction: String { action == "hold" ? (key == nil ? "click" : "key") : action }
}

// Where an input lands: the last observed frame, or the live stream at the moment of input.
struct ScreenSurface {
    let bounds: CGRect
    let width: Int
    let height: Int
    let resolve: (CGPoint, [ScreenWindow]) throws -> ScreenWindow
    let keyboardTarget: Int32
    /// Whether the screen still matches the geometry the input was planned on.
    let current: () -> Bool

    init(_ observation: ScreenObservation) {
        let geometry = observation.display.geometry
        let id = observation.display.id
        bounds = geometry.bounds
        width = geometry.width
        height = geometry.height
        resolve = observation.target(at:current:)
        keyboardTarget = observation.frontmost
        current = { CGDisplayIsActive(id) != 0 && CGDisplayBounds(id) == geometry.bounds }
    }

    init(_ stream: ScreenStream) throws {
        guard stream.active else { throw ScreenStream.inactive }
        let source = stream.source
        let bounds = try source.bounds()
        self.bounds = bounds
        width = source.width
        height = source.height
        resolve = source.target(at:current:)
        keyboardTarget = source.keyboardTarget()
        current = { stream.active && (try? source.bounds()) == bounds }
    }
}

extension ScreenSession {
    func run(_ command: WindowCommand, pointer: WindowPointer) async throws -> [String: Any] {
        if !["observe", "inspect", "poll", "status", "begin", "stream", "stream_stop", "resume"].contains(command.action) {
            try inputs.begin()
        }
        try command.validate()
        if let state = command.state {
            if !inputs.state.stopped || state == .idle { try await pointer.status(state) }
            return ["acted": true]
        }
        if command.action == "begin" {
            inputs.restart()
            return ["acted": true]
        }
        if command.action == "poll" {
            let state = inputs.state
            return ["stopped": state.stopped, "paused": state.paused, "quietMs": state.quietMs(at: ProcessInfo.processInfo.systemUptime)]
        }
        if let target = command.target {
            try await ScreenOpen.perform(target, inputs: inputs)
            try inputs.state.check()
            return ["acted": true]
        }
        if command.action == "inspect" { return try await observe(command) }
        if command.action == "stream" {
            await stream?.stop()
            stream = nil
            clicked = nil
            let started = try await ScreenStream.start(command, output: streamOutput)
            stream = started
            return ["stream": ["width": started.source.width, "height": started.source.height]]
        }
        if command.action == "stream_stop" {
            await stream?.stop()
            stream = nil
            return ["acted": true]
        }
        if command.action == "resume" {
            // The live stream is a continuous observation, so it may end a takeover pause.
            guard stream?.active == true else { throw ScreenStream.inactive }
            inputs.observed()
            return ["acted": true]
        }
        if command.action == "observe" {
            var reply = try await observe(command)
            inputs.observed()
            reply["monitor"] = inputs.monitoring
            return reply
        }
        try await inputs.wait(command)
        if let name = command.name {
            let settings = CFPreferencesCopyAppValue("AppleSymbolicHotKeys" as CFString, "com.apple.symbolichotkeys" as CFString)
            let (code, flags) = try ScreenHotkey.resolve(name, in: settings as? [String: Any] ?? [:])
            try requireWindowAccess(screen: WindowPermission.screenRecording.granted,
                                    accessibility: WindowPermission.accessibility.granted, secureInput: false)
            guard let source = CGEventSource(stateID: .privateState) else { throw screenChanged }
            let plan = WindowInputPlan.events([.key(code, flags, down: true), .key(code, flags, down: false)])
            try keyboard(command, plan, source: source, surface: nil, system: true)
            return ["acted": true]
        }
        let surface = try inputSurface(command)
        let plan = try WindowInputPlan.make(command, bounds: surface.bounds, width: surface.width,
                                            height: surface.height, elementCount: 0)
        try requireWindowAccess(screen: WindowPermission.screenRecording.granted,
                                accessibility: WindowPermission.accessibility.granted, secureInput: false)
        guard let source = CGEventSource(stateID: .privateState) else { throw screenChanged }
        guard let gesture = try plan.pointerGesture() else {
            try keyboard(command, plan, source: source, surface: surface, system: false)
            return ["acted": true]
        }
        guard case let .events(steps) = plan else { throw screenChanged }
        let position = WindowPointerPosition(gesture.arrival, in: surface.bounds)
        do {
            _ = try await pointer.approach(gesture, in: surface.bounds, previous: nil)
            let current = try ScreenWindow.snapshot()
            let target = try surface.resolve(gesture.target, current)
            try ScreenSafety.verify(target.pid)
            if gesture.arrival != gesture.target {
                let destination = try surface.resolve(gesture.arrival, current)
                try ScreenSafety.verify(destination.pid)
            }
            let button: CGMouseButton = command.button == "right" ? .right : command.button == "middle" ? .center : .left
            let events = try steps.map {
                try $0.build(source: source, window: target.number, bounds: target.bounds,
                             button: button, allowOutside: command.action == "drag")
            }
            guard surface.current() else { throw screenChanged }
            try Task.checkCancellation()
            if !target.passThrough, ["click", "double_click"].contains(command.action) {
                await ScreenFocus.bringForward(target.pid)
            }
            for (step, event) in zip(steps, events) {
                try inputs.send(command, event, pid: target.pid)
                if case let .mouse(.leftMouseDragged, point, _) = step {
                    DispatchQueue.main.async { pointer.dragged(to: point) }
                }
            }
            if ["click", "double_click"].contains(command.action) { clicked = target.pid }
            await pointer.confirm()
            try inputs.state.check()
            return ["acted": true, "pointer": ["x": position.x, "y": position.y]]
        } catch {
            await pointer.reject()
            try inputs.state.check()
            throw error
        }
    }

    private func inputSurface(_ command: WindowCommand) throws -> ScreenSurface {
        if command.stream == true {
            guard let stream else { throw ScreenStream.inactive }
            return try ScreenSurface(stream)
        }
        guard let id = command.display ?? observed?.display.id, CGDisplayIsActive(id) != 0 else { throw screenChanged }
        return ScreenSurface(try authorized(command, bounds: CGDisplayBounds(id)))
    }

    /// A system shortcut goes to the application in front; other keys go to the application the agent chose.
    private func keyboard(_ command: WindowCommand, _ plan: WindowInputPlan, source: CGEventSource, surface: ScreenSurface?, system: Bool) throws {
        let pid = system ? NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0 : clicked ?? surface?.keyboardTarget ?? 0
        func deliver(_ pair: [CGEvent], typing: Bool) throws {
            try Task.checkCancellation()
            try ScreenSafety.checkKeyboard(secureInput: IsSecureEventInputEnabled(), secureField: false)
            try ScreenSafety.verify(pid)
            if ScreenWindow.frontPrivate(pid, in: try ScreenWindow.snapshot()) { throw ScreenWindow.unavailable }
            if !system, let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != pid,
               let bundle = front.bundleIdentifier {
                try WindowCommand.checkApplication(bundle)
            }
            let secure = typing && ScreenSafety.secureFocus(pid)
            try ScreenSafety.checkKeyboard(secureInput: IsSecureEventInputEnabled(), secureField: secure)
            guard !system || NSWorkspace.shared.frontmostApplication?.processIdentifier == pid else { throw screenChanged }
            if let surface { guard surface.current() else { throw screenChanged } }
            try Task.checkCancellation()
            for event in pair {
                try inputs.send(command, event, pid: pid)
            }
        }
        switch plan {
        case let .events(steps):
            try deliver(steps.map { try $0.build(source: source, window: 0, bounds: .zero) }, typing: command.holding)
        case let .text(text):
            let layout = ScreenKeyboard.current()
            for character in text {
                let units = Array(character.utf16)
                let (code, flags) = layout[character] ?? (CGKeyCode.max, [])
                let pair = try [true, false].map { down -> CGEvent in
                    guard let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down) else { throw screenChanged }
                    event.flags = flags
                    event.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
                    return event
                }
                try deliver(pair, typing: true)
            }
        case .control: throw screenChanged
        }
    }
}

extension WindowInputPlan {
    // Use the planned Quartz points, including pixel centers, without projecting a second way.
    func pointerGesture(in target: WindowInputTarget? = nil) throws -> WindowPointerGesture? {
        switch self {
        case .text: return nil
        case let .control(index, _):
            guard let target else { throw screenChanged }
            return try .control(target.controlBounds[index], in: target.bounds)
        case let .events(events):
            switch events.first {
            case let .mouse(_, point, _):
                guard case let .mouse(_, end, clicks) = events.last else {
                    throw WindowFailure(message: "Incomplete pointer gesture.")
                }
                if end != point { return WindowPointerGesture(target: point, feedback: .drag(end)) }
                return WindowPointerGesture(target: point, feedback: clicks == 2 ? .doublePulse : .pulse)
            case let .scroll(point, dx, dy):
                let delta = CGVector(dx: CGFloat(dx), dy: CGFloat(dy))
                return WindowPointerGesture(target: point, feedback: .scroll(delta))
            case .key, nil: return nil
            }
        }
    }
}
