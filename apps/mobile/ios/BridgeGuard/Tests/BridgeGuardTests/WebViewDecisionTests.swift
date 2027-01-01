import XCTest
@testable import BridgeGuard

/// The answers the web view's native hooks hand to WebKit: device permission, the cookie prompt channel, and new windows.
final class WebViewDecisionTests: XCTestCase {
    let guardian = BridgeGuard(relayURL: URL(string: "https://relay.example.test")!)!
    let relay = Origin(scheme: "https", host: "relay.example.test", port: 0)
    let page = URL(string: "https://relay.example.test/threads")!
    let mediaPage = URL(string: "https://relay.example.test/media/x.html")!

    func testDevicePermissionAndTheCookiePromptFollowThePluginCallRule() {
        XCTAssertEqual(guardian.devicePermission(isMainFrame: true, frameOrigin: relay, pageURL: page, trust: .pass), .grant)
        XCTAssertTrue(guardian.allowsPromptChannel(isMainFrame: true, frameOrigin: relay, pageURL: page, trust: .pass))
        // an iframe of agent-written HTML on the same origin, and a /media/ page
        for (main, url) in [(false, page), (true, mediaPage)] {
            XCTAssertEqual(guardian.devicePermission(isMainFrame: main, frameOrigin: relay, pageURL: url, trust: .pass), .deny, "\(url)")
            XCTAssertFalse(guardian.allowsPromptChannel(isMainFrame: main, frameOrigin: relay, pageURL: url, trust: .pass), "\(url)")
        }
    }

    func testTheMicrophoneIsOnlyForTheHandsFreePageOfTheVerifiedRelay() {
        func asks(_ address: String, only: Bool = true, main: Bool = true, frame: Origin? = nil, top: Origin? = nil, trust: RelayTrustState = .pass) -> Bool {
            guardian.allowsMicrophone(
                microphoneOnly: only, isMainFrame: main, frameOrigin: frame ?? relay, origin: top ?? relay, pageURL: URL(string: address), trust: trust)
        }
        let talk = "https://relay.example.test/hands-free?chat=a"
        XCTAssertTrue(asks(talk))
        XCTAssertFalse(asks(talk, only: false), "the camera, or both")
        XCTAssertFalse(asks(talk, main: false))
        let other = Origin(scheme: "https", host: "other.example.test", port: 0)
        XCTAssertFalse(asks(talk, frame: other))
        XCTAssertFalse(asks(talk, top: other))
        XCTAssertFalse(asks(talk, trust: .unverified(lastVerified: nil, reason: .network)))
        for path in ["/", "/hands-free/", "/Hands-free", "/hands%2Dfree", "/t/hands-free", "/media/hands-free"] {
            XCTAssertFalse(asks("https://relay.example.test" + path), path)
        }
    }

    func testNewWindowsGoToSafariOrTheViewerAndNeverLaunchAnotherApp() {
        func act(_ s: String?, trusted: Bool = true) -> BridgeGuard.PopupAction {
            guardian.popupAction(url: s.flatMap { URL(string: $0) }, sourceIsTrusted: trusted)
        }
        XCTAssertEqual(act("https://other.example.test/a"), .openInBrowser)
        XCTAssertEqual(act("http://other.example.test/a"), .openInBrowser)
        XCTAssertEqual(act("https://relay.example.test/media/x.html"), .showMedia)
        XCTAssertEqual(act("https://relay.example.test/threads"), .openInBrowser)
        for refused in ["tel:5550100", "sms:5550100", "javascript:alert(1)", "data:text/html,hi", "someapp://open?x=1", "facetime://a", "file:///etc/hosts"] {
            XCTAssertEqual(act(refused), .refuse, refused)
        }
        XCTAssertEqual(act(nil), .refuse)
    }

    func testMailOpensOnlyFromTheTrustedFrame() {
        XCTAssertEqual(guardian.popupAction(url: URL(string: "mailto:a@example.com"), sourceIsTrusted: true), .openMail)
        XCTAssertEqual(guardian.popupAction(url: URL(string: "mailto:a@example.com"), sourceIsTrusted: false), .refuse)
        XCTAssertEqual(guardian.popupAction(url: URL(string: "MAILTO:a@example.com"), sourceIsTrusted: false), .refuse)
    }
}
