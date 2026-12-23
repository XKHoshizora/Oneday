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
        guard let session = manager?.connection as? NETunnelProviderSession, session.status == .connected else { return [:] }
        return await withCheckedContinuation { continuation in
            do {
                try session.sendProviderMessage(Data("traffic".utf8)) { data in
                    let json = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
                    var result: [String: Any] = ["up": json["up"] as? Int ?? 0, "down": json["down"] as? Int ?? 0, "checks": json["checks"] as? [String: Any] ?? [:]]
                    if let session = json["session"] as? String { result["session"] = session }
                    continuation.resume(returning: result)
                }
            } catch {
                continuation.resume(returning: [:])
            }
        }
    }

    /// Hands a batch to the running tunnel and returns the session that took it. Results arrive in later `traffic()` replies.
    func test(_ names: [String]) async throws -> String {
        guard let session = manager?.connection as? NETunnelProviderSession, [.connected, .reasserting].contains(session.status) else {
            throw OnedayError.message("VPN 未在运行。")
        }
        let message = try JSONSerialization.data(withJSONObject: ["test": names])
        let reply: Data? = try await withCheckedThrowingContinuation { continuation in
            do {
                try session.sendProviderMessage(message) { continuation.resume(returning: $0) }
            } catch {
                continuation.resume(throwing: error)
            }
        }
        let result = reply.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        guard result?["ok"] as? Bool == true, let id = result?["session"] as? String else { throw OnedayError.message(result?["error"] as? String ?? "VPN 没有响应") }
        return id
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
        try await manager.saveToPreferences()
        try await manager.loadFromPreferences()
        self.manager = manager
        try manager.connection.startVPNTunnel()
#endif
    }

    /// Brings runtime.yaml in line with the saved nodes and rules. A running tunnel reloads it, and if that
    /// fails the previous file is restored so the file always describes what the tunnel runs.
    func apply(configuration: String) async throws {
        try await load()
        let data = Data(configuration.utf8)
        let previous = try OnedayStore.read("runtime.yaml")
        guard data != previous else { return }
        if canChangeProfile { return try OnedayStore.write(data, to: "runtime.yaml") }
        guard let session = manager?.connection as? NETunnelProviderSession, [.connected, .reasserting].contains(session.status) else {
            throw OnedayError.message("VPN 正在连接或断开，请稍后再试。")
        }
        try OnedayStore.write(data, to: "runtime.yaml")
        do {
            let reply: Data? = try await withCheckedThrowingContinuation { continuation in
                do {
                    try session.sendProviderMessage(Data("reload".utf8)) { continuation.resume(returning: $0) }
                } catch {
                    continuation.resume(throwing: error)
                }
            }
            let result = reply.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            guard result?["ok"] as? Bool == true else {
                throw OnedayError.message("新规则未能应用到当前连接：\(result?["error"] as? String ?? "VPN 没有响应")")
            }
        } catch {
            if let previous { try? OnedayStore.write(previous, to: "runtime.yaml") }
            throw error
        }
    }

    func disconnect() { manager?.connection.stopVPNTunnel() }
}
