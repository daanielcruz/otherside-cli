import ApplicationServices
import Carbon.HIToolbox
import Foundation

private let inaccessible = WindowFailure(message: "Cannot verify this window's accessibility tree.")
private let protectedWindow = WindowFailure(message: "Protected content or a sensitive prompt prevents computer use.")

func requireWindowAccess(screen: Bool, accessibility: Bool, secureInput: Bool) throws {
    guard screen else { throw WindowFailure(message: "Screen Recording permission is required.") }
    guard accessibility else { throw WindowFailure(message: "Accessibility permission is required.") }
    guard !secureInput else { throw WindowFailure(message: "Secure keyboard input is active.") }
}

func preflightWindowAccess() throws {
    try Task.checkCancellation()
    try requireWindowAccess(screen: WindowPermission.screenRecording.granted, accessibility: WindowPermission.accessibility.granted,
                            secureInput: IsSecureEventInputEnabled())
}

private let controlRoles: Set<String> = [
    "AXButton", "AXRadioButton", "AXCheckBox", "AXPopUpButton", "AXMenuButton", "AXLink",
    "AXTextField", "AXTextArea", "AXComboBox", "AXSlider", "AXIncrementor", "AXDisclosureTriangle",
    "AXScrollBar", "AXColorWell", "AXTimeField", "AXDateField", "AXRow", "AXTab",
]

private typealias Attributes = [String: AnyObject]
private let protectionFlags = ["AXProtectedContent", "AXProtected", "AXSecure", "AXSecureTextEntry"]
private let nodeAttributes = ["AXRole", "AXSubrole", "AXWindow", "AXFocused", "AXEnabled", "AXPosition", "AXSize"] + protectionFlags

// A missing optional attribute is normal. A failed read must not hide a protection flag.
private func attributes(_ element: AXUIElement, _ names: [String]) throws -> Attributes {
    var result: CFArray?
    guard AXUIElementCopyMultipleAttributeValues(element, names as CFArray, [], &result) == .success,
          let values = result as? [AnyObject], values.count == names.count else { throw inaccessible }
    var fields = Attributes()
    for (name, value) in zip(names, values) {
        let type = CFGetTypeID(value)
        if type == CFNullGetTypeID() { continue }
        if type == AXValueGetTypeID(), AXValueGetType(value as! AXValue) == .axError {
            var error = AXError.failure
            guard AXValueGetValue(value as! AXValue, .axError, &error),
                  error == .attributeUnsupported || error == .noValue else { throw inaccessible }
            continue
        }
        fields[name] = value
    }
    return fields
}

private func children(_ element: AXUIElement, attribute: String, limit: Int, truncate: Bool = false) throws -> [AXUIElement] {
    var result: CFArray?
    let status = AXUIElementCopyAttributeValues(element, attribute as CFString, 0, truncate ? limit : limit + 1, &result)
    if status == .attributeUnsupported || status == .noValue { return [] }
    if status == .illegalArgument {
        var count = 0
        guard AXUIElementGetAttributeValueCount(element, attribute as CFString, &count) == .success,
              count == 0 else { throw inaccessible }
        return []
    }
    guard status == .success, let items = result as? [AnyObject], items.count <= limit else { throw inaccessible }
    return try items.map {
        guard CFGetTypeID($0) == AXUIElementGetTypeID() else { throw inaccessible }
        return $0 as! AXUIElement
    }
}

private func bounds(_ fields: Attributes) throws -> CGRect? {
    guard let origin = fields["AXPosition"], let size = fields["AXSize"] else { return nil }
    var point = CGPoint.zero, dimensions = CGSize.zero
    guard CFGetTypeID(origin) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID(),
          AXValueGetValue(origin as! AXValue, .cgPoint, &point), AXValueGetValue(size as! AXValue, .cgSize, &dimensions),
          point.x.isFinite, point.y.isFinite, dimensions.width.isFinite, dimensions.height.isFinite,
          dimensions.width >= 0, dimensions.height >= 0 else { throw inaccessible }
    return CGRect(origin: point, size: dimensions)
}

private let ambiguousWindow = WindowFailure(message: "Cannot uniquely match the selected window in Accessibility.")

// Geometry alone cannot distinguish two documents at the same position. Only
// multiple-window apps need this optional bridge from an AX root to Quartz.
private let readWindowNumber = dlsym(UnsafeMutableRawPointer(bitPattern: -2), "_AXUIElementGetWindow")
    .map { unsafeBitCast($0, to: (@convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError).self) }

private func windowNumber(_ root: AXUIElement) throws -> UInt32 {
    var number: CGWindowID = 0
    guard readWindowNumber?(root, &number) == .success, number != 0 else { throw ambiguousWindow }
    return number
}

func preferredRoot<Root: AnyObject>(focused: Root?, main: Root?) throws -> Root? {
    if let focused, let main, !CFEqual(focused, main) { throw ambiguousWindow }
    return focused ?? main
}

private func preferredRoot(_ app: AXUIElement, pid: Int32) throws -> AXUIElement? {
    let fields = try attributes(app, ["AXFocusedWindow", "AXMainWindow"])
    func root(_ key: String) throws -> AXUIElement? {
        guard let value = fields[key] else { return nil }
        guard CFGetTypeID(value) == AXUIElementGetTypeID() else { throw inaccessible }
        let element = value as! AXUIElement
        var owner: Int32 = 0
        guard AXUIElementGetPid(element, &owner) == .success, owner == pid else { throw inaccessible }
        return element
    }
    return try preferredRoot(focused: root("AXFocusedWindow"), main: root("AXMainWindow"))
}

func preferredWindowNumber(_ pid: Int32) throws -> UInt32? {
    let app = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    return try preferredRoot(app, pid: pid).map(windowNumber)
}

func checkWindowRoot(role: String?, subrole: String?, modal: Bool, sheets: Bool) throws {
    guard role == "AXWindow", subrole == "AXStandardWindow", !modal, !sheets else { throw protectedWindow }
}

extension WindowIdentity {
    func resolveRoot<Root: AnyObject>(_ roots: [Root], preferred: Root?, visible: Int,
                                      number: (Root) throws -> UInt32) throws -> Root {
        let matches = roots.filter { root in preferred.map { CFEqual(root, $0) } ?? true }
        guard matches.count == 1, let root = matches.first else { throw ambiguousWindow }
        if roots.count > 1 || visible > 1 {
            guard preferred != nil, try number(root) == window else { throw ambiguousWindow }
        }
        return root
    }
}

func matchingRoot(_ identity: WindowIdentity) throws -> AXUIElement {
    let app = AXUIElementCreateApplication(identity.pid)
    AXUIElementSetMessagingTimeout(app, 0.5)
    let windows = try children(app, attribute: "AXWindows", limit: 64)
    var roots: [AXUIElement] = []
    for window in windows {
        var owner: Int32 = 0
        guard AXUIElementGetPid(window, &owner) == .success, owner == identity.pid else { throw inaccessible }
        let fields = try attributes(window, ["AXRole", "AXSubrole", "AXMinimized", "AXModal", "AXSheets"])
        if fields["AXMinimized"] as? Bool == true { continue }
        try checkWindowRoot(role: fields["AXRole"] as? String, subrole: fields["AXSubrole"] as? String,
                            modal: fields["AXModal"] != nil && fields["AXModal"] as? Bool != false,
                            sheets: fields["AXSheets"] != nil && (fields["AXSheets"] as? NSArray)?.count != 0)
        roots.append(window)
    }
    let preferred = try preferredRoot(app, pid: identity.pid)
    let root = try identity.resolveRoot(roots, preferred: preferred, visible: identity.liveWindowCount(), number: windowNumber)
    guard try bounds(attributes(root, ["AXPosition", "AXSize"])) == identity.bounds else { throw ambiguousWindow }
    return root
}

private let sensitiveTerms = ["password", "passcode", "passkey", "keychain", "secret key", "private key", "recovery key",
                              "verification code", "security code", "one-time code", "senha", "código de verificação"]

func checkWindowProtection(role: String, subrole: String?, protected: Bool, label: String = "") throws {
    let kind = (role + " " + (subrole ?? "")).lowercased()
    let description = label.isEmpty ? kind : kind + " " + label.lowercased()
    guard !protected, !kind.contains("secure"), !kind.contains("protected"), !kind.contains("dialog"),
          !["AXSheet", "AXDrawer", "AXPopover", "AXAlert"].contains(role),
          !sensitiveTerms.contains(where: description.contains) else { throw protectedWindow }
}

// Only AXChildren of the verified root enter the queue. A same-process descendant
// may omit AXWindow; keep inspecting its subtree, but never offer it as an input target.
enum WindowNodeScope {
    case container, unlistedControl, listedControl

    init(role: String, isRoot: Bool, windowMatches: Bool?) throws {
        guard (role == "AXWindow") == isRoot, windowMatches != false else { throw inaccessible }
        if controlRoles.contains(role) {
            self = windowMatches == true ? .listedControl : .unlistedControl
        } else {
            self = .container
        }
    }
}

struct AccessibleWindow {
    let state: WindowState
    let root: AXUIElement
    let elements: [AXUIElement]

    init(_ geometry: WindowGeometry) throws {
        let identity = geometry.identity
        let root = try matchingRoot(identity)
        var queue = [root]
        var index = 0
        var controls: [WindowControl] = []
        var elements: [AXUIElement] = []
        // Limit the entire walk, not just its output. Never accept a partially inspected tree.
        while index < queue.count {
            try Task.checkCancellation()
            let node = queue[index]
            var pid: Int32 = 0
            guard AXUIElementGetPid(node, &pid) == .success, pid == identity.pid else { throw inaccessible }
            let fields = try attributes(node, nodeAttributes)
            guard let role = fields["AXRole"] as? String, !role.isEmpty else { throw inaccessible }
            let scope = try WindowNodeScope(role: role, isRoot: index == 0,
                                            windowMatches: fields["AXWindow"].map { CFEqual($0, root) })
            if index == 0, try bounds(fields) != identity.bounds { throw inaccessible }
            let subrole = fields["AXSubrole"] as? String
            let protected = protectionFlags.contains { key in
                fields[key] != nil && fields[key] as? Bool != false
            }
            try checkWindowProtection(role: role, subrole: subrole, protected: protected)
            if scope != .container {
                let labels = try attributes(node, ["AXTitle", "AXDescription"])
                let title = labels["AXTitle"] as? String ?? ""
                let description = labels["AXDescription"] as? String ?? ""
                guard title.utf8.count + description.utf8.count <= 4096 else { throw inaccessible }
                try checkWindowProtection(role: role, subrole: subrole, protected: false, label: title + " " + description)
                if scope == .listedControl, let rect = try bounds(fields), geometry.pixels(rect) != nil {
                    controls.append(WindowControl(role: role, subrole: subrole, label: title.isEmpty ? description : title,
                                                  bounds: rect, focused: fields["AXFocused"] as? Bool == true,
                                                  enabled: fields["AXEnabled"] as? Bool != false))
                    elements.append(node)
                }
            }
            queue += try children(node, attribute: "AXChildren", limit: 1024 - queue.count)
            index += 1
        }
        guard queue.count > 1 else { throw inaccessible }
        self.root = root
        self.state = WindowState(geometry: geometry, controls: controls)
        self.elements = Array(elements.prefix(state.listed))
    }
}

struct ScreenHints {
    private(set) var context: [String: Any] = [:]

    static func focus(_ fields: [String: Any], selection: () -> String?) -> [String: Any] {
        guard let role = fields["AXRole"] as? String, role != "AXSecureTextField",
              fields["AXSubrole"] as? String != "AXSecureTextField",
              !protectionFlags.contains(where: { fields[$0] as? Bool == true }) else { return [:] }
        let title = fields["AXTitle"] as? String ?? ""
        let label = title.isEmpty ? fields["AXDescription"] as? String ?? "" : title
        let clean = String(label.prefix(80)).components(separatedBy: .controlCharacters).joined(separator: " ")
        var result: [String: Any] = ["focus": ["role": role, "label": String(clean.prefix(80))]]
        if let text = selection(), !text.isEmpty { result["selection"] = String(text.prefix(500)) }
        return result
    }

    let deadline: ContinuousClock.Instant
    let root: AXUIElement?
    let window: CGRect?

    init(pid: Int32) {
        deadline = .now + .milliseconds(150)
        guard pid > 0, WindowPermission.accessibility.granted else {
            root = nil
            window = nil
            return
        }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.025)
        let fields = try? attributes(app, ["AXFocusedWindow", "AXMainWindow"])
        let end = deadline
        if ContinuousClock.now < end, let focus = try? relatedElement(app, kAXFocusedUIElementAttribute) {
            AXUIElementSetMessagingTimeout(focus, 0.015)
            let names = ["AXRole", "AXSubrole", "AXTitle", "AXDescription"] + protectionFlags
            if ContinuousClock.now < end, let labels = try? attributes(focus, names) {
                context = Self.focus(labels) {
                    guard ContinuousClock.now < end else { return nil }
                    return (try? attribute(focus, "AXSelectedText")) as? String
                }
            }
        }
        guard let value = fields?["AXFocusedWindow"] ?? fields?["AXMainWindow"],
              CFGetTypeID(value) == AXUIElementGetTypeID() else {
            root = nil
            window = nil
            return
        }
        let element = value as! AXUIElement
        root = element
        AXUIElementSetMessagingTimeout(element, 0.025)
        window = try? bounds(attributes(element, ["AXPosition", "AXSize"]))
    }

    static func collect<Node>(_ root: Node, limit: Int = 1024, withinBudget: () -> Bool,
                              visit: (Node, Int) throws -> (WindowControl?, [Node])) -> [WindowControl] {
        var queue = [root], index = 0
        var controls: [WindowControl] = []
        while index < queue.count, index < limit, controls.count < 128, withinBudget() {
            let remaining = limit - queue.count
            if let (control, children) = try? visit(queue[index], remaining) {
                if let control { controls.append(control) }
                queue += children.prefix(remaining)
            }
            index += 1
        }
        return controls
    }

    func elements(in geometry: ImageGeometry) -> String {
        guard let root else { return "" }
        let controls = Self.collect(root, withinBudget: { .now < deadline && !Task.isCancelled }) { node, remaining in
            AXUIElementSetMessagingTimeout(node, 0.015)
            let fields = try attributes(node, nodeAttributes + ["AXTitle", "AXDescription"])
            let subrole = fields["AXSubrole"] as? String
            guard subrole != "AXSecureTextField", fields["AXRole"] as? String != "AXSecureTextField",
                  !protectionFlags.contains(where: { fields[$0] as? Bool == true }),
                  fields["AXWindow"].map({ CFEqual($0, root) }) != false else { return (nil, []) }
            var control: WindowControl?
            if let role = fields["AXRole"] as? String, controlRoles.contains(role),
               let rect = try bounds(fields), geometry.pixels(rect) != nil {
                let title = fields["AXTitle"] as? String ?? ""
                let label = title.isEmpty ? fields["AXDescription"] as? String ?? "" : title
                control = WindowControl(role: role, subrole: subrole, label: label, bounds: rect,
                                        focused: fields["AXFocused"] as? Bool == true, enabled: fields["AXEnabled"] as? Bool != false)
            }
            guard remaining > 0, .now < deadline else { return (control, []) }
            return (control, (try? children(node, attribute: "AXChildren", limit: remaining, truncate: true)) ?? [])
        }
        return WindowState(geometry: geometry, controls: controls).elements
    }
}
