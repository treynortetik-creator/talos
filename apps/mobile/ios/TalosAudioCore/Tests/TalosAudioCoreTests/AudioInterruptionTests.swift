import XCTest
@testable import TalosAudioCore

/// Item 6b: the page hears every interruption, after the route step, so it can restart the clip iOS paused.
final class AudioInterruptionTests: XCTestCase {
    final class Heard: @unchecked Sendable {
        var events: [AudioInterruption] = []
    }

    func testBeganAndEndedReachThePageAfterTheRouteIsTakenBack() throws {
        let s = FakeSession()
        let p = AudioSessionPolicy(driver: s)
        let heard = Heard()
        // When the page hears "ended", the route must already be back: its play() comes right after.
        p.onInterruption = { heard.events.append($0); if case .ended = $0 { XCTAssertEqual(s.events.count, 2) } }
        try p.set(.playback)
        s.events.removeAll()
        p.handle(.began)
        XCTAssertEqual(heard.events, [.began])
        p.handle(.ended(shouldResume: true))
        XCTAssertEqual(heard.events, [.began, .ended(shouldResume: true)])
        XCTAssertEqual(s.events, [.apply(.playing), .active(true, false)])
    }
}
