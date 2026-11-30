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

    var liveCount: Int { live.count }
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
    private let newFp = String(repeating: "B", count: 43)
    private let t0 = Date(timeIntervalSince1970: 2_000_000)
    private var clock: Date!

    override func setUp() {
        super.setUp()
        clock = t0
    }

    private final class Log {
        var pauses: [TimeInterval] = []; var callsAtPause: [Int] = []; var prompts = 0
        /// The first pause waits here until a test lets it go: a network change that arrives during the second.
        var holdFirstPause = false
        var waiting: CheckedContinuation<Void, Never>?
    }

    private struct World {
        let trust: RelayTrust
        let stub: StubAttester
        let coordinator: AttestCoordinator
        let timer: FakeRetryTimer
        let path: NetworkPathGate
        let log: Log
    }

    /// A relay that has not passed yet in this launch (`.checking`, as at launch), answering `outcome`. Nothing is waited for.
    private func world(
        outcome: AttestOutcome = .verdict(.pass), verified: Date? = nil, pathSatisfied: Bool = true, repin: RepinChoice = .decline,
        realTimer: Bool = false, holdFirstPause: Bool = false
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
        let log = Log()
        log.holdFirstPause = holdFirstPause
        let coordinator = AttestCoordinator(
            profile: profile, trust: trust, runner: stub, cookie: { nil }, store: { store },
            confirmRepin: { _, _ in log.prompts += 1; return repin },
            now: { [unowned self] in clock },
            path: path,
            pause: { [unowned stub] seconds in
                log.pauses.append(seconds)
                log.callsAtPause.append(stub.calls.count)
                if log.holdFirstPause, log.pauses.count == 1 { await withCheckedContinuation { log.waiting = $0 } }
            },
            // The real timer with no wait: it fires on its own, as a task, the way the app's does.
            scheduleRetry: realTimer ? { _, fire in AttestCoordinator.scheduleAfterSleep(0, fire) } : { timer.schedule($0, $1) })
        return World(trust: trust, stub: stub, coordinator: coordinator, timer: timer, path: path, log: log)
    }

    /// A relay that has passed once, at `t0`, in this launch.
    private func passing(_ w: World) async {
        await w.coordinator.run(.launch)
        XCTAssertEqual(w.trust.state, .pass)
        XCTAssertEqual(w.trust.lastVerifiedAt, t0)
    }

    private func miss(_ w: World, _ why: AttestUnreachable = .network) { w.stub.fallback = .unreachable(why) }

    // MARK: one miss, an outage, and the banner

    func testOneMissFromPassShowsNothingAndKeepsNativeFeaturesOn() async throws {
        let w = try world()
        await passing(w)
        miss(w)
        clock = t0.addingTimeInterval(60)
        await w.coordinator.run(.timer)
        XCTAssertEqual(w.trust.state, .pass)
        XCTAssertTrue(w.trust.state.allowsNativeFeatures, "the decision: native features stay on during the grace")
        XCTAssertEqual(w.timer.delays, [2], "a quiet retry in 2 s")
        XCTAssertTrue(w.timer.hasPending)
    }

    func testEveryWayOfNoAnswerIsQuietFromPassButAnOldMacIsNot() async throws {
        for why in [AttestUnreachable.network, .macTimeout, .rateLimited, .badAnswer, .macOffline] {
            let w = try world()
            await passing(w)
            miss(w, why)
            clock = t0.addingTimeInterval(30)
            await w.coordinator.run(.foreground)
            XCTAssertEqual(w.trust.state, .pass, "\(why)")
        }
        let old = try world()
        await passing(old)
        miss(old, .unsupported)
        await old.coordinator.run(.timer)
        XCTAssertEqual(old.trust.state, .unverified(lastVerified: t0, reason: .unsupported), "an old Mac will not start answering in 2 minutes")
    }

    func testASingleMissLongAfterTheLastConfirmShowsNothing() async throws {
        let w = try world()
        await passing(w)
        miss(w)
        clock = t0.addingTimeInterval(600)   // the app was in a pocket for 10 minutes, and the first check back misses
        await w.coordinator.run(.foreground)
        XCTAssertEqual(w.trust.state, .pass, "120 s are gone but it is one miss, not three")
    }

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
        XCTAssertEqual(w.timer.delays, [2, 5, 10, 20, 30])
        at += 30
        clock = t0.addingTimeInterval(at)
        await w.timer.fire()   // the relay is back
        XCTAssertEqual(w.trust.state, .pass)
        XCTAssertEqual(w.trust.lastVerifiedAt, clock, "the pass renews the window")
        XCTAssertFalse(w.timer.hasPending, "nothing left to retry")
        XCTAssertEqual(w.stub.calls.count, 7)
        // The count is back to zero: the next miss is a first miss.
        miss(w)
        clock = clock.addingTimeInterval(1000)
        await w.coordinator.run(.timer)
        XCTAssertEqual(w.trust.state, .pass)
        XCTAssertEqual(w.timer.delays.last, 2)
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
        XCTAssertEqual(w.timer.delays, [2, 5, 10, 20, 30, 30, 30, 60], "backoff, then the banner on the 8th miss, 127 s after the first")
        at += 60
        clock = t0.addingTimeInterval(at)
        await w.timer.fire()
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0, reason: .network))
        XCTAssertEqual(w.timer.delays.suffix(2), [60, 60])
    }

    func testADeployGapThatStartsAtATimerCheckLongAfterThePassShowsNothingAndEndsInAPass() async throws {
        let w = try world()
        await passing(w)
        w.stub.fallback = .verdict(.pass)
        w.stub.outcomes = Array(repeating: .unreachable(.network), count: 6)   // the relay restarts: about a minute of silence
        var at: TimeInterval = 600                            // the 10-minute timer fires 600 s after the last pass
        clock = t0.addingTimeInterval(at)
        await w.coordinator.run(.timer)
        XCTAssertEqual(w.trust.state, .pass)
        for _ in 0..<5 {
            at += w.timer.delays.last!
            clock = t0.addingTimeInterval(at)
            await w.timer.fire()
            XCTAssertEqual(w.trust.state, .pass, "+\(at - 600) s into the outage")
        }
        XCTAssertEqual(w.timer.delays, [2, 5, 10, 20, 30, 30], "six misses, and still only 97 s of silence")
        at += 30
        clock = t0.addingTimeInterval(at)
        await w.timer.fire()                                  // the relay is back
        XCTAssertEqual(w.trust.state, .pass)
        XCTAssertEqual(w.trust.lastVerifiedAt, clock)
        XCTAssertFalse(w.timer.hasPending)
    }

    func testGoingToTheBackgroundKeepsTheCountAndTheFirstMiss() async throws {
        let w = try world()
        await passing(w)
        miss(w)
        clock = t0.addingTimeInterval(100)
        await w.coordinator.run(.timer)       // miss 1: the silence starts here
        w.coordinator.pauseRetries()          // the app goes to the background
        clock = t0.addingTimeInterval(102)
        await w.coordinator.run(.timer)       // miss 2, finished while away
        w.coordinator.resumeRetries()
        clock = t0.addingTimeInterval(107)
        await w.coordinator.run(.foreground)  // miss 3 on the way back
        XCTAssertEqual(w.trust.state, .pass)
        clock = t0.addingTimeInterval(230)    // 130 s after the first miss
        await w.coordinator.run(.timer)
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0, reason: .network), "the count and the first miss were kept, not reset by the background")
    }

    func testThreeMissesInsideTheFirst120SecondsAreStillNothing() async throws {
        let w = try world()
        await passing(w)
        miss(w)
        for s in [10.0, 12, 17] {
            clock = t0.addingTimeInterval(s)
            await w.coordinator.run(.timer)
            XCTAssertEqual(w.trust.state, .pass)
        }
        XCTAssertEqual(w.timer.delays, [2, 5, 10])
    }

    func testThe24HourBlockStillCountsFromTheLastVerifiedAttest() async throws {
        let w = try world()
        await passing(w)
        miss(w)
        clock = t0.addingTimeInterval(24 * 3600 - 1)
        await w.coordinator.run(.timer)
        XCTAssertEqual(w.trust.state, .pass, "a first miss, even this late, is only a miss")
        clock = t0.addingTimeInterval(24 * 3600)
        XCTAssertEqual(w.trust.state, .hardBlock(lastVerified: t0), "the 24-hour rule is untouched by the grace")
    }

    // MARK: a real answer acts at once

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

    func testARepinFromPassAsksAtOnceAsToday() async throws {
        let w = try world(repin: .decline)
        await passing(w)
        w.stub.fallback = .verdict(.repin(newFP: newFp))
        clock = t0.addingTimeInterval(5)
        await w.coordinator.run(.timer)
        XCTAssertEqual(w.log.prompts, 1, "the owner is asked about the new key at once")
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0, reason: .keyChanged))
        XCTAssertFalse(w.timer.hasPending)
    }

    // MARK: the launch and the owner

    func testTheFirstCheckOfALaunchHasNoGraceAndKeepsTheCheckingFirstState() async throws {
        let w = try world(outcome: .unreachable(.network))
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0.addingTimeInterval(-3600), reason: .checking))
        await w.coordinator.run(.launch)
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0.addingTimeInterval(-3600), reason: .network), "today's behaviour: no pass yet, no grace")
        XCTAssertEqual(w.timer.delays, [60], "and it keeps asking once a minute")
    }

    func testRetryByTheOwnerRunsAtOnceAndAPassClearsTheBanner() async throws {
        let w = try world(pathSatisfied: false)
        await w.coordinator.run(.launch)   // a launch check does not wait for the network path
        XCTAssertEqual(w.trust.state, .pass)
        miss(w)
        for s in [200.0, 202, 207] {
            clock = t0.addingTimeInterval(s)
            await w.coordinator.run(.timer)
        }
        XCTAssertEqual(w.trust.state, .pass, "three misses, but 7 s of silence")
        clock = t0.addingTimeInterval(330)
        await w.coordinator.run(.timer)
        XCTAssertEqual(w.trust.state, .unverified(lastVerified: t0, reason: .network))
        w.stub.fallback = .verdict(.pass)
        let before = w.log.pauses.count
        await w.coordinator.run(.retry)
        XCTAssertEqual(w.trust.state, .pass)
        XCTAssertEqual(w.log.pauses.count, before, "Retry waits for neither the network path nor a second")
        XCTAssertFalse(w.timer.hasPending, "a pass cancels the pending retry")
    }

    func testLeavingTheFrontCancelsTheQuietRetryAndNoneIsScheduledWhileAwayUntilTheAppIsBack() async throws {
        let w = try world()
        await passing(w)
        miss(w)
        clock = t0.addingTimeInterval(10)
        await w.coordinator.run(.timer)
        XCTAssertTrue(w.timer.hasPending)
        w.coordinator.pauseRetries()
        XCTAssertFalse(w.timer.hasPending, "in the background nothing is retried")
        // A check that was already running ends while the app is inactive (Control Center, the app switcher): it must not schedule.
        await w.coordinator.run(.timer)
        XCTAssertFalse(w.timer.hasPending, "no retry is scheduled while the app is not in front")
        XCTAssertEqual(w.timer.delays, [2], "and none was asked for")
        w.coordinator.resumeRetries()
        await w.coordinator.run(.timer)
        XCTAssertTrue(w.timer.hasPending, "back in front, a miss schedules again")
    }

    func testStoppingCancelsTheQuietRetry() async throws {
        let w = try world()
        await passing(w)
        miss(w)
        clock = t0.addingTimeInterval(10)
        await w.coordinator.run(.timer)
        XCTAssertTrue(w.timer.hasPending)
        w.coordinator.stop()
        XCTAssertFalse(w.timer.hasPending)
    }

    // MARK: one retry at a time, and a retry's own check is never cancelled

    func testAMissFromAnotherTriggerWhileABackoffRetryIsPendingLeavesExactlyOneRetry() async throws {
        let w = try world()
        await passing(w)
        miss(w)
        clock = t0.addingTimeInterval(10)
        await w.coordinator.run(.timer)
        XCTAssertEqual(w.timer.liveCount, 1)
        clock = t0.addingTimeInterval(11)
        await w.coordinator.run(.timer)   // a 10-minute timer or a foreground arrives while the 2 s retry waits
        XCTAssertEqual(w.timer.liveCount, 1, "the older retry was cancelled, not kept beside the new one")
        XCTAssertEqual(w.timer.delays, [2, 5])
    }

    func testAnAnswerCancelsThePendingRetryWhateverItIs() async throws {
        let answers: [AttestOutcome] = [.verdict(.pass), .verdict(.fail(.wrongFP)), .verdict(.repin(newFP: newFp))]
        for answer in answers {
            let w = try world()
            await passing(w)
            miss(w)
            clock = t0.addingTimeInterval(10)
            await w.coordinator.run(.timer)
            XCTAssertEqual(w.timer.liveCount, 1)
            w.stub.fallback = answer
            clock = t0.addingTimeInterval(11)
            await w.coordinator.run(.timer)
            XCTAssertEqual(w.timer.liveCount, 0, "\(answer): a retry for a relay that answered is stale")
        }
    }

    func testCancellingTheTimerAfterItFiredDoesNotCancelTheCheckItStarted() async throws {
        var started = false, release = false, finished = false, cancelledInside = true
        let cancel = AttestCoordinator.scheduleAfterSleep(0) {
            started = true
            while !release { await Task.yield() }
            cancelledInside = Task.isCancelled
            finished = true
        }
        for _ in 0..<5000 where !started { await Task.yield() }
        XCTAssertTrue(started, "the timer fired")
        cancel()   // the app resigns active while the check is running
        release = true
        for _ in 0..<5000 where !finished { await Task.yield() }
        XCTAssertTrue(finished)
        XCTAssertFalse(cancelledInside, "cancelling a timer that already fired stops only the timer, never the check")
    }

    func testCancellingTheTimerBeforeItFiresStopsIt() async throws {
        var fired = false
        let cancel = AttestCoordinator.scheduleAfterSleep(3600) { fired = true }   // cancelled at once: nothing waits an hour
        cancel()
        for _ in 0..<200 { await Task.yield() }
        XCTAssertFalse(fired)
    }

    func testLeavingTheFrontWhileABackoffCheckRunsDoesNotCancelThatCheck() async throws {
        let w = try world(realTimer: true)
        await passing(w)
        miss(w)
        clock = t0.addingTimeInterval(10)
        await w.coordinator.run(.timer)   // schedules the quiet retry: a task that starts when this test next waits
        w.stub.holds = true
        for _ in 0..<5000 where !w.stub.isHeld { await Task.yield() }
        XCTAssertTrue(w.stub.isHeld, "the backoff check is running")
        w.coordinator.pauseRetries()      // Control Center: the app resigns active
        clock = t0.addingTimeInterval(20)
        w.stub.holds = false
        w.stub.fallback = .verdict(.pass)
        w.stub.release()
        for _ in 0..<5000 where w.coordinator.isRunning { await Task.yield() }
        XCTAssertEqual(w.trust.lastVerifiedAt, t0.addingTimeInterval(20), "the check finished with its pass: it was not cancelled into a miss")
    }

    func testAKeyChangeInsideABackoffCheckStillGetsItsFreshCheckAfterTheOwnerAccepts() async throws {
        let w = try world(repin: .accept, realTimer: true)
        await passing(w)
        miss(w)
        clock = t0.addingTimeInterval(10)
        await w.coordinator.run(.timer)
        w.stub.outcomes = [.verdict(.repin(newFP: newFp))]   // the backoff check meets a rotation; the fresh check passes
        w.stub.fallback = .verdict(.pass)
        for _ in 0..<5000 where w.stub.calls.count < 4 || w.coordinator.isRunning { await Task.yield() }
        XCTAssertEqual(w.stub.calls.count, 4, "launch, the miss, the backoff check, and the accept's fresh check")
        XCTAssertEqual(w.stub.calls.last?.pinnedFP, newFp)
        XCTAssertEqual(w.trust.state, .pass, "the fresh check ran to its pass: answering did not cancel the task that was running it")
    }

    // MARK: resume and handoff: wait for the path, then a second

    private func settle() async { for _ in 0..<200 { await Task.yield() } }

    func testAForegroundWaitsForTheNetworkPathThenOneSecondThenChecks() async throws {
        let w = try world(pathSatisfied: false)
        await passing(w)
        let calls = w.stub.calls.count
        let running = Task { await w.coordinator.run(.foreground) }
        await settle()
        XCTAssertEqual(w.stub.calls.count, calls, "no check while there is no path")
        XCTAssertEqual(w.path.waiterCount, 1)
        XCTAssertTrue(w.log.pauses.isEmpty, "the second starts when the path is up, not before")
        w.path.update(satisfied: true)
        await running.value
        XCTAssertEqual(w.log.pauses, [1])
        XCTAssertEqual(w.log.callsAtPause, [calls], "the second passes BEFORE the check")
        XCTAssertEqual(w.stub.calls.count, calls + 1)
    }

    func testANetworkChangeWaitsToo() async throws {
        let w = try world(pathSatisfied: false)
        await passing(w)
        let calls = w.stub.calls.count
        let running = Task { await w.coordinator.run(.network) }
        await settle()
        XCTAssertEqual(w.stub.calls.count, calls)
        w.path.update(satisfied: true)
        await running.value
        XCTAssertEqual(w.log.pauses, [1])
        XCTAssertEqual(w.stub.calls.count, calls + 1)
    }

    func testAPathThatIsAlreadyUpStillGetsTheSecond() async throws {
        let w = try world()
        await passing(w)
        await w.coordinator.run(.foreground)
        XCTAssertEqual(w.log.pauses, [1])
    }

    func testTheTimerThePageAndTheQuietRetryDoNotWaitForThePath() async throws {
        let w = try world(pathSatisfied: false)
        await passing(w)
        miss(w)
        clock = t0.addingTimeInterval(40)
        await w.coordinator.run(.timer)
        await w.timer.fire()
        clock = t0.addingTimeInterval(80)
        await w.coordinator.run(.page)
        XCTAssertTrue(w.log.pauses.isEmpty)
        XCTAssertEqual(w.stub.calls.count, 4)
    }

    func testTwoResumeTriggersAtOnceMakeOneCheck() async throws {
        let w = try world(pathSatisfied: false)
        await passing(w)
        let calls = w.stub.calls.count
        let a = Task { await w.coordinator.run(.foreground) }
        let b = Task { await w.coordinator.run(.network) }
        await settle()
        w.path.update(satisfied: true)
        await a.value
        await b.value
        XCTAssertEqual(w.stub.calls.count, calls + 1)
        XCTAssertEqual(w.log.pauses, [1])
    }

    func testASecondNetworkChangeDuringThePauseRestartsThePause() async throws {
        let w = try world(holdFirstPause: true)
        await passing(w)
        let calls = w.stub.calls.count
        let first = Task { await w.coordinator.run(.network) }
        for _ in 0..<5000 where w.log.waiting == nil { await Task.yield() }
        XCTAssertEqual(w.log.pauses, [1], "the first second has started")
        await w.coordinator.run(.network)   // the phone changes network again during that second
        XCTAssertEqual(w.stub.calls.count, calls, "this one adds no check of its own")
        w.log.waiting?.resume()
        await first.value
        XCTAssertEqual(w.log.pauses, [1, 1], "the check starts a second after the LATEST path, not the first")
        XCTAssertEqual(w.stub.calls.count, calls + 1)
    }

    func testStoppingWhileWaitingForThePathChecksNothing() async throws {
        let w = try world(pathSatisfied: false)
        await passing(w)
        let calls = w.stub.calls.count
        let running = Task { await w.coordinator.run(.foreground) }
        await settle()
        w.coordinator.stop()
        await running.value
        XCTAssertEqual(w.stub.calls.count, calls)
        XCTAssertEqual(w.path.waiterCount, 0, "no waiter is left behind")
    }

    func testARelayThatFailedWhileWaitingForThePathIsNotAskedAgain() async throws {
        let w = try world(pathSatisfied: false)
        await passing(w)
        let calls = w.stub.calls.count
        let running = Task { await w.coordinator.run(.foreground) }
        await settle()
        w.trust.markFailed("wrong_fp")
        w.path.update(satisfied: true)
        await running.value
        XCTAssertEqual(w.stub.calls.count, calls)
    }
}

/// The network path as the coordinator waits for it: a value the monitor's updates feed, so what it does is tested without a network.
@MainActor
final class NetworkPathGateTests: XCTestCase {
    func testAPathThatIsUpDoesNotWait() async {
        let g = NetworkPathGate(satisfied: true)
        await g.waitUntilSatisfied()
        XCTAssertEqual(g.waiterCount, 0)
    }

    func testAWaiterIsReleasedWhenThePathComesUpAndNotBefore() async {
        let g = NetworkPathGate(satisfied: false)
        var released = 0
        let tasks = (0..<3).map { _ in Task { await g.waitUntilSatisfied(); released += 1 } }
        for _ in 0..<200 where g.waiterCount < 3 { await Task.yield() }
        XCTAssertEqual(g.waiterCount, 3)
        g.update(satisfied: false)
        for _ in 0..<50 { await Task.yield() }
        XCTAssertEqual(released, 0, "still no path")
        g.update(satisfied: true)
        for t in tasks { await t.value }
        XCTAssertEqual(released, 3)
        XCTAssertTrue(g.isSatisfied)
        g.update(satisfied: false)
        XCTAssertFalse(g.isSatisfied, "a path that went down makes the next wait real")
    }

    func testReleasingLetsTheWaitersGoWithoutAPath() async {
        let g = NetworkPathGate(satisfied: false)
        let t = Task { await g.waitUntilSatisfied() }
        for _ in 0..<200 where g.waiterCount < 1 { await Task.yield() }
        g.releaseWaiters()
        await t.value
        XCTAssertFalse(g.isSatisfied)
    }
}
