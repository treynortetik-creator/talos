import BridgeGuard
import TalosRelayCore
import XCTest

@testable import App

/// A retry timer a test fires by hand: it records what the coordinator asked for and runs it when the test says its time came.
/// Nothing here sleeps. There must never be two live retries (scheduled, not cancelled, not fired): a second one while one is pending
/// fails the test at once, so a coordinator that forgets to cancel is caught.
@MainActor
final class FakeRetryTimer {
    private(set) var delays: [TimeInterval] = []
    private var live: [Int: @MainActor () async -> Void] = [:]
    private var next = 0

    var hasPending: Bool { !live.isEmpty }

    func schedule(_ delay: TimeInterval, _ action: @escaping @MainActor () async -> Void) -> () -> Void {
        if !live.isEmpty { XCTFail("a retry was scheduled while another was still pending") }
        delays.append(delay)
        let id = next
        next += 1
        live[id] = action
        return { [weak self] in self?.live[id] = nil }
    }

    /// The pending retry's time came: it runs now, and is gone.
    func fire() async {
        guard let id = live.keys.max(), let action = live.removeValue(forKey: id) else { return XCTFail("no retry was pending") }
        await action()
    }
}

/// The grace: a Mac that does not answer shows nothing at first, retries quietly and shows the banner only after 120 s and 3 misses in a
/// row; a real answer that is wrong still acts at once. Fake clock, fake retry timer, fake network path: no waiting anywhere.
@MainActor
final class AttestGraceCoordinatorTests: XCTestCase {
    private let rid = "r_abcdefghijklmnopqrst"
    private let fp = String(repeating: "A", count: 43)
    private let t0 = Date(timeIntervalSince1970: 2_000_000)
    private var clock: Date!

    override func setUp() {
        super.setUp()
        clock = t0
    }

    private struct World {
        let trust: RelayTrust
        let stub: StubAttester
        let coordinator: AttestCoordinator
        let timer: FakeRetryTimer
    }

    /// A relay that has not passed yet in this launch (`.checking`, as at launch), answering `outcome`. Nothing is waited for.
    private func world(
        outcome: AttestOutcome = .verdict(.pass), verified: Date? = nil, pathSatisfied: Bool = true
    ) throws -> World {
        clock = t0
        let store = RelayStore(backing: InMemoryKeychain())
        let lv = verified ?? t0.addingTimeInterval(-3600)
        let profile = RelayProfile(
            id: rid, origin: URL(string: "https://mine.example.com")!, kind: .self, label: "mine.example.com", bridgeFp: fp, deviceId: "",
            dataStoreId: UUID(), addedAt: t0, lastVerifiedAt: lv, attestFailed: false)!
        try store.add(profile)
        let trust = RelayTrust(.unverified(lastVerified: lv, reason: .checking), lastVerified: lv, now: { [unowned self] in clock })
        let stub = StubAttester(outcome)
        let timer = FakeRetryTimer()
        let path = NetworkPathGate(satisfied: pathSatisfied)
        let coordinator = AttestCoordinator(
            profile: profile, trust: trust, runner: stub, cookie: { nil }, store: { store },
            confirmRepin: { _, _ in .decline },
            now: { [unowned self] in clock },
            path: path, pause: { _ in },
            scheduleRetry: { timer.schedule($0, $1) })
        return World(trust: trust, stub: stub, coordinator: coordinator, timer: timer)
    }

    /// A relay that has passed once, at `t0`, in this launch.
    private func passing(_ w: World) async {
        await w.coordinator.run(.launch)
        XCTAssertEqual(w.trust.state, .pass)
        XCTAssertEqual(w.trust.lastVerifiedAt, t0)
    }

    private func miss(_ w: World, _ why: AttestUnreachable = .network) { w.stub.fallback = .unreachable(why) }

    func testAnOutageOf60SecondsShowsNothingAndEndsInAPass() async throws {
        let w = try world()
        await passing(w)
        w.stub.fallback = .verdict(.pass)
        w.stub.outcomes = Array(repeating: .unreachable(.network), count: 5)   // the relay is restarting
        var at: TimeInterval = 30
        clock = t0.addingTimeInterval(at)
        await w.coordinator.run(.timer)
        XCTAssertEqual(w.trust.state, .pass)
        for _ in 0..<4 {
            at += w.timer.delays.last!
            clock = t0.addingTimeInterval(at)
            await w.timer.fire()
            XCTAssertEqual(w.trust.state, .pass, "at +\(at) s")
        }
        at += 30
        clock = t0.addingTimeInterval(at)
        await w.timer.fire()   // the relay is back
        XCTAssertEqual(w.trust.state, .pass)
        XCTAssertEqual(w.trust.lastVerifiedAt, clock, "the pass renews the window")
        XCTAssertFalse(w.timer.hasPending, "nothing left to retry")
    }

    func testTwoMinutesOfSilenceFromTheFirstMissWithThreeMissesInARowShowTheBannerAndThenRetryEveryMinute() async throws {
        let w = try world()
        await passing(w)
        miss(w)
        let first: TimeInterval = 100
        var at = first
        clock = t0.addingTimeInterval(at)
        await w.coordinator.run(.timer)                      // the first miss, 100 s after the confirm
        // Bounded: a banner that never shows must fail this test, not hang it.
        while w.trust.state == .pass, at - first < 300 {
            at += w.timer.delays.last!
            clock = t0.addingTimeInterval(at)
            await w.timer.fire()
        }
        XCTAssertNotEqual(w.trust.state, .pass, "the banner never showed, 300 s after the first miss")
        guard w.trust.state != .pass else { return }
        XCTAssertGreaterThanOrEqual(at - first, 120, "not before 2 minutes of silence from the first miss")
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0, reason: .network))
        XCTAssertFalse(w.trust.state.allowsNativeFeatures, "once the banner shows, native features are off")
        at += 60
        clock = t0.addingTimeInterval(at)
        await w.timer.fire()
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0, reason: .network))
        XCTAssertEqual(w.timer.delays.suffix(2), [60, 60])
    }

    func testAFailVerdictFailsAtOnceFromPassAndInTheMiddleOfAnOutage() async throws {
        let w = try world()
        await passing(w)
        w.stub.fallback = .verdict(.fail(.wrongFP))
        clock = t0.addingTimeInterval(5)
        await w.coordinator.run(.timer)
        XCTAssertEqual(w.trust.state, .failed(reason: "wrong_fp"), "from pass, a fail is at once")

        let w2 = try world()
        await passing(w2)
        miss(w2)
        clock = t0.addingTimeInterval(5)
        await w2.coordinator.run(.timer)
        XCTAssertEqual(w2.trust.state, .pass)
        w2.stub.fallback = .verdict(.fail(.badSig))
        clock = t0.addingTimeInterval(7)
        await w2.timer.fire()
        XCTAssertEqual(w2.trust.state, .failed(reason: "bad_sig"), "a bad signature in the middle of the grace is at once")
        XCTAssertFalse(w2.timer.hasPending, "a failed relay is not asked again")
    }
}
