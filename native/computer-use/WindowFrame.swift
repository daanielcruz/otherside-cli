import CryptoKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

struct WindowGeometry: Encodable {
    let identity: WindowIdentity
    let width: Int
    let height: Int

    init(_ identity: WindowIdentity, pixelScale: CGFloat) throws {
        self.identity = identity
        let image = try ImageGeometry(bounds: identity.bounds, pixelScale: pixelScale)
        width = image.width
        height = image.height
    }

    var image: ImageGeometry { ImageGeometry(bounds: identity.bounds, width: width, height: height) }
    func pixels(_ rect: CGRect) -> CGRect? { image.pixels(rect) }
}

struct ImageGeometry: Encodable {
    let bounds: CGRect
    let width: Int
    let height: Int
}

extension ImageGeometry {
    init(bounds: CGRect, pixelScale: CGFloat) throws {
        guard bounds.origin.x.isFinite, bounds.origin.y.isFinite,
              bounds.size.width >= 1, bounds.size.height >= 1,
              bounds.maxX.isFinite, bounds.maxY.isFinite,
              pixelScale.isFinite, pixelScale > 0 else {
            throw WindowFailure(message: "Invalid window geometry.")
        }
        let scale = min(pixelScale, 1280 / max(bounds.width, bounds.height))
        self.bounds = bounds
        width = max(1, Int((bounds.width * scale).rounded()))
        height = max(1, Int((bounds.height * scale).rounded()))
    }

    func pixels(_ rect: CGRect) -> CGRect? {
        let visible = bounds.intersection(rect)
        guard !visible.isEmpty, !visible.isNull else { return nil }
        let x = CGFloat(width) / bounds.width
        let y = CGFloat(height) / bounds.height
        return CGRect(x: (visible.minX - bounds.minX) * x, y: (visible.minY - bounds.minY) * y,
                      width: visible.width * x, height: visible.height * y)
            .integral.intersection(CGRect(x: 0, y: 0, width: width, height: height))
    }
}

struct WindowControl: Encodable, Equatable {
    let role: String
    let subrole: String?
    let label: String
    let bounds: CGRect
    let focused: Bool
    let enabled: Bool
}

struct WindowState: Encodable, Equatable {
    let controls: [WindowControl]
    let elements: String
    let listed: Int

    init(geometry: WindowGeometry, controls: [WindowControl]) {
        self.init(geometry: geometry.image, controls: controls)
    }

    init(geometry: ImageGeometry, controls: [WindowControl]) {
        self.controls = controls
        var lines = ""
        var count = 0
        for control in controls.prefix(128) {
            guard let rect = geometry.pixels(control.bounds) else { break }
            let label = control.label.unicodeScalars.prefix(80).map {
                CharacterSet.controlCharacters.contains($0) || CharacterSet.newlines.contains($0) ? " " : String($0)
            }.joined()
            let location = "[\(Int(rect.minX)),\(Int(rect.minY)),\(Int(rect.width)),\(Int(rect.height))]"
            var line = "\(count + 1) \(control.role) \(location)"
            if control.focused { line += " focused" }
            if !control.enabled { line += " disabled" }
            if !label.isEmpty { line += " \(label)" }
            guard lines.utf8.count + line.utf8.count + 1 <= 12 * 1024 else { break }
            lines += line + "\n"
            count += 1
        }
        elements = lines
        listed = count
    }
}

struct WindowFrame {
    let geometry: WindowGeometry
    let elements: String
    let frame: String
    private let rendered: RenderedFrame

    init(geometry: WindowGeometry, state: WindowState, image: CGImage) throws {
        self.geometry = geometry
        elements = state.elements
        rendered = try RenderedFrame(geometry.image, image: image, identity: geometry, state: state)
        frame = rendered.frame
    }

    func response() throws -> [String: Any] {
        return ["window": geometry.identity.window, "pid": geometry.identity.pid, "frame": frame,
                "width": geometry.width, "height": geometry.height, "jpeg": try rendered.jpeg(), "elements": elements]
    }
}

struct RenderedFrame {
    let frame: String
    private let image: CGImage

    init(_ geometry: ImageGeometry, image: CGImage, identity: some Encodable, state: WindowState? = nil) throws {
        let width = geometry.width, height = geometry.height
        guard image.width == width, image.height == height,
              let space = CGColorSpace(name: CGColorSpace.sRGB),
              let bitmap = CGContext(data: nil, width: width, height: height, bitsPerComponent: 8,
                                     bytesPerRow: width * 4, space: space,
                                     bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let pixels = bitmap.data else {
            throw WindowFailure(message: "Cannot verify the window image dimensions.")
        }
        bitmap.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        // Hash exact pixels before JPEG quantization, without capture metadata or row padding.
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        var hash = SHA256()
        hash.update(data: try encoder.encode(identity))
        if let state { hash.update(data: try encoder.encode(state)) }
        hash.update(bufferPointer: UnsafeRawBufferPointer(start: pixels, count: width * height * 4))
        guard let output = bitmap.makeImage() else { throw WindowFailure(message: "Cannot render the window image.") }
        self.frame = hash.finalize().map { String(format: "%02x", $0) }.joined()
        self.image = output
    }

    func jpeg() throws -> String {
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(data, UTType.jpeg.identifier as CFString, 1, nil) else {
            throw WindowFailure(message: "Cannot create a JPEG encoder.")
        }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { throw WindowFailure(message: "Cannot encode the window image.") }
        return data.base64EncodedString()
    }
}
