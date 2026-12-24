import AppKit
import ApplicationServices
import Carbon.HIToolbox

// Plan the whole gesture before any AX mutation or event delivery.
enum WindowInputPlan: Equatable {
    case control(Int, Control)
    case events([Event])
    case text(String)

    enum Control: Equatable {
        case press, focus, type(String)
    }

    enum Event: Equatable {
        case key(CGKeyCode, CGEventFlags, down: Bool)
        case mouse(CGEventType, CGPoint, clicks: Int64)
        case scroll(CGPoint, dx: Int32, dy: Int32)
    }

    static func make(_ command: WindowCommand, bounds: CGRect, width: Int, height: Int,
                     elementCount: Int) throws -> Self {
        func index() throws -> Int {
            guard let number = command.element, number > 0, number <= elementCount else {
                throw WindowFailure(message: "Choose an element from the current window frame.")
            }
            return number - 1
        }

        func point(_ x: Int?, _ y: Int?) throws -> CGPoint {
            guard let x, let y, x >= 0, x < width, y >= 0, y < height,
                  bounds.size.width > 0, bounds.size.height > 0, !bounds.isInfinite else {
                throw WindowFailure(message: "Coordinates must be inside the window image.")
            }
            // JPEG pixel centers and Quartz window bounds both use a top-left origin.
            let point = CGPoint(x: bounds.minX + (CGFloat(x) + 0.5) * bounds.width / CGFloat(width),
                                y: bounds.minY + (CGFloat(y) + 0.5) * bounds.height / CGFloat(height))
            guard point.x.isFinite, point.y.isFinite, bounds.contains(point) else {
                throw WindowFailure(message: "Invalid window geometry.")
            }
            return point
        }

        let action = command.action
        if command.holding {
            let down = action == "hold"
            if let key = command.key?.lowercased() {
                let modifiers: [String: (CGKeyCode, CGEventFlags)] = [
                    "cmd": (55, .maskCommand), "shift": (56, .maskShift), "alt": (58, .maskAlternate), "ctrl": (59, .maskControl),
                ]
                guard let (code, flags) = modifiers[key] ?? codes[key].map({ ($0, []) }) else {
                    throw WindowFailure(message: "Unsupported key.")
                }
                return .events([.key(code, flags, down: down)])
            }
            return .events([.mouse(down ? .leftMouseDown : .leftMouseUp, try point(command.x, command.y), clicks: 1)])
        }
        guard command.element == nil || ["press", "focus", "type"].contains(action),
              command.text == nil || action == "type", command.key == nil || action == "key",
              (command.x == nil && command.y == nil) || ["click", "double_click", "drag", "scroll"].contains(action)
                || (command.isScreen && action == "move"),
              (command.endX == nil && command.endY == nil) || action == "drag",
              (command.deltaX == nil && command.deltaY == nil) || action == "scroll" else {
            throw WindowFailure(message: "Unexpected arguments for window input action.")
        }
        switch action {
        case "move" where command.isScreen:
            return .events([.mouse(.mouseMoved, try point(command.x, command.y), clicks: 0)])
        case "press": return .control(try index(), .press)
        case "focus": return .control(try index(), .focus)
        case "type":
            guard let text = command.text, !text.isEmpty, text.unicodeScalars.count <= 2000,
                  text.unicodeScalars.allSatisfy({
                      ![.control, .lineSeparator, .paragraphSeparator].contains($0.properties.generalCategory)
                  }) else {
                throw WindowFailure(message: "Type requires 1 to 2000 characters without control codes or line breaks.")
            }
            if command.isScreen { return .text(text) }
            return .control(try index(), .type(text))
        case "key":
            let (code, flags) = try shortcut(command.key)
            return .events([.key(code, flags, down: true), .key(code, flags, down: false)])
        case "click", "double_click":
            let location = try point(command.x, command.y)
            let count: Int64 = command.action == "double_click" ? 2 : 1
            return .events((1...count).flatMap { clicks -> [Event] in
                [.mouse(.leftMouseDown, location, clicks: clicks),
                 .mouse(.leftMouseUp, location, clicks: clicks)]
            })
        case "scroll":
            let dx = command.deltaX ?? 0, dy = command.deltaY ?? 0
            guard (-1200...1200).contains(dx), (-1200...1200).contains(dy), dx != 0 || dy != 0 else {
                throw WindowFailure(message: "Scroll needs a nonzero delta within ±1200 pixels per axis.")
            }
            let location = try point(command.x, command.y)
            // Send the entire requested delta once, then release the scroll gesture at the same point.
            return .events([.scroll(location, dx: Int32(dx), dy: Int32(dy)), .scroll(location, dx: 0, dy: 0)])
        case "drag":
            let start = try point(command.x, command.y)
            let end = try point(command.endX, command.endY)
            guard start != end else { throw WindowFailure(message: "Drag needs distinct endpoints.") }
            var events: [Event] = [.mouse(.leftMouseDown, start, clicks: 1)]
            for step in 1..<8 {
                let scale = CGFloat(step) / 8
                let location = CGPoint(x: start.x + (end.x - start.x) * scale,
                                       y: start.y + (end.y - start.y) * scale)
                events.append(.mouse(.leftMouseDragged, location, clicks: 1))
            }
            events.append(.mouse(.leftMouseDragged, end, clicks: 1))
            events.append(.mouse(.leftMouseUp, end, clicks: 1))
            return .events(events)
        default: throw WindowFailure(message: "Unsupported window input action.")
        }
    }

    // Physical ANSI virtual keys. Modifiers travel on the two targeted events only.
    private static let codes: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "9": 25, "7": 26, "8": 28, "0": 29,
        "o": 31, "u": 32, "i": 34, "p": 35, "return": 36, "l": 37, "j": 38, "k": 40,
        "n": 45, "m": 46, "tab": 48, "space": 49, "delete": 51, "escape": 53,
        "left": 123, "right": 124, "down": 125, "up": 126,
    ]

    private static func shortcut(_ key: String?) throws -> (CGKeyCode, CGEventFlags) {
        let modifiers: [String: CGEventFlags] = [
            "cmd": .maskCommand, "shift": .maskShift, "ctrl": .maskControl, "alt": .maskAlternate,
        ]
        guard let key, key.utf8.allSatisfy({ $0 < 128 }) else {
            throw WindowFailure(message: "A supported key is required.")
        }
        var parts = key.lowercased().components(separatedBy: "+")
        guard let name = parts.popLast(), let code = codes[name] else {
            throw WindowFailure(message: "Unsupported key.")
        }
        var flags: CGEventFlags = []
        for part in parts {
            guard let flag = modifiers[part], !flags.contains(flag) else {
                throw WindowFailure(message: "Invalid or repeated key modifier.")
            }
            flags.insert(flag)
        }
        return (code, flags)
    }
}

extension WindowInputPlan.Event {
    // CoreGraphics exports these functions, but does not declare them in the public
    // Swift interface. Refuse pointer delivery if either accessor is unavailable.
    private static let setWindowPoint = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventSetWindowLocation")
        .map { unsafeBitCast($0, to: (@convention(c) (CGEvent, CGPoint) -> Void).self) }
    static let windowPoint = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "CGEventGetWindowLocation")
        .map { unsafeBitCast($0, to: (@convention(c) (CGEvent) -> CGPoint).self) }

    func build(source: CGEventSource, window: UInt32, bounds: CGRect,
               button: CGMouseButton = .left, allowOutside: Bool = false) throws -> CGEvent {
        let event: CGEvent?
        switch self {
        case let .key(code, flags, down):
            event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
            event?.flags = flags
        case let .mouse(type, point, clicks):
            let mouseType: CGEventType
            switch (button, type) {
            case (.right, .leftMouseDown): mouseType = .rightMouseDown
            case (.right, .leftMouseUp): mouseType = .rightMouseUp
            case (.right, .leftMouseDragged): mouseType = .rightMouseDragged
            case (.center, .leftMouseDown): mouseType = .otherMouseDown
            case (.center, .leftMouseUp): mouseType = .otherMouseUp
            case (.center, .leftMouseDragged): mouseType = .otherMouseDragged
            default: mouseType = type
            }
            event = CGEvent(mouseEventSource: source, mouseType: mouseType, mouseCursorPosition: point,
                            mouseButton: button)
            event?.setIntegerValueField(.mouseEventClickState, value: clicks)
        case let .scroll(point, dx, dy):
            event = CGEvent(scrollWheelEvent2Source: source, units: .pixel, wheelCount: 2,
                            wheel1: dy, wheel2: dx, wheel3: 0)
            event?.location = point
            let phase: CGScrollPhase = dx == 0 && dy == 0 ? .ended : .began
            event?.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(phase.rawValue))
        }
        guard let event else { throw WindowFailure(message: "Could not create window input event.") }
        if case .key = self { return event }
        // The public hit-test hints do not set NSEvent.windowNumber. Field 51 carries it.
        guard window != 0, let windowNumber = CGEventField(rawValue: 51),
              let setPoint = Self.setWindowPoint, let getPoint = Self.windowPoint,
              allowOutside || bounds.contains(event.location) else { throw changedTarget }
        event.flags = []
        event.setIntegerValueField(windowNumber, value: Int64(window))
        if case .mouse = self {
            event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window))
            event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window))
        }
        // Assign the window-relative Quartz point last. Setting the global location
        // clears it; AppKit flips its Y axis using the receiving window's height.
        let local = CGPoint(x: event.location.x - bounds.minX, y: event.location.y - bounds.minY)
        setPoint(event, local)
        guard NSEvent(cgEvent: event)?.windowNumber == Int(window), getPoint(event) == local else {
            throw changedTarget
        }
        return event
    }
}

private let changedTarget = WindowFailure(message: "Cannot verify the input target. Refresh the window frame.")

func attribute(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
    var value: CFTypeRef?
    switch AXUIElementCopyAttributeValue(element, name as CFString, &value) {
    case .success: return value
    case .attributeUnsupported, .noValue: return nil
    default: throw changedTarget
    }
}

func relatedElement(_ element: AXUIElement, _ name: String) throws -> AXUIElement {
    guard let value = try attribute(element, name), CFGetTypeID(value) == AXUIElementGetTypeID() else {
        throw changedTarget
    }
    return value as! AXUIElement
}

private func hasPID(_ element: AXUIElement, _ expected: Int32) -> Bool {
    var pid: pid_t = 0
    return AXUIElementGetPid(element, &pid) == .success && pid == expected
}

private struct WindowDestination {
    let target: WindowInputTarget
    let app: AXUIElement
    let process: NSRunningApplication

    init(_ command: WindowCommand, target: WindowInputTarget) throws {
        guard target.pid > 0, target.window != 0, command.pid == target.pid, command.window == target.window,
              command.bundleId?.isEmpty == false, command.bundleId == target.identity.bundleId,
              let process = NSRunningApplication(processIdentifier: target.pid),
              process.bundleIdentifier == command.bundleId else { throw changedTarget }
        self.process = process
        self.target = target
        app = AXUIElementCreateApplication(target.pid)
        AXUIElementSetMessagingTimeout(app, 0.5)
    }

    func validateWindow() throws {
        guard !process.isTerminated, hasPID(target.root, target.pid) else { throw changedTarget }
        try target.verifyRoot()
    }

    func requireBackground() throws {
        guard try attribute(app, kAXFrontmostAttribute) as? Bool == false,
              !process.isTerminated, !Task.isCancelled, !IsSecureEventInputEnabled() else { throw changedTarget }
    }

    func validateElement(_ element: AXUIElement, insertion: Bool = false) throws {
        guard hasPID(element, target.pid) else { throw changedTarget }
        if !CFEqual(element, target.root) {
            guard try CFEqual(relatedElement(element, kAXWindowAttribute), target.root),
                  try CFEqual(relatedElement(element, kAXTopLevelUIElementAttribute), target.root) else {
                throw changedTarget
            }
        }
        try checkProtection(element, insertion: insertion)
    }

    private func checkProtection(_ element: AXUIElement, insertion: Bool = false) throws {
        guard let role = try attribute(element, kAXRoleAttribute) as? String else { throw changedTarget }
        let subrole = try attribute(element, kAXSubroleAttribute)
        guard subrole == nil || subrole is String else { throw changedTarget }
        let protected = try ["AXProtectedContent", "AXProtected", "AXSecure", "AXSecureTextEntry"].contains { key in
            guard let flag = try attribute(element, key) else { return false }
            return flag as? Bool != false
        }
        try WindowInputPlan.checkRole(role, subrole: subrole as? String, protected: protected, insertion: insertion)
    }

    // A focused child can be nested inside a protected editor.
    func validateAncestors(_ element: AXUIElement) throws {
        guard hasPID(element, target.pid), !CFEqual(element, target.root) else { throw changedTarget }
        var current = element
        for _ in 0..<64 {
            current = try relatedElement(current, kAXParentAttribute)
            guard hasPID(current, target.pid) else { throw changedTarget }
            try checkProtection(current)
            if CFEqual(current, target.root) { return }
        }
        throw changedTarget
    }

    @discardableResult
    func validateEvent(_ event: WindowInputPlan.Event) throws -> AXUIElement {
        switch event {
        case .key:
            let focus = try relatedElement(app, kAXFocusedUIElementAttribute)
            try validateAncestors(focus)
            try validateElement(focus)
            guard try CFEqual(relatedElement(app, kAXFocusedWindowAttribute), target.root),
                  try CFEqual(relatedElement(app, kAXFocusedUIElementAttribute), focus),
                  try attribute(focus, kAXFocusedAttribute) as? Bool == true else { throw changedTarget }
            return focus
        case let .mouse(_, point, _), let .scroll(point, _, _):
            var hit: AXUIElement?
            guard target.bounds.contains(point),
                  AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success,
                  let hit else { throw changedTarget }
            try validateElement(hit)
            return hit
        }
    }
}

extension WindowInputPlan {
    static func checkRole(_ role: String, subrole: String?, protected: Bool, insertion: Bool) throws {
        guard !role.isEmpty, role != kAXUnknownRole else { throw changedTarget }
        let description = (role + " " + (subrole ?? "")).lowercased()
        let sensitive = ["secure", "protected", "password", "passcode", "passkey", "dialog"]
        guard !protected, !sensitive.contains(where: description.contains),
              !["AXSheet", "AXDrawer", "AXPopover", "AXAlert"].contains(role) else {
            throw WindowFailure(message: "Protected input is not allowed.")
        }
        if insertion && ![kAXTextFieldRole, kAXTextAreaRole, kAXComboBoxRole].contains(role) {
            throw WindowFailure(message: "Type requires an editable text field.")
        }
    }
}

extension WindowInputPlan {
    // Preflight all coordinates before down, then verify the live target again for each post.
    static func deliverDrag(_ steps: [Event], build: (Event) throws -> CGEvent,
                            preflight: (Event) throws -> Void, validate: (Event) throws -> CFTypeRef,
                            post: (CGEvent) -> Void, moved: (CGPoint) -> Void) throws {
        let prepared = try steps.map(build)
        try steps.forEach(preflight)
        var held: (point: CGPoint, hit: CFTypeRef)?
        do {
            for (step, event) in zip(steps, prepared) {
                try Task.checkCancellation()
                guard case let .mouse(type, point, _) = step else { throw changedTarget }
                let hit = try validate(step)
                if type == .leftMouseUp {
                    guard let held, held.point == point, CFEqual(held.hit, hit) else { throw changedTarget }
                }
                try Task.checkCancellation()
                post(event)
                held = type == .leftMouseUp ? nil : (point, hit)
                if type == .leftMouseDragged { moved(point) }
            }
        } catch {
            // A release can itself trigger input. Never redirect it to a new element or
            // continue a cancelled command. Failure to release must not mask the original error.
            if let held, !Task.isCancelled {
                let up = Event.mouse(.leftMouseUp, held.point, clicks: 1)
                if let event = try? build(up), let hit = try? validate(up),
                   CFEqual(hit, held.hit), !Task.isCancelled { post(event) }
            }
            throw error
        }
    }
}

func performWindowInput(_ command: WindowCommand, target: WindowInputTarget, moved: (CGPoint) -> Void) throws {
    let plan = try WindowInputPlan.make(command, bounds: target.bounds, width: target.width,
                                        height: target.height, elementCount: target.elements.count)
    let destination = try WindowDestination(command, target: target)
    switch plan {
    case .text: throw changedTarget
    case let .control(index, action):
        let element = target.elements[index]
        let insertion = if case .type = action { true } else { false }
        if insertion {
            try destination.validateAncestors(element)
            var writable: DarwinBoolean = false
            guard AXUIElementIsAttributeSettable(element, kAXSelectedTextAttribute as CFString, &writable) == .success,
                  writable.boolValue else {
                throw WindowFailure(message: "The field does not support direct text insertion.")
            }
        }
        try destination.validateWindow()
        try destination.validateElement(element, insertion: insertion)
        try destination.requireBackground()
        let result: AXError
        switch action {
        case .press: result = AXUIElementPerformAction(element, kAXPressAction as CFString)
        case .focus: result = AXUIElementSetAttributeValue(element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        case let .type(text):
            guard try attribute(element, kAXFocusedAttribute) as? Bool == true else {
                throw WindowFailure(message: "Focus the field before typing.")
            }
            try Task.checkCancellation()
            result = AXUIElementSetAttributeValue(element, kAXSelectedTextAttribute as CFString, text as CFString)
        }
        guard result == .success else { throw WindowFailure(message: "The control rejected the input action.") }
    case let .events(events):
        guard let source = CGEventSource(stateID: .privateState) else {
            throw WindowFailure(message: "Could not create a private event source.")
        }
        func build(_ step: WindowInputPlan.Event) throws -> CGEvent {
            let event = try step.build(source: source, window: target.window, bounds: target.bounds)
            ScreenInputs.mark(event)
            return event
        }
        func validate(_ step: WindowInputPlan.Event) throws -> CFTypeRef {
            try destination.validateWindow()
            let hit = try destination.validateEvent(step)
            try destination.requireBackground()
            return hit
        }
        if command.action == "drag" {
            try destination.validateWindow()
            try WindowInputPlan.deliverDrag(events, build: build, preflight: { step in
                try Task.checkCancellation()
                try destination.validateEvent(step)
            }, validate: validate, post: { $0.postToPid(target.pid) }, moved: moved)
        } else {
            let prepared = try events.map(build)
            for (step, event) in zip(events, prepared) {
                _ = try validate(step)
                event.postToPid(target.pid)
            }
        }
    }
}
