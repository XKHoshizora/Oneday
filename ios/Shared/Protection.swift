import Foundation

enum ProtectionMode: String {
    case off, auto, strict
}

/// What the app and the extension agree on for a VPN that drops. iOS starts the extension before the first unlock
/// after a restart, so these files stay readable then; they hold nothing about nodes or traffic.
enum Protection {
    private static let modeFile = "protection-mode.txt"
    private static let armedFile = "protection-armed"
    private static let startsFile = "protection-starts.json"

    static var mode: ProtectionMode {
        (try? OnedayStore.read(modeFile)).flatMap { ProtectionMode(rawValue: String(decoding: $0, as: UTF8.self)) } ?? .off
    }

    static func setMode(_ mode: ProtectionMode) throws { try OnedayStore.write(Data(mode.rawValue.utf8), to: modeFile, locked: false) }

    /// A connection that worked is to be brought back. Turning the VPN off removes the file, which also works on a full
    /// disk, so that a start by iOS afterwards is known to be unwanted even if on-demand could not be switched off.
    static var armed: Bool {
        do { return try OnedayStore.read(armedFile) != nil } catch { return true }
    }
    static func arm() throws { try OnedayStore.write(Data("1".utf8), to: armedFile, locked: false) }
    static func disarm() { try? OnedayStore.remove(armedFile) }

    private struct Starts: Codable {
        var times: [Date] = []
        var level = 0
        var told: String?
    }

    private static var starts: Starts {
        get { (try? OnedayStore.read(startsFile)).flatMap { try? JSONDecoder().decode(Starts.self, from: $0) } ?? Starts() }
        set { if let data = try? JSONEncoder().encode(newValue) { try? OnedayStore.write(data, to: startsFile, locked: false) } }
    }

    /// Records an automatic start and returns the seconds to wait before loading the core, and what the user was last told
    /// of these crashes. A core that brings the extension down each time would otherwise be started over and over.
    static func recordStart(now: Date = Date()) -> (wait: TimeInterval, told: String?) {
        var starts = starts
        starts.times = starts.times.filter { (0..<120).contains(now.timeIntervalSince($0)) } + [now]
        if starts.level > 0 || starts.times.count >= 3 { starts.level = min(starts.level + 1, 2) }
        self.starts = starts
        return ([0, 60, 300][starts.level], starts.told)
    }

    static func recordTold(_ notice: String) { starts.told = notice }

    static func clearStarts() { try? OnedayStore.remove(startsFile) }
}
