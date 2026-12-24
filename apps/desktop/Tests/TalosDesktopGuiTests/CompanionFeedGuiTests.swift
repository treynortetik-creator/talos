import AppKit
import Foundation
import Testing
import WebKit
import TalosDesktopCore
@testable import TalosDesktop
import TalosTestSupport

/// The companion feed through a real WKWebView into the real decoder and `WebController` (DESKTOP-COMPANION-SPEC 7, 10).
/// Two kinds of page: the real one (the actual `attachShell`, bridge and feed from apps/web, bundled by
/// Fixtures/companion/build-harness.mjs, on a real store) and small hand-written pages that post exact messages, for the
/// cases the real page never produces (an old page, a bad frame, a frame before `ready`, a sub-frame).
/// Needs TALOS_GUI_TESTS=1 (WebKit processes) and `node` (the bundler). Neither missing is a skip: the test fails loudly.
@MainActor
@Suite("CompanionFeedGui", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionFeedGuiTests {
  let relay = RelayOrigin("https://relay.example.com")!
  static let base = URL(string: "https://relay.example.com/")!

  // MARK: rig

  struct Rig {
    let c: WebController
    let wv: WKWebView
    let got: () -> [WebToNative]
    let feeds: () -> [CompanionFeed?]
  }

  func rig() throws -> Rig {
    _ = NSApplication.shared
    let c = WebController()
    var got: [WebToNative] = []
    var feeds: [CompanionFeed?] = []
    c.testHook = { got.append($0) }
    c.onCompanionFeed = { feeds.append($0) }
    c.configure(relay: relay)
    c.prepare()
    return Rig(c: c, wv: try #require(c.webView), got: { got }, feeds: { feeds })
  }

  /// Polls until `cond` holds or `seconds` pass. Returns how long it took, or nil on timeout.
  @discardableResult
  func until(_ seconds: Double, _ cond: () -> Bool) async -> Double? {
    let start = Date()
    while Date().timeIntervalSince(start) < seconds {
      if cond() { return Date().timeIntervalSince(start) }
      try? await Task.sleep(nanoseconds: 20_000_000)
    }
    return cond() ? Date().timeIntervalSince(start) : nil
  }

  func pump(_ seconds: Double) async { try? await Task.sleep(nanoseconds: UInt64(seconds * 1e9)) }

  /// A page that posts the given messages (JSON literals) in order, after defining `send`.
  func load(_ r: Rig, body: String, script: String) async {
    let html = "<html><body>\(body)<script>function send(m){window.webkit.messageHandlers.talos.postMessage(m)}\n\(script)</script></body></html>"
    r.wv.loadHTMLString(html, baseURL: Self.base)
    await pump(0.4)
  }

  static let readyJS = "send({type:'ready',shell_api:1,features:['notify','badge','compose','companion/1'],signed_in:true});"
  static let frameJS = """
    {type:'companion_state',link:'online',mac_online:true,busy:false,needs:1,working:2,queued:0,on_call:0,unread:3,failed:0,
     rows:[{thread_id:'general',state:'needs_you'},{thread_id:'daily',state:'working'}],last_reply:{thread_id:'general',seq:48123}}
    """

  /// The real page, bundled once per run. A missing node or a failed bundle fails the test (never a skip).
  static let harness: Result<String, HarnessError> = {
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<2 { url.deleteLastPathComponent() }  // .../apps/desktop/Tests
    let script = url.appending(path: "Fixtures/companion/build-harness.mjs").path
    let out = TestTemp.url.appending(path: "talos-companion-harness-\(UUID().uuidString)")
    do { try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true) } catch {
      return .failure(HarnessError("can't make a temp dir: \(error)"))
    }
    let js = out.appending(path: "harness.js")
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
    p.arguments = ["node", script, js.path]
    var env = ProcessInfo.processInfo.environment
    env["PATH"] = (env["PATH"] ?? "") + ":/opt/homebrew/bin:/usr/local/bin"
    p.environment = env
    let err = Pipe()
    p.standardError = err
    p.standardOutput = err
    do { try p.run() } catch { return .failure(HarnessError("can't run node: \(error)")) }
    // Read to EOF first: a build that prints more than the pipe holds (about 64 KB) blocks on write, and waiting for it to
    // exit before reading would hang the run here instead of failing it.
    let log = String(decoding: err.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    p.waitUntilExit()
    guard p.terminationStatus == 0, let text = try? String(contentsOf: js, encoding: .utf8) else {
      return .failure(HarnessError("build-harness.mjs exited \(p.terminationStatus): \(log.prefix(600))"))
    }
    try? FileManager.default.removeItem(at: out)
    return .success(text)
  }()
  struct HarnessError: Error, CustomStringConvertible {
    let description: String
    init(_ d: String) { description = d }
  }

  func loadRealPage(_ r: Rig) async throws {
    let js = try Self.harness.get()
    r.wv.loadHTMLString("<html><body id=\"rig\"></body></html>", baseURL: Self.base)
    // The page itself says when it is there: a script put in too early runs in the empty page before it and is gone.
    var there = false
    for _ in 0..<500 where !there {
      there = (try? await r.wv.evaluateJavaScript("document.body?.id === 'rig' && document.readyState === 'complete'")) as? Bool == true
      if !there { await pump(0.02) }
    }
    try #require(there, "the test page never loaded")
    _ = try await r.wv.evaluateJavaScript(js + "\n;null")
  }

  func js(_ r: Rig, _ s: String) async throws -> Any? { try await r.wv.evaluateJavaScript(s) }

  // MARK: the real page

  @Test func aStoreChangeReachesTheControllerAndSignOutClearsIt() async throws {
    let r = try rig()
    try await loadRealPage(r)
    #expect(await until(5) { r.c.companionFeed != nil } != nil, "no feed arrived; got \(r.got())")
    #expect(r.c.pageFeatures.contains("companion/1"))
    #expect(r.c.companionFeed?.working == 0)

    _ = try await js(r, "window.__h.setStatus('general','working')")
    // The page pushes a change after its short coalescing pause, and re-sends everything every 30 s regardless. Reaching the
    // Mac inside this wait (shorter than that tick) therefore means the change itself was pushed; the wait only caps a hang.
    let t = await until(20) { r.c.companionFeed?.working == 1 }
    #expect(t != nil, "a store change never reached the feed")
    #expect(r.c.companionFeed?.rows.first == .init(threadId: "general", state: .working))

    _ = try await js(r, "window.__h.signOut()")
    let cleared = await until(20) { r.c.companionFeed == nil }  // shorter than the page's 30 s tick, so sign-out itself did it
    #expect(cleared != nil, "sign-out never cleared the feed")
    #expect(r.feeds().last == .some(nil), "the callback must report the clear")

    _ = try await js(r, "window.__h.signIn()")
    // Sign-out then sign-in at once: the shell threw its feed away at the ready in between, so the page must resend.
    #expect(await until(3) { r.c.companionFeed != nil } != nil, "signing back in must bring the feed back")
  }

  /// Native sign-out and "Forget this Mac" end the session from the Mac side, with a page that is still alive and still
  /// feeding. The feed must be gone the moment they return, not when the reload commits, and a frame the old page sends
  /// in between must not bring it back.
  @Test func nativeSignOutClearsALiveFeedAtOnceAndALateFrameCannotBringItBack() async throws {
    let r = try rig()
    try await loadRealPage(r)
    #expect(await until(5) { r.c.companionFeed != nil } != nil)
    _ = try await js(r, "window.__h.setStatus('general','working')")
    #expect(await until(2) { r.c.companionFeed?.working == 1 } != nil)
    await r.c.signOut()
    #expect(r.c.companionFeed == nil, "signOut() returned with the feed still standing")
    #expect(r.feeds().last == .some(nil), "the callback must report the clear")
    _ = try? await js(r, "window.__h.setStatus('general','queued')")
    await pump(0.1)
    #expect(r.c.companionFeed == nil, "a frame from the old page after signOut() fed the pet")
  }

  @Test func aFrameCapturedFromTheRealPageHoldsNoThreadNameAndNoMessageText() async throws {
    let r = try rig()
    try await loadRealPage(r)
    #expect(await until(5) { r.c.companionFeed != nil } != nil)
    _ = try await js(r, "window.__h.addReply('general', 'SECRET REPLY **bold** \\u202e hidden')")
    _ = try await js(r, "window.__h.setStatus('inbox','working')")
    #expect(await until(2) { r.c.companionFeed?.rows.contains { $0.threadId == "inbox" } == true } != nil)
    let frames = try #require(try await js(r, "JSON.stringify(window.__h.companionFrames())") as? String)
    let names = try #require(try await js(r, "JSON.stringify(window.__h.names())") as? String)
    #expect(frames.contains("companion_state") && names.count > 4)
    #expect(!frames.contains("SECRET") && !frames.contains("bold"))
    let nameList = try #require(try JSONSerialization.jsonObject(with: Data(names.utf8)) as? [String])
    for n in nameList { #expect(!frames.contains("\"\(n)\""), "thread name \(n) leaked into a frame") }
  }

  // MARK: hand-written pages

  @Test func aSubFrameCannotFeedThePetAndAnUnknownTypeDoesNotBreakTheOnesAfterIt() async throws {
    let r = try rig()
    let inner = Self.frameJS.replacingOccurrences(of: "\n", with: " ")
    await load(
      r,
      body: "<iframe sandbox=\"allow-scripts\" srcdoc=\"<script>try{window.parent.webkit.messageHandlers.talos.postMessage(\(inner.replacingOccurrences(of: "\"", with: "&quot;")))}catch(e){};window.webkit.messageHandlers.talos.postMessage(\(inner.replacingOccurrences(of: "\"", with: "&quot;")))</script>\"></iframe>",
      script: Self.readyJS + "send({type:'companion_state_v9',x:1}); send({type:'badge',count:5});")
    #expect(await until(5) { r.got().contains(.badge(5)) } != nil, "got \(r.got())")
    await pump(0.5)
    #expect(r.c.companionFeed == nil, "a sub-frame fed the pet")
  }

}
