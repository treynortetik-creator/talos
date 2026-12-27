import AppKit
import Foundation
import Testing
import WebKit
import TalosDesktopCore
@testable import TalosDesktop

/// A real WKWebView (never shown) with the relay origin faked by `loadHTMLString(baseURL:)`: no network. Needs
/// TALOS_GUI_TESTS=1 because it starts WebKit processes.
@MainActor
@Suite("WebWindow", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct WebWindowTests {
  let relay = RelayOrigin("https://relay.example.com")!

  func makeController() -> (WebController, () -> [WebToNative], () -> [URL]) {
    _ = NSApplication.shared
    let c = WebController()
    var got: [WebToNative] = []
    var opened: [URL] = []
    c.openExternal = { opened.append($0) }
    c.testHook = { got.append($0) }
    c.configure(relay: relay)
    c.prepare()
    return (c, { got }, { opened })
  }

  func pump(_ seconds: Double) async {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end { try? await Task.sleep(nanoseconds: 50_000_000) }
  }

  /// Waits (bounded) for `cond`; a loaded machine starves WebKit.
  func until(_ cond: () async -> Bool) async {
    for _ in 0..<200 {
      if await cond() { return }
      await pump(0.05)
    }
  }

  @Test func mainFrameMessagesArriveAndEverythingElseIsDropped() async throws {
    let (c, got, _) = makeController()
    let wv = try #require(c.webView)
    let post = { (type: String) in "window.webkit.messageHandlers.talos.postMessage({type:'\(type)',count:3})" }
    let html = """
      <html><body><script>
      \(post("badge"));
      window.webkit.messageHandlers.talos.postMessage({type:'badge',count:4,extra:1});
      window.webkit.messageHandlers.talos.postMessage({type:'nope'});
      window.webkit.messageHandlers.talos.postMessage({v:2,type:'badge',count:5});
      </script>
      <iframe sandbox="allow-scripts" srcdoc="<script>try{window.parent.webkit.messageHandlers.talos.postMessage({type:'badge',count:6})}catch(e){};window.webkit.messageHandlers.talos.postMessage({type:'badge',count:7})</script>"></iframe>
      </body></html>
      """
    wv.loadHTMLString(html, baseURL: URL(string: "https://relay.example.com/")!)
    // Wait for the one message that should arrive (bounded; a loaded machine starves WebKit), then let the dropped ones
    // have their chance to show up.
    await until { !got().isEmpty && !wv.isLoading }
    await pump(0.3)
    #expect(got() == [.badge(3)], "got \(got())")
  }

  /// The small window with the four words is in front, so the Talos window is not. A replaced page never answers a script: none is waited for.
  @Test(arguments: [false, true]) func aPageThatConnectsThisMacOrHoldsWordsIsReplacedOnlyAfterwards(saysSignedIn: Bool) async throws {
    let runs = MacSettingsBridge.agentRunsHere
    defer { MacSettingsBridge.agentRunsHere = runs }
    MacSettingsBridge.agentRunsHere = { false }
    let c = makeController().0, wv = try #require(c.webView)
    wv.loadHTMLString("<textarea></textarea>", baseURL: URL(string: "https://relay.example.com/enroll")!)
    await until { !wv.isLoading && wv.url?.path == "/enroll" }
    c.nativeMessage(.ready(signedIn: true, features: []))
    MacSettingsBridge.agentRunsHere = { true }
    c.followAgentPlace(atStart: saysSignedIn)
    await pump(0.2)
    try #require(c.webView === wv, "replaced while it connects this Mac")
    wv.evaluateJavaScript("history.replaceState(null, '', '/'); document.querySelector('textarea').value = 'half'", completionHandler: nil)
    await until { wv.url?.path == "/" }
    c.nativeMessage(.modalView(TerminalViewRect(x: 0, y: 0, width: 800, height: 600), composer: false))
    for _ in 0..<1200 { c.followAgentPlace() }  // the start question stays open for 20 minutes of looks
    await pump(0.2)
    #expect(c.webView === wv && c.connectingThisMac, "a dialog is open; no look uses the chance up")
    c.nativeMessage(.modalView(nil, composer: false))
    c.followAgentPlace()
    await pump(0.2)
    #expect(c.webView === wv && c.connectingThisMac, "a half-written message; the first look is not used up")
    wv.evaluateJavaScript("document.querySelector('textarea').value = ''", completionHandler: nil)
    await until { c.followAgentPlace(); return c.webView !== wv }
    #expect(c.webView?.configuration.applicationNameForUserAgent?.hasSuffix(",mac-settings") == true && !c.followAgentPlace() && !c.connectingThisMac)
  }

  @Test func nativeToWebReachesTheTopFrameOnly() async throws {
    let (c, _, _) = makeController()
    let wv = try #require(c.webView)
    let html = """
      <html><body><script>
      window.talosNative = { receive: function (j) { window.__got = j } };
      </script><iframe id="f" srcdoc="<script>window.talosNative = { receive: function (j) { window.__got = j } }</script>"></iframe></body></html>
      """
    wv.loadHTMLString(html, baseURL: URL(string: "https://relay.example.com/")!)
    await until { !wv.isLoading }
    c.deliverForTest(.navigate(path: "/t/general"))
    await until { (try? await wv.evaluateJavaScript("typeof window.__got")) as? String == "string" }
    await pump(0.2)
    let top = try await wv.evaluateJavaScript("window.__got") as? String
    let inner = try await wv.evaluateJavaScript("document.getElementById('f').contentWindow.__got") as? String
    #expect(top == #"{"path":"\/t\/general","type":"navigate"}"# || top == #"{"path":"/t/general","type":"navigate"}"#, "top: \(top ?? "nil")")
    #expect(inner == nil)
  }

  /// The page's reply numbering lives in its sessionStorage, which a replaced web view starts empty: `onPageReplaced` tells the companion's
  /// ledger, once, on the first `ready` after `replaceWebView`, and never on an ordinary `ready` (a reload keeps the numbering).
  @Test func onPageReplacedFiresOnceOnTheFirstReadyAfterAReplaceAndNotOnAnOrdinaryReady() async throws {
    let (c, _, _) = makeController()
    var told = 0
    c.onPageReplaced = { told += 1 }
    c.nativeMessage(.ready(signedIn: true, features: []))
    #expect(told == 0, "an ordinary ready")
    c.replaceWebViewForTest()
    #expect(told == 0, "not until the new page says ready")
    c.nativeMessage(.ready(signedIn: true, features: []))
    #expect(told == 1)
    c.nativeMessage(.ready(signedIn: true, features: []))
    #expect(told == 1, "the next ready is an ordinary one again")
  }

  /// The mapping alone: no page, no window. WebKit's two "the page is gone" errors are `lost`, every other error is `notTaken`.
  @Test func aScriptThatFailsBecauseItsPageIsGoneIsLostAndAnyOtherFailureIsNotTaken() {
    func failure(_ code: WKError.Code, domain: String = WKError.errorDomain) -> Result<Any, Error> {
      .failure(NSError(domain: domain, code: code.rawValue))
    }
    #expect(WebController.ackOutcome(failure(.webContentProcessTerminated)) == .lost)
    #expect(WebController.ackOutcome(failure(.webViewInvalidated)) == .lost)
    #expect(WebController.ackOutcome(failure(.javaScriptExceptionOccurred)) == .notTaken, "the page ran and threw")
    #expect(WebController.ackOutcome(failure(.webContentProcessTerminated, domain: NSURLErrorDomain)) == .notTaken, "same number, not WebKit's")
    #expect(WebController.ackOutcome(.success(NSNumber(value: true))) == .taken)
    #expect(WebController.ackOutcome(.success(NSNumber(value: 1))) == .notTaken, "the number 1 is not the page saying yes")
    #expect(WebController.ackOutcome(.success("true")) == .notTaken)
  }

  /// The page's Start again is answered only while the page is signed out: a signed-in window has nothing to pair.
  @Test func startAgainIsAnsweredOnlyForASignedOutPage() {
    let (c, _, _) = makeController()
    var asked = 0
    NewPairCodeRoute.asked = { asked += 1 }
    defer { NewPairCodeRoute.asked = nil }
    c.nativeMessage(.ready(signedIn: false, features: []))
    c.nativeMessage(.newPairCode)
    #expect(asked == 1)
    c.nativeMessage(.ready(signedIn: true, features: []))
    c.nativeMessage(.newPairCode)
    #expect(asked == 1, "a signed-in page makes no new code")
  }
}

/// A web view whose script answers on a schedule: each entry is one `evaluateJavaScript` call, true = answers, false = never.
@MainActor
final class ScriptedWebView: WKWebView {
  var answers: [Bool] = []
  var calls = 0
  override func evaluateJavaScript(_ js: String, completionHandler: (@MainActor @Sendable (Any?, (any Error)?) -> Void)? = nil) {
    let answer = calls < answers.count ? answers[calls] : false
    calls += 1
    if answer { completionHandler?(1, nil) }
  }
}

@MainActor
@Suite("WebWindow watchdog (#1868)", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct WebWindowWatchdogTests {
  func rig(answers: [Bool]) -> (WebController, ScriptedWebView, () -> [WKWebView]) {
    _ = NSApplication.shared
    let c = WebController()
    c.configure(relay: RelayOrigin("https://relay.example.com")!)
    c.prepare()
    let wv = ScriptedWebView(frame: .zero, configuration: WKWebViewConfiguration())
    wv.answers = answers
    c.useWebViewForTest(wv, windowVisible: true)
    var retired: [WKWebView] = []
    c.retireWebView = { retired.append($0) }
    c.hangSleep = { _ in }  // no real waiting: the judge's two windows pass at once
    return (c, wv, { retired })
  }

  @Test func aPageThatMissesTheFirstCheckAndAnswersTheSecondIsNotReplaced() async {
    let (c, wv, retired) = rig(answers: [false, true])
    await c.heartbeatForTest()
    #expect(wv.calls == 2)
    #expect(retired().isEmpty)
    #expect(c.currentWebViewForTest === wv)
  }

  @Test func aPageDeadOnBothChecksIsReplacedAndTheOldViewIsTornDown() async {
    let (c, wv, retired) = rig(answers: [false, false])
    await c.heartbeatForTest()
    #expect(retired().count == 1 && retired().first === wv, "the old view is retired exactly once")
    #expect(c.currentWebViewForTest !== wv)
  }

  @Test func onlyTheCurrentViewIsHeardByTheBridge() {
    let (c, wv, _) = rig(answers: [])
    #expect(c.isCurrentView(wv))
    #expect(!c.isCurrentView(nil))
    c.replaceWebViewForTest()
    #expect(!c.isCurrentView(wv), "a retired page can no longer set pageReady or signedIn")
    #expect(c.isCurrentView(c.currentWebViewForTest))
  }
}
