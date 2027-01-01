import XCTest
@testable import TalosAudioCore

final class FakeSession: AudioSessionDriving {
    enum Event: Equatable { case apply(SessionConfig), active(Bool, Bool) }
    var events: [Event] = []
    func apply(_ config: SessionConfig) throws {
        events.append(.apply(config))
    }
    func setActive(_ active: Bool, notifyOthers: Bool) throws {
        events.append(.active(active, notifyOthers))
    }
}

final class AudioSessionPolicyTests: XCTestCase {

    func testInterruptionResumesOnlyWithShouldResumeAndOnlyWhileSomethingWasPlaying() throws {
        let s = FakeSession()
        let p = AudioSessionPolicy(driver: s)
        try p.configureAtLaunch()
        p.interruptionBegan()
        try p.interruptionEnded(shouldResume: true)
        XCTAssertEqual(s.events, [.apply(.parked)])  // idle: nothing to resume
        try p.set(.playback)
        s.events.removeAll()
        p.interruptionBegan()
        try p.interruptionEnded(shouldResume: false)  // the system says don't: leave the session alone
        XCTAssertEqual(s.events, [])
        p.interruptionBegan()
        try p.interruptionEnded(shouldResume: true)
        XCTAssertEqual(s.events, [.apply(.playing), .active(true, false)])
    }

    func testAConversationLeavesTheSessionToWebKitAndPutsItBackAsItWas() throws {
        let s = FakeSession()
        let p = AudioSessionPolicy(driver: s)
        try p.set(.playback)
        s.events.removeAll()
        try p.setConversation(true)
        XCTAssertEqual(s.events, [.active(false, true), .apply(.parked)])
        s.events.removeAll()
        try p.set(.playback)  // a reply meanwhile: the microphone's session is not interrupted
        try p.set(.idle)
        try p.set(.playback)
        XCTAssertEqual(s.events, [])
        try p.setConversation(false)
        XCTAssertEqual(s.events, [.apply(.playing), .active(true, false)])
        try p.setConversation(true)
        p.reset()  // the page reloaded or died
        s.events.removeAll()
        try p.set(.playback)
        XCTAssertEqual(s.events, [.apply(.playing), .active(true, false)])
    }
}
