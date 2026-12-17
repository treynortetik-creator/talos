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

  func pump(_ seconds: Double = 1.2) async {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end { try? await Task.sleep(nanoseconds: 50_000_000) }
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
    for _ in 0..<60 where got().isEmpty { await pump(0.15) }
    await pump(0.6)
    #expect(got() == [.badge(3)], "got \(got())")
  }

  // The two gate tests that stood here loaded pages the navigation policy cancels, so no script ever ran. The review's
  // `aCspSandboxedTopLevelPageIsDropped` (real HTTP, real CSP header, proof the page ran) replaces them.

  @Test func aMediaMainFrameLoadGoesToTheBrowserAndNeverLoads() async throws {
    let (c, _, opened) = makeController()
    let wv = try #require(c.webView)
    wv.load(URLRequest(url: URL(string: "https://relay.example.com/media/x/page")!))
    await pump(2)
    #expect(opened() == [URL(string: "https://relay.example.com/media/x/page")!])
  }

  @Test func theUserAgentCarriesTheMarkAndTheHandlerExistsOnlyBecauseWeAddedIt() async throws {
    let (c, _, _) = makeController()
    let wv = try #require(c.webView)
    wv.loadHTMLString("<html></html>", baseURL: URL(string: "https://relay.example.com/")!)
    await pump()
    let ua = try await wv.evaluateJavaScript("navigator.userAgent") as? String
    #expect(ua?.contains(" TalosDesktop/") == true, "ua: \(ua ?? "nil")")
    let hasHandler = try await wv.evaluateJavaScript("typeof window.webkit.messageHandlers.talos.postMessage") as? String
    #expect(hasHandler == "function")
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
    await pump()
    c.deliverForTest(.navigate(path: "/t/general"))
    await pump(0.5)
    let top = try await wv.evaluateJavaScript("window.__got") as? String
    let inner = try await wv.evaluateJavaScript("document.getElementById('f').contentWindow.__got") as? String
    #expect(top == #"{"path":"\/t\/general","type":"navigate"}"# || top == #"{"path":"/t/general","type":"navigate"}"#, "top: \(top ?? "nil")")
    #expect(inner == nil)
  }

  /// Loads `receiver` as the page's `talosNative.receive` body (nil: no receiver at all), waits for the page to run, and says
  /// `ready`. `window.__got` holds every message the page was handed.
  func readyController(receiver: String?, ack: String? = nil) async throws -> (WebController, WKWebView) {
    let (c, _, _) = makeController()
    let wv = try #require(c.webView)
    let doors = [
      receiver.map { "receive: function (j) { window.__got.push(j); window.__doors.push('receive'); \($0) }" },
      ack.map { "receiveAck: function (j) { window.__got.push(j); window.__doors.push('receiveAck'); \($0) }" },
    ].compactMap { $0 }
    let install = doors.isEmpty ? "" : "window.talosNative = { \(doors.joined(separator: ", ")) };"
    wv.loadHTMLString("<html><body><script>window.__got = []; window.__doors = []; \(install)</script></body></html>", baseURL: URL(string: "https://relay.example.com/")!)
    var ran = false
    for _ in 0..<200 where !ran {
      await pump(0.05)
      ran = (try? await wv.evaluateJavaScript("Array.isArray(window.__got)")) as? Bool == true
    }
    try #require(ran, "the test page never ran")
    c.nativeMessage(.ready(signedIn: true, features: []))
    return (c, wv)
  }

  func acknowledged(_ c: WebController, _ m: NativeToWeb) async -> Bool {
    await withCheckedContinuation { k in c.sendAcknowledged(m) { k.resume(returning: $0 == .taken) } }
  }

  func doors(_ wv: WKWebView) async throws -> [String] {
    let all = try await wv.evaluateJavaScript("JSON.stringify(window.__doors)") as? String ?? "[]"
    return try #require(JSONSerialization.jsonObject(with: Data(all.utf8)) as? [String])
  }

  func handed(_ wv: WKWebView) async throws -> Int {
    try await wv.evaluateJavaScript("window.__got.length") as? Int ?? -1
  }

  @Test func sendAcknowledgedIsTrueOnlyWhenThePageReturnsTrue() async throws {
    let (c, wv) = try await readyController(receiver: "return true")
    #expect(await acknowledged(c, .compose(threadId: "work", text: "hello")))
    #expect(try await handed(wv) == 1)
  }

  @Test func sendAcknowledgedWaitsForAPromiseTheReceiverReturns() async throws {
    let (c, wv) = try await readyController(receiver: "return Promise.resolve(true)")
    #expect(await acknowledged(c, .compose(threadId: "work", text: "hello")))
    #expect(try await handed(wv) == 1)
    let (c2, wv2) = try await readyController(receiver: "return new Promise(function (r) { window.__answer = r })")
    var answered: WebController.AckOutcome?
    c2.sendAcknowledged(.compose(threadId: "work", text: "hello")) { answered = $0 }
    for _ in 0..<200 where try await handed(wv2) == 0 { await pump(0.05) }
    #expect(answered == nil, "no answer while the promise is pending")
    _ = try? await wv2.evaluateJavaScript("window.__answer(true)")
    for _ in 0..<200 where answered == nil { await pump(0.05) }
    #expect(answered == .taken)
  }

  @Test func aNewerPageIsAskedThroughReceiveAckAndAnOlderMacAppStillGetsAPlainTrueFromReceive() async throws {
    // The page the web app installs: `receive` is a plain boolean, `receiveAck` a promise. A Mac app that only knows
    // `receive` evaluates it with evaluateJavaScript, which fails on a promise and would report a stored message as not taken.
    let (c, wv) = try await readyController(receiver: "return true", ack: "return Promise.resolve(true)")
    #expect(await acknowledged(c, .compose(threadId: "work", text: "hello")))
    #expect(try await doors(wv) == ["receiveAck"])
    let old = try await wv.evaluateJavaScript(try #require(NativeToWeb.compose(threadId: "work", text: "again").javascript()))
    #expect((old as? NSNumber).map { CFGetTypeID($0) == CFBooleanGetTypeID() && $0.boolValue } == true, "old Mac, new page: \(String(describing: old))")
    #expect(try await doors(wv) == ["receiveAck", "receive"])
  }

  @Test func anOlderPageWithOnlyReceiveIsStillAcknowledged() async throws {
    let (c, wv) = try await readyController(receiver: "return true")
    #expect(await acknowledged(c, .compose(threadId: "work", text: "hello")))
    #expect(try await doors(wv) == ["receive"])
  }

  @Test func aPendingAcknowledgementEndsAsFalseWhenThePageIsReplaced() async throws {
    let (c, wv) = try await readyController(receiver: "return new Promise(function (r) { window.__answer = r })")
    var answers: [WebController.AckOutcome] = []
    c.sendAcknowledged(.compose(threadId: "work", text: "hello")) { answers.append($0) }
    for _ in 0..<200 where try await handed(wv) == 0 { await pump(0.05) }
    #expect(answers.isEmpty)
    wv.loadHTMLString("<html><body>next</body></html>", baseURL: URL(string: "https://relay.example.com/")!)
    for _ in 0..<200 where answers.isEmpty { await pump(0.05) }
    #expect(answers == [.lost], "the old page can never answer and may have saved it: lost, once")
  }

  @Test func aPendingAcknowledgementEndsAsFalseWhenTheWatchdogReplacesTheView() async throws {
    let (c, wv) = try await readyController(receiver: "return new Promise(function (r) { window.__answer = r })")
    var answers: [WebController.AckOutcome] = []
    c.sendAcknowledged(.compose(threadId: "work", text: "hello")) { answers.append($0) }
    for _ in 0..<200 where try await handed(wv) == 0 { await pump(0.05) }
    #expect(answers.isEmpty)
    c.replaceWebViewForTest()
    for _ in 0..<200 where answers.isEmpty { await pump(0.05) }
    #expect(answers == [.lost], "the replaced view can never answer and may have saved it: lost, once")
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

  @Test func sendAcknowledgedIsFalseForARefusingMissingThrowingOrNonTrueReceiver() async throws {
    for receiver: String? in [
      "return false", nil, "throw new Error('boom')", "return undefined", "return 1", "return 'true'",
      "return Promise.resolve(false)", "return Promise.reject(new Error('boom'))", "return Promise.resolve(1)",
    ] {
      let (c, wv) = try await readyController(receiver: receiver)
      #expect(await acknowledged(c, .compose(threadId: "work", text: "hello")) == false, "receiver: \(receiver ?? "none")")
      #expect(try await handed(wv) == (receiver == nil ? 0 : 1))
    }
  }

  @Test func sendAcknowledgedHandsNothingOverBeforeReadyOrForAMessageThePageWouldRefuse() async throws {
    let (c, wv) = try await readyController(receiver: "return true")
    #expect(await acknowledged(c, .compose(threadId: "work", text: "")) == false, "empty text never leaves")
    #expect(await acknowledged(c, .compose(threadId: "not a thread id!", text: "hello")) == false)
    #expect(await acknowledged(c, .compose(threadId: "work", text: String(repeating: "a", count: 32_001))) == false)
    #expect(try await handed(wv) == 0)
    wv.loadHTMLString(
      "<html><body><script>window.__got = []; window.talosNative = { receive: function (j) { window.__got.push(j); return true } }</script></body></html>",
      baseURL: URL(string: "https://relay.example.com/")!)
    for _ in 0..<200 where c.pageReady { await pump(0.05) }
    try #require(!c.pageReady, "a new document drops ready")
    #expect(await acknowledged(c, .compose(threadId: "work", text: "hello")) == false, "no queueing: not ready is false")
    #expect(try await handed(wv) == 0, "the new page, which would have said true, was handed nothing")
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

/// Stands in for WebKit's private kill call: records that `retire` reached it.
final class KillRecordingWebView: WKWebView {
  var kills = 0
  @objc(_killWebContentProcess) func recordKill() { kills += 1 }
}

/// A view from a WebKit that no longer has the private kill call.
final class NoKillWebView: WKWebView {
  override func responds(to s: Selector!) -> Bool { s == NSSelectorFromString("_killWebContentProcess") ? false : super.responds(to: s) }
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

  @Test func anIdlePageThatAnswersSlowlyIsNotReplaced() async {
    let (c, wv, retired) = rig(answers: [true])
    await c.heartbeatForTest()
    #expect(retired().isEmpty)
    #expect(c.currentWebViewForTest === wv)
  }

  @Test func aPageDeadOnBothChecksIsReplacedAndTheOldViewIsTornDown() async {
    let (c, wv, retired) = rig(answers: [false, false])
    await c.heartbeatForTest()
    #expect(retired().count == 1 && retired().first === wv, "the old view is retired exactly once")
    #expect(c.currentWebViewForTest !== wv)
  }

  @Test func retireAsksWebKitToKillTheWebProcessWhenTheViewCanDoIt() {
    let wv = KillRecordingWebView(frame: .zero, configuration: WKWebViewConfiguration())
    var lines: [String] = []
    wv.retire(log: { lines.append($0) })
    #expect(wv.kills == 1)
    #expect(lines.isEmpty)
  }

  @Test func aRealWebViewStillAnswersToTheKillCallInThisWebKit() {
    #expect(WKWebView(frame: .zero, configuration: WKWebViewConfiguration()).responds(to: NSSelectorFromString("_killWebContentProcess")))
  }

  @Test func retireLogsOneLineWhenTheViewCannotKillItsProcess() {
    let wv = NoKillWebView(frame: .zero, configuration: WKWebViewConfiguration())
    var lines: [String] = []
    wv.retire(log: { lines.append($0) })
    #expect(lines == ["webview_kill_unavailable"])
  }

  @Test func onlyTheCurrentViewIsHeardByTheBridge() {
    let (c, wv, _) = rig(answers: [])
    #expect(c.isCurrentView(wv))
    #expect(!c.isCurrentView(nil))
    c.replaceWebViewForTest()
    #expect(!c.isCurrentView(wv), "a retired page can no longer set pageReady or signedIn")
    #expect(c.isCurrentView(c.currentWebViewForTest))
  }

  @Test func anyReplacementTearsTheOldViewDown() async {
    let (c, wv, retired) = rig(answers: [])
    c.replaceWebViewForTest()
    #expect(retired().count == 1 && retired().first === wv)
  }
}
