import XCTest
@testable import TalosAudioCore

final class FakeNowPlaying: NowPlayingDriving {
    enum Event: Equatable { case publish(NowPlayingInfo), withdraw, enable(Set<RemoteAction>) }
    var events: [Event] = []
    func publish(_ info: NowPlayingInfo) { events.append(.publish(info)) }
    func withdraw() { events.append(.withdraw) }
    func enable(_ actions: Set<RemoteAction>) { events.append(.enable(actions)) }
}

final class NowPlayingTests: XCTestCase {
    private func make() -> (NowPlayingController, FakeNowPlaying, Box) {
        let d = FakeNowPlaying()
        let c = NowPlayingController(driver: d)
        let box = Box()
        c.emit = { box.got.append(Got(action: $0, position: $1)) }
        return (c, d, box)
    }
    struct Got: Equatable { var action: String; var position: Double? }
    final class Box: @unchecked Sendable { var got: [Got] = [] }

    func testSetPublishesTitleDurationPositionRateAndEnablesOnlyAskedActions() {
        let (c, d, _) = make()
        c.set(title: "Weekly report", artist: "Talos", duration: 720, position: 30, rate: 1.5,
              actions: ["play", "pause", "seekbackward", "seekforward", "bogus"])
        XCTAssertEqual(d.events, [
            .publish(NowPlayingInfo(title: "Weekly report", artist: "Talos", duration: 720, position: 30, rate: 1.5)),
            .enable([.play, .pause, .seekbackward, .seekforward]),
        ])
    }

    func testClearWithdrawsInfoAndTurnsEveryCommandOff() {
        let (c, d, _) = make()
        c.set(title: "T", artist: "A", duration: 60, position: 0, rate: 1, actions: ["play", "pause"])
        d.events.removeAll()
        c.clear()
        XCTAssertEqual(d.events, [.withdraw, .enable([])])
        XCTAssertEqual(c.enabledActions, [])
        d.events.removeAll()
        c.clear() // a second clear is a no-op, not a second withdraw
        XCTAssertEqual(d.events, [])
    }

    func testCommandsReachThePageOnlyWhenAskedForAndPublished() {
        let (c, _, box) = make()
        XCTAssertFalse(c.handle(.play)) // nothing published yet
        c.set(title: "T", artist: "A", duration: 60, position: 0, rate: 1, actions: ["play", "seekto"])
        XCTAssertTrue(c.handle(.play))
        XCTAssertFalse(c.handle(.pause)) // the page did not register pause
        XCTAssertTrue(c.handle(.seekto, position: 42))
        XCTAssertFalse(c.handle(.seekto, position: .nan))
        XCTAssertFalse(c.handle(.seekto, position: -1))
        XCTAssertEqual(box.got, [Got(action: "play", position: nil), Got(action: "seekto", position: 42)])
        c.clear()
        XCTAssertFalse(c.handle(.play)) // a command after clear() goes nowhere
        XCTAssertEqual(box.got.count, 2)
    }

}
