import CryptoKit
import Foundation

/// A protected tunnel without a core. Traffic waits in it, or goes around it once `open`, while the core is brought back.
struct Outage {
    /// How long 自动 holds traffic before letting it out, and 严格 before saying so.
    static let limit: TimeInterval = 30

    let began = DispatchTime.now()
    var reason = ""
    /// Traffic goes around the tunnel.
    var open = false
    /// The configuration cannot be read until the phone is unlocked for the first time after a restart.
    var locked = false
    var expired = false
    var announced: Notice?
    var tried: SHA256.Digest?
    var interface: UInt32 = 0
    /// The extension keeps being brought down, so the core is loaded rarely.
    let afterCrashes: Bool
    private var attempts = 0
    private var held: TimeInterval = 0
    private var countingFrom: DispatchTime?

    init(afterCrashes: Bool = false) { self.afterCrashes = afterCrashes }

    var seconds: Int { Int(Self.elapsed(since: began)) }

    mutating func nextDelay() -> TimeInterval {
        if locked { return 2 }
        if afterCrashes { return 300 }
        defer { attempts += 1 }
        return [2, 5, 15, 30, 60][min(attempts, 4)]
    }

    /// Time without a network does not count: going around the tunnel would not help then. Returns what is left of the limit.
    mutating func count(online: Bool) -> TimeInterval? {
        if let countingFrom { held += Self.elapsed(since: countingFrom) }
        countingFrom = online && !locked && !expired ? .now() : nil
        return countingFrom == nil ? nil : max(0, Self.limit - held)
    }

    // Does not advance while the phone sleeps.
    private static func elapsed(since start: DispatchTime) -> TimeInterval {
        TimeInterval(DispatchTime.now().uptimeNanoseconds - start.uptimeNanoseconds) / 1_000_000_000
    }
}
