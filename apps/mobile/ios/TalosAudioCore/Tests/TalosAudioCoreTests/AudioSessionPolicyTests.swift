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
}
