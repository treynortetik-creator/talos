import AVFoundation
import TalosAudioCore
import XCTest

@testable import App

/// Item 6b: the plugin reads iOS's real interruption notice (AVFoundation's own keys and raw values, no copies) into the event
/// the page gets. Anything it cannot read is dropped, never guessed as "resume".
final class TalosAudioInterruptionTests: XCTestCase {
    private func info(_ type: AVAudioSession.InterruptionType?, _ options: AVAudioSession.InterruptionOptions? = nil)
        -> [AnyHashable: Any]
    {
        var d: [AnyHashable: Any] = [:]
        if let type { d[AVAudioSessionInterruptionTypeKey] = type.rawValue }
        if let options { d[AVAudioSessionInterruptionOptionKey] = options.rawValue }
        return d
    }

    func testBegan() {
        XCTAssertEqual(TalosAudioPlugin.interruption(from: info(.began)), .began)
    }

    func testEndedWithShouldResume() {
        XCTAssertEqual(TalosAudioPlugin.interruption(from: info(.ended, .shouldResume)), .ended(shouldResume: true))
    }

    func testEndedWithoutTheOptionDoesNotResume() {
        XCTAssertEqual(TalosAudioPlugin.interruption(from: info(.ended)), .ended(shouldResume: false))
        XCTAssertEqual(TalosAudioPlugin.interruption(from: info(.ended, [])), .ended(shouldResume: false))
    }

    func testAnUnreadableNoticeIsDropped() {
        XCTAssertNil(TalosAudioPlugin.interruption(from: nil))
        XCTAssertNil(TalosAudioPlugin.interruption(from: info(nil)))
        XCTAssertNil(TalosAudioPlugin.interruption(from: [AVAudioSessionInterruptionTypeKey: "began"]))
        XCTAssertNil(TalosAudioPlugin.interruption(from: [AVAudioSessionInterruptionTypeKey: UInt(99)]))
    }

    private final class QuietSession: AudioSessionDriving {
        var calls = 0
        func apply(_ config: SessionConfig) throws { calls += 1 }
        func setActive(_ active: Bool, notifyOthers: Bool) throws { calls += 1 }
    }

    func testThePostedNotificationReachesThePageWithTheResumeFlag() throws {
        // The NotificationCenter path the plugin observes, posted by hand on a private center (the simulator cannot raise a call).
        let policy = AudioSessionPolicy(driver: QuietSession())
        try policy.set(.playback)
        let heard = expectation(description: "page told")
        heard.expectedFulfillmentCount = 2
        let lock = NSLock()
        var got: [NSDictionary] = []
        policy.onInterruption = { event in
            lock.withLock { got.append(event.payload as NSDictionary) }
            heard.fulfill()
        }
        let center = NotificationCenter()
        let observer = TalosAudioPlugin.observeInterruptions(
            center: center, policy: policy, queue: DispatchQueue(label: "talos-test.audio"))
        defer { center.removeObserver(observer) }
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: info(.began))
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: info(.ended, .shouldResume))
        center.post(name: AVAudioSession.interruptionNotification, object: nil, userInfo: info(nil))  // dropped
        wait(for: [heard], timeout: 5)
        lock.withLock {
            XCTAssertEqual(got, [["phase": "began"], ["phase": "ended", "shouldResume": true]])
        }
    }
}
