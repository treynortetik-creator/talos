import XCTest
@testable import TalosAudioCore

/// Item 6b: the page hears every interruption, after the route step, so it can restart the clip iOS paused.
final class AudioInterruptionTests: XCTestCase {
    final class Heard: @unchecked Sendable {
        var events: [AudioInterruption] = []
        var warnings: [String] = []
    }

    func testThePayloadIsWhatTheWebAdapterReads() {
        XCTAssertEqual(AudioInterruption.eventName, "interruption")
        XCTAssertEqual(AudioInterruption.began.payload as NSDictionary, ["phase": "began"])
        XCTAssertEqual(AudioInterruption.ended(shouldResume: true).payload as NSDictionary,
                       ["phase": "ended", "shouldResume": true])
        XCTAssertEqual(AudioInterruption.ended(shouldResume: false).payload as NSDictionary,
                       ["phase": "ended", "shouldResume": false])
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

    func testShouldResumeFalseIsToldAndLeavesTheSessionAlone() throws {
        let s = FakeSession()
        let p = AudioSessionPolicy(driver: s)
        let heard = Heard()
        p.onInterruption = { heard.events.append($0) }
        try p.set(.playback)
        s.events.removeAll()
        p.handle(.began)
        p.handle(.ended(shouldResume: false))
        XCTAssertEqual(heard.events, [.began, .ended(shouldResume: false)])
        XCTAssertEqual(s.events, [])
    }

    func testAPausedClipIsToldTooButKeepsItsRoute() throws {
        // The page decides whether a paused clip was the system's pause; the session does not re-take the route for it.
        let s = FakeSession()
        let p = AudioSessionPolicy(driver: s)
        let heard = Heard()
        p.onInterruption = { heard.events.append($0) }
        try p.set(.paused)
        s.events.removeAll()
        p.handle(.began)
        p.handle(.ended(shouldResume: true))
        XCTAssertEqual(heard.events, [.began, .ended(shouldResume: true)])
        XCTAssertEqual(s.events, [])
    }

    func testARouteThatCannotBeTakenBackIsLoggedAndThePageIsStillTold() throws {
        let s = FakeSession()
        let p = AudioSessionPolicy(driver: s)
        let heard = Heard()
        p.onInterruption = { heard.events.append($0) }
        p.onWarning = { heard.warnings.append($0) }
        try p.set(.playback)
        p.handle(.began)
        s.failNext = true
        p.handle(.ended(shouldResume: true))
        // Not swallowed: the log says so, and the page's play() then fails where the owner can see it.
        XCTAssertEqual(heard.warnings.count, 1)
        XCTAssertEqual(heard.events.last, .ended(shouldResume: true))
    }

    func testNoListenerIsHarmless() throws {
        let s = FakeSession()
        let p = AudioSessionPolicy(driver: s)
        try p.set(.playback)
        p.handle(.began)
        p.handle(.ended(shouldResume: true))
        XCTAssertEqual(p.mode, .playback)
    }
}

/// The reason iOS gives for a "began" rides along as one extra field; a page that does not know it ignores it.
final class AudioInterruptionReasonTests: XCTestCase {
    func testReasonCodesMapToNames() {
        XCTAssertEqual(AudioInterruptionReason(code: 0), .default)
        XCTAssertEqual(AudioInterruptionReason(code: 1), .appWasSuspended)
        XCTAssertEqual(AudioInterruptionReason(code: 2), .builtInMicMuted)
        XCTAssertEqual(AudioInterruptionReason(code: 4), .routeDisconnected)
        XCTAssertNil(AudioInterruptionReason(code: 99))
        XCTAssertEqual(AudioInterruptionReason.appWasSuspended.name, "appWasSuspended")
        XCTAssertEqual(AudioInterruptionReason.routeDisconnected.name, "routeDisconnected")
    }

    func testPayloadCarriesReasonOnlyWhenPresent() {
        XCTAssertEqual(AudioInterruption.began.payload(reason: .builtInMicMuted) as NSDictionary,
                       ["phase": "began", "reason": "builtInMicMuted"])
        XCTAssertEqual(AudioInterruption.began.payload(reason: nil) as NSDictionary, ["phase": "began"])
        XCTAssertEqual(AudioInterruption.ended(shouldResume: true).payload(reason: nil) as NSDictionary,
                       ["phase": "ended", "shouldResume": true])
        // the old field names are untouched
        XCTAssertEqual(AudioInterruption.began.payload as NSDictionary, ["phase": "began"])
    }

    func testHandleForwardsTheReasonToThePage() {
        let p = AudioSessionPolicy(driver: FakeSession())
        final class Box: @unchecked Sendable { var got: [(AudioInterruption, AudioInterruptionReason?)] = [] }
        let box = Box()
        p.onInterruptionWithReason = { box.got.append(($0, $1)) }
        p.handle(.began, reason: .appWasSuspended)
        p.handle(.began)
        p.handle(.ended(shouldResume: false))
        XCTAssertEqual(box.got.map { $0.0 }, [.began, .began, .ended(shouldResume: false)])
        let reasons: [AudioInterruptionReason?] = [.appWasSuspended, nil, nil]
        XCTAssertEqual(box.got.map { $0.1 }, reasons)
    }
}
