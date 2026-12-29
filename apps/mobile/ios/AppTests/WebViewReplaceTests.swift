import TalosRelayCore
import UIKit
import XCTest

@testable import App

@MainActor
final class WebViewReplaceTests: XCTestCase {
    private func makeWindow() throws -> (SceneDelegate, UIWindow) {
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first, "no window scene")
        let window = UIWindow(windowScene: scene)
        let delegate = SceneDelegate()
        delegate.window = window
        return (delegate, window)
    }

    func testTheNewWebViewKeepsTheGuardsAndTheOldOneIsDetachedAndSilenced() throws {
        let (delegate, window) = try makeWindow()
        let first = TalosBridgeViewController()
        window.rootViewController = first
        window.makeKeyAndVisible()
        first.loadViewIfNeeded()
        try XCTSkipUnless(first.webView?.navigationDelegate is NavigationGate,
                          "no relay is configured in this build (run `pnpm --filter @talos-app/mobile cap:sync` with TALOS_RELAY_URL set)")
        let oldWebView = try XCTUnwrap(first.webView)

        delegate.replaceBridgeViewController()
        XCTAssertNil(oldWebView.superview, "the old web view is out of the window")
        XCTAssertNil(oldWebView.navigationDelegate, "and no longer drives anything")
        XCTAssertNil(oldWebView.uiDelegate)
        let second = try XCTUnwrap(window.rootViewController as? TalosBridgeViewController)
        XCTAssertFalse(second === first)
        second.loadViewIfNeeded()
        XCTAssertTrue(second.webView?.navigationDelegate is NavigationGate, "the guards are on the new view")
        XCTAssertTrue(second.webView?.uiDelegate is NavigationGate)
        window.isHidden = true
    }
}

final class PushTapReplaceTests: XCTestCase {

    private func center(at start: Date) -> (TalosPushCenter, Clock) {
        let c = TalosPushCenter()
        let clock = Clock(start)
        c.now = { clock.date }
        return (c, clock)
    }
    private final class Clock { var date: Date; init(_ d: Date) { date = d } }
    /// The center takes a tap through `deliver`, the way the notification delegate hands it over.
    private func deliverTap(_ c: TalosPushCenter, to sink: @escaping ([String: Any]) -> Bool) {
        c.deliver = sink
        c.tapped(["action": "open", "navigate": "/t/th_one"])
    }

    func testTwoSwapsBeforeAPageTakesTheTapGiveItOnce() {
        let (c, _) = center(at: Date(timeIntervalSince1970: 1_000))
        deliverTap(c) { _ in true }
        c.requeueRecentlyDelivered()
        c.requeueRecentlyDelivered()
        var new = 0
        c.deliver = { _ in new += 1; return true }
        c.flush()
        XCTAssertEqual(new, 1)
    }

    func testATapStillWaitingIsNotOverwrittenByAnOlderOne() {
        let (c, _) = center(at: Date(timeIntervalSince1970: 1_000))
        deliverTap(c) { _ in true }
        c.deliver = { _ in false } // the page cannot take taps yet
        c.tapped(["action": "approve", "navigate": "/card/c_new"])
        c.requeueRecentlyDelivered()
        var got: [String] = []
        c.deliver = { got.append($0["navigate"] as? String ?? ""); return true }
        c.flush()
        XCTAssertEqual(got, ["/card/c_new"])
    }
}
