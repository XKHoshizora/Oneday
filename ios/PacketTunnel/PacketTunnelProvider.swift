import Clash
import CryptoKit
import Foundation
import NetworkExtension

final class PacketTunnelProvider: NEPacketTunnelProvider, ClashPlatformInterfaceProtocol {
    private let coreQueue = DispatchQueue(label: "io.github.xkhoshizora.oneday.core")
    private let pathQueue = DispatchQueue(label: "io.github.xkhoshizora.oneday.path")
    private let checkQueue = DispatchQueue(label: "io.github.xkhoshizora.oneday.check")
    private let pathLock = NSLock()
    private let checksLock = NSLock()
    private let monitor = ApplePhysicalPathMonitor()
    private var path: PhysicalPathSnapshot?
    private var listener: (any ClashInterfaceUpdateListenerProtocol)?
    private var service: ClashBoxService?
    private var bridge: PacketFlowBridge?
    // The flow keeps one pending read; a bridge that replaces another only receives packets
    // when both read through the same reader.
    private lazy var packetReads = SharedPacketFlowReads(packetFlow)
    private var appliedSettings: Data?
    // Of the runtime.yaml the core runs, and of the last one it refused.
    private var configuration: SHA256.Digest?
    private var refused: SHA256.Digest?
    // Guarded by pathLock; `running` lets the path handler read the tunnel state off coreQueue.
    private var running = false
    private var checkedInterface: UInt32 = 0
    private var pathCheck: DispatchWorkItem?
    // Guarded by checksLock. Each started core is a session of its own: checks in flight when it stops never report,
    // and the page tells from the session that they are gone.
    private var checks: [String: [String: Any]] = [:]
    private var session: String?

    override func startTunnel(options: [String: NSObject]?, completionHandler: @escaping (Error?) -> Void) {
        coreQueue.async { [self] in
            do {
                let container = try OnedayStore.directory
                guard let data = try OnedayStore.read("runtime.yaml"), let yaml = String(data: data, encoding: .utf8), !yaml.isEmpty else {
                    throw OnedayError.message("Import a Clash subscription and select a node before connecting.")
                }
                for name in ["working", "temp"] {
                    try FileManager.default.createDirectory(at: container.appendingPathComponent(name), withIntermediateDirectories: true)
                }
                let setup = ClashSetupOptions()
                setup.basePath = container.path
                setup.workingPath = container.appendingPathComponent("working").path
                setup.tempPath = container.appendingPathComponent("temp").path
                setup.runtimeProfile = "iosPacketTunnel"
                setup.tunIPv6Mode = "enabled"
                setup.ipQueryMode = "config"
                setup.tunMTU = 1400
                setup.logMaxLines = 100
                setup.maxProcs = 2
                setup.includeAllNetworks = false
                // The core follows the DNS servers of each network by itself, but only if it is given some to start with.
                let resolvers = ClashSystemResolverLines()
                setup.systemDNSServerLines = resolvers.isEmpty ? "223.5.5.5" : resolvers
                var error: NSError?
                ClashSetup(setup, &error)
                if let error { throw error }
                let ready = DispatchSemaphore(value: 0)
                monitor.updateHandler = { [weak self] snapshot in
                    guard let self else { return }
                    pathLock.lock()
                    path = snapshot
                    let target = listener
                    if running, !snapshot.isReady {
                        pathCheck?.cancel()
                        pathCheck = nil
                        checkedInterface = 0
                    } else if running, snapshot.interfaceIndex != checkedInterface {
                        checkedInterface = snapshot.interfaceIndex
                        pathCheck?.cancel()
                        let item = DispatchWorkItem { [weak self] in self?.enqueueCheck(nil) }
                        pathCheck = item
                        checkQueue.asyncAfter(deadline: .now() + 2, execute: item)
                    }
                    pathLock.unlock()
                    if let target { notify(target, of: snapshot) }
                    if snapshot.isReady { ready.signal() }
                }
                monitor.start(queue: pathQueue)
                guard ready.wait(timeout: .now() + 10) == .success else { throw OnedayError.message("No physical network is available.") }
                try startCore(yaml)
                configuration = SHA256.hash(data: data)
                OnedayStore.writeError(nil)
                completionHandler(nil)
            } catch {
                OnedayStore.writeError(error)
                cleanup()
                completionHandler(error)
            }
        }
    }

    override func stopTunnel(with reason: NEProviderStopReason, completionHandler: @escaping () -> Void) {
        coreQueue.async { [self] in cleanup(); completionHandler() }
    }

    // The app polls for the live speed readout, and asks for a reload after rewriting runtime.yaml.
    override func handleAppMessage(_ messageData: Data, completionHandler: ((Data?) -> Void)?) {
        coreQueue.async { [self] in
            guard messageData == Data("reload".utf8) else {
                if let names = testNames(in: messageData) {
                    var reply: [String: Any] = ["ok": true]
                    if service == nil { reply = ["ok": false, "error": "VPN 未在运行。"] } else { reply["session"] = enqueueCheck(names) }
                    completionHandler?(try? JSONSerialization.data(withJSONObject: reply))
                    return
                }
                follow()
                guard service != nil else { completionHandler?(nil); return }
                var reply = (try? JSONSerialization.jsonObject(with: Data(ClashTrafficJSON().utf8))) as? [String: Any] ?? [:]
                checksLock.lock(); reply["checks"] = checks; reply["session"] = session; checksLock.unlock()
                completionHandler?(try? JSONSerialization.data(withJSONObject: reply))
                return
            }
            let hadCore = service != nil
            do {
                try reload()
                completionHandler?(try? JSONSerialization.data(withJSONObject: ["ok": true]))
            } catch {
                completionHandler?(try? JSONSerialization.data(withJSONObject: ["ok": false, "error": error.localizedDescription]))
                if hadCore, service == nil { report(error) }
            }
        }
    }

    /// The app shows the stored error. Without a core the tunnel must not go on looking connected.
    private func report(_ error: Error) {
        OnedayStore.writeError(error)
        if service == nil { cancelTunnelWithError(error) }
    }

    /// The core runs what runtime.yaml says, also when no request to reload came through: the app can end before it asks, or
    /// change the file while the tunnel starts.
    private func follow() {
        guard service != nil, let data = try? OnedayStore.read("runtime.yaml") else { return }
        let saved = SHA256.hash(data: data)
        guard saved != configuration, saved != refused else { return }
        do { try reload() } catch { report(error) }
    }

    /// Brings the core to the configuration in runtime.yaml.
    private func reload() throws {
        guard let service, let data = try OnedayStore.read("runtime.yaml"), let yaml = String(data: data, encoding: .utf8), !yaml.isEmpty else {
            throw OnedayError.message("VPN 未在运行。")
        }
        let requested = SHA256.hash(data: data)
        guard requested != configuration else { return }
        let outcome = service.reloadClassified(yaml)
        switch outcome?.errorClass {
        case "", ClashCoreOutcomeCommitted:
            // Connections opened under the previous rules would otherwise keep their old route.
            ClashCloseAllConnections()
        case ClashCoreOutcomeConfig:
            refused = requested
            throw OnedayError.message(outcome?.message ?? "")
        default:
            // Mostly memory: the core builds the new configuration beside the running one and refuses without room for both.
            // Replacing the core needs room for one. The tunnel keeps its routes, so traffic waits instead of going around it.
            reasserting = true
            defer { reasserting = false }
            stopCore()
            do { try startCore(yaml) } catch { cleanup(); throw error }
        }
        configuration = requested
    }

    private func startCore(_ yaml: String) throws {
        var error: NSError?
        guard let core = ClashNewService(self, &error) else { throw (error as Error?) ?? OnedayError.message("The VPN core could not be created.") }
        if let error { throw error }
        service = core
        try core.start(yaml)
        pathLock.lock(); running = true; checkedInterface = path?.interfaceIndex ?? 0; pathLock.unlock()
        checksLock.lock(); session = UUID().uuidString; checksLock.unlock()
        enqueueCheck(nil)
    }

    private func stopCore() {
        pathLock.lock(); listener = nil; running = false; pathCheck?.cancel(); pathCheck = nil; pathLock.unlock()
        checksLock.lock(); session = nil; checks = [:]; checksLock.unlock()
        try? service?.close()
        service = nil
        bridge?.stop()
        bridge = nil
    }

    private func cleanup() {
        stopCore()
        monitor.cancel()
        appliedSettings = nil
    }

    private func testNames(in data: Data) -> [String]? {
        guard let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let names = object["test"] as? [String], !names.isEmpty else { return nil }
        return names
    }

    private func isCurrent(_ started: String) -> Bool {
        checksLock.lock(); defer { checksLock.unlock() }
        return started == session
    }

    // nil checks the selected node after a DNS warm-up. The network work runs on checkQueue; marking named nodes `running` happens on the caller's queue.
    @discardableResult
    private func enqueueCheck(_ names: [String]?) -> String? {
        checksLock.lock(); defer { checksLock.unlock() }
        guard let started = session else { return nil }
        names?.forEach { checks[$0] = ["running": true] }
        checkQueue.async { [weak self] in
            guard let self, isCurrent(started) else { return }
            var targets = names ?? []
            if names == nil {
                NodeProbe.warmDNS()
                guard isCurrent(started), let selected = NodeProbe.selectedNode() else { return }
                targets = [selected]
                checksLock.lock()
                // A check the user asked for meanwhile is waiting behind this one and would seem finished by it.
                let requested = checks[selected]?["running"] != nil
                if started == session { checks[selected] = ["running": true] }
                checksLock.unlock()
                if requested { return }
            }
            NodeProbe.run(targets, concurrency: 1, shouldContinue: { [weak self] in
                self?.isCurrent(started) == true && ClashMemoryFootprint() < 30 * 1024 * 1024
            }, report: { [weak self] name, result in
                guard let self else { return }
                var stored = result
                stored["at"] = Int(Date().timeIntervalSince1970 * 1000)
                checksLock.lock()
                if started == session { checks[name] = stored }
                checksLock.unlock()
            })
        }
        return started
    }

    func openTun(_ options: (any ClashTunOptionsProtocol)?, ret0_: UnsafeMutablePointer<Int32>?) throws {
        guard let options, let ret0_ else { throw OnedayError.message("Missing tunnel options.") }
        let settings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "127.0.0.1")
        settings.mtu = NSNumber(value: options.getMTU())
        let dnsAddress = try options.getDNSServerAddress().value
        guard !dnsAddress.isEmpty else { throw OnedayError.message("The VPN DNS address is unavailable.") }
        let dns = NEDNSSettings(servers: [dnsAddress])
        dns.matchDomains = [""]
        dns.matchDomainsNoSearch = true
        settings.dnsSettings = dns
        var v4Addresses: [String] = [], v4Masks: [String] = []
        if let iterator = options.getInet4Address() {
            while iterator.hasNext(), let prefix = iterator.next() { v4Addresses.append(prefix.address()); v4Masks.append(prefix.mask()) }
        }
        if !v4Addresses.isEmpty {
            let v4 = NEIPv4Settings(addresses: v4Addresses, subnetMasks: v4Masks)
            let routes = ipv4Routes(options.getInet4RouteAddress())
            v4.includedRoutes = routes.isEmpty ? [.default()] : routes
            v4.excludedRoutes = ipv4Routes(options.getInet4RouteExcludeAddress())
            settings.ipv4Settings = v4
        }
        var v6Addresses: [String] = [], v6Prefixes: [NSNumber] = []
        if let iterator = options.getInet6Address() {
            while iterator.hasNext(), let prefix = iterator.next() { v6Addresses.append(prefix.address()); v6Prefixes.append(NSNumber(value: prefix.prefix())) }
        }
        if !v6Addresses.isEmpty {
            let v6 = NEIPv6Settings(addresses: v6Addresses, networkPrefixLengths: v6Prefixes)
            let routes = ipv6Routes(options.getInet6RouteAddress())
            v6.includedRoutes = routes.isEmpty ? [.default()] : routes
            v6.excludedRoutes = ipv6Routes(options.getInet6RouteExcludeAddress())
            settings.ipv6Settings = v6
        }
        // A core that replaces another asks for the same settings, and applying them again could drop the routes for a moment.
        let archived = try NSKeyedArchiver.archivedData(withRootObject: settings, requiringSecureCoding: true)
        if archived != appliedSettings {
            let applied = DispatchSemaphore(value: 0)
            var settingsError: Error?
            setTunnelNetworkSettings(settings) { error in settingsError = error; applied.signal() }
            guard applied.wait(timeout: .now() + 20) == .success else { throw OnedayError.message("Timed out while configuring the system VPN.") }
            if let settingsError { throw settingsError }
            appliedSettings = archived
        }
        let bridge = PacketFlowBridge(packetFlow: packetReads, maxPendingPackets: 256, maxPendingBytes: 1024 * 1024) { [weak self] error in
            OnedayStore.writeError(error)
            self?.cancelTunnelWithError(error)
        }
        ret0_.pointee = try bridge.start()
        self.bridge = bridge
    }

    private func ipv4Routes(_ iterator: (any ClashRoutePrefixIteratorProtocol)?) -> [NEIPv4Route] {
        guard let iterator else { return [] }
        var routes: [NEIPv4Route] = []
        while iterator.hasNext(), let prefix = iterator.next() { routes.append(NEIPv4Route(destinationAddress: prefix.address(), subnetMask: prefix.mask())) }
        return routes
    }

    private func ipv6Routes(_ iterator: (any ClashRoutePrefixIteratorProtocol)?) -> [NEIPv6Route] {
        guard let iterator else { return [] }
        var routes: [NEIPv6Route] = []
        while iterator.hasNext(), let prefix = iterator.next() { routes.append(NEIPv6Route(destinationAddress: prefix.address(), networkPrefixLength: NSNumber(value: prefix.prefix()))) }
        return routes
    }

    func startDefaultInterfaceMonitor(_ listener: (any ClashInterfaceUpdateListenerProtocol)?) throws {
        guard let listener else { return }
        pathLock.lock(); self.listener = listener; var latest = path; pathLock.unlock()
        // A core that replaces another can start between two networks and learns of the next one from the monitor. A change
        // that the monitor reports during this call may arrive first, so the last word here is always the current path.
        while let snapshot = latest {
            notify(listener, of: snapshot)
            pathLock.lock(); latest = path == snapshot ? nil : path; pathLock.unlock()
        }
    }

    private func notify(_ listener: any ClashInterfaceUpdateListenerProtocol, of path: PhysicalPathSnapshot) {
        listener.updateDefaultInterface(path.interfaceName, interfaceIndex: Int32(bitPattern: path.interfaceIndex), isExpensive: path.expensive, isConstrained: path.constrained, supportsIPv4: path.supportsIPv4, supportsIPv6: path.supportsIPv6)
    }

    func closeDefaultInterfaceMonitor(_ listener: (any ClashInterfaceUpdateListenerProtocol)?) throws {
        pathLock.lock(); self.listener = nil; pathLock.unlock()
    }

    func getInterfaces() throws -> any ClashNetworkInterfaceIteratorProtocol {
        pathLock.lock(); let snapshot = path; pathLock.unlock()
        return InterfaceIterator(PhysicalInterfaceInventory.build(raw: PhysicalInterfaceInventory.enumerate(), available: snapshot?.availableInterfaces ?? [], pathIsExpensive: snapshot?.expensive ?? false, defaultInterfaceIndex: snapshot?.interfaceIndex ?? 0, ownTunnelAddresses: []))
    }

    func underNetworkExtension() -> Bool { true }
    func usePlatformAutoDetectControl() -> Bool { true }
    func autoDetectControl(_ fd: Int32) throws {
        pathLock.lock(); let index = path?.interfaceIndex ?? 0; pathLock.unlock()
        try PhysicalEgressBinding.apply(.decision(interfaceIndex: index), to: fd)
    }
    func tunFailed(_ reason: String?) {
        let error = OnedayError.message(reason ?? "The VPN interface stopped working.")
        OnedayStore.writeError(error)
        cancelTunnelWithError(error)
    }
    func writeLog(_ message: String?) {}
}

private final class StringIterator: NSObject, ClashStringIteratorProtocol {
    private var values: [String]
    private var index = 0
    init(_ values: [String]) { self.values = values }
    func hasNext() -> Bool { index < values.count }
    func len() -> Int32 { Int32(values.count) }
    func next() -> String { defer { index += 1 }; return values[index] }
}

private final class InterfaceIterator: NSObject, ClashNetworkInterfaceIteratorProtocol {
    private let records: [PhysicalInterfaceInventory.Record]
    private var index = 0
    init(_ records: [PhysicalInterfaceInventory.Record]) { self.records = records }
    func hasNext() -> Bool { index < records.count }
    func len() -> Int32 { Int32(records.count) }
    func next() -> ClashNetworkInterface? {
        guard hasNext() else { return nil }
        let record = records[index]
        index += 1
        let result = ClashNetworkInterface()
        result.name = record.name; result.index = Int32(bitPattern: record.index); result.mtu = record.mtu
        result.addresses = StringIterator(record.addresses); result.flags = record.flags.rawValue
        result.type = record.type.rawValue; result.metered = record.metered
        return result
    }
}
