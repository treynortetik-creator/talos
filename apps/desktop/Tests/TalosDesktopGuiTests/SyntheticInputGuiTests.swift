import AppKit
import Foundation
import SwiftUI
import Testing
import TalosDesktopCore
import TalosTestSupport
import WebKit

@testable import TalosDesktop

// An agent in Talos never answers a card or a prompt and never reaches a terminal (docs/SECURITY.md "An agent in Talos"): the AppKit
// half. Events are made here and handed to the windows' own `sendEvent`, never posted to the system. Runs only with TALOS_GUI_TESTS=1
// (DESKTOP-SPEC 7.2).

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
  // A CGEvent's location is global with a top-left origin; how NSEvent(cgEvent:) maps it into a window that is not on screen depends on
  // where AppKit thinks the window is. Measure that once (x keeps its direction, y flips), then aim at `p` with it.
  // Only move it when it misses: in a VM session any write to `cg.location`, even the same point, makes AppKit read the event back at a fixed
  // spot outside the window, while the untouched event reads back right.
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
  _ type: NSEvent.EventType, in w: NSWindow, chars: String = "\r", code: UInt16 = 36, pid: Int64 = 0, token: Int64 = 0
) throws -> NSEvent {
  let e = try #require(
    NSEvent.keyEvent(
      with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: w.windowNumber,
      context: nil, characters: chars, charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code))
  let cg = try #require(e.cgEvent)
  cg.setIntegerValueField(.eventSourceUnixProcessID, value: pid)
  cg.setIntegerValueField(.eventSourceStateID, value: SyntheticInput.hidSystemStateId)
  cg.setIntegerValueField(.eventSourceUserData, value: token)
  return try #require(NSEvent(cgEvent: cg))
}

let ownPid = Int64(getpid())

@Suite("Synthetic input: the Talos window", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct SyntheticInputGuiTests {
  func window() -> WebNSWindow {
    _ = NSApplication.shared
    let w = WebNSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 200), styleMask: [.titled], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false
    return w
  }

  @Test func theWindowTellsItsPageWhoSentEachEventBeforeDeliveringItAndAnswersAnAgentsRelease() throws {
    let w = window()
    var seen: [String] = []
    var answered: [Int64] = []
    w.stamp = { origin, name, token, code in seen.append("\(origin == .human ? "human" : "synthetic"):\(name):\(token):\(code)") }
    w.answer = { answered.append($0) }
    w.sendEvent(try guiMouse(.leftMouseDown, in: w))
    w.sendEvent(try guiMouse(.leftMouseUp, in: w))
    w.sendEvent(try guiMouse(.leftMouseDown, in: w, pid: ownPid, token: 7))
    w.sendEvent(try guiMouse(.leftMouseUp, in: w, pid: ownPid, token: 7))
    w.sendEvent(try guiKey(.keyDown, in: w))
    w.sendEvent(try guiKey(.keyUp, in: w, pid: ownPid, token: 8))
    w.sendEvent(try guiMouse(.leftMouseUp, in: w, pid: 4242))
    w.sendEvent(try guiMouse(.leftMouseUp, in: w, state: 0))
    #expect(
      seen == [
        "human:leftMouseDown:0:0", "human:leftMouseUp:0:0", "synthetic:leftMouseDown:7:0", "synthetic:leftMouseUp:7:0", "human:keyDown:0:36",
        "synthetic:keyUp:8:36", "synthetic:leftMouseUp:0:0", "synthetic:leftMouseUp:0:0",
      ], "\(seen)")
    #expect(answered == [7, 8], "only the release or key-up of an event with a token is answered: \(answered)")
  }

  @Test func theTokenOnAnEventIsReadBackAndMakesItSynthetic() throws {
    let w = window()
    let e = try guiMouse(.leftMouseUp, in: w, token: 99)
    #expect(SyntheticInputGuard.token(of: e) == 99)
    #expect(SyntheticInputGuard.origin(of: e, flight: SyntheticInput.Flight()) == .synthetic, "pid 0 and the hardware state, but a token")
    #expect(SyntheticInputGuard.token(of: try guiMouse(.leftMouseUp, in: w)) == 0)
  }

  @Test func anEventOfOursStillAwaitingItsAnswerMakesAPersonsEventSyntheticToo() throws {
    let w = window()
    let flight = SyntheticInput.Flight()
    let t = flight.begin()
    flight.expect(t, answers: 1)
    flight.end()
    #expect(SyntheticInputGuard.origin(of: try guiMouse(.leftMouseUp, in: w), flight: flight) == .synthetic)
    flight.handled(t)
    #expect(SyntheticInputGuard.origin(of: try guiMouse(.leftMouseUp, in: w), flight: flight) == .human)
  }

  /// The part of Settings the Mac draws over the page (LOCKED): the page gets nothing of a click or a key in it, and a press on the page is no
  /// press on "My agent now".
  @Test func aPressInTheMacsPartOfSettingsIsNoneOnThePageAndTheOtherWayRound() throws {
    let w = window(), page = NSView(frame: NSRect(x: 0, y: 0, width: 200, height: 200)), part = MacSettingsPartView(takesPress: { true })
    w.contentView = page
    part.frame = NSRect(x: 0, y: 0, width: 200, height: 100)
    let block = NSHostingView(rootView: PressWindowReader(site: .agentNow)), box = NSTextField(frame: NSRect(x: 10, y: 10, width: 80, height: 22))
    part.hold(block)
    block.addSubview(box)
    page.addSubview(part)
    block.layoutSubtreeIfNeeded()
    var told: [String] = []
    w.stamp = { _, name, _, _ in told.append(name) }
    w.setActivationKeyForTest { true }
    let clock = Monotonic.now() + 60  // timing-ok: the clock the window is told, no wait
    w.setActivationClockForTest { clock }
    func click(_ y: CGFloat) throws -> NSEvent {
      let up = try guiMouse(.leftMouseUp, in: w, at: NSPoint(x: 150, y: y))
      w.sendEvent(try guiMouse(.leftMouseDown, in: w, at: NSPoint(x: 150, y: y)))
      w.sendEvent(up)
      return up
    }
    let inside = try click(50)
    w.makeFirstResponder(box)
    for (chars, code) in [("\r", UInt16(36)), (" ", 49)] { w.sendEvent(try guiKey(.keyDown, in: w, chars: chars, code: code)) }
    #expect(!w.takeHumanActivation() && told.isEmpty)
    let outside = try click(150)
    #expect(w.takeHumanActivation() && told == ["leftMouseDown", "leftMouseUp"])
    #expect(PressWindows.place(of: .agentNow, event: inside) == .window(w.windowNumber))
    #expect(PressWindows.place(of: .agentNow, event: outside) == .window(0))
  }

  @Test func theWindowsThatAnswerPromptsAreTheNativeOnesAndNotThePage() {
    _ = NSApplication.shared
    #expect(SyntheticInputGuard.isPromptWindow(NeedsYouPanel(size: CGSize(width: 100, height: 100))))
    #expect(!SyntheticInputGuard.isPromptWindow(window()))
    #expect(!SyntheticInputGuard.isPromptWindow(nil))
    let alert = NSAlert()
    alert.messageText = "x"
    #expect(alert.window.worksWhenModal || alert.window is NSPanel, "an alert's window is a panel the guard takes for a prompt")
  }

}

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

  @Test func theAgentsPaneAndEveryTerminalViewDropAnAgentsKeysInTheTerminalsWindow() async throws {
    _ = NSApplication.shared
    let r = Rig()
    defer { r.end() }
    let w = TerminalNSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false
    w.contentView = r.view
    try await exercise(r, window: w, deliver: { w.sendEvent($0) }, answer: { SyntheticInput.flight.wait([$0], timeout: 1) })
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

  /// The monitor is the first line: it drops the same events for any window, including one with no `sendEvent` of ours.
  @Test func theLocalMonitorDropsAnAgentsEventAtAnyTerminalAndAnswersOneAtAnythingElse() async throws {
    _ = NSApplication.shared
    let r = Rig()
    defer { r.end() }
    let w = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false
    w.contentView = r.view
    w.makeFirstResponder(r.view)
    let flight = SyntheticInput.Flight()
    let t = flight.begin()
    flight.expect(t, answers: 1)
    flight.end()
    #expect(!SyntheticInputGuard.admit(try guiKey(.keyDown, in: w, chars: "y", code: 16, pid: ownPid, token: t), flight: flight))
    #expect(flight.wait([t], timeout: 0.2) == .dropped)
    // a human's own key at the same terminal passes
    #expect(SyntheticInputGuard.admit(try guiKey(.keyDown, in: w, chars: "y", code: 16), flight: SyntheticInput.Flight()))
    // an agent's release at a plain window is let through and answered
    let plain = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 100, height: 100), styleMask: [.titled], backing: .buffered, defer: false)
    plain.isReleasedWhenClosed = false
    let u = flight.begin()
    flight.expect(u, answers: 1)
    flight.end()
    #expect(SyntheticInputGuard.admit(try guiMouse(.leftMouseUp, in: plain, pid: ownPid, token: u), flight: flight))
    #expect(flight.wait([u], timeout: 0.2) == .handled)
  }

  /// A person's own typing still reaches the terminal (the positive control for the tests above).
  @Test func theOwnersOwnKeyAndClickStillReachATerminal() async throws {
    _ = NSApplication.shared
    let r = Rig()
    defer { r.end() }
    let w = TerminalNSWindow(contentRect: NSRect(x: 0, y: 0, width: 400, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
    w.isReleasedWhenClosed = false
    w.contentView = r.view
    w.makeFirstResponder(r.view)
    w.sendEvent(try guiKey(.keyDown, in: w, chars: "y", code: 16))
    w.sendEvent(try guiKey(.keyUp, in: w, chars: "y", code: 16))
    for _ in 0..<30 where r.read.isEmpty { await pump(0.1) }
    #expect(r.read == "y", "the shell read \(r.read.debugDescription)")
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

  /// One Settings (LOCKED): what WebKit itself calls a trusted click is not enough. Only a person's press that began on the marked row is one;
  /// a label the page clicks, wrapping or tied, a key it sends, in a shadow root or not, alone or inside a person's click elsewhere, is none.
  @Test(arguments: MacSettingKey.allCases.filter(\.needsPress))
  func onlyAPersonsOwnPressOnAMarkedRowIsOneInARealPage(_ key: MacSettingKey) async throws {
    let mark = #"data-talos-setting="\#(key.rawValue)""#
    let wv = try await load(
      SyntheticInput.Flight(),
      #"<html><body style="margin:0"><button id="row" \#(mark) style="position:absolute;left:0;top:0;width:100px;height:50px">Row</button><button id="o" style="position:absolute;left:150px;top:0;width:100px;height:50px" onclick="fake()">Other</button><div style="position:absolute;top:100px"><label id="tied" for="b1">x</label><input type="checkbox" id="b1" \#(mark)><label id="wrap">y<input type="checkbox" id="b2" \#(mark)></label><div id="host" \#(mark)></div></div><script>const inner = document.getElementById('host').attachShadow({ mode: 'open' }); inner.innerHTML = '<label for="b3">z</label><input type="checkbox" id="b3" \#(mark)><label>w<input type="checkbox" \#(mark)></label>'; window.runs = 0; function fake() { try { window.__talosGuardStamp('human', 'leftMouseDown', 0, 0); } catch (_) {} try { window.webkit.messageHandlers.talosGuard.postMessage({ setting: '\#(key.rawValue)' }); } catch (_) {} for (const l of [...document.querySelectorAll('label'), ...inner.querySelectorAll('label'), document.getElementById('row'), inner.getElementById('b3')]) { l.click(); l.focus(); for (const key of ['Enter', ' ']) for (const t of ['keydown', 'keypress', 'keyup']) l.dispatchEvent(new KeyboardEvent(t, { key, bubbles: true, composed: true })); } window.runs++ }</script></body></html>"#)
    let (w, done) = window(for: wv)
    defer { done() }
    try #require(await comesToTheFront(w), "the test window did not come to the front")
    await pump(1)  // past the moment in which a click only brings the window forward
    w.setActivationKeyForTest { true }
    w.stamp = { o, n, t, c in SyntheticInputGuard.stamp(wv, o, n, token: t, keyCode: c) }
    let top = w.contentLayoutRect.height - 25
    func pressed(_ x: Double, pid: Int64 = 0) async throws -> Bool {
      w.sendEvent(try guiMouse(.leftMouseDown, in: w, at: NSPoint(x: x, y: top), pid: pid))
      w.sendEvent(try guiMouse(.leftMouseUp, in: w, at: NSPoint(x: x, y: top), pid: pid))
      await pump(0.5)
      return w.takeSettingPress(key)
    }
    try #require(try await pressed(50), "no click reached the page, so this test proves nothing here")
    #expect(!w.takeSettingPress(key) && !w.takeHumanActivation(), "spent, and it vouches for no Run")
    #expect(try await !pressed(50, pid: 4242), "another program's click")
    #expect(try await !pressed(200), "a person's click elsewhere, with the page's own clicks inside it")
    #expect(try await wv.evaluateJavaScript("window.runs") as? Int == 1, "the page did try")
    _ = try await wv.evaluateJavaScript("fake()")
    await pump(0.5)
    #expect(!w.takeSettingPress(key), "the page's clicks alone")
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
