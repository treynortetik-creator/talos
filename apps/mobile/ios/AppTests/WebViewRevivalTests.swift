import UIKit
import WebKit
import XCTest

@testable import App

/// The resume decision, without a web process: a page that is dead or stuck on return to the front is brought back, once; a live,
/// slow or busy one is left alone.
@MainActor
final class WebViewRevivalTests: XCTestCase {
    /// Every effect recorded; the test answers the pings itself. Closures hold the rig weakly, so it is freed with the test.
    @MainActor
    private final class Rig {
        var hasPage = true
        var busy = false
        var active = true
        var pings: [(timeout: TimeInterval, done: (PagePulse) -> Void)] = []
        var hops: [() -> Void] = []
        var reloads = 0
        var rebuilds = 0
        private(set) var revival: WebViewRevival!
        init() {
            revival = WebViewRevival(
                hasPage: { [unowned self] in hasPage }, isBusy: { [unowned self] in busy }, isActive: { [unowned self] in active },
                ping: { [unowned self] t, d in pings.append((t, d)) }, hop: { [unowned self] in hops.append($0) },
                after: { _, _ in }, waiting: { _ in },
                reload: { [unowned self] in reloads += 1 }, rebuild: { [unowned self] in rebuilds += 1 })
        }
        /// Answers the n-th ping; a missing ping is a failed test, not a crash.
        func answer(_ n: Int, _ pulse: PagePulse, file: StaticString = #filePath, line: UInt = #line) {
            guard pings.indices.contains(n) else { return XCTFail("no ping \(n) was asked", file: file, line: line) }
            pings[n].done(pulse)
        }
        /// Runs what was deferred one run-loop turn.
        func turn() {
            let run = hops
            hops = []
            run.forEach { $0() }
        }
    }

    func testASlowPageThatAnswersTheSecondAskIsLeftAlone() {
        let r = Rig()
        r.revival.appDidForeground()
        r.answer(0, .silent)
        XCTAssertEqual(r.rebuilds, 0, "one silence is a page that is busy waking up")
        XCTAssertEqual(r.pings.map(\.timeout), [WebViewRevival.firstTimeout, WebViewRevival.secondTimeout], "the second ask gets more time")
        r.answer(1, .answered)
        XCTAssertEqual(r.reloads + r.rebuilds, 0)
    }

    func testAPageSilentTwiceGetsANewWebView() {
        let r = Rig()
        r.revival.appDidForeground()
        r.answer(0, .silent); r.answer(1, .silent)
        XCTAssertEqual(r.rebuilds, 1, "a load would queue behind the stuck process")
        XCTAssertEqual(r.reloads, 0)
    }

    func testAPageWhoseProcessIsGoneIsReloadedAfterOneTurnWhenNothingLoads() {
        let r = Rig()
        r.revival.appDidForeground()
        r.answer(0, .failed)
        XCTAssertEqual(r.reloads, 0, "Capacitor's own reload gets the first turn")
        r.turn()
        XCTAssertEqual(r.reloads, 1)
        XCTAssertEqual(r.rebuilds, 0)
    }

    func testAPageThatStaysDeadIsActedOnOncePerForegroundNotInALoop() {
        let r = Rig()
        r.revival.appDidForeground(); r.answer(0, .failed); r.turn()
        XCTAssertEqual(r.reloads, 1)
        XCTAssertEqual(r.pings.count, 1, "the reload does not start another check")
        r.revival.appDidForeground(); r.answer(1, .failed); r.turn()
        XCTAssertEqual(r.reloads, 2, "the next foreground is a new chance")
    }
}
