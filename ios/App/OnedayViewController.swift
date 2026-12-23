import NetworkExtension
import UIKit
import UserNotifications
import WebKit

@MainActor
final class OnedayViewController: UIViewController, WKNavigationDelegate {
    private let tunnel = TunnelController()
    private let subscriptions = SubscriptionClient()
    private let nodeTester = NodeTester()
    private var webView: WKWebView!
    private let assets = AssetHandler()
    private var statusObserver: NSObjectProtocol?
    private var keyboardObserver: NSObjectProtocol?
    private var foregroundObserver: NSObjectProtocol?
    private var pageOffset: NSKeyValueObservation?
    private var lastStatus = NEVPNStatus.invalid
    private var routingData: String?
    private var loading: Task<Void, Never>?
    // The last of the calls that change the saved files or the tunnel. They run in order, also those of a page that has gone.
    private var lastChange: Task<Void, Never>?

    override func viewDidLoad() {
        super.viewDidLoad()
        let configuration = WKWebViewConfiguration()
        configuration.setURLSchemeHandler(assets, forURLScheme: "oneday")
        configuration.userContentController.addScriptMessageHandler(NativeHandler(owner: self), contentWorld: .page, name: "oneday")
        webView = WKWebView(frame: view.bounds, configuration: configuration)
        webView.translatesAutoresizingMaskIntoConstraints = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.isOpaque = false
        // Also the launch screen color; both match the page's --bg in each appearance.
        webView.backgroundColor = UIColor(named: "Background")
        view.backgroundColor = webView.backgroundColor
        webView.navigationDelegate = self
        view.addSubview(webView)
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
        ])
        // The page keeps its full height and moves its sheets with the keyboard. WebKit lays a resized
        // page out only after most of the keyboard animation, so ending the view at the keyboard made
        // them snap; and WebKit's visual viewport misses the accessory bar and keyboards that grow.
        keyboardObserver = NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillChangeFrameNotification, object: nil, queue: .main) { [weak self] note in
            let end = note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect
            let duration = note.userInfo?[UIResponder.keyboardAnimationDurationUserInfoKey] as? Double ?? 0
            MainActor.assumeIsolated { self?.keyboardWillChange(to: end, duration: duration) }
        }
        // The page never scrolls as a whole; its pages scroll inside it. WebKit still scrolls it to
        // clear the keyboard for a focused field, which would move the whole screen.
        pageOffset = webView.scrollView.observe(\.contentOffset) { scrollView, _ in
            MainActor.assumeIsolated {
                if scrollView.contentOffset != .zero, scrollView.zoomScale <= scrollView.minimumZoomScale { scrollView.contentOffset = .zero }
            }
        }
        routingData = RoutingData.prepare()
        webView.load(URLRequest(url: URL(string: "oneday://app/index.html")!))
        loading = Task { try? await tunnel.load() }
        statusObserver = NotificationCenter.default.addObserver(forName: .NEVPNStatusDidChange, object: nil, queue: .main) { [weak self] note in
            guard let status = (note.object as? NEVPNConnection)?.status else { return }
            MainActor.assumeIsolated { self?.statusChanged(status) }
        }
        foregroundObserver = NotificationCenter.default.addObserver(forName: UIScene.willEnterForegroundNotification, object: nil, queue: .main) { [weak self] _ in
            // The page shows what the extension reported.
            UNUserNotificationCenter.current().removeAllDeliveredNotifications()
            Task { @MainActor in
                await self?.loading?.value
                await self?.tunnel.hurry()
            }
        }
    }

    // An undocked or floating keyboard covers nothing at the bottom of the page.
    private func keyboardWillChange(to end: CGRect?, duration: Double) {
        guard let end, let screen = view.window?.windowScene?.screen else { return }
        let frame = screen.coordinateSpace.convert(end, to: view)
        let height = frame.maxY >= view.bounds.maxY - 1 ? max(0, view.bounds.maxY - frame.minY) : 0
        webView.evaluateJavaScript("window.onedayKeyboard?.(\(Int(height.rounded())), \(Int(duration * 1000)))")
    }

    // A single tap of feedback marks the moment the tunnel comes up, matching the page's sunrise.
    private func statusChanged(_ status: NEVPNStatus) {
        if status == .connected, lastStatus == .connecting { UINotificationFeedbackGenerator().notificationOccurred(.success) }
        lastStatus = status
        // Once the tunnel's routes apply, an app-side test would reach the node through the selected one.
        if status != .disconnected, status != .invalid { nodeTester.cancel() }
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        let url = navigationAction.request.url
        decisionHandler(url?.scheme == "oneday" && url?.host == "app" ? .allow : .cancel)
    }

    // iOS reclaims the web content process of backgrounded apps, which leaves an empty page.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // What the old page was saving goes on, and the new one must not read files that it still replaces or puts back.
        let earlier = loading
        loading = Task { await earlier?.value; await lastChange?.value }
        webView.reload()
    }

    fileprivate func invoke(_ message: WKScriptMessage) async throws -> Any {
        guard message.frameInfo.isMainFrame, message.frameInfo.securityOrigin.protocol == "oneday", message.frameInfo.securityOrigin.host == "app",
              let body = message.body as? [String: Any], let method = body["method"] as? String else {
            throw OnedayError.message("Untrusted app message.")
        }
        let args = body["args"] as? [String: Any] ?? [:]
        switch method {
        case "getState":
            // Until the saved VPN configuration loads, the status would read as disconnected.
            // Only a new page waits here; the status poll is answered while a change is still being applied.
            await loading?.value
            var result: [String: Any] = ["status": tunnel.status, "tunnelAvailable": tunnel.isSupported, "protection": Protection.mode.rawValue]
            // A file that is not JSON is dropped: the page saves nothing before it has loaded, so it could never be replaced.
            if let data = try OnedayStore.read("profile.json"), let profile = try? JSONSerialization.jsonObject(with: data) { result["profile"] = profile }
            if let data = try OnedayStore.read("routing.json"), let routing = try? JSONSerialization.jsonObject(with: data) { result["routing"] = routing }
            if let routingData { result["routingData"] = routingData }
            if let date = tunnel.connectedAt { result["connectedAt"] = date.timeIntervalSince1970 * 1000 }
            if tunnel.isSupported, let data = try OnedayStore.read("last-error.txt"), let error = String(data: data, encoding: .utf8), !error.isEmpty { result["lastError"] = error }
            return result
        case "fetchSubscription":
            guard let url = args["url"] as? String else { throw OnedayError.message("Missing subscription URL.") }
            return ["content": try await subscriptions.fetch(url)]
        case "saveProfile":
            guard let profile = args["profile"] as? [String: Any], let sources = profile["sources"] as? [[String: Any]],
                  !sources.isEmpty, sources.allSatisfy({ ($0["yaml"] as? String)?.isEmpty == false }) else {
                throw OnedayError.message("Invalid saved nodes.")
            }
            let data = try JSONSerialization.data(withJSONObject: profile)
            // Each source is capped when imported; this bounds several of them together.
            guard data.count <= SubscriptionClient.maximumBytes * 2 else { throw OnedayError.message("保存的节点超过 8 MB。") }
            return try await save(args, data, to: "profile.json", whileRunning: false)
        case "saveRouting":
            guard let routing = args["routing"] as? [String: Any], let rules = routing["rules"] as? [[String: Any]], rules.count <= 300 else {
                throw OnedayError.message("Invalid routing rules.")
            }
            let data = try JSONSerialization.data(withJSONObject: routing)
            guard data.count <= 256 * 1024 else { throw OnedayError.message("Routing rules would exceed 256 KB.") }
            return try await save(args, data, to: "routing.json", whileRunning: true)
        case "applyConfiguration":
            return try await save(args, whileRunning: true)
        case "setProtection":
            guard let mode = (args["mode"] as? String).flatMap(ProtectionMode.init) else { throw OnedayError.message("Invalid protection mode.") }
            let saved = try await change { [tunnel] in try await tunnel.setProtection(mode) }
            // iOS asks once; without permission the page alone tells about an outage.
            if mode != .off { Task { try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) } }
            return saved
        case "connect":
            let configuration = try Self.configuration(args)
            return try await change { [tunnel] in try await tunnel.connect(configuration: configuration) }
        case "deleteProfile":
            return try await change { [tunnel] in try await tunnel.save(nil, to: "profile.json", configuration: nil, whileRunning: false) }
        case "checkNodes":
            let configuration = try Self.configuration(args)
            guard let error = try await nodeTester.check(configuration) else { return [String: Any]() }
            return ["error": error]
        case "scanCode":
            // A second tap while the scanner is up would otherwise leave its call unanswered.
            guard presentedViewController == nil else { return [String: Any]() }
            let text = await withCheckedContinuation { continuation in
                present(CodeScanner { continuation.resume(returning: $0) }, animated: true)
            }
            return text.map { ["text": $0] } ?? [:]
        case "testNodes":
            guard let names = args["names"] as? [String], !names.isEmpty, names.count <= 500 else { throw OnedayError.message("Invalid node list.") }
            let configuration = try Self.configuration(args)
            switch tunnel.status {
            case "connected", "reasserting":
                return ["session": try await tunnel.test(names)]
            case "connecting", "disconnecting":
                return ["stopped": true]
            default:
                var task = UIBackgroundTaskIdentifier.invalid
                task = UIApplication.shared.beginBackgroundTask {
                    UIApplication.shared.endBackgroundTask(task)
                    task = .invalid
                }
                defer { if task != .invalid { UIApplication.shared.endBackgroundTask(task) } }
                return try await nodeTester.test(configuration: configuration, names: names)
            }
        case "haptic":
            switch args["kind"] as? String {
            case "lift": UIImpactFeedbackGenerator(style: .medium).impactOccurred()
            case "step": UISelectionFeedbackGenerator().selectionChanged()
            default: UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
            return true
        case "clearError":
            // The extension may have stored another error since the page read the one it shows.
            if let shown = args["error"] as? String, try OnedayStore.read("last-error.txt") == Data(shown.utf8) { OnedayStore.writeError(nil) }
            return true
        case "getTraffic": return await tunnel.traffic()
        case "disconnect": tunnel.disconnect(); return true
        default: throw OnedayError.message("Unsupported app operation.")
        }
    }

    /// Without a configuration there is no node left for the tunnel to start.
    private func save(_ args: [String: Any], _ data: Data? = nil, to file: String? = nil, whileRunning: Bool) async throws -> Bool {
        let configuration = args["configuration"] == nil ? nil : try Self.configuration(args)
        return try await change { [tunnel] in try await tunnel.save(data, to: file, configuration: configuration, whileRunning: whileRunning) }
    }

    private func change(_ body: @escaping () async throws -> Void) async throws -> Bool {
        let earlier = lastChange
        let task = Task { await earlier?.value; try await body() }
        lastChange = Task { _ = await task.result }
        try await task.value
        return true
    }

    private static func configuration(_ args: [String: Any]) throws -> String {
        guard let configuration = args["configuration"] as? String, configuration.utf8.count <= SubscriptionClient.maximumBytes else {
            throw OnedayError.message("节点太多，配置超过 4 MB，VPN 无法使用。")
        }
        return configuration
    }
}

@MainActor
private final class NativeHandler: NSObject, WKScriptMessageHandlerWithReply {
    weak var owner: OnedayViewController?
    init(owner: OnedayViewController) { self.owner = owner }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage, replyHandler: @escaping (Any?, String?) -> Void) {
        Task {
            do {
                guard let owner else { throw OnedayError.message("App is unavailable.") }
                replyHandler(try await owner.invoke(message), nil)
            } catch { replyHandler(nil, error.localizedDescription) }
        }
    }
}

private final class AssetHandler: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        do {
            guard let root = Bundle.main.url(forResource: "Web", withExtension: nil), let url = urlSchemeTask.request.url,
                  url.host == "app", url.scheme == "oneday" else { throw OnedayError.message("Missing app resources.") }
            let path = url.path == "/" ? "index.html" : String(url.path.dropFirst())
            let file = root.appendingPathComponent(path).standardizedFileURL
            guard file.path.hasPrefix(root.standardizedFileURL.path + "/") else { throw OnedayError.message("Invalid resource path.") }
            let data = try Data(contentsOf: file)
            let mime = ["html": "text/html", "js": "application/javascript", "css": "text/css", "svg": "image/svg+xml", "json": "application/json"][file.pathExtension] ?? "application/octet-stream"
            urlSchemeTask.didReceive(URLResponse(url: url, mimeType: mime, expectedContentLength: data.count, textEncodingName: "utf-8"))
            urlSchemeTask.didReceive(data)
            urlSchemeTask.didFinish()
        } catch { urlSchemeTask.didFailWithError(error) }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {}
}
