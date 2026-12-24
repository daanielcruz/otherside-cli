import AppKit

enum ScreenOpen {
    static let missing = WindowFailure(message: "Cannot find one app or folder with that name.")
    static let invalid = WindowFailure(message: "Only HTTPS and mailto URLs are allowed.")

    static func resolve(_ name: String, matches: () -> [URL]) throws -> URL {
        if name.contains(":") {
            guard let url = URL(string: name),
                  (url.scheme?.lowercased() == "https" && url.host?.isEmpty == false) ||
                  (url.scheme?.lowercased() == "mailto" && url.host == nil && !url.path.isEmpty) else { throw invalid }
            return url
        }
        guard !name.isEmpty, !name.contains("/"), !name.contains("..") else { throw missing }
        let found = Set(matches())
        guard found.count == 1, let url = found.first else { throw missing }
        return url
    }

    static func matches(_ name: String) -> [URL] {
        let files = FileManager.default
        let home = files.homeDirectoryForCurrentUser
        let apps = URL(fileURLWithPath: "/Applications", isDirectory: true)
        let folders = ["Home": home, "Applications": apps, "Downloads": home.appendingPathComponent("Downloads"),
                       "Desktop": home.appendingPathComponent("Desktop"), "Documents": home.appendingPathComponent("Documents")]
        var results = NSWorkspace.shared.runningApplications.compactMap { app in
            app.localizedName == name ? app.bundleURL : nil
        }
        let roots = [apps, home.appendingPathComponent("Applications"), URL(fileURLWithPath: "/System/Applications")]
        for root in roots + roots.map({ $0.appendingPathComponent("Utilities") }) {
            let url = root.appendingPathComponent(name.hasSuffix(".app") ? name : name + ".app", isDirectory: true)
            if Bundle(url: url)?.bundleIdentifier != nil { results.append(url) }
        }
        results += NSWorkspace.shared.urlsForApplications(withBundleIdentifier: name)
        if let folder = folders[name], let info = try? folder.resourceValues(forKeys: [.isDirectoryKey, .isSymbolicLinkKey]),
           info.isDirectory == true, info.isSymbolicLink == false { results.append(folder) }
        return results.map { $0.resolvingSymlinksInPath().standardizedFileURL }
    }

    static func perform(_ name: String, inputs: ScreenInputs) async throws {
        let url = try resolve(name) { matches(name) }
        let workspace = NSWorkspace.shared
        let application = url.isFileURL && url.pathExtension == "app"
        guard let handler = application ? url : workspace.urlForApplication(toOpen: url),
              handler.pathExtension == "app", let bundle = Bundle(url: handler),
              bundle.infoDictionary?["CFBundlePackageType"] as? String == "APPL",
              let id = bundle.bundleIdentifier else { throw missing }
        try WindowCommand.checkApplication(id)
        let own = try ownProcessChain()
        for app in NSRunningApplication.runningApplications(withBundleIdentifier: id) {
            try ScreenSafety.check(pid: app.processIdentifier, bundle: id, own: own)
        }
        let config = NSWorkspace.OpenConfiguration()
        config.activates = false
        try Task.checkCancellation()
        try inputs.state.check()
        do {
            if application { _ = try await workspace.openApplication(at: handler, configuration: config) }
            else { _ = try await workspace.open([url], withApplicationAt: handler, configuration: config) }
        } catch { throw WindowFailure(message: "Cannot open that target.") }
    }
}
