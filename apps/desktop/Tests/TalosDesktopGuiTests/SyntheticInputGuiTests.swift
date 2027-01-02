import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosTestSupport
import WebKit

@testable import TalosDesktop

// An agent in Talos never answers a card or a prompt and never reaches a terminal (docs/SECURITY.md "An agent in Talos"): the AppKit half. Events are
// made here and handed to the windows' own `sendEvent`, never posted to the system. Runs only with TALOS_GUI_TESTS=1 (DESKTOP-SPEC 7.2).

/// `nextEvent` leaves a block behind that stops the run loop it finds, and in a test process that is the outermost one: the run ends with
/// `exit(0)` in the middle (see `click`). Once this is up, an inner loop takes such a stop, and goes on. Started from a run loop block, not
/// from a main-queue one, so the main queue still drains inside it.
@MainActor enum StopShield {
  static let up: Void = CFRunLoopPerformBlock(CFRunLoopGetMain(), CFRunLoopMode.commonModes.rawValue) {
    while true { CFRunLoopRunInMode(.defaultMode, 1, false) }
  }
}

/// Handles `event` the way the app does, so that it is `NSApp.currentEvent` meanwhile. `StopShield.up` first.
@MainActor func appHandles(_ event: NSEvent) {
  NSApp.postEvent(event, atStart: false)
  while let e = NSApp.nextEvent(matching: .any, until: Date(timeIntervalSinceNow: 0.2), inMode: .default, dequeue: true) { NSApp.sendEvent(e) }
}

/// WebKit gives a click only to the key window of the active app, and AppKit hears of either only through its event queue, which nothing
/// else reads in a test process.
@MainActor func comesToTheFront(_ w: NSWindow, within seconds: Double = 15) async -> Bool {
  _ = StopShield.up
  try? await Task.sleep(nanoseconds: 200_000_000)  // the outermost run loop takes the block now; inside `pump` it would hold the main queue
  if !NSApp.isRunning { NSApp.finishLaunching() }
  var asked = Date.distantPast
  return await pumpUntil(seconds) {
    if !NSApp.isActive, Date().timeIntervalSince(asked) > 1 {  // macOS may refuse the first time
      asked = Date()
      NSApp.setActivationPolicy(.regular)
      NSApp.activate(ignoringOtherApps: true)
      w.makeKeyAndOrderFront(nil)
    }
    while let e = NSApp.nextEvent(matching: .any, until: .distantPast, inMode: .default, dequeue: true) { NSApp.sendEvent(e) }
    return NSApp.isActive && w.isKeyWindow
  }
}

/// A person's event has pid 0, the hardware state and no token; an agent's has this process's pid and a token.
@MainActor
func guiMouse(
  _ type: NSEvent.EventType, in w: NSWindow, at p: NSPoint = NSPoint(x: 20, y: 20), pid: Int64 = 0, token: Int64 = 0,
  state: Int64 = SyntheticInput.hidSystemStateId
) throws -> NSEvent {
  let e = try #require(
    NSEvent.mouseEvent(
      with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: w.windowNumber,
      context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
  let cg = try #require(e.cgEvent)
  cg.setIntegerValueField(.eventSourceUnixProcessID, value: pid)
  cg.setIntegerValueField(.eventSourceStateID, value: state)
  cg.setIntegerValueField(.eventSourceUserData, value: token)
  // A CGEvent's location is global with a top-left origin; how NSEvent(cgEvent:) maps it into a window that is not on screen depends on where AppKit thinks the
  // window is. Measure that once (x keeps its direction, y flips), then aim at `p` with it. Only move it when it misses: in a VM session any write to `cg.location`,
  // even the same point, makes AppKit read the event back at a fixed spot outside the window, while the untouched event reads back right.
  let probe = try #require(NSEvent(cgEvent: cg)).locationInWindow
  if abs(probe.x - p.x) > 0.5 || abs(probe.y - p.y) > 0.5 {
    cg.location = CGPoint(x: cg.location.x + p.x - probe.x, y: cg.location.y - (p.y - probe.y))
  }
  let made = try #require(NSEvent(cgEvent: cg))
  // A mis-aimed event is the test's own error, not the product refusing a click. (A window not yet on screen has no number to match.)
  try #require(
    abs(made.locationInWindow.x - p.x) <= 0.5 && abs(made.locationInWindow.y - p.y) <= 0.5 && (w.windowNumber <= 0 || made.windowNumber == w.windowNumber),
    "test error: the click event reads back at \(made.locationInWindow) in window \(made.windowNumber), not \(p) in \(w.windowNumber)")
  return made
}

@MainActor
func guiKey(
  _ type: NSEvent.EventType, in w: NSWindow, chars: String = "\r", code: UInt16 = 36, pid: Int64 = 0, token: Int64 = 0, held: Bool = false
) throws -> NSEvent {
  let e = try #require(
    NSEvent.keyEvent(
      with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: w.windowNumber,
      context: nil, characters: chars, charactersIgnoringModifiers: chars, isARepeat: held, keyCode: code))
  let cg = try #require(e.cgEvent)
  cg.setIntegerValueField(.eventSourceUnixProcessID, value: pid)
  cg.setIntegerValueField(.eventSourceStateID, value: SyntheticInput.hidSystemStateId)
  cg.setIntegerValueField(.eventSourceUserData, value: token)
  return try #require(NSEvent(cgEvent: cg))
}

let ownPid = Int64(getpid())

/// R1-1, R1-2, R1-3: every terminal view in Talos drops what an agent sends. The terminal runs `cat` into a file, so what the
/// owner's shell, the agent's pane or the sign-in prompt would have read is exactly what is in the file.
@Suite("Synthetic input: terminals", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct SyntheticInputTerminalGuiTests {
  @MainActor
  final class Rig {
    let dir = (TestTemp.base as NSString).appendingPathComponent("talos-synth-\(UUID().uuidString.prefix(8))")
    var file: String { dir + "/in.txt" }
    let view: SafeTerminalView
    init() {
      try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      view = SafeTerminalView(frame: CGRect(x: 0, y: 0, width: 400, height: 300))
      view.startProcess(executable: "/bin/sh", args: ["-c", "stty raw -echo; exec /bin/cat > '\(dir)/in.txt'"], environment: ["PATH=/usr/bin:/bin"])
    }
    var read: String { (try? String(contentsOfFile: file, encoding: .utf8)) ?? "" }
    func end() {
      if view.process.running { view.terminate() }
      try? FileManager.default.removeItem(atPath: dir)
    }
  }

  func pump(_ s: Double = 0.4) async {
    let end = Date().addingTimeInterval(s)
    while Date() < end { try? await Task.sleep(nanoseconds: 50_000_000) }
  }

  /// Sends an agent's key and click, then the owner's, through `deliver` (a window's `sendEvent`); what the terminal read is the answer.
  func exercise(_ r: Rig, window w: NSWindow, deliver: (NSEvent) -> Void, answer: (Int64) -> SyntheticInput.Settled) async throws {
    w.makeFirstResponder(r.view)
    #expect(w.firstResponder === r.view)
    let tk = SyntheticInput.flight.begin(), tm = SyntheticInput.flight.begin()
    SyntheticInput.flight.expect(tk, answers: 1)
    SyntheticInput.flight.expect(tm, answers: 1)
    SyntheticInput.flight.end()
    SyntheticInput.flight.end()
    // the agent: a letter, Return, and a click inside the view
    for (c, code) in [("y", UInt16(16)), ("\r", UInt16(36))] {
      deliver(try guiKey(.keyDown, in: w, chars: c, code: code, pid: ownPid, token: tk))
      deliver(try guiKey(.keyUp, in: w, chars: c, code: code, pid: ownPid, token: tk))
    }
    deliver(try guiMouse(.leftMouseDown, in: w, at: NSPoint(x: 30, y: 30), pid: ownPid, token: tm))
    deliver(try guiMouse(.leftMouseUp, in: w, at: NSPoint(x: 30, y: 30), pid: ownPid, token: tm))
    await pump()
    #expect(r.read == "", "the shell read \(r.read.debugDescription)")
    let (rk, rm) = (answer(tk), answer(tm))
    #expect(rk == .dropped, "the agent's keys hear the drop: \(rk)")
    #expect(rm == .dropped, "the agent's click hears the drop: \(rm)")
    SyntheticInput.flight.forget([tk, tm])
  }

  @Test func theSameInTheTalosWindowWhereTheEmbeddedTerminalAndTheShellPaneSit() async throws {
    _ = NSApplication.shared
    let r = Rig()
    defer { r.end() }
    let w = WebNSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false
    let host = NSView(frame: NSRect(x: 0, y: 0, width: 400, height: 300))
    host.addSubview(r.view)
    w.contentView = host
    try await exercise(r, window: w, deliver: { w.sendEvent($0) }, answer: { SyntheticInput.flight.wait([$0], timeout: 1) })
  }
}

@Suite("Synthetic input: the page script in a real web view", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct ProtectedInputScriptGuiTests {
  func pump(_ seconds: Double = 0.4) async {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end { try? await Task.sleep(nanoseconds: 50_000_000) }
  }

  static let html =
    #"<html><body><button id="p" data-talos-protected onclick="window.hits=(window.hits||0)+1">Approve</button><button id="o" onclick="window.others=(window.others||0)+1">Other</button></body></html>"#

  func load(_ flight: SyntheticInput.Flight, _ html: String = Self.html) async throws -> WKWebView {
    _ = NSApplication.shared
    let cfg = WKWebViewConfiguration()
    SyntheticInputGuard.install(in: cfg, flight: flight)
    let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: 300, height: 200), configuration: cfg)
    wv.loadHTMLString(html, baseURL: URL(string: "https://relay.example.com/")!)
    for _ in 0..<40 {
      await pump(0.1)
      if (try? await wv.evaluateJavaScript("location.host + ' ' + document.readyState") as? String) == "relay.example.com complete" { break }  // a new view's empty page is complete too
    }
    return wv
  }

  /// `wv` in a window of its own, and the way back: `done` takes the window off screen and puts the activation policy back.
  func window(for wv: WKWebView) -> (WebNSWindow, done: () -> Void) {
    let w = WebNSWindow(contentRect: NSRect(x: 60, y: 60, width: 300, height: 200), styleMask: [.titled], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false
    w.contentView = wv
    let policy = NSApp.activationPolicy()
    let done = {
      w.orderOut(nil)
      NSApp.setActivationPolicy(policy)
    }
    return (w, done)
  }

  @Test func theScriptIsInThePageButOnlyInItsOwnWorldAndAPageScriptCannotForgeAStamp() async throws {
    let flight = SyntheticInput.Flight()
    let wv = try await load(flight)
    let inPage = try await wv.evaluateJavaScript("typeof window.__talosGuardStamp") as? String
    #expect(inPage == "undefined")
    let inGuard = try await wv.evaluateJavaScript("typeof window.__talosGuardStamp", in: nil, contentWorld: SyntheticInputGuard.world) as? String
    #expect(inGuard == "function")
    // the owner's stamp is not enough for a click the page made itself (the browser did not: isTrusted is false)
    let t = flight.begin()
    flight.expect(t, answers: 1)
    flight.end()
    _ = try await wv.evaluateJavaScript("window.__talosGuardStamp('human','leftMouseUp',\(t),0)", in: nil, contentWorld: SyntheticInputGuard.world)
    _ = try await wv.evaluateJavaScript("document.getElementById('p').click()")
    _ = try await wv.evaluateJavaScript("document.getElementById('o').click()")
    _ = try await wv.evaluateJavaScript("window.__talosGuardAck(\(t))", in: nil, contentWorld: SyntheticInputGuard.world)
    #expect(flight.wait([t], timeout: 3) == .dropped, "the cancelled click is reported against the token, before the answer")
    let hits = try await wv.evaluateJavaScript("window.hits || 0") as? Int
    let others = try await wv.evaluateJavaScript("window.others || 0") as? Int
    #expect(hits == 0 && others == 1, "protected \(String(describing: hits)), other \(String(describing: others))")
  }

  /// A click the page makes is none a person made: it is neither a press nor `asked`.
  @Test func aClickThePageMakesIsNeverToldAsAsked() async throws {
    let wv = try await load(SyntheticInput.Flight(), #"<html><body><button id="b" data-talos-setting="auto_update">A</button><label id="l"><input type="checkbox" data-talos-setting="auto_update">B</label></body></html>"#)
    let (w, done) = window(for: wv)
    defer { done() }
    w.setActivationKeyForTest { true }
    // the road from the script to the window works
    _ = try await wv.evaluateJavaScript("window.webkit.messageHandlers.talosGuard.postMessage({ asked: 'auto_update' }); 0", in: nil, contentWorld: SyntheticInputGuard.world)
    await pump()
    #expect(w.takeAsked(.autoUpdate))
    _ = try await wv.evaluateJavaScript("document.getElementById('b').click(); document.getElementById('l').click(); 0")
    await pump()
    #expect(!w.takeAsked(.autoUpdate))
  }

  /// R1-7: the real chain as far as a test can take it without posting to the system: real `NSEvent`s with the fields the system puts on
  /// them go through the real `WebNSWindow.sendEvent`, into a real web view, where the real script cancels or lets them through.
  /// Posting a real CGEvent would move the pointer on the machine running the test; that run is in the verify skill's Mac-app route.
  @Test func realEventsThroughTheRealWindowIntoARealPage() async throws {
    let flight = SyntheticInput.Flight()
    let wv = try await load(flight)
    let (w, done) = window(for: wv)
    defer { done() }
    try #require(await comesToTheFront(w), "the test window did not come to the front")
    await pump(0.5)
    w.stamp = { o, n, t, c in SyntheticInputGuard.stamp(wv, o, n, token: t, keyCode: c) }
    w.answer = { SyntheticInputGuard.ack(wv, token: $0) }
    // where the button is, in window coordinates (y up)
    let rect = try #require(
      try await wv.evaluateJavaScript("(() => { const r = document.getElementById('p').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()")
        as? [Double])
    let content = w.contentLayoutRect
    let at = NSPoint(x: rect[0], y: content.height - rect[1])
    func hits() async -> Int { (try? await wv.evaluateJavaScript("window.hits || 0") as? Int) ?? -1 }

    // First, can this machine's window server hand injected events to WebKit at all? A person's click must reach the page; if it
    // does not (a locked or headless session), the rest proves nothing and the test fails; the Mac-app verify route covers it.
    w.sendEvent(try guiMouse(.leftMouseDown, in: w, at: at))
    w.sendEvent(try guiMouse(.leftMouseUp, in: w, at: at))
    for _ in 0..<30 where await hits() == 0 { await pump(0.1) }
    try #require(await hits() == 1, "no click reached the page, so this test proves nothing here")
    _ = try await wv.evaluateJavaScript("window.hits = 0")

    // the agent: pid ours, a token. Dropped, and the request hears it.
    let t = flight.begin()
    flight.expect(t, answers: 1)
    flight.end()
    w.sendEvent(try guiMouse(.leftMouseDown, in: w, at: at, pid: ownPid, token: t))
    w.sendEvent(try guiMouse(.leftMouseUp, in: w, at: at, pid: ownPid, token: t))
    // the answer comes through the main thread (the page's message handler), so poll; never block it
    var settled = SyntheticInput.Settled.unverified
    for _ in 0..<50 where settled == .unverified {
      await pump(0.1)
      settled = flight.wait([t], timeout: 0)
    }
    #expect(settled == .dropped)
    #expect(await hits() == 0)

    // the owner: pid 0, no token. The same click lands (this also proves the events reach the page at all).
    w.sendEvent(try guiMouse(.leftMouseDown, in: w, at: at))
    w.sendEvent(try guiMouse(.leftMouseUp, in: w, at: at))
    for _ in 0..<30 where await hits() == 0 { await pump(0.1) }
    #expect(await hits() == 1)
  }
}

/// R1-2: while the sign-in pane is open, the Terminals window shows the setup link and the four words, so no agent screenshot shows it.
@Suite("Synthetic input: the sign-in window is kept out of captures", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct PairingWindowGuiTests {
  /// What the window server says about captures of this window (0 is "kept out"). `NSWindow.sharingType` is no witness: once it was `.none`,
  /// it goes on reading `.none` after the window is given back (seen on macOS 15.7).
  private func capturable(_ w: NSWindow) async throws -> Bool {
    var state: Int?
    _ = await pumpUntil(5) {  // a window that was just ordered in is listed a moment later
      let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(w.windowNumber)) as? [[String: Any]]
      state = list?.first?[kCGWindowSharingState as String] as? Int
      return state != nil
    }
    return try #require(state, "the window server does not list the window") != 0
  }

  @Test func theTerminalsWindowIsSecretWhileTheSignInTabIsOpenAndOnlyThen() async throws {
    _ = NSApplication.shared
    let c = TerminalWindowController.shared
    c.setPairingTab(nil)
    let w = try #require(c.windowForTest)
    c.show(takeFocus: false)
    defer {
      c.setPairingTab(nil)
      w.orderOut(nil)
    }
    #expect(!ScreenSecretWindows.current.contains(UInt32(max(0, w.windowNumber))))
    #expect(try await capturable(w), "an ordinary window before the sign-in tab opens")
    c.setPairingTab(NSView(frame: NSRect(x: 0, y: 0, width: 100, height: 100)))
    c.show(takeFocus: false)  // the window has its number once it is ordered in
    #expect(w.windowNumber > 0)
    #expect(ScreenSecretWindows.current.contains(UInt32(w.windowNumber)), "a screenshot would show the setup link")
    #expect(try await !capturable(w), "and macOS keeps it out of captures too")
    c.setPairingTab(nil)
    #expect(!ScreenSecretWindows.current.contains(UInt32(w.windowNumber)))
    #expect(try await capturable(w), "only while the tab is open")
  }
}
