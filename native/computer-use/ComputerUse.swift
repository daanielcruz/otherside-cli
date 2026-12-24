import AppKit

@main
struct ComputerUse {
    static func main() async {
        let streamOutput = ScreenStreamOutput.claim()
        let arguments = Array(CommandLine.arguments.dropFirst())
        if !arguments.isEmpty {
            do {
                let output = try WindowPermission.handle(arguments, granted: { $0.granted }, request: { $0.request() },
                                                         open: { NSWorkspace.shared.open($0) })
                try FileHandle.standardOutput.write(contentsOf: output)
            } catch { exit(EXIT_FAILURE) }
            return
        }
        let session = WindowSession<WindowInputTarget>()
        let screen = ScreenSession(streamOutput: streamOutput)
        let pointer = WindowPointer()
        screen.inputs.listen {
            Task { @MainActor in pointer.stop() }
        }
        let signals = [SIGINT, SIGTERM, SIGHUP, SIGPIPE].map { number in
            signal(number, SIG_IGN)
            let source = DispatchSource.makeSignalSource(signal: number, queue: .global())
            source.setEventHandler {
                screen.inputs.releaseAll()
                exit(128 + number)
            }
            source.resume()
            return source
        }
        defer {
            signals.forEach { $0.cancel() }
            screen.inputs.releaseAll()
            pointer.close()
        }
        let channel = WindowCommandChannel(input: .standardInput, output: .standardOutput) { command in
            if command.isScreen { return try await screen.run(command, pointer: pointer) }
            if command.action != "observe" { try screen.inputs.begin() }
            var approaching = false
            do {
                let reply = try await session.run(command, prepare: { previous in
                    try await WindowCapture(command, previous: previous).inspect
                }, verify: { source, controls in
                    try controls.verifyTarget(from: source, element: command.element)
                }, approach: { target in
                    let plan = try WindowInputPlan.make(command, bounds: target.bounds, width: target.width,
                                                        height: target.height, elementCount: target.elements.count)
                    guard let gesture = try plan.pointerGesture(in: target) else { return nil }
                    approaching = true
                    return { try await pointer.approach(gesture, in: target.bounds, previous: command.pointer) }
                }) { target in
                    try screen.inputs.state.check()
                    try preflightWindowAccess()
                    try performWindowInput(command, target: target) { point in
                        // Queue each delivered position while the input worker verifies the next step.
                        DispatchQueue.main.async { pointer.dragged(to: point) }
                    }
                }
                if approaching { await pointer.confirm() }
                return reply
            } catch {
                if approaching { await pointer.reject() }
                if command.action == "observe" { await pointer.park() }
                throw error
            }
        }
        channel.cleanup = screen.inputs.releaseAll
        await channel.serve()
    }
}
