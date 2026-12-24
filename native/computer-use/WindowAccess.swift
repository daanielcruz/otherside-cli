import AppKit
import ApplicationServices

// Only the local launcher has an argument channel. Window commands on stdin
// cannot request access, open a URL or change the helper's operating mode.
enum WindowPermission: String, CaseIterable {
    case accessibility, screenRecording

    var settings: URL {
        let pane: String
        switch self {
        case .accessibility: pane = "Privacy_Accessibility"
        case .screenRecording: pane = "Privacy_ScreenCapture"
        }
        return URL(string: "x-apple.systempreferences:com.apple.preference.security?\(pane)")!
    }

    var granted: Bool {
        switch self {
        case .accessibility: return AXIsProcessTrusted()
        case .screenRecording: return CGPreflightScreenCaptureAccess()
        }
    }

    func request() {
        switch self {
        case .accessibility:
            let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
            _ = AXIsProcessTrustedWithOptions([key: true] as CFDictionary)
        case .screenRecording:
            _ = CGRequestScreenCaptureAccess()
        }
    }

    static func handle(_ arguments: [String], granted: (Self) -> Bool, request: (Self) -> Void,
                       open: (URL) -> Bool) throws -> Data {
        if arguments == ["--check-access"] {
            let status = Dictionary(uniqueKeysWithValues: allCases.map { ($0.rawValue, granted($0)) })
            return try JSONSerialization.data(withJSONObject: status)
        }
        guard arguments.count == 2, arguments[0] == "--open-settings",
              let permission = Self(rawValue: arguments[1]) else {
            throw WindowFailure(message: "Invalid permission request.")
        }
        if !granted(permission) { request(permission) }
        guard open(permission.settings) else { throw WindowFailure(message: "Cannot open System Settings.") }
        return Data()
    }
}
