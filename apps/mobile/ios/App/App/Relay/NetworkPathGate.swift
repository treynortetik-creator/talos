import Foundation

/// Where the Mac check waits for the network: it resumes once the path is usable.
@MainActor
protocol NetworkPathWaiting {
    func waitUntilSatisfied() async
    /// Lets every waiter go without a path (the controller is going away).
    func releaseWaiters()
}

/// The network path as the app last saw it, fed by the shell's `NWPathMonitor`. A resume from background or a Wi-Fi to cellular handoff
/// makes a check at the very moment the socket is not usable yet; the check waits here for the path first. Pure state, so it is tested
/// without a network.
@MainActor
final class NetworkPathGate: NetworkPathWaiting {
    private(set) var isSatisfied: Bool
    private var waiters: [CheckedContinuation<Void, Never>] = []

    var waiterCount: Int { waiters.count }

    init(satisfied: Bool = false) { isSatisfied = satisfied }

    /// The monitor's latest word.
    func update(satisfied: Bool) {
        isSatisfied = satisfied
        if satisfied { releaseWaiters() }
    }

    func waitUntilSatisfied() async {
        if isSatisfied { return }
        await withCheckedContinuation { waiters.append($0) }
    }

    func releaseWaiters() {
        let all = waiters
        waiters = []
        all.forEach { $0.resume() }
    }
}

/// For a page that is no paired relay and for tests of other things: there is always a path.
@MainActor
struct PathAlwaysSatisfied: NetworkPathWaiting {
    nonisolated init() {}
    func waitUntilSatisfied() async {}
    func releaseWaiters() {}
}
