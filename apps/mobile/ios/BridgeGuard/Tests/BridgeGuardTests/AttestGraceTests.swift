import XCTest
@testable import BridgeGuard

/// When a Mac that does not answer becomes a banner, and when the next quiet check runs. Pure: the caller's clock is a value, so nothing
/// here waits.
final class AttestGraceTests: XCTestCase {
    let verified = Date(timeIntervalSince1970: 1_000_000)

    private func at(_ seconds: TimeInterval) -> Date { verified.addingTimeInterval(seconds) }

    func testAMissingOrFutureLastConfirmCountsAsPastTheGrace() {
        var never = AttestGrace()
        for _ in 1...2 { XCTAssertFalse(never.missed(lastVerified: nil, now: at(0), inGrace: true).showUnverified) }
        XCTAssertTrue(never.missed(lastVerified: nil, now: at(0), inGrace: true).showUnverified, "no time on record: nothing to be quiet about")
        var future = AttestGrace()
        for _ in 1...2 { _ = future.missed(lastVerified: at(500), now: at(0), inGrace: true) }
        XCTAssertTrue(future.missed(lastVerified: at(500), now: at(0), inGrace: true).showUnverified, "a clock that stepped back, as the 24-hour rule reads it")
    }

}
