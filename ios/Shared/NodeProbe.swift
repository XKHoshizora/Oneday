import Clash
import Foundation

enum NodeProbe {
    static let testURL = "https://www.gstatic.com/generate_204"

    /// Blocks until every name is reported. `ClashURLTest` blocks for up to 5 s,
    /// so never call this on the main thread or on the extension's `coreQueue`.
    static func run(_ names: [String], concurrency: Int, shouldContinue: @escaping () -> Bool = { true }, report: @escaping (String, [String: Any]) -> Void) {
        let slots = DispatchSemaphore(value: max(1, concurrency))
        let group = DispatchGroup()
        var stopped = false
        for name in names {
            slots.wait()
            if !stopped && !shouldContinue() { stopped = true }
            guard !stopped else {
                slots.signal()
                report(name, ["skipped": true])
                continue
            }
            group.enter()
            DispatchQueue.global(qos: .userInitiated).async {
                defer { slots.signal(); group.leave() }
                let delay = Int(ClashURLTest(name, testURL))
                report(name, delay >= 0 ? ["delay": delay] : ["failure": failureMessage(for: name)])
            }
        }
        group.wait()
    }

    static func selectedNode() -> String? {
        let groups = delaysJSON()["groups"] as? [String: Any]
        return (groups?["Oneday"] as? [String: Any])?["now"] as? String
    }

    static func warmDNS() {
        _ = ClashDNSQueryJSON("www.gstatic.com", "A")
    }

    private static func failureMessage(for name: String) -> String {
        let proxies = delaysJSON()["proxies"] as? [String: Any]
        let failure = (proxies?[name] as? [String: Any])?["failure"] as? [String: Any]
        return failure?["message"] as? String ?? ""
    }

    private static func delaysJSON() -> [String: Any] {
        let data = Data(ClashProxyDelaysJSON().utf8)
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
    }
}
