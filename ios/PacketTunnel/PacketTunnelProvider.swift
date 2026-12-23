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
    private let networkReady = DispatchSemaphore(value: 0)
    private var prepared = false
    // Counts the cores started here; guarded by pathLock. A core or bridge that was replaced can still report a failure.
    private var generation = 0
    private let onDemand = OnDemand()
    private var mode = ProtectionMode.off
    // Once true, losing the core no longer takes the tunnel down: that would send the traffic around it.
    private var isProtected = false
    private var outage: Outage?
    // The last one, until the core has run stably. A core that starts and fails again at once is still the same outage.
    private var previous: Outage?
    private var retry: DispatchWorkItem?
    private var limit: DispatchWorkItem?
    private var settling: DispatchWorkItem?
    // What iOS refused to apply, until it is tried again.
    private var unsettled: Bool?
    private var hasRoutes = false
    private var stable: DispatchWorkItem?
    // What to answer once on-demand is switched off for the mode 关闭.
    private var switchingOff: [(Bool) -> Void]?
    // The VPN was turned off, but iOS keeps starting it.
    private var retiring = false
    private var ended = false
    private var resolvers = ""

    override func startTunnel(options: [String: NSObject]?, completionHandler: @escaping (Error?) -> Void) {
        let automatic = options?["is-on-demand"] != nil
        if automatic { onDemand.isUsed = true }
        coreQueue.async { [self] in
            mode = Protection.mode
            guard !automatic else {
                if mode == .off || !Protection.armed { retire(completionHandler) } else { resume(completionHandler) }
                return
            }
            Protection.disarm()
            Protection.clearStarts()
            do {
                let data = try OnedayStore.read("runtime.yaml")
                let yaml = try configuration(in: data)
                try prepare(resolvers: ClashSystemResolverLines())
                watchNetwork()
                guard networkReady.wait(timeout: .now() + 10) == .success else { throw OnedayError.message("No physical network is available.") }
                try startCore(yaml)
                configuration = data.map { SHA256.hash(data: $0) }
                OnedayStore.writeError(nil)
                completionHandler(nil)
                mode = Protection.mode
                protect()
            } catch {
                OnedayStore.writeError(error)
                cleanup()
                completionHandler(error)
            }
        }
    }

    override func stopTunnel(with reason: NEProviderStopReason, completionHandler: @escaping () -> Void) {
        let done = DispatchGroup()
        // The same reason for the app, Settings and Control Center. Not behind coreQueue, which can be busy for longer than iOS waits.
        if reason == .userInitiated {
            Protection.disarm()
            if Protection.mode != .off || onDemand.isUsed {
                done.enter()
                onDemand.disarm(stopping: true) { _ in done.leave() }
            }
        }
        // Only an extension that ends without being asked to has crashed.
        Protection.clearStarts()
        done.enter()
        coreQueue.async { [self] in
            ended = true
            // Again, as a start that was just finishing may have armed it meanwhile.
            if reason == .userInitiated { Protection.disarm() }
            cleanup()
            done.leave()
        }
        done.notify(queue: coreQueue) { Notice.clear(); completionHandler() }
    }

    private func configuration(in data: Data?) throws -> String {
        guard let data, let yaml = String(data: data, encoding: .utf8), !yaml.isEmpty else {
            throw OnedayError.message("Import a Clash subscription and select a node before connecting.")
        }
        return yaml
    }

    /// Between a restart of the phone and its first unlock.
    private func isLocked(_ file: Result<Data?, Error>) -> Bool {
        guard case .failure(let error) = file else { return false }
        return (error as? CocoaError)?.code == .fileReadNoPermission
    }

    /// `resolvers` are read by the caller, because once the tunnel has settings they are its own.
    private func prepare(resolvers: String) throws {
        guard !prepared else { return }
        let container = try OnedayStore.directory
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
        setup.systemDNSServerLines = resolvers.isEmpty ? "223.5.5.5" : resolvers
        var error: NSError?
        ClashSetup(setup, &error)
        if let error { throw error }
        prepared = true
    }

    private func watchNetwork() {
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
            if snapshot.isReady { networkReady.signal() }
            coreQueue.async { [weak self] in self?.networkChanged(to: snapshot.isReady ? snapshot.interfaceIndex : 0) }
        }
        monitor.start(queue: pathQueue)
    }

    // MARK: Protection

    /// From now on iOS restarts the tunnel when it is lost. Only after a start the user asked for has worked, so that
    /// a node that never did cannot keep the phone offline.
    private func protect() {
        guard mode != .off, !isProtected else { return }
        isProtected = true
        func give(up error: Error) {
            isProtected = false
            Protection.disarm()
            let error = OnedayError.message("断线保护没有生效：\(error.localizedDescription)")
            OnedayStore.writeError(error)
            if outage != nil { finish(error) }
        }
        do { try Protection.arm() } catch { return give(up: error) }
        onDemand.arm { [self] saved in
            coreQueue.async { [self] in
                if !ended, !saved { give(up: OnedayError.message("系统没有保存设置。")) }
            }
        }
    }

    private func finish(_ error: Error? = nil) {
        ended = true
        cleanup()
        Notice.clear()
        cancelTunnelWithError(error)
    }

    /// iOS starts the tunnel again although it was turned off, because on-demand is still on.
    private func retire(_ completionHandler: @escaping (Error?) -> Void) {
        Protection.disarm()
        onDemand.disarm { [self] saved in
            coreQueue.async { [self] in
                // A refused start would be repeated at once while on-demand stays on, so this one succeeds and carries nothing.
                guard !saved else { return completionHandler(OnedayError.message("VPN 已断开。")) }
                try? apply(openSettings())
                retiring = true
                completionHandler(nil)
                retireLater()
            }
        }
    }

    private func retireLater() {
        coreQueue.asyncAfter(deadline: .now() + 10) { [self] in
            guard !ended else { return }
            onDemand.disarm { [self] saved in
                coreQueue.async { [self] in
                    guard !ended else { return }
                    if saved { finish() } else { retireLater() }
                }
            }
        }
    }

    /// iOS brings back a tunnel that was running. It would repeat a start that fails several times a second, and let the
    /// traffic go around the tunnel in between, so this start always succeeds and the tunnel comes before the core.
    private func resume(_ completionHandler: @escaping (Error?) -> Void) {
        isProtected = true
        resolvers = ClashSystemResolverLines()
        let file = Result { try OnedayStore.read("runtime.yaml") }
        let locked = isLocked(file)
        let (wait, told) = locked ? (0, nil) : Protection.recordStart()
        var current = Outage(afterCrashes: wait > 0)
        if wait > 0 { current.reason = "VPN 反复意外退出。" }
        current.locked = locked
        current.expired = wait > 0 && mode == .auto
        current.announced = told.flatMap(Notice.init)
        try? apply(letsTrafficOut(current) ? openSettings() : closedSettings())
        completionHandler(nil)
        outage = current
        watchNetwork()
        settle()
        if wait > 0 {
            outage?.tried = (try? file.get()).map { SHA256.hash(data: $0) }
            schedule(after: wait)
        } else {
            recover()
        }
        countTowardsLimit()
    }

    /// The tunnel lost its core, or cannot use it any more.
    private func lose(_ error: Error) {
        guard !ended else { return }
        guard isProtected else {
            OnedayStore.writeError(error)
            cancelTunnelWithError(error)
            return
        }
        stable?.cancel()
        stable = nil
        stopCore()
        var current = previous ?? Outage()
        previous = nil
        current.reason = error.localizedDescription
        current.interface = interface
        current.tried = configuration
        schedule(after: current.nextDelay())
        outage = current
        settle()
        countTowardsLimit()
    }

    private func recover() {
        // While the mode is changing to off, only the outcome of that decides.
        guard !ended, mode != .off, outage != nil else { return }
        let file = Result { try OnedayStore.read("runtime.yaml") }
        // Read after the file, as the app withdraws it before writing nodes that have never connected.
        guard Protection.armed else {
            onDemand.disarm { [self] _ in coreQueue.async { [self] in if !ended { finish() } } }
            return
        }
        retry?.cancel()
        if outage?.locked == true, !isLocked(file) {
            outage?.locked = false
            countTowardsLimit()
        }
        settle()
        do {
            let data = try file.get()
            outage?.tried = data.map { SHA256.hash(data: $0) }
            let yaml = try configuration(in: data)
            try prepare(resolvers: resolvers)
            outage?.interface = interface
            guard interface != 0 else { throw OnedayError.message("手机没有可用的网络。") }
            try startCore(yaml)
            configuration = outage?.tried
        } catch {
            stopCore()
            outage?.reason = error.localizedDescription
            // The core may have asked for its routes before it failed.
            settle()
            if let delay = outage?.nextDelay() { schedule(after: delay) }
            return
        }
        _ = outage?.count(online: false)
        previous = outage
        outage = nil
        reasserting = false
        limit?.cancel()
        settling?.cancel()
        unsettled = nil
        watch()
    }

    private func schedule(after delay: TimeInterval) {
        retry?.cancel()
        let item = DispatchWorkItem { [weak self] in self?.recover() }
        retry = item
        coreQueue.asyncAfter(deadline: .now() + delay, execute: item)
    }

    /// Runs with every change of the network, as only time with one counts.
    private func countTowardsLimit() {
        limit?.cancel()
        guard let left = outage?.count(online: interface != 0) else { return }
        let item = DispatchWorkItem { [weak self] in
            self?.outage?.expired = true
            self?.settle()
        }
        limit = item
        coreQueue.asyncAfter(deadline: .now() + left, execute: item)
    }

    private func letsTrafficOut(_ outage: Outage) -> Bool { outage.locked || mode == .auto && outage.expired }

    /// Gives the tunnel the routes that the outage calls for. The only place that decides it, and that tells the user.
    private func settle() {
        guard !ended, switchingOff == nil, let outage else { return }
        let open = letsTrafficOut(outage)
        if unsettled != open {
            settling?.cancel()
            unsettled = nil
            // While on-demand is on, iOS holds all traffic for a tunnel that is reasserting, whatever its routes are.
            if !open, !reasserting { reasserting = true }
            do { try apply(open ? openSettings() : closedSettings()) } catch {
                self.outage?.reason = error.localizedDescription
                unsettled = open
                let item = DispatchWorkItem { [weak self] in
                    self?.unsettled = nil
                    self?.settle()
                }
                settling = item
                coreQueue.asyncAfter(deadline: .now() + 2, execute: item)
            }
            if open, reasserting { reasserting = false }
            self.outage?.open = open && !hasRoutes
        }
        if outage.expired, interface != 0 { announce(self.outage?.open == true ? .released : .held) }
    }

    private func announce(_ notice: Notice) {
        guard let outage, outage.announced != notice else { return }
        self.outage?.announced = notice
        if outage.afterCrashes { Protection.recordTold(notice.rawValue) }
        notice.post()
    }

    private func networkChanged(to interface: UInt32) {
        guard !ended, outage != nil else { return }
        countTowardsLimit()
        settle()
        if interface == 0 { outage?.interface = 0 }
        if let outage, !outage.afterCrashes, interface != 0, interface != outage.interface { recover() }
    }

    /// The app saved another mode, or came to the front.
    private func followMode(_ completionHandler: ((Data?) -> Void)?) {
        func reply(_ ok: Bool) { completionHandler?(try? JSONSerialization.data(withJSONObject: ["ok": ok])) }
        guard switchingOff == nil else { switchingOff?.append(reply); return }
        let previous = mode
        mode = Protection.mode
        guard mode == .off else {
            settle()
            recover()
            reply(true)
            if service != nil { protect() }
            return
        }
        guard previous != .off else { return reply(true) }
        switchingOff = [reply]
        onDemand.disarm { [self] saved in
            coreQueue.async { [self] in
                switchingOff?.forEach { $0(saved) }
                switchingOff = nil
                guard !ended else { return }
                if saved {
                    isProtected = false
                    Protection.disarm()
                    if outage != nil || retiring { return finish() }
                    self.previous = nil
                } else {
                    mode = previous
                    settle()
                    if outage != nil { schedule(after: 2) }
                }
                // Another one may have been chosen meanwhile.
                if saved, Protection.mode != mode { followMode(nil) }
            }
        }
    }

    /// After iOS brought the tunnel back: forgets earlier crashes once it runs stably, and reports a node that does not answer.
    private func watch() {
        stable?.cancel()
        let item = DispatchWorkItem { [weak self] in
            Protection.clearStarts()
            Notice.clearOutage()
            self?.previous = nil
            self?.stable = nil
        }
        stable = item
        coreQueue.asyncAfter(deadline: .now() + 60, execute: item)
        checksLock.lock(); let started = session; checksLock.unlock()
        guard let started else { return }
        checkNode(of: started, failures: 0, attempts: 5)
    }

    private func checkNode(of started: String, failures: Int, attempts: Int) {
        guard attempts > 0 else { return }
        checkQueue.asyncAfter(deadline: .now() + 15) { [weak self] in
            guard let self, isCurrent(started), Protection.mode != .off, let selected = NodeProbe.selectedNode() else { return }
            checksLock.lock(); let result = checks[selected]; checksLock.unlock()
            if result?["delay"] != nil { return }
            guard result?["failure"] != nil, interface != 0 else { return checkNode(of: started, failures: failures, attempts: attempts - 1) }
            // One failure can be a network that is still coming up.
            if failures > 0 { return Notice.deadNode.post() }
            enqueueCheck(nil)
            checkNode(of: started, failures: 1, attempts: attempts - 1)
        }
    }

    private var interface: UInt32 {
        pathLock.lock(); defer { pathLock.unlock() }
        return path?.isReady == true ? path?.interfaceIndex ?? 0 : 0
    }

    // The app polls for the live speed readout, and asks for a reload after rewriting runtime.yaml.
    override func handleAppMessage(_ messageData: Data, completionHandler: ((Data?) -> Void)?) {
        coreQueue.async { [self] in
            if messageData == Data("protection".utf8) { return followMode(completionHandler) }
            guard messageData == Data("reload".utf8) else {
                if let names = testNames(in: messageData) {
                    var reply: [String: Any] = ["ok": true]
                    if service == nil { reply = ["ok": false, "error": "VPN 未在运行。"] } else { reply["session"] = enqueueCheck(names) }
                    completionHandler?(try? JSONSerialization.data(withJSONObject: reply))
                    return
                }
                // Chosen while the tunnel was starting, or without an answer in time.
                if Protection.mode != mode { followMode(nil) }
                follow()
                if retiring {
                    completionHandler?(try? JSONSerialization.data(withJSONObject: ["outage": ["open": true, "ending": true, "reason": "", "seconds": 0] as [String: Any]]))
                    return
                }
                if let outage {
                    let status: [String: Any] = ["open": outage.open, "reason": outage.reason, "seconds": outage.seconds]
                    completionHandler?(try? JSONSerialization.data(withJSONObject: ["outage": status]))
                    return
                }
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
        if service == nil { lose(error) } else { OnedayStore.writeError(error) }
    }

    /// The core runs what runtime.yaml says, also when no request to reload came through: the app can end before it asks, or
    /// change the file while the tunnel starts.
    private func follow() {
        guard service != nil || outage != nil, let data = try? OnedayStore.read("runtime.yaml") else { return }
        let saved = SHA256.hash(data: data)
        if let outage {
            if !outage.locked, saved != outage.tried, interface != 0 { recover() }
            return
        }
        guard saved != configuration, saved != refused else { return }
        do { try reload() } catch { report(error) }
    }

    /// Brings the core to the configuration in runtime.yaml.
    private func reload() throws {
        if outage != nil {
            // Without a network nothing can be tried, and the core takes the new configuration when it comes back.
            guard interface != 0 else { return }
            recover()
            if let outage { throw OnedayError.message(outage.reason) }
            return
        }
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
            stopCore()
            configuration = requested
            do { try startCore(yaml) } catch {
                if isProtected { stopCore() } else { cleanup(); reasserting = false }
                throw error
            }
            reasserting = false
            if stable != nil { watch() }
        }
        configuration = requested
    }

    private func startCore(_ yaml: String) throws {
        var error: NSError?
        guard let core = ClashNewService(self, &error) else { throw (error as Error?) ?? OnedayError.message("The VPN core could not be created.") }
        if let error { throw error }
        service = core
        pathLock.lock(); generation += 1; pathLock.unlock()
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
        retry?.cancel()
        limit?.cancel()
        settling?.cancel()
        stable?.cancel()
        outage = nil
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
        try apply(settings)
        pathLock.lock(); let current = generation; pathLock.unlock()
        let bridge = PacketFlowBridge(packetFlow: packetReads, maxPendingPackets: 256, maxPendingBytes: 1024 * 1024) { [weak self] error in
            self?.fail(error, generation: current)
        }
        ret0_.pointee = try bridge.start()
        self.bridge = bridge
    }

    // A core that replaces another asks for the same settings, and applying them again could drop the routes for a moment.
    private func apply(_ settings: NEPacketTunnelNetworkSettings) throws {
        let archived = try NSKeyedArchiver.archivedData(withRootObject: settings, requiringSecureCoding: true)
        guard archived != appliedSettings else { return }
        appliedSettings = nil
        let applied = DispatchSemaphore(value: 0)
        var settingsError: Error?
        setTunnelNetworkSettings(settings) { error in settingsError = error; applied.signal() }
        guard applied.wait(timeout: .now() + 20) == .success else { throw OnedayError.message("Timed out while configuring the system VPN.") }
        if let settingsError { throw settingsError }
        appliedSettings = archived
        hasRoutes = settings.ipv4Settings?.includedRoutes?.isEmpty == false
    }

    /// Takes all traffic, as the core will ask for it.
    private func closedSettings() -> NEPacketTunnelNetworkSettings {
        let settings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "127.0.0.1")
        settings.mtu = 1400
        let dns = NEDNSSettings(servers: ["198.18.0.2"])
        dns.matchDomains = [""]
        dns.matchDomainsNoSearch = true
        settings.dnsSettings = dns
        let v4 = NEIPv4Settings(addresses: ["198.18.0.1"], subnetMasks: ["255.255.255.252"])
        v4.includedRoutes = [.default()]
        v4.excludedRoutes = []
        settings.ipv4Settings = v4
        let v6 = NEIPv6Settings(addresses: ["fdfe:dcba:9876::1"], networkPrefixLengths: [126])
        v6.includedRoutes = [.default()]
        v6.excludedRoutes = []
        settings.ipv6Settings = v6
        return settings
    }

    /// Keeps the tunnel up without taking any traffic or DNS.
    private func openSettings() -> NEPacketTunnelNetworkSettings {
        let settings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "127.0.0.1")
        let v4 = NEIPv4Settings(addresses: ["198.18.0.1"], subnetMasks: ["255.255.255.252"])
        v4.includedRoutes = []
        settings.ipv4Settings = v4
        return settings
    }

    /// Called from the core's and the bridge's own threads.
    private func fail(_ error: Error, generation failed: Int) {
        guard Protection.mode != .off else {
            OnedayStore.writeError(error)
            cancelTunnelWithError(error)
            return
        }
        coreQueue.async { [self] in
            pathLock.lock(); let current = generation; pathLock.unlock()
            if failed == current, service != nil { lose(error) }
        }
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
        pathLock.lock(); let current = generation; pathLock.unlock()
        fail(OnedayError.message(reason ?? "The VPN interface stopped working."), generation: current)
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
