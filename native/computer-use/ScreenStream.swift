import AppKit
import CoreMedia
import ScreenCaptureKit
import VideoToolbox

// The live screen writes encoded pictures to descriptor 3, which the CLI opens as a pipe.
// The descriptor is claimed before anything else can reuse the number for another file.
final class ScreenStreamOutput: @unchecked Sendable {
    private static let descriptor: Int32 = 3
    private let handle: FileHandle
    private let lock = NSLock()
    private var broken = false

    private init(handle: FileHandle) { self.handle = handle }

    static func claim() -> ScreenStreamOutput? {
        var status = stat()
        // The CLI's pipes are socket pairs; a pipe from a shell is a FIFO. A file is neither.
        guard fstat(descriptor, &status) == 0, [S_IFIFO, S_IFSOCK].contains(status.st_mode & S_IFMT) else { return nil }
        return ScreenStreamOutput(handle: FileHandle(fileDescriptor: descriptor, closeOnDealloc: false))
    }

    // One record: [u32 big-endian length][u64 big-endian capture wall clock in µs][Annex B access unit].
    func write(_ unit: Data, captureMicros: UInt64) -> Bool {
        var record = Data(capacity: 12 + unit.count)
        withUnsafeBytes(of: UInt32(unit.count).bigEndian) { record.append(contentsOf: $0) }
        withUnsafeBytes(of: captureMicros.bigEndian) { record.append(contentsOf: $0) }
        record.append(unit)
        return lock.withLock {
            guard !broken else { return false }
            do { try handle.write(contentsOf: record) } catch { broken = true }
            return !broken
        }
    }
}

// H.264 constrained baseline, no frame reordering, real-time rate control.
final class ScreenStreamEncoder: @unchecked Sendable {
    private static let startCode: [UInt8] = [0, 0, 0, 1]
    private static let bitRate = 1_500_000
    private var session: VTCompressionSession?
    private let deliver: (Data, UInt64) -> Void

    init(width: Int, height: Int, fps: Int, deliver: @escaping (Data, UInt64) -> Void) throws {
        self.deliver = deliver
        var created: VTCompressionSession?
        let status = VTCompressionSessionCreate(
            allocator: nil, width: Int32(width), height: Int32(height), codecType: kCMVideoCodecType_H264,
            encoderSpecification: [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true] as CFDictionary,
            imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil,
            refcon: nil, compressionSessionOut: &created)
        guard status == noErr, let created else { throw ScreenStream.unavailable }
        let properties: [CFString: Any] = [
            kVTCompressionPropertyKey_RealTime: true,
            kVTCompressionPropertyKey_ProfileLevel: kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel,
            kVTCompressionPropertyKey_AllowFrameReordering: false,
            kVTCompressionPropertyKey_MaxKeyFrameInterval: fps * 2,
            kVTCompressionPropertyKey_AverageBitRate: Self.bitRate,
            kVTCompressionPropertyKey_ExpectedFrameRate: fps,
        ]
        for (key, value) in properties { VTSessionSetProperty(created, key: key, value: value as CFTypeRef) }
        VTCompressionSessionPrepareToEncodeFrames(created)
        session = created
    }

    func encode(_ buffer: CVPixelBuffer, time: CMTime, captureMicros: UInt64) {
        guard let session else { return }
        VTCompressionSessionEncodeFrame(session, imageBuffer: buffer, presentationTimeStamp: time,
                                        duration: .invalid, frameProperties: nil, infoFlagsOut: nil) { status, _, sample in
            guard status == noErr, let sample, let unit = Self.accessUnit(sample) else { return }
            self.deliver(unit, captureMicros)
        }
    }

    func invalidate() {
        guard let session else { return }
        self.session = nil
        VTCompressionSessionCompleteFrames(session, untilPresentationTimeStamp: .invalid)
        VTCompressionSessionInvalidate(session)
    }

    // Converts length-prefixed NAL units to Annex B, with parameter sets in front of every key frame.
    static func accessUnit(_ sample: CMSampleBuffer) -> Data? {
        var unit = Data()
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
        let keyframe = !(attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool ?? false)
        if keyframe, let format = CMSampleBufferGetFormatDescription(sample) {
            var count = 0
            CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: 0, parameterSetPointerOut: nil,
                                                               parameterSetSizeOut: nil, parameterSetCountOut: &count,
                                                               nalUnitHeaderLengthOut: nil)
            for index in 0..<count {
                var pointer: UnsafePointer<UInt8>?
                var size = 0
                CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: index, parameterSetPointerOut: &pointer,
                                                                   parameterSetSizeOut: &size, parameterSetCountOut: nil,
                                                                   nalUnitHeaderLengthOut: nil)
                if let pointer { unit.append(contentsOf: startCode); unit.append(pointer, count: size) }
            }
        }
        guard let block = CMSampleBufferGetDataBuffer(sample) else { return nil }
        var length = 0
        var base: UnsafeMutablePointer<Int8>?
        guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length,
                                          dataPointerOut: &base) == kCMBlockBufferNoErr, let base else { return nil }
        var offset = 0
        while offset + 4 <= length {
            let size = Int(UInt32(bigEndian: UnsafeRawPointer(base + offset).loadUnaligned(as: UInt32.self)))
            guard size > 0, offset + 4 + size <= length else { return nil }
            unit.append(contentsOf: startCode)
            unit.append(UnsafeRawPointer(base + offset + 4).assumingMemoryBound(to: UInt8.self), count: size)
            offset += 4 + size
        }
        return unit.isEmpty ? nil : unit
    }
}

// The region a live stream shows and how its pixels map to Quartz points.
struct ScreenStreamSource: Equatable {
    let display: CGDirectDisplayID
    /// The one window a window-only stream shows; nil for the whole display.
    let window: UInt32?
    let pid: Int32?
    let width: Int
    let height: Int

    // Even sides for 4:2:0 chroma, inside the same 1280-pixel bound observe uses.
    static func size(of bounds: CGRect, pixelScale: CGFloat) throws -> (width: Int, height: Int) {
        let geometry = try ImageGeometry(bounds: bounds, pixelScale: pixelScale)
        return (max(2, geometry.width & ~1), max(2, geometry.height & ~1))
    }

    func bounds() throws -> CGRect {
        guard CGDisplayIsActive(display) != 0 else { throw screenChanged }
        guard let window else { return CGDisplayBounds(display) }
        guard let rows = CGWindowListCopyWindowInfo(.optionIncludingWindow, CGWindowID(window)) as? [[String: Any]],
              let row = rows.first, row[kCGWindowIsOnscreen as String] as? Bool == true,
              let rect = row[kCGWindowBounds as String] as? NSDictionary,
              let bounds = CGRect(dictionaryRepresentation: rect), !bounds.isEmpty else { throw screenChanged }
        return bounds
    }

    /// The window an input at `point` reaches now. A window-only stream reaches only its own window.
    func target(at point: CGPoint, current: [ScreenWindow]) throws -> ScreenWindow {
        guard let reached = ScreenWindow.reached(at: point, in: current) else { throw screenChanged }
        if reached.isPrivate { throw ScreenWindow.unavailable }
        if let window, reached.number != window { throw screenChanged }
        return reached
    }

    /// Where typing goes when no click chose an application in this stream.
    func keyboardTarget() -> Int32 {
        pid ?? NSWorkspace.shared.frontmostApplication?.processIdentifier ?? 0
    }
}

final class ScreenStream: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    static let unavailable = WindowFailure(message: "The live screen stream is unavailable.")
    static let inactive = WindowFailure(message: "No live screen stream is running.")
    static let framesPerSecond = 10
    private static let refreshInterval = Duration.seconds(1)

    let source: ScreenStreamSource
    private var capture: SCStream?
    private let encoder: ScreenStreamEncoder
    private let lock = NSLock()
    private var stopped = false
    private var refresh: Task<Void, Never>?
    private var excluded: Set<UInt32>

    var active: Bool { lock.withLock { !stopped } }

    private init(source: ScreenStreamSource, encoder: ScreenStreamEncoder, excluded: Set<UInt32>) {
        self.source = source
        self.encoder = encoder
        self.excluded = excluded
    }

    static func start(_ command: WindowCommand, output: ScreenStreamOutput?) async throws -> ScreenStream {
        guard let output else { throw unavailable }
        guard WindowPermission.screenRecording.granted else {
            throw WindowFailure(message: "Screen Recording permission is required.")
        }
        // VideoToolbox asserts in the window server connection unless the application exists.
        await MainActor.run { _ = NSApplication.shared }
        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
        let windows = try ScreenWindow.snapshot()
        let (filter, display, window, hidden) = try makeFilter(command.pid, content: content, windows: windows)
        let bounds = window.map(\.frame) ?? CGDisplayBounds(display)
        let size = try ScreenStreamSource.size(of: bounds, pixelScale: CGFloat(filter.pointPixelScale))
        let source = ScreenStreamSource(display: display, window: window?.windowID, pid: command.pid,
                                        width: size.width, height: size.height)
        let configuration = captureConfiguration(ImageGeometry(bounds: bounds, width: size.width, height: size.height))
        configuration.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(framesPerSecond))
        configuration.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
        configuration.queueDepth = 4
        weak var created: ScreenStream?
        let encoder = try ScreenStreamEncoder(width: size.width, height: size.height, fps: framesPerSecond) { unit, micros in
            if !output.write(unit, captureMicros: micros) { created?.fail() }
        }
        let stream = ScreenStream(source: source, encoder: encoder, excluded: hidden)
        created = stream
        let capture = SCStream(filter: filter, configuration: configuration, delegate: stream)
        stream.capture = capture
        do {
            try capture.addStreamOutput(stream, type: .screen, sampleHandlerQueue: DispatchQueue(label: "computer-use.stream"))
            try await capture.startCapture()
        } catch {
            encoder.invalidate()
            throw unavailable
        }
        stream.refresh = Task { [weak stream] in
            while !Task.isCancelled {
                try? await Task.sleep(for: refreshInterval)
                await stream?.refreshFilter()
            }
        }
        return stream
    }

    // A window-only stream shows the largest on-screen window of `pid`; otherwise the main display without
    // this helper's own overlay windows and without private browsing windows.
    private static func makeFilter(_ pid: Int32?, content: SCShareableContent, windows: [ScreenWindow]) throws
        -> (SCContentFilter, CGDirectDisplayID, SCWindow?, Set<UInt32>) {
        if let pid {
            try ScreenSafety.verify(pid)
            let candidates = content.windows.filter {
                $0.owningApplication?.processID == pid && $0.isOnScreen && !$0.frame.isEmpty
            }
            guard let window = candidates.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }),
                  let listed = windows.first(where: { $0.number == window.windowID }) else { throw screenChanged }
            if listed.isPrivate { throw ScreenWindow.unavailable }
            let filter = SCContentFilter(desktopIndependentWindow: window)
            let display = ScreenDisplay.preferred(Dictionary(uniqueKeysWithValues: content.displays.map {
                ($0.displayID, CGDisplayBounds($0.displayID))
            }), window: window.frame, main: CGMainDisplayID())
            return (filter, display, window, [])
        }
        let main = CGMainDisplayID()
        guard let display = content.displays.first(where: { $0.displayID == main }) else { throw unavailable }
        let hidden = Set(windows.filter(\.isPrivate).map(\.number))
        return (SCContentFilter(display: display, excludingWindows: excludedWindows(content, hidden: hidden)), main, nil, hidden)
    }

    private static func excludedWindows(_ content: SCShareableContent, hidden: Set<UInt32>) -> [SCWindow] {
        content.windows.filter { $0.owningApplication?.processID == getpid() || hidden.contains($0.windowID) }
    }

    // Private windows opened after the start leave the display stream; a window-only stream
    // ends when its window turns private or leaves the screen.
    private func refreshFilter() async {
        guard active else { return }
        guard let windows = try? ScreenWindow.snapshot() else { return fail() }
        if let window = source.window {
            guard let listed = windows.first(where: { $0.number == window }), !listed.isPrivate else { return fail() }
            return
        }
        let hidden = Set(windows.filter(\.isPrivate).map(\.number))
        guard hidden != lock.withLock({ excluded }),
              let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
              let display = content.displays.first(where: { $0.displayID == source.display }) else { return }
        let filter = SCContentFilter(display: display, excludingWindows: Self.excludedWindows(content, hidden: hidden))
        do {
            try await capture?.updateContentFilter(filter)
            lock.withLock { excluded = hidden }
        } catch { fail() }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, active, let buffer = sample.imageBuffer else { return }
        let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]]
        if let raw = attachments?.first?[.status] as? Int, SCFrameStatus(rawValue: raw) != .complete { return }
        let micros = UInt64(Date().timeIntervalSince1970 * 1_000_000)
        encoder.encode(buffer, time: sample.presentationTimeStamp, captureMicros: micros)
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) { fail() }

    private func markStopped() -> Bool {
        lock.withLock {
            defer { stopped = true }
            return !stopped
        }
    }

    private func fail() {
        guard markStopped() else { return }
        refresh?.cancel()
        encoder.invalidate()
        let capture = capture
        Task { try? await capture?.stopCapture() }
    }

    func stop() async {
        guard markStopped() else { return }
        refresh?.cancel()
        try? await capture?.stopCapture()
        encoder.invalidate()
    }
}
