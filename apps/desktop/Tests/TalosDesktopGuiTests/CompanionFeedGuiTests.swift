import AppKit
import Foundation
import Testing
import WebKit
import TalosDesktopCore
@testable import TalosDesktop
import TalosTestSupport

@MainActor
@Suite("CompanionFeedGui", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
struct CompanionFeedGuiTests {
  let relay = RelayOrigin("https://relay.example.com")!
  static let base = URL(string: "https://relay.example.com/")!

  // MARK: rig

  struct Rig {
    let c: WebController
    let wv: WKWebView
    let feeds: () -> [CompanionFeed?]
  }

  func rig() throws -> Rig {
    _ = NSApplication.shared
    let c = WebController()
    var feeds: [CompanionFeed?] = []
    c.onCompanionFeed = { feeds.append($0) }
    c.configure(relay: relay)
    c.prepare()
    return Rig(c: c, wv: try #require(c.webView), feeds: { feeds })
  }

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
}
