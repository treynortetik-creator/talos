import XCTest
@testable import BridgeGuard

/// When a Mac that does not answer becomes a banner, and when the next quiet check runs. Pure: the caller's clock is a value, so nothing
/// here waits.
final class AttestGraceTests: XCTestCase {
    let verified = Date(timeIntervalSince1970: 1_000_000)

    private func at(_ seconds: TimeInterval) -> Date { verified.addingTimeInterval(seconds) }

    func testTheQuietRetriesComeAt2_5_10_20_30_30SecondsAndThenStayAt30UntilTheBanner() {
        var g = AttestGrace()
        var delays: [TimeInterval] = []
        for n in 1...8 {
            // Early enough that the 120 s is never reached, so only the backoff is under test.
            delays.append(g.missed(lastVerified: verified, now: at(Double(n)), inGrace: true).retryIn)
        }
        XCTAssertEqual(delays, [2, 5, 10, 20, 30, 30, 30, 30])
        XCTAssertEqual(AttestGrace.backoff, [2, 5, 10, 20, 30, 30])
    }

    func testOneMissFromPassShowsNothingAndRetriesIn2Seconds() {
        var g = AttestGrace()
        let plan = g.missed(lastVerified: verified, now: at(1), inGrace: true)
        XCTAssertEqual(plan, AttestGrace.Plan(showUnverified: false, retryIn: 2))
        XCTAssertEqual(g.misses, 1)
    }

    func testTheBannerNeedsBoth120SecondsFromTheFirstMissAndThreeMissesInARow() {
        // Three misses inside 120 s of the first one: no, however long ago the last confirm was.
        var g = AttestGrace()
        for s in [600.0, 610, 719.9] { XCTAssertFalse(g.missed(lastVerified: verified, now: at(s), inGrace: true).showUnverified) }
        // 120 s from the first miss but only the second miss: no.
        var h = AttestGrace()
        XCTAssertFalse(h.missed(lastVerified: verified, now: at(200), inGrace: true).showUnverified)
        XCTAssertFalse(h.missed(lastVerified: verified, now: at(330), inGrace: true).showUnverified)
        // The third miss, 120 s after the first: yes.
        XCTAssertTrue(h.missed(lastVerified: verified, now: at(331), inGrace: true).showUnverified)
        var e = AttestGrace()
        _ = e.missed(lastVerified: verified, now: at(1), inGrace: true)
        _ = e.missed(lastVerified: verified, now: at(2), inGrace: true)
        XCTAssertFalse(e.missed(lastVerified: verified, now: at(120.9), inGrace: true).showUnverified, "119.9 s from the first miss")
        XCTAssertTrue(e.missed(lastVerified: verified, now: at(121), inGrace: true).showUnverified, "exactly 120 s from the first miss")
    }

    func testTheClockOf120SecondsStartsAtTheFirstMissNotAtTheLastConfirm() {
        // A check 600 s after the last confirm is the first to miss; a 60 s outage from there never reaches the banner.
        var g = AttestGrace()
        var t: TimeInterval = 600
        var shown = false
        for _ in 0..<5 {
            shown = g.missed(lastVerified: verified, now: at(t), inGrace: true).showUnverified || shown
            t += 12
        }
        XCTAssertEqual(g.misses, 5)
        XCTAssertFalse(shown, "five misses in 48 s, but only 48 s of silence")
        XCTAssertTrue(g.missed(lastVerified: verified, now: at(720), inGrace: true).showUnverified, "120 s after the first miss")
    }

    func testAnAnswerClearsTheFirstMissToo() {
        var g = AttestGrace()
        for s in [100.0, 101, 102] { _ = g.missed(lastVerified: verified, now: at(s), inGrace: true) }
        g.answered()
        // Three misses 120+ s after the OLD first miss, but the run of misses is new: its first miss is at 300.
        for s in [300.0, 301] { XCTAssertFalse(g.missed(lastVerified: verified, now: at(s), inGrace: true).showUnverified) }
        XCTAssertFalse(g.missed(lastVerified: verified, now: at(302), inGrace: true).showUnverified)
    }

    func testOnceTheBannerShowsTheRetryIsEvery60Seconds() {
        var g = AttestGrace()
        for s in [1.0, 2] { _ = g.missed(lastVerified: verified, now: at(s), inGrace: true) }
        let plan = g.missed(lastVerified: verified, now: at(130), inGrace: true)   // 129 s after the first miss
        XCTAssertEqual(plan, AttestGrace.Plan(showUnverified: true, retryIn: 60))
        XCTAssertEqual(g.missed(lastVerified: verified, now: at(190), inGrace: true), AttestGrace.Plan(showUnverified: true, retryIn: 60))
    }

    func testAnAnswerEndsTheStreakSoTheCountStartsOver() {
        var g = AttestGrace()
        _ = g.missed(lastVerified: verified, now: at(1), inGrace: true)
        _ = g.missed(lastVerified: verified, now: at(2), inGrace: true)
        g.answered()
        XCTAssertEqual(g.misses, 0)
        // 300 s after the last confirm, but this is a first miss again: no banner, back to 2 s.
        XCTAssertEqual(g.missed(lastVerified: verified, now: at(300), inGrace: true), AttestGrace.Plan(showUnverified: false, retryIn: 2))
    }

    func testWithNoGraceTheMissShowsAtOnceAndRetriesEvery60Seconds() {
        // The first check of a launch, or a relay that is already unverified: today's behaviour, no quiet period.
        var g = AttestGrace()
        XCTAssertEqual(g.missed(lastVerified: verified, now: at(1), inGrace: false), AttestGrace.Plan(showUnverified: true, retryIn: 60))
    }

    func testAMissingOrFutureLastConfirmCountsAsPastTheGrace() {
        var never = AttestGrace()
        for _ in 1...2 { XCTAssertFalse(never.missed(lastVerified: nil, now: at(0), inGrace: true).showUnverified) }
        XCTAssertTrue(never.missed(lastVerified: nil, now: at(0), inGrace: true).showUnverified, "no time on record: nothing to be quiet about")
        var future = AttestGrace()
        for _ in 1...2 { _ = future.missed(lastVerified: at(500), now: at(0), inGrace: true) }
        XCTAssertTrue(future.missed(lastVerified: at(500), now: at(0), inGrace: true).showUnverified, "a clock that stepped back, as the 24-hour rule reads it")
    }

    func testTheGraceNumbers() {
        XCTAssertEqual(AttestGrace.graceSeconds, 120)
        XCTAssertEqual(AttestGrace.missesNeeded, 3)
        XCTAssertEqual(AttestGrace.slowRetry, 60)
    }
}
