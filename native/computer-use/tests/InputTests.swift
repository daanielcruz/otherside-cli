import AppKit
import ApplicationServices

// Only synthetic events are built in memory. No AX targets or event delivery.
@main
struct InputTests {
    private static let bounds = CGRect(x: -320, y: 40, width: 160, height: 75)
    private static var checks = 0

    private static func plan(_ action: String, element: Int? = nil, text: String? = nil, key: String? = nil,
                             x: Int? = nil, y: Int? = nil, endX: Int? = nil, endY: Int? = nil,
                             dx: Int? = nil, dy: Int? = nil, frame: CGRect = bounds,
                             width: Int = 320, height: Int = 100) throws -> WindowInputPlan {
        let command = WindowCommand(bundleId: "example.test", action: action, window: 4, pid: 5,
                                    frame: String(repeating: "0", count: 64), waitMs: nil,
                                    element: element, x: x, y: y, endX: endX, endY: endY,
                                    text: text, key: key, deltaX: dx, deltaY: dy)
        return try WindowInputPlan.make(command, bounds: frame, width: width, height: height, elementCount: 2)
    }

    private static func check(_ ok: Bool, line: Int = #line) {
        precondition(ok, "Input check failed on line \(line)")
        checks += 1
    }

    private static func reject<T>(_ attempt: @autoclosure () throws -> T, line: Int = #line) {
        do {
            _ = try attempt()
            preconditionFailure("Unexpected acceptance on line \(line)")
        } catch is WindowFailure {
            checks += 1
        } catch {
            preconditionFailure("Unexpected error on line \(line): \(error)")
        }
    }

    private static func controls() throws {
        check(try plan("press", element: 1) == .control(0, .press))
        check(try plan("focus", element: 2) == .control(1, .focus))
        let text = String(repeating: "e\u{301}", count: 1000)
        check(try plan("type", element: 2, text: text) == .control(1, .type(text)))
        for number: Int? in [nil, .min, -1, 0, 3, .max] {
            reject(try plan("press", element: number))
            reject(try plan("focus", element: number))
            reject(try plan("type", element: number, text: "fixture"))
        }
        reject(try plan("type", element: 1))
        for invalid in ["", "\r", "x\n", "\0", "\t", "\u{2028}", "\u{2029}"] {
            reject(try plan("type", element: 1, text: invalid))
        }
        reject(try plan("type", element: 1, text: text + "x"))
        reject(try plan("type", element: 1, text: "fixture", key: "return"))
        reject(try plan("press", element: 1, x: 0, y: 0))
        reject(try plan("observe"))
        for insertion in [false, true] {
            try WindowInputPlan.checkRole("AXTextField", subrole: nil, protected: false, insertion: insertion)
            for subrole in ["AXSecureTextField", "AXPasswordField", "AXProtectedText", "AXPasscode", "AXPasskey", "AXDialog"] {
                reject(try WindowInputPlan.checkRole("AXTextField", subrole: subrole, protected: false, insertion: insertion))
            }
            reject(try WindowInputPlan.checkRole("AXSecureTextField", subrole: nil, protected: false, insertion: insertion))
            reject(try WindowInputPlan.checkRole("AXTextArea", subrole: nil, protected: true, insertion: insertion))
            reject(try WindowInputPlan.checkRole("AXUnknown", subrole: nil, protected: false, insertion: insertion))
        }
        reject(try WindowInputPlan.checkRole("AXButton", subrole: nil, protected: false, insertion: true))
    }

    private static func keyboard() throws {
        let flags: CGEventFlags = [.maskCommand, .maskShift, .maskAlternate, .maskControl]
        check(try plan("key", key: "cmd+shift+alt+ctrl+A") == .events([
            .key(0, flags, down: true), .key(0, flags, down: false),
        ]))
        let keys = "abcdefghijklmnopqrstuvwxyz0123456789".map(String.init) + [
            "return", "tab", "space", "escape", "delete", "left", "right", "up", "down",
        ]
        let codes: [CGKeyCode] = [
            0, 11, 8, 2, 14, 3, 5, 4, 34, 38, 40, 37, 46, 45, 31, 35, 12, 15, 1, 17, 32, 9, 13, 7, 16, 6,
            29, 18, 19, 20, 21, 23, 22, 26, 28, 25, 36, 48, 49, 53, 51, 123, 124, 126, 125,
        ]
        check(keys.count == codes.count)
        for (name, code) in zip(keys, codes) {
            check(try plan("key", key: name) == .events([.key(code, [], down: true), .key(code, [], down: false)]))
        }
        reject(try plan("key"))
        for key in ["", "cmd", "+a", "a+", "a+b", "cmd++s", "cmd+CMD+s", "fn+x", "ctrl+ ", "enter", "f1", "é"] {
            reject(try plan("key", key: key))
        }
    }

    private static func pointer() throws {
        let start = CGPoint(x: -319.75, y: 40.375)
        let last = CGPoint(x: -160.25, y: 114.625)
        check(try plan("click", x: 0, y: 0) == .events([
            .mouse(.leftMouseDown, start, clicks: 1), .mouse(.leftMouseUp, start, clicks: 1),
        ]))
        check(try plan("double_click", x: 319, y: 99) == .events([
            .mouse(.leftMouseDown, last, clicks: 1), .mouse(.leftMouseUp, last, clicks: 1),
            .mouse(.leftMouseDown, last, clicks: 2), .mouse(.leftMouseUp, last, clicks: 2),
        ]))
        check(try plan("scroll", x: 0, y: 0, dx: -1200, dy: 1200) == .events([
            .scroll(start, dx: -1200, dy: 1200), .scroll(start, dx: 0, dy: 0),
        ]))
        check(try plan("scroll", x: 0, y: 0, dy: -1) == .events([
            .scroll(start, dx: 0, dy: -1), .scroll(start, dx: 0, dy: 0),
        ]))
        reject(try plan("scroll", x: 0, y: 0))
        reject(try plan("scroll", x: 0, y: 0, dx: 0, dy: 0))
        for delta in [Int.min, -1201, 1201, Int.max] {
            reject(try plan("scroll", x: 0, y: 0, dx: delta))
            reject(try plan("scroll", x: 0, y: 0, dy: delta))
        }
        for (x, y): (Int?, Int?) in [(nil, 0), (0, nil), (-1, 0), (0, -1), (320, 99), (319, 100), (.max, .min)] {
            reject(try plan("click", x: x, y: y))
            reject(try plan("double_click", x: x, y: y))
            reject(try plan("scroll", x: x, y: y, dy: 1))
            reject(try plan("drag", x: x, y: y, endX: 1, endY: 1))
            reject(try plan("drag", x: 1, y: 1, endX: x, endY: y))
        }
        reject(try plan("click", x: 0, y: 0, width: 0))
        reject(try plan("click", x: 0, y: 0, height: -1))
        reject(try plan("click", x: 0, y: 0, frame: .zero))
        reject(try plan("click", x: 0, y: 0, frame: .infinite))
        reject(try plan("drag", x: 0, y: 0, endX: 0, endY: 0))
        guard case let .events(path) = try plan("drag", x: 0, y: 0, endX: 319, endY: 99) else {
            preconditionFailure("Missing drag events")
        }
        check(path.count >= 3 && path.first == .mouse(.leftMouseDown, start, clicks: 1))
        check(path.last == .mouse(.leftMouseUp, last, clicks: 1))
        var previous = start
        for step in path.dropFirst().dropLast() {
            guard case let .mouse(.leftMouseDragged, point, 1) = step else { preconditionFailure("Bad drag step") }
            check(bounds.contains(point) && point.x > previous.x && point.y > previous.y)
            previous = point
        }
        check(previous == last)
    }

    private static func dragDelivery() async throws {
        guard case let .events(steps) = try plan("drag", x: 0, y: 0, endX: 319, endY: 99) else {
            preconditionFailure("Missing drag events")
        }
        let source = CGEventSource(stateID: .privateState)!
        let hits = steps.compactMap { step -> CGPoint? in
            guard case let .mouse(.leftMouseDragged, point, _) = step else { return nil }
            return point
        }
        enum Outcome { case success, invalidPath, deniedDown, partial, replaced, protected, cancelled }
        func exercise(_ outcome: Outcome) throws {
            var preflight = 0, checked = 0
            var posted: [WindowInputPlan.Event] = [], shown: [CGPoint] = []
            do {
                try WindowInputPlan.deliverDrag(steps, build: {
                    try $0.build(source: source, window: 4, bounds: bounds)
                }, preflight: { _ in
                    preflight += 1
                    if outcome == .invalidPath && preflight == steps.count { throw WindowFailure(message: "Path") }
                }, validate: { step in
                    checked += 1
                    check(preflight == steps.count)
                    if outcome == .deniedDown { throw WindowFailure(message: "Down") }
                    if checked == 5 && outcome != .success { throw WindowFailure(message: "Step") }
                    if checked == 6 && outcome != .success {
                        check(step == .mouse(.leftMouseUp, hits[2], clicks: 1))
                        if outcome == .protected { throw WindowFailure(message: "Release") }
                        if outcome == .replaced { return NSNumber(value: 2) }
                    }
                    return NSNumber(value: 1)
                }, post: { event in
                    check(preflight == steps.count && NSEvent(cgEvent: event)?.windowNumber == 4)
                    posted.append(.mouse(event.type, event.location, clicks: 1))
                }, moved: { point in
                    check(posted.last == .mouse(.leftMouseDragged, point, clicks: 1))
                    shown.append(point)
                    if outcome == .cancelled && shown.count == 3 { withUnsafeCurrentTask { $0?.cancel() } }
                })
                check(outcome == .success && posted == steps && shown == hits && checked == steps.count)
            } catch is CancellationError {
                check(outcome == .cancelled && checked == 4 && posted == Array(steps.prefix(4)))
            } catch let error as WindowFailure {
                switch outcome {
                case .invalidPath, .deniedDown:
                    check(posted.isEmpty && shown.isEmpty)
                case .partial, .replaced, .protected:
                    check(error.message == "Step" && checked == 6 && shown == Array(hits.prefix(3)))
                    var expected = Array(steps.prefix(4))
                    if outcome == .partial { expected.append(.mouse(.leftMouseUp, hits[2], clicks: 1)) }
                    check(posted == expected)
                default: throw error
                }
            }
        }
        for outcome: Outcome in [.success, .invalidPath, .deniedDown, .partial, .replaced, .protected] {
            try exercise(outcome)
        }
        try await Task { try exercise(.cancelled) }.value
        check(!Task.isCancelled)
        print("PASS synthetic drag order, preflight, recovery, replacement, protection and cancellation")
    }

    private static func appKitRouting() throws {
        let window: UInt32 = 12_345_678
        let source = CGEventSource(stateID: .privateState)!
        let plans = try [plan("click", x: 3, y: 7), plan("double_click", x: 0, y: 99),
                         plan("drag", x: 318, y: 50, endX: 10, endY: 20), plan("scroll", x: 1, y: 2, dx: -4, dy: 100)]
        for plan in plans {
            guard case let .events(steps) = plan else { preconditionFailure("Expected pointer events") }
            for step in steps {
                let event = try step.build(source: source, window: window, bounds: bounds)
                guard let data = event.data, let copy = CGEvent(withDataAllocator: nil, data: data),
                      let native = NSEvent(cgEvent: copy) else {
                    preconditionFailure("Could not round-trip a synthetic event")
                }
                check(native.windowNumber == Int(window))
                let local = CGPoint(x: copy.location.x + 320, y: copy.location.y - 40)
                check(WindowInputPlan.Event.windowPoint?(copy) == local)
                switch step {
                case let .mouse(type, point, count):
                    check(copy.getIntegerValueField(.mouseEventWindowUnderMousePointer) == Int64(window))
                    check(copy.getIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent) == Int64(window))
                    check(copy.type == type && copy.location == point && native.clickCount == Int(count))
                case let .scroll(point, dx, dy):
                    check(native.type == .scrollWheel && copy.location == point && native.hasPreciseScrollingDeltas)
                    check(native.scrollingDeltaX == CGFloat(dx) && native.scrollingDeltaY == CGFloat(dy))
                    check(native.phase == (step == steps.first ? .began : .ended))
                case .key: preconditionFailure("Unexpected keyboard event")
                }
            }
            reject(try steps[0].build(source: source, window: 0, bounds: bounds))
            reject(try steps[0].build(source: source, window: window, bounds: .zero))
        }
    }

    static func main() async throws {
        try controls()
        try keyboard()
        try pointer()
        try appKitRouting()
        try await dragDelivery()
        print("InputTests: \(checks) checks passed (controls, keyboard, pointer, drag delivery, AppKit routing)")
    }
}
