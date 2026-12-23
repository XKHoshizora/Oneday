import Foundation
import NetworkExtension

@MainActor
final class TunnelController {
    private(set) var manager: NETunnelProviderManager?

    var isSupported: Bool {
#if targetEnvironment(simulator)
        false
#else
        true
#endif
    }

    func load() async throws {
#if !targetEnvironment(simulator)
        let managers = try await NETunnelProviderManager.loadAllFromPreferences()
        manager = managers.first { ($0.protocolConfiguration as? NETunnelProviderProtocol)?.providerBundleIdentifier == OnedayIdentifiers.tunnelBundle }
#endif
    }

    var status: String {
        switch manager?.connection.status ?? .disconnected {
        case .connected: return "connected"
        case .connecting: return "connecting"
        case .disconnecting: return "disconnecting"
        case .reasserting: return "reasserting"
        case .invalid: return "invalid"
        case .disconnected: return "disconnected"
        @unknown default: return "disconnected"
        }
    }

    var canChangeProfile: Bool { status == "disconnected" || status == "invalid" }

    var connectedAt: Date? { manager?.connection.status == .connected ? manager?.connection.connectedDate : nil }

    func traffic() async -> [String: Any] {
        guard let session = runningSession, let reply = try? await send(Data("traffic".utf8), to: session, within: 5) else { return [:] }
        if let outage = reply["outage"] { return ["outage": outage] }
        var result: [String: Any] = ["up": reply["up"] as? Int ?? 0, "down": reply["down"] as? Int ?? 0, "checks": reply["checks"] as? [String: Any] ?? [:]]
        if let id = reply["session"] as? String { result["session"] = id }
        return result
    }

    /// Hands a batch to the running tunnel and returns the session that took it. Results arrive in later `traffic()` replies.
    func test(_ names: [String]) async throws -> String {
        guard let session = runningSession else { throw OnedayError.message("VPN 未在运行。") }
        let reply = try await send(JSONSerialization.data(withJSONObject: ["test": names]), to: session, within: 10)
        guard reply?["ok"] as? Bool == true, let id = reply?["session"] as? String else { throw OnedayError.message(reply?["error"] as? String ?? "VPN 没有响应") }
        return id
    }

    private var runningSession: NETunnelProviderSession? {
        guard let session = manager?.connection as? NETunnelProviderSession, [.connected, .reasserting].contains(session.status) else { return nil }
        return session
    }

    /// Returns nil when no answer came: the extension may end without giving one. The limit is counted in steps,
    /// because time the app spends suspended would otherwise use it up while the answer waits to be delivered.
    private func send(_ message: Data, to session: NETunnelProviderSession, within seconds: Int) async throws -> [String: Any]? {
        let (replies, reply) = AsyncStream.makeStream(of: Data?.self)
        try session.sendProviderMessage(message) { reply.yield($0); reply.finish() }
        let limit = Task {
            for _ in 0..<seconds where [.connected, .reasserting].contains(session.status) { try await Task.sleep(for: .seconds(1)) }
            reply.finish()
        }
        defer { limit.cancel() }
        for await data in replies { return data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } }
        return nil
    }

    func connect(configuration: String) async throws {
#if targetEnvironment(simulator)
        throw OnedayError.message("模拟器可测试订阅和界面；系统 VPN 流量转发需要在签名后的 iPhone 上验证。")
#else
        try await load()
        guard canChangeProfile else { throw OnedayError.message("Disconnect before changing configurations.") }
        try OnedayStore.write(Data(configuration.utf8), to: "runtime.yaml")
        OnedayStore.writeError(nil)
        let manager = manager ?? NETunnelProviderManager()
        let proto = NETunnelProviderProtocol()
        proto.providerBundleIdentifier = OnedayIdentifiers.tunnelBundle
        proto.serverAddress = "Oneday"
        proto.providerConfiguration = ["schemaVersion": 1]
        proto.disconnectOnSleep = false
        proto.includeAllNetworks = false
        manager.protocolConfiguration = proto
        manager.localizedDescription = "Oneday · 有朝"
        manager.isEnabled = true
        // The extension switches it on once the connection works.
        manager.isOnDemandEnabled = false
        try await manager.saveToPreferences()
        try await manager.loadFromPreferences()
        self.manager = manager
        try manager.connection.startVPNTunnel()
#endif
    }

    /// Replaces a saved file and the runtime.yaml generated from it as one change; nil removes a file. What waits or can be
    /// refused comes first and the files follow without a wait between them, so the app ending on the way cannot leave
    /// the system a tunnel to start with a node that is no longer saved.
    func save(_ data: Data? = nil, to file: String? = nil, configuration: String?, whileRunning: Bool) async throws {
        try await load()
        let isOff = canChangeProfile
        guard isOff || whileRunning else { throw OnedayError.message("请先断开连接，再修改节点。") }
        guard isOff || configuration != nil || file == nil else { throw OnedayError.message("当前连接的节点已不在列表中，请先断开连接。") }
        var files = [(name: "runtime.yaml", data: configuration.map { Data($0.utf8) })]
        if let file { files.append((file, data)) }
        let changes = try files.map { (name: $0.name, old: try OnedayStore.read($0.name), new: $0.data) }.filter { $0.old != $0.new }
        let reloads = !isOff && configuration != nil && changes.contains { $0.name == "runtime.yaml" }
        let session = reloads ? runningSession : nil
        guard !reloads || session != nil else { throw OnedayError.message("VPN 正在连接或断开，请稍后再试。") }
        // iOS is about to bring back a tunnel that was lost, and would do so with nodes that have never connected.
        if file == "profile.json", !changes.isEmpty, isOff { Protection.disarm() }

        func put(_ data: Data?, in name: String) throws {
            if let data { try OnedayStore.write(data, to: name) } else { try OnedayStore.remove(name) }
        }
        func undo() { for change in changes { try? put(change.old, in: change.name) } }
        do {
            for change in changes { try put(change.new, in: change.name) }
        } catch {
            undo()
            throw error
        }

        guard let session else { return }
        // The extension answers after what it is already doing, which can include waiting 10 s for a network and 20 s for the system.
        // One that gives no answer still follows the files, so only a refusal undoes the change.
        if let reply = try? await send(Data("reload".utf8), to: session, within: 40), reply["ok"] as? Bool != true {
            undo()
            throw OnedayError.message("新规则未能应用到当前连接：\(reply["error"] as? String ?? "")")
        }
    }

    func setProtection(_ mode: ProtectionMode) async throws {
        let previous = Protection.mode
        try Protection.setMode(mode)
        guard let session = runningSession, let reply = try? await send(Data("protection".utf8), to: session, within: 40), reply["ok"] as? Bool != true else { return }
        try Protection.setMode(previous)
        throw OnedayError.message("系统没有保存断线保护的设置，请再试一次。")
    }

    /// The user is looking, so a tunnel that waits to try again does so now.
    func hurry() async {
        guard Protection.mode != .off, let session = runningSession else { return }
        _ = try? await send(Data("protection".utf8), to: session, within: 5)
    }

    func disconnect() {
        Protection.disarm()
        manager?.connection.stopVPNTunnel()
    }
}
