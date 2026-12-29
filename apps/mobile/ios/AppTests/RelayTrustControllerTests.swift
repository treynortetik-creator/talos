import BridgeGuard
import Capacitor
import TalosRelayCore
import UIKit
import WebKit
import XCTest

@testable import App

/// The real shell with a stub in place of the network: what the owner sees and what native code may do, in every trust state.
@MainActor
final class RelayTrustControllerTests: XCTestCase {
    private let id = "r_abcdefghijklmnopqrst"
    private let fp = String(repeating: "A", count: 43)
    private var savedRuntime: (@MainActor () -> RelayRuntime)!
    private var savedAttester: (@MainActor () -> AttestRunning)!
    private var savedAppState: (@MainActor () -> UIApplication.State)!
    private var savedPause: ((TimeInterval) async -> Void)!
    private var savedScheduler: ((TimeInterval, @escaping @MainActor () async -> Void) -> () -> Void)!
    private var stub: StubAttester!
    private var window: UIWindow?

    private struct NoStores: RelayDataStoreAccess {
        func identifiers() async -> [UUID] { [] }
        func remove(_ id: UUID) async -> Bool { true }
        func clearDefault() async {}
    }

    override func setUp() {
        super.setUp()
        savedRuntime = TalosBridgeViewController.runtime
        savedAttester = TalosBridgeViewController.attester
        savedAppState = TalosBridgeViewController.applicationState
        savedPause = TalosBridgeViewController.resumePause
        savedScheduler = TalosBridgeViewController.retryScheduler
        // No second to wait after a resume and no real timer for a retry: nothing in these tests depends on the wall clock.
        TalosBridgeViewController.resumePause = { _ in }
        let timer = FakeRetryTimer()
        TalosBridgeViewController.retryScheduler = { timer.schedule($0, $1) }
        // In front, whatever the simulator host is doing: the watchdog tests below do not depend on the machine.
        TalosBridgeViewController.applicationState = { .active }
        stub = StubAttester(.verdict(.pass))
        let s = stub!
        TalosBridgeViewController.attester = { s }
    }

    override func tearDown() {
        window?.isHidden = true
        window = nil
        TalosBridgeViewController.runtime = savedRuntime
        TalosBridgeViewController.attester = savedAttester
        TalosBridgeViewController.applicationState = savedAppState
        TalosBridgeViewController.resumePause = savedPause
        TalosBridgeViewController.retryScheduler = savedScheduler
        super.tearDown()
    }

    private func spin(_ seconds: TimeInterval = 0.05) { RunLoop.current.run(until: Date(timeIntervalSinceNow: seconds)) }

    private func waitFor(_ what: String, timeout: TimeInterval = 5, _ cond: () -> Bool, file: StaticString = #filePath, line: UInt = #line) {
        let until = Date(timeIntervalSinceNow: timeout)
        while !cond(), Date() < until { spin(0.02) }
        XCTAssertTrue(cond(), "timed out: \(what)", file: file, line: line)
    }

    /// A phone paired to https://mine.example.com. `verified` is the time of its last passing attest (nil: never).
    @discardableResult
    private func pair(verified: Date? = Date().addingTimeInterval(-3600)) throws -> RelayStore {
        let s = RelayStore(backing: InMemoryKeychain())
        try s.add(RelayProfile(
            id: id, origin: URL(string: "https://mine.example.com")!, kind: .self, label: "mine.example.com", bridgeFp: fp, deviceId: "",
            dataStoreId: UUID(), addedAt: Date(timeIntervalSince1970: 1000), lastVerifiedAt: verified)!)
        TalosBridgeViewController.runtime = { RelayRuntime(store: { s }, dataStores: NoStores(), allowBuildTime: false) }
        return s
    }

    private func show(firstPage: URL? = nil) throws -> TalosBridgeViewController {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first, "no window scene")
        let w = UIWindow(windowScene: scene)
        window = w
        let controller = TalosBridgeViewController()
        controller.firstPage = firstPage
        w.rootViewController = controller
        w.makeKeyAndVisible()
        controller.loadViewIfNeeded()
        return controller
    }

    private func settled(_ c: TalosBridgeViewController) {
        waitFor("the first check answers") { c.relayContext?.trust.settled == true }
    }

    private func relayPage(_ controller: TalosBridgeViewController, path: String = "/threads") {
        guard let web = controller.webView, let recorder = NavigationRecorder.attach(to: controller) else { return XCTFail("no gate on this web view") }
        // The navigation ends (finished, failed or cancelled by the gate) before anything is asserted about the page.
        XCTAssertFalse(recorder.load(web, "https://mine.example.com\(path)").timedOut, "the navigation never ended")
    }

    func testAMacCheckedTodayLoadsItsPageBesideTheCheckAndAWrongKeyEndsInTheBlockWithNothingBehindIt() throws {
        try pair()
        stub.holds = true
        let c = try show()
        waitFor("the check starts") { self.stub.isHeld }
        XCTAssertEqual(c.lastRelayLoad?.absoluteString, "https://mine.example.com")
        XCTAssertEqual(c.relayContext?.trust.allowsPageLoad, true)
        XCTAssertFalse(TalosPluginGate.allows(c.bridge), "read-only until the pass")
        stub.fallback = .verdict(.fail(.wrongFP))
        stub.release()
        waitFor("the red screen") { c.isShowingTrustBlock }
        waitFor("the blocked page is cleared") { (c.webView?.url?.absoluteString ?? "about:blank") == "about:blank" }
        XCTAssertFalse(c.isLaunchWatchdogRunning, "no offline page behind the block")
        XCTAssertFalse(c.isShowingTrustBanner)
        XCTAssertEqual(c.webView?.url?.absoluteString ?? "about:blank", "about:blank", "no page is left under the block")
        XCTAssertFalse(TalosPluginGate.allows(c.bridge))
    }

    func testNoEarlyPageAfterAWrongKeyWithoutARecentPassOrWithASetupCode() throws {
        let enroll = URL(string: "https://mine.example.com/enroll#01234567890123456789012345")!
        let hour: TimeInterval = 3600
        let cases: [(Date?, Bool, URL?)] = [
            (Date(timeIntervalSinceNow: -hour), true, nil), (Date(timeIntervalSinceNow: -25 * hour), false, nil),
            (Date(timeIntervalSinceNow: hour), false, nil), (Date(timeIntervalSinceNow: -hour), false, enroll),
        ]
        for (i, (verified, failed, page)) in cases.enumerated() {
            let s = try pair(verified: verified)
            let key = try XCTUnwrap(try s.active()?.keyId)
            _ = try s.update(keyId: key) { $0.attestFailed = failed }
            stub.holds = true
            let c = try show(firstPage: page)
            waitFor("the check starts") { self.stub.isHeld }
            XCTAssertNil(c.lastRelayLoad, "case \(i)")
            XCTAssertEqual(c.relayContext?.trust.allowsPageLoad, false, "case \(i)")
            stub.release()
            settled(c)
            window?.isHidden = true
        }
    }

    func testNavigationGateStopsTheFirstLoadUntilTheCheckPasses() throws {
        try pair(verified: nil)
        stub.holds = true
        let c = try show()
        waitFor("the check starts") { self.stub.isHeld }
        XCTAssertNil(c.lastRelayLoad, "no relay page is asked for while the check runs")
        let gate = try XCTUnwrap(c.webView?.navigationDelegate as? NavigationGate)
        let url = URL(string: "https://mine.example.com/threads")!
        let frame = FakeFrame.with(host: "mine.example.com", url: url)
        func decide() -> WKNavigationActionPolicy? {
            var out: WKNavigationActionPolicy?
            gate.webView(c.webView!, decidePolicyFor: FakeNavigationAction.with(url: url, source: frame, target: frame)) { out = $0 }
            return out
        }
        XCTAssertEqual(decide(), .cancel, "Capacitor's own first load, a reload and a link all stop here before the check answers")
        stub.release()
        waitFor("the page load starts") { c.lastRelayLoad != nil }
        XCTAssertNotEqual(decide(), .cancel)
    }


    func testTheSetupCodeIsLoadedOnlyAfterAPass() throws {
        try pair()
        let enroll = URL(string: "https://mine.example.com/enroll#01234567890123456789012345")!
        let c = try show(firstPage: enroll)
        waitFor("the load") { c.lastRelayLoad != nil }
        XCTAssertEqual(c.lastRelayLoad, enroll, "after a pass the page continues pairing")
    }

    func testAnUnverifiedRelayNeverGetsTheSetupCode() throws {
        try pair()
        stub.fallback = .unreachable(.macOffline)
        let enroll = URL(string: "https://mine.example.com/enroll#01234567890123456789012345")!
        let c = try show(firstPage: enroll)
        settled(c)
        XCTAssertEqual(c.lastRelayLoad?.absoluteString, "https://mine.example.com", "the ordinary start page, read-only, without the code")
        XCTAssertFalse(c.lastRelayLoad?.absoluteString.contains("0123456789") ?? false)
    }

    private func sites(_ trust: RelayTrust) throws -> (message: (String) -> Int, share: () -> Int, prompt: () -> String?, camera: () -> WKPermissionDecision, motion: () -> WKPermissionDecision) {
        let guardian = try XCTUnwrap(BridgeGuard(relayURL: URL(string: "https://mine.example.com")!))
        let page = URL(string: "https://mine.example.com/threads")!
        let web = WKWebView(frame: .zero)
        let frame = FakeFrame.with(host: "mine.example.com", url: page)
        let inner = SpyHandler()
        let guarded = GuardedMessageHandler(inner: inner, guardian: guardian, trust: trust)
        var shared = 0
        let share = ShareMediaMessageHandler(guardian: guardian, trust: trust) { _, _ in shared += 1 }
        let ui = SpyUI()
        let gate = NavigationGate(inner: ui, guardian: guardian, trust: trust, openOutside: { _ in }, showMedia: { _ in })
        let controller = WKUserContentController()
        return (
            { plugin in
                guarded.userContentController(controller, didReceive: FakeMessage.with(
                    body: ["pluginId": plugin, "methodName": "x", "callbackId": "1", "options": [String: Any]()], frame: frame, webView: web))
                return inner.received
            },
            {
                share.userContentController(controller, didReceive: FakeMessage.with(body: ["path": "/media/abc", "name": "a.png"], frame: frame, webView: web))
                return shared
            },
            {
                var out: String? = "unset"
                gate.webView(web, runJavaScriptTextInputPanelWithPrompt: "hello", defaultText: nil, initiatedByFrame: frame) { out = $0 }
                return out
            },
            {
                var out: WKPermissionDecision = .prompt
                gate.webView(web, requestMediaCapturePermissionFor: FakeOrigin.with(host: "mine.example.com"), initiatedByFrame: frame, type: .camera) { out = $0 }
                return out
            },
            {
                var out: WKPermissionDecision = .prompt
                gate.webView(web, requestDeviceOrientationAndMotionPermissionFor: FakeOrigin.with(host: "mine.example.com"), initiatedByFrame: frame) { out = $0 }
                return out
            })
    }

    func testEveryGuardedSiteDeliversOnPassAndRefusesInEveryOtherState() throws {
        let clock = ClockBox(Date(timeIntervalSince1970: 5_000_000))
        func make(_ setup: (RelayTrust) -> Void) -> RelayTrust {
            let t = RelayTrust(.pass, lastVerified: clock.now, now: { clock.now })
            setup(t)
            return t
        }
        // pass: every site delivers except the camera, which is always denied (voice input archived), so a refusal below is the state's doing for every other site
        let pass = try sites(make { $0.markPass() })
        XCTAssertEqual(pass.message("TalosRelay"), 1)
        XCTAssertEqual(pass.share(), 1)
        XCTAssertEqual(pass.prompt(), "ok")
        XCTAssertEqual(pass.camera(), .deny, "camera and microphone are refused even on a verified relay (voice input archived)")
        XCTAssertEqual(pass.motion(), .grant)

        let refused: [(String, RelayTrust)] = [
            ("unverified", make { $0.markUnverified(.macOffline) }),
            ("checking", RelayTrust(.unverified(lastVerified: clock.now, reason: .checking), lastVerified: clock.now, now: { clock.now })),
            ("failed", make { $0.markFailed("bad_sig") }),
            ("hard block", { () -> RelayTrust in
                let t = RelayTrust(.pass, lastVerified: clock.now, now: { clock.now })
                t.markUnverified(.network)
                clock.now = clock.now.addingTimeInterval(25 * 3600)
                return t
            }()),
        ]
        for (name, trust) in refused {
            let s = try sites(trust)
            XCTAssertEqual(s.message("TalosRelay"), 0, "bridge handler, \(name)")
            XCTAssertEqual(s.message("TalosPush"), 0, "bridge handler, push plugin, \(name)")
            XCTAssertEqual(s.share(), 0, "share handler, \(name)")
            XCTAssertNil(s.prompt(), "prompt channel, \(name)")
            XCTAssertEqual(s.camera(), .deny, "camera and microphone, \(name)")
            XCTAssertEqual(s.motion(), .deny, "motion, \(name)")
        }
    }

    final class ClockBox { var now: Date; init(_ d: Date) { now = d } }

    func testTheGatesFollowTheControllersTrustWhenItChangesAtRunTime() throws {
        try pair()
        let c = try show()
        settled(c)
        relayPage(c)
        XCTAssertTrue(TalosPluginGate.allows(c.bridge))
        let trust = try XCTUnwrap(c.relayContext?.trust)
        trust.markUnverified(.macOffline)
        XCTAssertFalse(TalosPluginGate.allows(c.bridge), "the same object, read at call time")
        trust.markPass()
        XCTAssertTrue(TalosPluginGate.allows(c.bridge))
        trust.markFailed("bad_sig")
        XCTAssertFalse(TalosPluginGate.allows(c.bridge))
    }

    func testAnExternalLinkLeavesTalosThroughTheSystemNeverAnInAppBrowser() {
        // the owner, 2026-11-20: a Google Docs link started a Google sign-in inside Talos (an in-app browser)
        let c = TalosBridgeViewController()
        var opened: [URL] = []
        c.openURL = { opened.append($0) }
        c.openOutside(URL(string: "https://docs.google.com/document/d/abc/edit")!)
        c.openOutside(URL(string: "https://drive.google.com/file/d/xyz/view")!)
        c.openOutside(URL(string: "javascript:alert(1)")!)
        XCTAssertEqual(opened.map(\.host), ["docs.google.com", "drive.google.com"], "web links go to the system; other schemes are refused")
        XCTAssertNil(c.presentedViewController, "no browser is presented inside Talos")
    }
}
