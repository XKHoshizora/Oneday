import Foundation
import NetworkExtension

/// iOS starts the extension again by itself while on-demand is on. Only the extension switches it, one change at a time,
/// so turning the VPN off counts wherever it is done: in the app, in Settings or in Control Center.
final class OnDemand {
    private let queue = DispatchQueue(label: "io.github.xkhoshizora.oneday.ondemand")
    private let lock = NSLock()
    private var stopped = false
    private var used = false
    // A save that was given up can still arrive, so what was loaded may be about to change.
    private var uncertain = false

    /// Whether it was on when this tunnel started, or was switched since.
    var isUsed: Bool {
        get { lock.lock(); defer { lock.unlock() }; return used }
        set { lock.lock(); used = newValue; lock.unlock() }
    }

    /// Answers false without saving once the tunnel is stopping, so that it cannot undo a disconnect.
    func arm(_ done: @escaping (Bool) -> Void) {
        isUsed = true
        queue.async { [self] in
            lock.lock(); let refused = stopped; lock.unlock()
            done(!refused && save(true))
        }
    }

    func disarm(stopping: Bool = false, _ done: @escaping (Bool) -> Void) {
        lock.lock(); used = true; stopped = stopped || stopping; lock.unlock()
        queue.async { [self] in done(save(false)) }
    }

    private func save(_ on: Bool) -> Bool { attempt(on) || attempt(on) }

    private func attempt(_ on: Bool) -> Bool {
        let answer = Answer(), uncertain = uncertain
        NETunnelProviderManager.loadAllFromPreferences { managers, _ in
            guard let manager = managers?.first(where: { ($0.protocolConfiguration as? NETunnelProviderProtocol)?.providerBundleIdentifier == OnedayIdentifiers.tunnelBundle }) else { return answer.give(false) }
            guard uncertain || manager.isOnDemandEnabled != on else { return answer.give(true) }
            // Something newer may have been saved since this was given up.
            guard answer.isAwaited else { return }
            let rule = NEOnDemandRuleConnect()
            rule.interfaceTypeMatch = .any
            manager.onDemandRules = [rule]
            manager.isOnDemandEnabled = on
            manager.saveToPreferences { answer.give($0 == nil) }
        }
        let saved = answer.wait()
        self.uncertain = saved == nil || uncertain && saved == false
        return saved == true
    }

    private final class Answer {
        private let ready = DispatchSemaphore(value: 0)
        private let lock = NSLock()
        private var value: Bool?
        private var givenUp = false
        var isAwaited: Bool { lock.lock(); defer { lock.unlock() }; return !givenUp }
        func give(_ value: Bool) { lock.lock(); self.value = value; lock.unlock(); ready.signal() }
        /// Nil when iOS did not answer in time.
        func wait() -> Bool? {
            _ = ready.wait(timeout: .now() + 5)
            lock.lock(); defer { lock.unlock() }
            givenUp = value == nil
            return value
        }
    }
}
