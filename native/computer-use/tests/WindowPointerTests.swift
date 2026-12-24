import CoreGraphics
import Foundation
import ImageIO

// Compile with Window*.swift. No panels, live screens, AX elements or input events.
@main
struct WindowPointerTests {
    static let bounds = CGRect(x: -1000, y: -200, width: 800, height: 400)

    static func geometry() throws {
        let point = CGPoint(x: -798.75, y: -100.5)
        let position = WindowPointerPosition(point, in: bounds)
        precondition(position == WindowPointerPosition(x: 201.25 / 800, y: 99.5 / 400))
        precondition(position.point(in: bounds) == point)
        let moved = CGRect(x: 0, y: 200, width: 1600, height: 800)
        let projected = position.point(in: moved)
        precondition(abs(projected.x - 402.5) < 1e-10 && abs(projected.y - 399) < 1e-10)
        let panel = WindowPointerFrame.panelFrame(in: bounds, primaryTop: 1080)
        precondition(panel == CGRect(x: -1052, y: 828, width: 904, height: 504))
        let below = CGRect(x: 100.5, y: 1300, width: 300, height: 200)
        let secondary = WindowPointerFrame.panelFrame(in: below, primaryTop: 1080)
        precondition(secondary == CGRect(x: 48, y: -472, width: 405, height: 304))
        let clipped = CGRect(x: -1020, y: -210, width: 50, height: 30)
        let control = try WindowPointerGesture.control(clipped, in: bounds)
        precondition(control.target == CGPoint(x: -985, y: -190))
        do {
            _ = try WindowPointerGesture.control(moved, in: bounds)
            preconditionFailure("Off-window element accepted")
        } catch is WindowFailure {}
        print("PASS normalized continuity, secondary displays and clipped AX center")
    }

    static func motion() {
        let start = CGPoint(x: -990, y: -32), end = CGPoint(x: -229.375, y: -32)
        let travel = WindowPointerMotion(from: start, to: end, in: bounds)
        precondition(travel.point(0) == start && travel.point(1) == end)
        precondition(WindowPointerMotion(from: start, to: CGPoint(x: -989, y: -32), in: bounds).duration == 0.12)
        precondition(WindowPointerMotion(from: start, to: CGPoint(x: -490, y: -32), in: bounds).duration == 0.2)
        precondition(WindowPointerFrame.outline.currentPoint == .zero)
        let middle = travel.frame(0.5)
        precondition(middle.point.y < start.y && middle.point.x > (start.x + end.x) / 2)
        precondition(!middle.trail.isEmpty && middle.trail.allSatisfy { middle.dirtyRect.contains($0) })
        precondition(travel.frame(0.95).trail.isEmpty && travel.frame(1).trail.isEmpty)
        for dx: CGFloat in [-100, 100] {
            for dy: CGFloat in [-100, 100] {
                let source = CGPoint(x: -600, y: 0), target = CGPoint(x: -600 + dx, y: dy)
                let path = WindowPointerMotion(from: source, to: target, in: bounds)
                precondition(path.frame(0).point == source && path.frame(1).point == target)
                precondition(path.frame(0.4).tilt * dx > 0 && path.frame(1).tilt == 0)
            }
        }
        precondition(travel.frame(1).tilt == 0 && travel.frame(1).scale == 1)
        let far = WindowPointerMotion(from: .zero, to: CGPoint(x: 3000, y: 0),
                                      in: CGRect(x: 0, y: 0, width: 4000, height: 500))
        precondition(far.duration == 0.32)
        precondition(WindowPointerMotion(from: end, to: end, in: bounds).duration == 0)
        for x in [bounds.minX, bounds.midX, bounds.maxX - 0.01] {
            for y in [bounds.minY, bounds.midY, bounds.maxY - 0.01] {
                let sample = WindowPointerMotion(from: nil, to: CGPoint(x: x, y: y), in: bounds)
                precondition(sample.duration == 0.12 && sample.start != sample.end)
                for i in 0...100 { precondition(bounds.contains(sample.point(CGFloat(i) / 100))) }
            }
        }
        print("PASS bounded starting paths, eased arc, exact arrival and duration")
    }

    static func feedback() {
        let single = WindowPointerGesture(target: .zero)
        let double = WindowPointerGesture(target: .zero, feedback: .doublePulse)
        precondition(single.feedbackDuration == 0.22 && double.feedbackDuration == 0.32)
        precondition(single.confirmation(0).scale == 0.88 && single.confirmation(1).scale == 1)
        precondition(single.confirmation(0.4).scale > 1)
        precondition(single.confirmation(0.5).waves == [0.5] && single.confirmation(1).waves.isEmpty)
        let overlap = double.confirmation(0.5).waves
        precondition(overlap.count == 2 && overlap[0] > overlap[1])
        precondition(double.confirmation(0.1).waves.count == 1 && double.confirmation(1).waves.isEmpty)
        let vector = CGVector(dx: 1, dy: -72)
        let scroll = WindowPointerGesture(target: .zero, feedback: .scroll(vector))
        let nudge = scroll.confirmation(0.5)
        precondition(nudge.point.x < 0 && nudge.point.y > 0 && nudge.waves.isEmpty)
        precondition(scroll.confirmation(1).point == .zero)
        let drag = WindowPointerGesture(target: .zero, feedback: .drag(bounds.origin))
        precondition(drag.arrival == bounds.origin && drag.confirmation(1).point == drag.arrival)
        print("PASS single and double pulses, scroll direction and drag destination")
    }

    static func drawing() {
        let click = WindowPointerGesture(target: .zero)
        let double = WindowPointerGesture(target: .zero, feedback: .doublePulse)
        let scroll = WindowPointerGesture(target: .zero, feedback: .scroll(CGVector(dx: 0, dy: -1)))
        let travel = WindowPointerMotion(from: CGPoint(x: -600, y: 40), to: CGPoint(x: -692, y: 2), in: bounds)
        let samples = [WindowPointerFrame(point: .zero), click.confirmation(0.2), click.confirmation(0.72),
                       double.confirmation(0.55), scroll.confirmation(0.5), click.confirmation(0.5, reduced: true),
                       WindowPointerFrame(point: .zero, rejected: true), travel.frame(0.5)]
        let side = 416
        let context = CGContext(data: nil, width: side * samples.count, height: side * 3, bitsPerComponent: 8,
                                bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        context.translateBy(x: 0, y: CGFloat(context.height))
        context.scaleBy(x: 4, y: -4)
        for row in 0..<3 {
            for (i, frame) in samples.enumerated() {
                context.saveGState()
                context.translateBy(x: CGFloat(i * 104 + 52), y: CGFloat(row * 104 + 52))
                frame.draw(in: context, contrast: row == 2)
                context.restoreGState()
            }
        }
        func pixel(_ column: Int, _ row: Int, _ x: Int, _ y: Int) -> [UInt8] {
            let offset = context.bytesPerRow * (side * row + side / 2 + 4 * y) + 4 * (side * column + side / 2 + 4 * x)
            let bytes = context.data!.advanced(by: offset).assumingMemoryBound(to: UInt8.self)
            return Array(UnsafeBufferPointer(start: bytes, count: 4))
        }
        precondition(pixel(0, 0, 7, 7) == [0, 0, 0, 255])
        precondition(pixel(0, 0, 0, 0)[3] > 220 && pixel(0, 0, -35, -35)[3] == 0)
        precondition(pixel(0, 0, 0, 0)[0] > 180 && pixel(0, 0, 18, 18)[3] < 10)
        precondition(pixel(1, 0, -9, 0)[3] > 0 && pixel(5, 0, -9, 0)[3] == 0)
        if CommandLine.arguments.count == 3 && CommandLine.arguments[1] == "--png" {
            let url = URL(fileURLWithPath: CommandLine.arguments[2])
            let output = CGImageDestinationCreateWithURL(url as CFURL, "public.png" as CFString, 1, nil)!
            CGImageDestinationAddImage(output, context.makeImage()!, nil)
            precondition(CGImageDestinationFinalize(output))
        }
        print("PASS offscreen tip, monochrome fill, transparency and ripple pixels")
    }

    static func appearance() {
        let effects = PointerStyle.Effect.allCases.map(\.ink)
        precondition(effects == [.black, .white, .shadow, .graphite, .graphite, .white])
        for ink in effects {
            let color = ink.color.converted(to: CGColorSpace(name: CGColorSpace.sRGB)!, intent: .defaultIntent,
                                            options: nil)!.components!
            precondition(abs(color[0] - color[1]) < 0.001 && abs(color[1] - color[2]) < 0.001)
        }
        let point = bounds.origin
        precondition(PointerStatus.idle.frame(at: point) == nil)
        let rest = PointerStatus.working.frame(at: point)!
        precondition(rest.scale == 1 && rest.opacity == 1 && rest.outlineOpacity == 0.9)
        let breath = PointerStatus.thinking.frame(at: point, progress: 0.5)!
        precondition(breath.opacity == 1 && breath.outlineOpacity < rest.outlineOpacity)
        let pause = PointerStatus.paused.frame(at: point, progress: 0.25)!
        precondition(pause.opacity == 0.5 && pause.point == point && pause.scale == 1)
        let shake = [0.25, 0.75, 1].map { PointerStatus.error.frame(at: point, progress: $0)!.point }
        precondition(shake[0].x > point.x && shake[1].x < point.x && shake[2] == point)
        print("PASS shared effect palette and status appearances")
    }

    @MainActor
    final class Recorder: WindowPointerSurface {
        var reducedMotion = false
        var increasedContrast = false
        var frames: [WindowPointerFrame] = []
        var sample: WindowPointerFrame? { frames.last }
        var parks = 0, closes = 0
        func prepare(in bounds: CGRect) {}
        func show(_ frame: WindowPointerFrame) { frames.append(frame) }
        func park() { parks += 1 }
        func close() { closes += 1 }
    }

    @MainActor
    static func session() async throws {
        let screen = Recorder(), point = CGPoint(x: -600, y: 0)
        let pointer = WindowPointer(surface: screen)
        let click = WindowPointerGesture(target: point)
        let previous = WindowPointerPosition(point, in: bounds)
        let start = ContinuousClock.now
        _ = try await pointer.approach(click, in: bounds, previous: previous)
        await pointer.confirm()
        precondition(start.duration(to: .now) < .milliseconds(200) && screen.frames.count == 1)
        try await Task.sleep(for: .milliseconds(40))
        precondition(screen.frames.last?.waves.count == 1)
        _ = try await pointer.approach(click, in: bounds, previous: nil)
        let interrupted = screen.frames.count
        pointer.reject()
        await pointer.confirm()
        try await Task.sleep(for: .milliseconds(40))
        precondition(screen.frames.count > interrupted && screen.frames.last!.rejected)
        precondition(screen.frames.dropFirst(interrupted).allSatisfy { $0.rejected && $0.point.y == point.y })
        precondition(screen.frames.last!.waves.isEmpty && screen.parks == 0)
        screen.reducedMotion = true
        let drag = WindowPointerGesture(target: bounds.origin, feedback: .drag(point))
        let arrival = try await pointer.approach(drag, in: bounds, previous: nil)
        precondition(arrival == previous && screen.frames.last!.point == bounds.origin)
        pointer.dragged(to: CGPoint(x: -800, y: -100))
        precondition(screen.frames.last!.point == bounds.origin)
        pointer.dragged(to: point)
        precondition(screen.frames.last!.point == point)
        await pointer.confirm()
        try await Task.sleep(for: .milliseconds(40))
        let drop = screen.frames.last!
        precondition(drop.point == point && drop.reduced && drop.trail.isEmpty && drop.tilt == 0 && drop.scale == 1)
        try await Task.sleep(for: .milliseconds(1750))
        precondition(screen.parks == 0 && screen.frames.last!.opacity == 1)
        _ = try await pointer.approach(click, in: bounds, previous: nil)
        precondition(screen.frames.last!.opacity == 1)
        await pointer.confirm()
        pointer.park()
        let parked = screen.frames.count
        try await Task.sleep(for: .milliseconds(40))
        precondition(screen.parks == 1 && screen.frames.count == parked)
        _ = try await pointer.approach(click, in: bounds, previous: nil)
        await pointer.confirm()
        pointer.close()
        pointer.reject()
        try await Task.sleep(for: .milliseconds(40))
        precondition(screen.closes == 1 && screen.frames.count == parked + 1)
        print("PASS nonblocking feedback, rejection, reduced drag, persistent rest, cancellation and teardown")
    }

    @MainActor
    static func drag() async throws {
        let screen = Recorder(), start = CGPoint(x: -400, y: 0), end = CGPoint(x: -650, y: 0)
        let pointer = WindowPointer(surface: screen)
        let gesture = WindowPointerGesture(target: start, feedback: .drag(end))
        let first = WindowPointerPosition(start, in: bounds)
        let path = (1...8).map { CGPoint(x: start.x - 250 * CGFloat($0) / 8, y: 0) }
        var drag = WindowPointerDrag(from: start, to: end, at: 10)
        for point in path { drag.append(point, at: 10) }
        let samples = (0...18).map { drag.point(at: 10 + Double($0) / 30) }
        precondition(drag.duration == 0.25 && samples.first == start && samples.last == end)
        precondition(samples.filter { $0.x < start.x && $0.x > end.x }.count >= 7)
        for (a, b) in zip(samples, samples.dropFirst()) {
            precondition(a.y == 0 && (0...95).contains(a.x - b.x))
        }
        var slow = WindowPointerDrag(from: start, to: end, at: 10)
        slow.append(path[0], at: 10)
        precondition(slow.point(at: 11) == path[0])
        slow.append(end, at: 11)
        precondition(abs(slow.point(at: 11).x - path[0].x) < 1e-6 && slow.point(at: 12) == end)

        func begin() async throws {
            pointer.park()
            screen.frames.removeAll()
            _ = try await pointer.approach(gesture, in: bounds, previous: first)
            for point in path { pointer.dragged(to: point) }
        }
        try await begin()
        await pointer.confirm()
        precondition(screen.frames.last!.point == start)
        try await Task.sleep(for: .milliseconds(550))
        let visible = screen.frames.map(\.point)
        precondition(visible.contains { $0.x < start.x && $0.x > end.x })
        precondition(zip(visible, visible.dropFirst()).allSatisfy { $0.x >= $1.x })
        precondition(screen.frames.allSatisfy { $0.waves.isEmpty })
        precondition(screen.frames.contains { !$0.trail.isEmpty && $0.scale == 0.88 })
        precondition(screen.frames.last!.point == end && screen.frames.last!.scale == 1)

        try await begin()
        try await Task.sleep(for: .milliseconds(500))
        precondition(screen.frames.last!.point == end && screen.frames.allSatisfy { $0.waves.isEmpty })
        pointer.reject()
        precondition(screen.frames.last!.rejected)
        try await begin()
        await pointer.confirm()
        try await Task.sleep(for: .milliseconds(120))
        let interrupted = screen.frames.last!.point
        pointer.reject()
        pointer.dragged(to: end)
        try await Task.sleep(for: .milliseconds(400))
        precondition(screen.frames.last!.rejected && abs(screen.frames.last!.point.x - interrupted.x) < 1e-6)
        precondition(screen.frames.allSatisfy { $0.waves.isEmpty && $0.point != end })
        try await begin()
        await pointer.confirm()
        pointer.close()
        let count = screen.frames.count
        try await Task.sleep(for: .milliseconds(50))
        precondition(screen.frames.count == count)
        print("PASS eight same-frame drag posts paced at 30 fps, delivery ceiling, release gating and interruption")
    }

    @MainActor
    static func inactivity() async throws {
        let click = WindowPointerGesture(target: CGPoint(x: -600, y: 0))
        let position = WindowPointerPosition(click.target, in: bounds)
        let screens = (0..<4).map { _ in Recorder() }
        let pointers = screens.map { WindowPointer(surface: $0, idleTimeout: .seconds(2)) }
        for (i, pointer) in pointers.enumerated() {
            screens[i].increasedContrast = i > 0
            screens[i].reducedMotion = i == 1
            _ = try await pointer.approach(click, in: bounds, previous: position)
            await pointer.confirm()
        }
        try await Task.sleep(for: .milliseconds(900))
        pointers[2].close()
        let closed = screens[2].frames.count
        _ = try await pointers[3].approach(click, in: bounds, previous: nil)
        let resumed = screens[3].frames.count
        try await Task.sleep(for: .milliseconds(1500))
        for index in 0...1 {
            let frames = screens[index].frames
            precondition(screens[index].parks == 1 && frames.last?.opacity == 0)
            precondition(frames.contains { $0.opacity > 0 && $0.opacity < 0.5 })
            if index == 1 { precondition(frames.allSatisfy { $0.scale == 1 && $0.point == click.target }) }
            // A hidden pointer still remembers the target, so no approach animation is needed.
            _ = try await pointers[index].approach(click, in: bounds, previous: nil)
            precondition(screens[index].frames.count == frames.count + 1 && screens[index].frames.last?.opacity == 1)
            pointers[index].reject()
        }
        precondition(screens[2].parks == 1 && screens[2].frames.count == closed)
        precondition(screens[3].parks == 0 && screens[3].frames.count == resumed)
        pointers[3].park()
        try await Task.sleep(for: .milliseconds(900))
        for index in 0...1 {
            let frames = screens[index].frames.reversed().prefix { $0.opacity < 1 }
            precondition(screens[index].parks == 2 && frames.first?.opacity == 0)
            precondition(frames.allSatisfy { $0.rejected && $0.waves.isEmpty })
            precondition(frames.allSatisfy { $0.scale == 1 })
            pointers[index].close()
        }
        let screen = Recorder(), pointer = WindowPointer(surface: screen)
        _ = try await pointer.approach(WindowPointerGesture(target: position.point(in: bounds)), in: bounds, previous: position)
        await pointer.confirm()
        try await Task.sleep(for: .milliseconds(900))
        let settled = screen.frames.count
        try pointer.status(.paused)
        try pointer.status(.idle)
        try await Task.sleep(for: .milliseconds(250))
        let faded = screen.frames.dropFirst(settled)
        precondition(screen.parks == 1 && faded.last?.opacity == 0)
        precondition(faded.contains { $0.opacity > 0 && $0.opacity < 0.5 })
        precondition(faded.allSatisfy { $0.opacity <= 0.5 })
        print("PASS idle fade, retained position, contrast, cancellation and error-only withdrawal")
    }

    static func revalidation() async throws {
        let bundle = "org.example.Fixture"
        func fixture(color: CGFloat = 0, window: UInt32 = 3, offset: CGFloat = 0) throws -> WindowFrame {
            let id = WindowIdentity(bundleId: bundle, pid: 42, window: window, bounds: bounds.offsetBy(dx: offset, dy: 0))
            let geometry = try WindowGeometry(id, pixelScale: 0.02)
            let bitmap = CGContext(data: nil, width: geometry.width, height: geometry.height, bitsPerComponent: 8,
                                   bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(),
                                   bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
            bitmap.setFillColor(red: color, green: 0, blue: 0, alpha: 1)
            bitmap.fill(CGRect(x: 0, y: 0, width: geometry.width, height: geometry.height))
            let state = WindowState(geometry: geometry, controls: [])
            return try WindowFrame(geometry: geometry, state: state, image: bitmap.makeImage()!)
        }
        let initial = try fixture()
        let json: [String: Any] = ["action": "click", "bundleId": bundle, "window": 3, "pid": 42,
                                   "frame": initial.frame, "pointer": ["x": 0, "y": 1]]
        var command = try JSONDecoder().decode(WindowCommand.self, from: JSONSerialization.data(withJSONObject: json))
        precondition(command.pointer == WindowPointerPosition(x: 0, y: 1))
        let observe = try WindowCommand.decode(JSONSerialization.data(withJSONObject: ["action": "observe", "bundleId": bundle]))
        let destination = WindowPointerPosition(x: 0.125, y: 0.75)
        var inputs = 0
        for second in try [fixture(color: 1), fixture(window: 4), fixture(offset: 1), fixture()] {
            let session = WindowSession<Int>()
            let moved = DispatchSemaphore(value: 0)
            var preparations = 0, inspected: [Int] = [], verified: [Int] = []
            func run(_ request: WindowCommand) async throws -> [String: Any] {
                try await session.run(request, prepare: { previous in
                    preparations += 1
                    let pass = preparations
                    precondition(previous == (pass == 1 ? nil : initial.geometry.identity))
                    return {
                        // Preparation may overlap motion; inspection must wait for arrival.
                        if pass == 3 { precondition(moved.wait(timeout: .now()) == .success) }
                        inspected.append(pass)
                        return WindowInspection(controls: pass * 10, snapshot: {
                            (pass == 3 ? second : initial, pass * 10 + 1)
                        })
                    }
                }, verify: { source, current in
                    precondition(source == 11)
                    verified.append(current)
                }, approach: { controls in
                    precondition(controls == 20)
                    return { moved.signal(); return destination }
                }, act: { controls in
                    precondition(controls == 31 && second.frame == initial.frame)
                    precondition(verified == [20, 21, 30, 31])
                    inputs += 1
                })
            }
            _ = try await run(observe)
            do {
                let reply = try await run(command)
                precondition(reply["acted"] as? Bool == true)
                precondition(reply["pointer"] as? [String: Double] == ["x": destination.x, "y": destination.y])
            } catch is WindowFailure { precondition(second.frame != initial.frame) }
            precondition(inspected == [1, 2, 3])
        }
        precondition(inputs == 1)
        for value in [-0.001, 1.001, Double.infinity, Double.nan] {
            command.pointer = WindowPointerPosition(x: 0, y: value)
            do { try command.validate(); preconditionFailure("Out-of-range position accepted") } catch is WindowFailure {}
        }
        print("PASS command decoding, pointer reply and post-motion refusal on pixel, identity or geometry changes")
    }

    static func main() async throws {
        try geometry()
        motion()
        feedback()
        drawing()
        try await session()
        try await drag()
        try await inactivity()
        try await revalidation()
        appearance()
        print("9 offline pointer suites passed")
    }
}
