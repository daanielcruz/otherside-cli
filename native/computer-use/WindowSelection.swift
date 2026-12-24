import AppKit
import ScreenCaptureKit

struct WindowIdentity: Encodable, Equatable {
    let bundleId: String
    let pid: Int32
    let window: UInt32
    let bounds: CGRect

    func liveWindowCount() throws -> Int {
        guard let process = NSRunningApplication(processIdentifier: pid), !process.isTerminated,
              process.bundleIdentifier == bundleId,
              let rows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements],
                                                    kCGNullWindowID) as? [[String: Any]] else {
            throw WindowFailure(message: "Cannot verify the selected application or window.")
        }
        return try verifyStack(rows)
    }

    // Quartz orders windows front to back. Other applications cannot receive the
    // PID-targeted events, but a sibling panel or window can intercept them.
    func verifyStack(_ rows: [[String: Any]]) throws -> Int {
        let changed = WindowFailure(message: "The selected window changed or is covered by another application window.")
        var found = false, count = 0
        for row in rows {
            guard let owner = row[kCGWindowOwnerPID as String] as? Int32 else { throw changed }
            if owner != pid { continue }
            guard let id = row[kCGWindowNumber as String] as? UInt32,
                  let layer = row[kCGWindowLayer as String] as? Int,
                  row[kCGWindowIsOnscreen as String] as? Bool == true,
                  let rect = row[kCGWindowBounds as String] as? NSDictionary,
                  let frame = CGRect(dictionaryRepresentation: rect) else { throw changed }
            if layer == 0 { count += 1 }
            if id == window {
                guard !found, layer == 0, frame == bounds else { throw changed }
                found = true
            } else if !found && frame.intersects(bounds) {
                throw changed
            }
        }
        guard found else { throw changed }
        return count
    }

    func verify(_ command: WindowCommand, previous: WindowIdentity? = nil) throws {
        guard bundleId == command.bundleId, pid == (command.pid ?? pid), window == (command.window ?? window),
              bundleId == (previous?.bundleId ?? bundleId), pid == (previous?.pid ?? pid),
              window == (previous?.window ?? window) else {
            throw WindowFailure(message: "The selected application or window changed. Observe again.")
        }
    }
}

extension WindowCommand {
    func checkApplication() throws {
        guard let bundleId else { throw WindowFailure(message: "Missing application identity.") }
        try Self.checkApplication(bundleId)
    }

    static func checkApplication(_ bundleId: String) throws {
        let name = bundleId.lowercased()
        let restricted = [
            "otherside", "loginwindow", "securityagent", "authorizationhost", "authkit",
            "coreauth", "localauthentication", "keychain", "password", "credential", "passkey",
            "bitwarden", "keepass", "dashlane", "agilebits", "lastpass", "strongbox", "enpass",
            "com.apple.tcc", "com.apple.systempreferences", "com.apple.systemsettings",
            "com.apple.usernotificationcenter", "com.apple.security", "com.apple.privacy",
            "com.apple.systemuiserver", "com.apple.notificationcenterui", "com.apple.screensaver",
        ]
        guard !restricted.contains(where: name.contains), bundleId != Bundle.main.bundleIdentifier else {
            throw WindowFailure(message: "Computer use is unavailable for this protected application.")
        }
    }

    func select(pids: Set<Int32>, windows: [WindowIdentity], ownProcesses: Set<Int32>,
                preferred: (Int32) throws -> UInt32? = { _ in nil }) throws -> WindowIdentity {
        guard pids.count == 1, let owner = pids.first, owner > 0 else {
            throw WindowFailure(message: "Expected exactly one running application with this bundle ID.")
        }
        guard !ownProcesses.contains(owner) else {
            throw WindowFailure(message: "Computer use cannot target its own application or terminal.")
        }
        let candidates = windows.filter { $0.bundleId == bundleId }
        guard pid == nil || pid == owner, candidates.allSatisfy({ $0.pid == owner && $0.window != 0 }) else {
            throw WindowFailure(message: "Cannot verify the selected application.")
        }
        let number = candidates.count > 1 ? try preferred(owner) : candidates.first?.window
        let matches = candidates.filter { $0.window == number }
        guard matches.count == 1, let match = matches.first else {
            throw WindowFailure(message: "Cannot identify a unique main or focused on-screen window.")
        }
        try match.verify(self)
        return match
    }
}

// The helper and CLI may both be unbundled children of a terminal or desktop app.
func ownProcessChain() throws -> Set<Int32> {
    var chain: Set<Int32> = [getpid()]
    var pid = getppid()
    while pid > 1 {
        var info = proc_bsdshortinfo()
        let size = Int32(MemoryLayout.size(ofValue: info))
        guard chain.insert(pid).inserted, chain.count <= 64,
              proc_pidinfo(pid, PROC_PIDT_SHORTBSDINFO, 0, &info, size) == size,
              let parent = Int32(exactly: info.pbsi_ppid) else {
            throw WindowFailure(message: "Cannot verify the calling application's identity.")
        }
        pid = parent
    }
    return chain
}

func selectedWindow(_ command: WindowCommand) async throws -> (WindowIdentity, SCWindow) {
    let content: SCShareableContent
    do {
        content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
    } catch {
        throw WindowFailure(message: "Cannot enumerate on-screen windows. Check Screen Recording access.")
    }
    guard let bundleId = command.bundleId else { throw WindowFailure(message: "Missing application identity.") }
    let running = NSRunningApplication.runningApplications(withBundleIdentifier: bundleId)
    let pids = Set(running.filter { !$0.isTerminated && $0.bundleIdentifier == command.bundleId }.map(\.processIdentifier))
    let windows = content.windows.compactMap { window -> WindowIdentity? in
        guard window.isOnScreen, window.windowLayer == 0, let owner = window.owningApplication,
              owner.bundleIdentifier == command.bundleId else { return nil }
        return WindowIdentity(bundleId: owner.bundleIdentifier, pid: owner.processID,
                              window: window.windowID, bounds: window.frame)
    }
    let selected = try command.select(pids: pids, windows: windows, ownProcesses: ownProcessChain(),
                                      preferred: preferredWindowNumber)
    guard let window = content.windows.first(where: { $0.windowID == selected.window }),
          window.owningApplication?.processID == selected.pid,
          window.owningApplication?.bundleIdentifier == selected.bundleId,
          window.isOnScreen, window.windowLayer == 0, window.frame == selected.bounds else {
        throw WindowFailure(message: "The selected window disappeared.")
    }
    return (selected, window)
}
