import Clash
import Foundation

/// Tests nodes with the app's own copy of the core, for when the VPN extension is not running.
final class NodeTester: @unchecked Sendable {
    private let queue = DispatchQueue(label: "oneday.node-tester")
    private let setUpLock = NSLock()
    private var isSetUp = false
    private let generationLock = NSLock()
    private var generation = 0

    /// Batches that have not started a node yet skip the rest; nodes already dialing keep their results.
    func cancel() {
        generationLock.lock(); generation += 1; generationLock.unlock()
    }

    private var currentGeneration: Int {
        generationLock.lock(); defer { generationLock.unlock() }
        return generation
    }

    /// `stopped` when the batch was cancelled, also if every node had started by then.
    func test(configuration: String, names: [String]) async throws -> [String: Any] {
        let started = currentGeneration
        return try await withCheckedThrowingContinuation { continuation in
            queue.async {
                continuation.resume(with: Result { try self.run(configuration: configuration, names: names, started: started) })
            }
        }
    }

    /// Why the core refuses a configuration, or nil. It only parses, so it need not wait for a running batch.
    func check(_ configuration: String) async throws -> String? {
        try await Task.detached { [self] in
            try setUp()
            var error: NSError?
            return ClashCheckConfig(configuration, &error) ? nil : error?.localizedDescription ?? "unknown"
        }.value
    }

    private func run(configuration: String, names: [String], started: Int) throws -> [String: Any] {
        try setUp()
        var error: NSError?
        guard let service = ClashNewService(Platform(), &error) else { throw (error as Error?) ?? OnedayError.message("The node test core could not be created.") }
        defer { try? service.close() }
        try service.start(configuration)
        let lock = NSLock()
        var results: [String: [String: Any]] = [:]
        NodeProbe.run(names, concurrency: 8, shouldContinue: { [self] in currentGeneration == started }) { name, result in
            lock.lock(); results[name] = result; lock.unlock()
        }
        return ["results": results, "stopped": currentGeneration != started]
    }

    private func setUp() throws {
        setUpLock.lock(); defer { setUpLock.unlock() }
        guard !isSetUp else { return }
        let base = try FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true).appendingPathComponent("OnedayCore")
        for name in ["working", "temp"] {
            try FileManager.default.createDirectory(at: base.appendingPathComponent(name), withIntermediateDirectories: true)
        }
        let options = ClashSetupOptions()
        options.basePath = base.path
        options.workingPath = base.appendingPathComponent("working").path
        options.tempPath = base.appendingPathComponent("temp").path
        options.logMaxLines = 100
        var error: NSError?
        ClashSetup(options, &error)
        if let error { throw error }
        isSetUp = true
    }
}

private final class Platform: NSObject, ClashPlatformInterfaceProtocol {
    func openTun(_ options: (any ClashTunOptionsProtocol)?, ret0_: UnsafeMutablePointer<Int32>?) throws {
        throw OnedayError.message("The node test core has no tunnel.")
    }
    func startDefaultInterfaceMonitor(_ listener: (any ClashInterfaceUpdateListenerProtocol)?) throws {}
    func closeDefaultInterfaceMonitor(_ listener: (any ClashInterfaceUpdateListenerProtocol)?) throws {}
    func getInterfaces() throws -> any ClashNetworkInterfaceIteratorProtocol { NoInterfaces() }
    func underNetworkExtension() -> Bool { false }
    func usePlatformAutoDetectControl() -> Bool { false }
    func autoDetectControl(_ fd: Int32) throws {}
    func tunFailed(_ reason: String?) {}
    func writeLog(_ message: String?) {}
}

private final class NoInterfaces: NSObject, ClashNetworkInterfaceIteratorProtocol {
    func hasNext() -> Bool { false }
    func len() -> Int32 { 0 }
    func next() -> ClashNetworkInterface? { nil }
}
