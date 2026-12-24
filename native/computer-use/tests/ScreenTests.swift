import CoreGraphics
import Foundation

// Compile with Window*.swift, Input.swift and Screen*.swift.
@main
struct ScreenTests {
    static let frame = String(repeating: "a", count: 64)
    static let bounds = CGRect(x: -600, y: 80, width: 600, height: 400)
    static let mainBounds = CGRect(x: 0, y: 0, width: 1920, height: 1080)

    static func refuse<T>(_ body: () throws -> T) {
        do {
            _ = try body()
            preconditionFailure("Expected refusal")
        } catch is WindowFailure {} catch { preconditionFailure("Unexpected error") }
    }

    static func command(_ values: [String: Any]) throws -> WindowCommand {
        var request = values
        request["scope"] = values["scope"] ?? "screen"
        let command = try WindowCommand.decode(JSONSerialization.data(withJSONObject: request))
        try command.validate()
        return command
    }

    static func plan(_ command: WindowCommand, _ geometry: ImageGeometry) throws -> WindowInputPlan {
        try WindowInputPlan.make(command, bounds: geometry.bounds, width: geometry.width, height: geometry.height, elementCount: 0)
    }

    static func main() throws {
        let layout = ScreenKeyboard.lookup { code, flags in
            if flags.isEmpty { return [0: "a", 1: "s", 18: "1"][code] }
            if flags == .maskShift && code == 18 { return "!" }
            if flags == .maskAlternate && code == 14 { return "é" }
            return nil
        }
        precondition(layout["a"]?.0 == 0 && layout["s"]?.0 == 1)
        precondition(layout["1"]?.0 == 18 && layout["1"]?.1 == [])
        precondition(layout["!"]?.0 == 18 && layout["!"]?.1 == .maskShift)
        precondition(layout["é"]?.0 == 14 && layout["é"]?.1 == .maskAlternate)
        precondition(layout["界"] == nil)
        print("PASS keyboard layout lookup")
        precondition(ScreenHotkey.shortcuts.count == 20 && Set(ScreenHotkey.shortcuts.values.map(\.id)).count == 20)
        for name in ScreenHotkey.shortcuts.keys { _ = try command(["action": "hotkey", "name": name]) }
        refuse { try command(["action": "hotkey", "name": "other"]) }
        let standard = try ScreenHotkey.resolve("spotlight", in: [:])
        precondition(standard == (49, .maskCommand))
        func mapped(_ parameters: [Any]) throws -> (CGKeyCode, CGEventFlags) {
            try ScreenHotkey.resolve("spotlight", in: ["64": ["enabled": true, "value": ["parameters": parameters]]])
        }
        let custom = try mapped([65535, 14, 393217])
        precondition(custom == (14, [.maskShift, .maskControl]))
        refuse { try mapped([1, 2]) }
        refuse { try mapped([1, 128, 0]) }
        refuse { try mapped([1, true, 0]) }
        refuse { try mapped([1, 2, -1]) }
        do {
            _ = try ScreenHotkey.resolve("spotlight", in: ["64": ["enabled": false]])
            preconditionFailure()
        } catch let error as WindowFailure {
            precondition(error.message == "That system shortcut is turned off in System Settings.")
        }
        print("PASS system shortcut defaults, settings and refusals")
        let sample = String(repeating: "x", count: 510)
        let context = ScreenHints.focus(["AXRole": "AXTextField", "AXTitle": "a\nb" + sample]) { sample }
        let label = (context["focus"] as? [String: String])?["label"]
        precondition(label?.count == 80 && label?.hasPrefix("a b") == true && (context["selection"] as? String)?.count == 500)
        precondition(ScreenHints.focus(["AXRole": "AXTextField", "AXSubrole": "AXSecureTextField"]) { fatalError() }.isEmpty)
        precondition(ScreenHints.focus([:]) { fatalError() }.isEmpty)
        var shortcut = ScreenControl()
        shortcut.receive(ScreenControl.key(47, flags: .maskCommand, repeating: false), at: 1)
        precondition(!shortcut.stopped)
        shortcut.receive(ScreenControl.key(47, flags: [.maskCommand, .maskShift], repeating: false), at: 2)
        precondition(shortcut.stopped && !shortcut.paused)
        shortcut.restart()
        precondition(!shortcut.stopped && !shortcut.paused)
        shortcut.receive(.escape, at: 3)
        shortcut.restart()
        shortcut.receive(.escape, at: 3.5)
        precondition(!shortcut.stopped)
        refuse { try command(["action": "begin", "x": 1]) }
        var quiet = ScreenControl()
        quiet.receive(.pointer, at: 1)
        precondition(quiet.quietMs(at: 1) == 0)
        quiet.receive(.own, at: 2)
        precondition(quiet.remaining("click", at: 1.1) == 0 && quiet.remaining("scroll", at: 1.1) == 0)
        quiet.receive(.click, at: 2)
        quiet.receive(.user, at: 2)
        precondition(quiet.remaining("drag", at: 2.1) == 0 && quiet.remaining("type", at: 2.5) == 0)
        precondition(quiet.quietMs(at: 2.1) == 0 && !quiet.paused)
        let long = WindowCommand.Quiet(pointer: 0, keyboard: 10000, click: 0)
        let wait = try quiet.delay("key", quiet: long, start: 2, now: 6)
        precondition(wait == 1 && quiet.remaining("scroll", at: 2, quiet: long) == 0)
        refuse { try quiet.delay("key", quiet: long, start: 2, now: 7) }
        refuse { try command(["action": "hold", "key": "a", "quiet": ["keyboard": -1]]) }
        quiet.receive(.click, at: 8, targeted: true)
        precondition(quiet.paused)
        print("PASS input quiet periods and wait bound")
        let geometry = try ImageGeometry(bounds: bounds, pixelScale: 2)
        precondition(ScreenWindow.isPassThroughOverlay(layer: 20, bounds: mainBounds, displays: [mainBounds, bounds]))
        precondition(!ScreenWindow.isPassThroughOverlay(layer: 0, bounds: mainBounds, displays: [mainBounds]))
        precondition(!ScreenWindow.isPassThroughOverlay(layer: 101, bounds: CGRect(x: 10, y: 10, width: 200, height: 300), displays: [mainBounds]))
        let dock = ScreenWindow(number: 9, pid: 5, bounds: mainBounds, normal: false, passThrough: true)
        let appWindow = ScreenWindow(number: 10, pid: 6, bounds: CGRect(x: 0, y: 0, width: 400, height: 300))
        precondition(ScreenWindow.reached(at: CGPoint(x: 10, y: 10), in: [dock, appWindow]) == appWindow)
        precondition(ScreenWindow.reached(at: CGPoint(x: 900, y: 1000), in: [dock, appWindow]) == dock)
        let larger = try ImageGeometry(bounds: mainBounds, pixelScale: 2)
        precondition(geometry.width == 1200 && geometry.height == 800)
        precondition(larger.width == 1280 && larger.height == 720)
        let request: [String: Any] = ["action": "move", "display": 2, "x": 20, "y": 30, "frame": frame]
        let move = try command(request)
        let gesture = try plan(move, geometry).pointerGesture()
        let point = CGPoint(x: -589.75, y: 95.25)
        precondition(gesture?.target == point)
        precondition(geometry.pixels(CGRect(x: -590, y: 95, width: 1, height: 1)) == CGRect(x: 20, y: 30, width: 2, height: 2))
        print("PASS Retina mapping and secondary display offset")

        let displays: [UInt32: CGRect] = [1: mainBounds, 2: bounds]
        precondition(ScreenDisplay.preferred(displays, window: nil, main: 1) == 1)
        precondition(ScreenDisplay.preferred(displays, window: bounds.offsetBy(dx: 100, dy: 0), main: 1) == 2)
        precondition(ScreenDisplay.preferred(displays, window: bounds.offsetBy(dx: -700, dy: 0), main: 1) == 1)
        print("PASS focused window overlap and main display fallback")

        let browser = "com.apple.Safari"
        for marker in ["Private Browsing", "Incognito", "InPrivate", "Private Window", "Navegação Privada", "Anônima", "Janela anônima"] {
            precondition(ScreenWindow.privateBrowsing(browser, "Page — " + marker))
            precondition(ScreenWindow.privateBrowsing(browser, "[" + marker + "] Page"))
            precondition(!ScreenWindow.privateBrowsing("test.editor", marker))
            precondition(!ScreenWindow.privateBrowsing(browser, "Page on " + marker + " help"))
        }
        let hidden = ScreenWindow(number: 1, pid: 3, bounds: bounds, isPrivate: true)
        precondition(ScreenWindow.frontPrivate(3, in: [hidden]))
        let top = ScreenWindow(number: 1, pid: 3, bounds: bounds)
        let behind = ScreenWindow(number: 2, pid: 3, bounds: bounds)
        let display = ScreenDisplay(id: 2, geometry: geometry)
        let observed = ScreenObservation(display: display, frame: frame, frontmost: 3, windows: [top, behind])
        refuse { try observed.target(at: bounds.origin, current: [hidden]) }
        let target = try observed.target(at: point, current: [top, behind])
        precondition(target == top)
        refuse { try observed.target(at: point, current: [behind, top]) }
        refuse { try observed.target(at: point, current: [ScreenWindow(number: 1, pid: 4, bounds: bounds)]) }
        refuse { try observed.target(at: point, current: [ScreenWindow(number: 1, pid: 3, bounds: bounds.offsetBy(dx: 1, dy: 0))]) }
        refuse { try observed.target(at: point, current: []) }
        print("PASS topmost window identity, movement, coverage and disappearance")

        let session = ScreenSession()
        refuse { try session.authorized(move, bounds: bounds) }
        session.record(observed)
        func inspect(_ x: Int, _ y: Int, _ width: Int, _ height: Int) throws -> WindowCommand {
            try command(["action": "inspect", "display": 2, "frame": frame, "x": x, "y": y, "width": width, "height": height])
        }
        let detail = try inspect(20, 30, 80, 40)
        let crop = try session.authorized(detail, bounds: bounds).display.geometry.region(detail, pixelScale: 2)
        precondition(crop.bounds == CGRect(x: -590, y: 95, width: 40, height: 20) && crop.width == 80 && crop.height == 40)
        let large = try ImageGeometry(bounds: mainBounds, pixelScale: 2)
        let capped = try large.region(inspect(0, 0, 1000, 500), pixelScale: 2)
        precondition(capped.width == 1280 && capped.height == 640)
        _ = try geometry.region(inspect(1192, 792, 8, 8), pixelScale: 2)
        for invalid in try [inspect(-1, 0, 8, 8), inspect(0, 0, 7, 8), inspect(0, 0, 8, 0), inspect(1193, 0, 8, 8)] {
            refuse { try geometry.region(invalid, pixelScale: 2) }
        }
        print("PASS inspection bounds, native resolution and size limit")
        for _ in 0..<2 { _ = try session.authorized(move, bounds: bounds) }
        refuse { try session.authorized(move, bounds: mainBounds) }
        let next = String(repeating: "b", count: 64)
        let updated = try command(request.merging(["frame": next]) { _, new in new })
        refuse { try session.authorized(updated, bounds: bounds) }
        session.record(ScreenObservation(display: display, frame: next, frontmost: 3, windows: [top]))
        refuse { try session.authorized(move, bounds: bounds) }
        refuse { try session.authorized(detail, bounds: bounds) }
        _ = try session.authorized(updated, bounds: bounds)
        print("PASS reusable observation, stale frame refusal and replacement")

        try ScreenSafety.check(pid: 3, bundle: "example.test", own: [1, 2])
        refuse { try ScreenSafety.check(pid: 3, bundle: "example.test", own: [3]) }
        refuse { try ScreenSafety.check(pid: 3, bundle: "com.apple.systempreferences", own: []) }
        refuse { try ScreenSafety.check(pid: 3, bundle: "example.password", own: []) }
        refuse { try ScreenSafety.checkKeyboard(secureInput: true, secureField: false) }
        refuse { try ScreenSafety.checkKeyboard(secureInput: false, secureField: true) }
        try ScreenSafety.checkKeyboard(secureInput: false, secureField: false)
        print("PASS restricted applications, process chain, secure input and secure fields")

        _ = try command(["action": "observe", "waitMs": 10000, "frame": frame])
        for invalid in [["action": "observe", "waitMs": 10001], ["action": "observe", "x": 1],
                        ["action": "click", "display": 2], ["action": "move", "frame": frame],
                        ["action": "observe", "display": 0]] as [[String: Any]] {
            refuse { try command(invalid) }
        }
        for invalid in [["scope": "other"], ["action": "press"], ["button": "left"],
                        ["frame": "bad"], ["x": 1200], ["pid": 3], ["action": "drag"], ["action": "scroll"]] as [[String: Any]] {
            refuse { try plan(command(request.merging(invalid) { _, new in new }), geometry) }
        }
        for action in ["click", "double_click", "drag", "scroll", "type", "key"] {
            var input: [String: Any] = ["display": 2, "action": action, "frame": frame]
            if action == "type" { input["text"] = "hello" }
            else if action == "key" { input["key"] = "cmd+a" }
            else {
                input["x"] = 10
                input["y"] = 20
                if action == "drag" { input["endX"] = 30; input["endY"] = 40 }
                if action == "scroll" { input["deltaY"] = -25 } else { input["button"] = "right" }
            }
            _ = try plan(command(input), geometry)
        }
        print("PASS screen command validation and gesture planning")

        let control = WindowControl(role: "AXButton", subrole: nil, label: "Password options", bounds: bounds, focused: true, enabled: false)
        var visits = 0
        let partial = ScreenHints.collect(0, withinBudget: { visits < 2 }) { node, _ in
            visits += 1
            return (control, [node + 1])
        }
        precondition(partial.count == 2)
        let bounded = ScreenHints.collect(0, limit: 3, withinBudget: { true }) { _, _ in (control, Array(1...50)) }
        precondition(bounded.count == 3)
        let lines = WindowState(geometry: geometry, controls: partial).elements
        precondition(lines.contains("2 AXButton [0,0,1200,800] focused disabled Password options"))
        print("PASS partial controls on time and node budgets")
        let app = URL(fileURLWithPath: "/Applications/Test.app")
        let found = try ScreenOpen.resolve("Test") { [app, app] }
        precondition(found == app)
        for name in ["../Test", "a/b", "file:///a", "http://example.com", "https://"] {
            refuse { try ScreenOpen.resolve(name) { [app] } }
        }
        refuse { try ScreenOpen.resolve("Test") { [] } }
        refuse { try ScreenOpen.resolve("Test") { [app, app.deletingLastPathComponent()] } }
        for name in ["https://example.com", "mailto:a@b.c"] {
            try command(["action": "open", "target": name]).validate()
            _ = try ScreenOpen.resolve(name) { fatalError() }
        }
        var held = HeldInputs()
        var released = false
        let shift = HeldInputs.Entry(name: "shift", pid: 3, flags: .maskShift) { _ in released = true }
        try held.change(shift, down: true)
        precondition(held.flags(3) == .maskShift && held.flags(4).isEmpty)
        refuse { try held.change(shift, down: true) }
        held.clear()
        precondition(released && held.flags(3).isEmpty)
        refuse { try held.change(shift, down: false) }
        for action in ["hold", "release"] {
            _ = try plan(command(["action": action, "key": "shift"]), geometry)
            _ = try plan(command(["action": action, "button": "middle", "display": 2, "frame": frame, "x": 0, "y": 1]), geometry)
            refuse { try plan(command(["action": action, "key": "cmd+a"]), geometry) }
            refuse { try command(["action": action, "button": "left"]) }
        }
        _ = try command(["action": "poll"])
        var controlState = ScreenControl()
        controlState.receive(.escape, at: 0)
        controlState.receive(.user, at: 0.1)
        controlState.receive(.escape, at: 1.1)
        try controlState.check()
        controlState.receive(.own, at: 1.2)
        try controlState.check()
        controlState.receive(.user, at: 1.25)
        try controlState.check()
        controlState.receive(.user, at: 1.3, targeted: true)
        precondition(controlState.paused)
        refuse { try controlState.check() }
        controlState.observed()
        try controlState.check()
        controlState.receive(.escape, at: 2.1)
        controlState.observed()
        precondition(controlState.stopped && !controlState.paused)
        refuse { try controlState.check() }
        let origin = CGPoint(x: 10, y: 20)
        for name in ["idle", "thinking", "working", "paused", "error"] {
            _ = try command(["action": "status", "state": name])
        }
        refuse { try command(["action": "status", "state": "unknown"]) }
        precondition(PointerStatus.idle.frame(at: origin) == nil)
        precondition(PointerStatus.working.frame(at: origin)?.opacity == 1)
        precondition(PointerStatus.thinking.frame(at: origin, progress: 0.25)?.scale != 1)
        precondition(PointerStatus.paused.frame(at: origin)?.paused == true)
        precondition(PointerStatus.error.frame(at: origin, progress: 0.125)?.point != origin)
        precondition(PointerStatus.error.frame(at: origin, progress: 0.125, reduced: true)?.point == origin)
        _ = try command(["action": "stream"])
        _ = try command(["action": "stream", "pid": 42])
        _ = try command(["action": "stream_stop"])
        _ = try command(["action": "resume"])
        refuse { try command(["action": "stream", "pid": 0]) }
        refuse { try command(["action": "stream", "display": 1]) }
        refuse { try command(["action": "resume", "pid": 42]) }
        refuse { try command(["action": "stream_stop", "pid": 42]) }
        for action in ["click", "move"] {
            _ = try command(["action": action, "stream": true, "x": 3, "y": 4])
        }
        _ = try command(["action": "type", "stream": true, "text": "hello"])
        _ = try command(["action": "key", "stream": true, "key": "return"])
        for action in ["hold", "release"] {
            _ = try command(["action": action, "stream": true, "key": "cmd"])
            refuse { try command(["action": action, "stream": true, "button": "left", "x": 3, "y": 4]) }
        }
        refuse { try command(["action": "click", "stream": true, "x": 3, "y": 4, "display": 1, "frame": frame]) }
        refuse { try command(["action": "click", "stream": false, "x": 3, "y": 4]) }
        _ = try command(["action": "drag", "stream": true, "x": 3, "y": 4, "endX": 9, "endY": 9])
        _ = try command(["action": "scroll", "stream": true, "x": 3, "y": 4, "deltaX": 0, "deltaY": -240])
        refuse { try command(["action": "observe", "stream": true]) }
        refuse { try command(["action": "click", "pid": 42, "x": 3, "y": 4, "display": 1, "frame": frame]) }
        print("PASS live stream command validation")
        let sized = try ScreenStreamSource.size(of: CGRect(x: 0, y: 0, width: 361, height: 255), pixelScale: 2)
        precondition(sized.width == 722 && sized.height == 510)
        let wide = try ScreenStreamSource.size(of: mainBounds, pixelScale: 2)
        precondition(wide.width == 1280 && wide.height == 720)
        let odd = try ScreenStreamSource.size(of: CGRect(x: 0, y: 0, width: 101, height: 51), pixelScale: 1)
        precondition(odd.width == 100 && odd.height == 50)
        let streamed = ScreenWindow(number: 7, pid: 3, bounds: bounds)
        let cover = ScreenWindow(number: 8, pid: 4, bounds: bounds)
        let whole = ScreenStreamSource(display: 1, window: nil, pid: nil, width: 600, height: 400)
        let only = ScreenStreamSource(display: 1, window: 7, pid: 3, width: 600, height: 400)
        let inside = CGPoint(x: bounds.midX, y: bounds.midY)
        let reached = try whole.target(at: inside, current: [cover, streamed])
        precondition(reached == cover)
        let reachedOnly = try only.target(at: inside, current: [streamed, cover])
        precondition(reachedOnly == streamed)
        refuse { try only.target(at: inside, current: [cover, streamed]) }
        refuse { try whole.target(at: CGPoint(x: 5000, y: 5000), current: [streamed]) }
        refuse { try whole.target(at: inside, current: [ScreenWindow(number: 9, pid: 5, bounds: bounds, isPrivate: true)]) }
        precondition(only.keyboardTarget() == 3)
        let streamPlan = try WindowInputPlan.make(try command(["action": "click", "stream": true, "x": 0, "y": 0]),
                                                  bounds: bounds, width: 600, height: 400, elementCount: 0)
        guard case let .events(events) = streamPlan, case let .mouse(_, point, _) = events.first else { preconditionFailure() }
        precondition(point == CGPoint(x: bounds.minX + 0.5, y: bounds.minY + 0.5))
        print("PASS live stream size, pixel mapping and per-input target")
        print("21 offline screen suites passed")
    }
}
