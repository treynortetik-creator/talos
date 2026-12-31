import XCTest
@testable import BridgeGuard

/// One shared trust reference reaches every guarded site, and the state it holds decides each of them. Time comes from an
/// injected clock, so the 24-hour limit and the page's pacing are tested without waiting.
final class RelayTrustTests: XCTestCase {
    let guardian = BridgeGuard(relayURL: URL(string: "https://relay.example.test")!)!
    let relay = Origin(scheme: "https", host: "relay.example.test", port: 0)
    let page = URL(string: "https://relay.example.test/threads")!
    let t0 = Date(timeIntervalSince1970: 1_000_000)
    let hour: TimeInterval = 3600

    final class Clock {
        var now: Date
        init(_ d: Date) { now = d }
    }

    private func trust(_ state: RelayTrustState = .pass, last: Date?, _ clock: Clock) -> RelayTrust {
        RelayTrust(state, lastVerified: last, now: { clock.now })
    }

    func testEveryGuardedDecisionRefusesWhenNotPass() {
        let states: [RelayTrustState] = [
            .unverified(lastVerified: t0, reason: .network), .failed(reason: "bad_sig"), .hardBlock(lastVerified: nil),
        ]
        for state in states {
            XCTAssertFalse(guardian.allowsPluginCall(isMainFrame: true, frameOrigin: relay, pageURL: page, trust: state), "\(state)")
            XCTAssertFalse(guardian.allowsPromptChannel(isMainFrame: true, frameOrigin: relay, pageURL: page, trust: state), "\(state)")
            XCTAssertEqual(guardian.devicePermission(isMainFrame: true, frameOrigin: relay, pageURL: page, trust: state), .deny, "\(state)")
        }
        XCTAssertTrue(guardian.allowsPluginCall(isMainFrame: true, frameOrigin: relay, pageURL: page, trust: .pass))
        XCTAssertEqual(guardian.devicePermission(isMainFrame: true, frameOrigin: relay, pageURL: page, trust: .pass), .grant)
    }

    func testOnlyWhatAStartingPageAsksWaitsForTheFirstCheck() {
        func waits(_ plugin: String, _ method: String, _ options: [String: Any] = [:], reason: UnverifiedReason = .checking) -> Bool {
            guardian.waitsForFirstCheck(
                body: ["pluginId": plugin, "methodName": method, "options": options], isMainFrame: true, frameOrigin: relay, pageURL: page,
                trust: .unverified(lastVerified: t0, reason: reason))
        }
        XCTAssertTrue(waits("TalosRelay", "macInfo"))
        XCTAssertFalse(waits("TalosRelay", "macInfo", reason: .network), "only while the check runs")
        XCTAssertTrue(waits("TalosPush", "register", ["prompt": false]))
        XCTAssertFalse(waits("TalosPush", "register", ["prompt": true]))
        XCTAssertFalse(waits("TalosPush", "register", ["prompt": 0]))
        XCTAssertFalse(waits("TalosPush", "register"))
        for (plugin, method) in [("TalosRelay", "openAddRelay"), ("TalosPush", "clearGrant"), ("TalosPush", "claimApprove"), ("TalosShare", "macInfo")] {
            XCTAssertFalse(waits(plugin, method), "\(plugin).\(method)")
        }
        for (method, keep) in [("getStatus", true), ("setKey", false), ("clear", false)] {
            XCTAssertEqual(guardian.waitsForMacCheck(
                body: ["pluginId": "TalosWidgets", "methodName": method], isMainFrame: true, frameOrigin: relay, pageURL: page,
                trust: .unverified(lastVerified: t0, reason: .macOffline)), keep, method)
        }
    }

    func testHardBlockAt24HoursFromTheLastVerifiedNotFromPairing() {
        let clock = Clock(t0)
        let t = trust(last: t0, clock)
        t.markUnverified(.network)
        clock.now = t0.addingTimeInterval(24 * hour - 1)
        XCTAssertEqual(t.state, .unverified(lastVerified: t0, reason: .network), "one second inside the window")
        clock.now = t0.addingTimeInterval(24 * hour)
        XCTAssertEqual(t.state, .hardBlock(lastVerified: t0), "exactly 24 hours counts as expired")
        // A pass renews it, and the window counts from that pass.
        t.markPass()
        XCTAssertEqual(t.state, .pass)
        clock.now = t0.addingTimeInterval(24 * hour + 23 * hour)
        t.markUnverified(.network)
        XCTAssertEqual(t.state, .unverified(lastVerified: t0.addingTimeInterval(24 * hour), reason: .network))
        clock.now = t0.addingTimeInterval(48 * hour)
        XCTAssertEqual(t.state, .hardBlock(lastVerified: t0.addingTimeInterval(24 * hour)))
    }

    func testFailIsStickyAndNoPassOrUnverifiedUndoesIt() {
        let clock = Clock(t0)
        let t = trust(last: t0, clock)
        t.markFailed("wrong_fp")
        XCTAssertEqual(t.state, .failed(reason: "wrong_fp"))
        t.markPass()
        t.markUnverified(.network)
        XCTAssertEqual(t.state, .failed(reason: "wrong_fp"))
        XCTAssertEqual(t.lastVerifiedAt, t0, "a failed check does not touch the time")
    }

    func testThePageNeedsA30SecondGapButNativeTriggersDoNot() {
        var s = AttestSchedule()
        XCTAssertTrue(s.begin(at: t0, fromPage: false))
        s.end()
        XCTAssertFalse(s.begin(at: t0.addingTimeInterval(29.9), fromPage: true), "inside the gap")
        XCTAssertTrue(s.begin(at: t0.addingTimeInterval(1), fromPage: false), "a foreground check is not paced by the page's gap")
        s.end()
        XCTAssertTrue(s.begin(at: t0.addingTimeInterval(31.1), fromPage: true))
    }
}
