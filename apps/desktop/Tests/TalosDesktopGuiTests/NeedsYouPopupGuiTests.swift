import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

@testable import TalosDesktop

// Needs-you prompts, the Mac popup: the window. Real NSPanels are MADE here but never ordered onto the screen (the controller's
// `orderFront` is a spy): what is checked is how the panel is configured, so a stray key can never answer a dialog. Runs only with
// TALOS_GUI_TESTS=1 (DESKTOP-SPEC 7.2).

private let idA = "AAAAAAAAAAAAAAAAAAAAAA", idB = "BBBBBBBBBBBBBBBBBBBBBB", idC = "CCCCCCCCCCCCCCCCCCCCCC", idD = "DDDDDDDDDDDDDDDDDDDDDD"

private func item(_ id: String, thread: String = "garden", kind: DialogReader.Kind = .trust, seen: String = "2026-11-07T10:00:00.000Z") -> NeedsYouPopupItem {
  let options: [String] = kind == .trust ? ["No, exit", "Yes, I trust this folder"] : kind == .login ? [] : ["Use this MCP server", "Use this and all future MCP servers in this project", "Continue without using this MCP server"]
  return NeedsYouPopupItem(
    thread: thread, threadName: "Garden",
    dialog: DialogOffer(
      id: id, kind: kind, subject: kind == .login ? nil : "/Users/alex/Projects/garden", options: options, cursor: kind == .login ? nil : 0, seen_at: seen,
      expires_at: "2026-11-07T10:15:00.000Z"))
}

@MainActor private func popup(_ i: NeedsYouPopupItem) -> NeedsYouPopupCoordinator.Popup {
  .init(item: i, content: NeedsYouPopupContent.make(i), phase: .asking)
}

@MainActor private func buttons(in v: NSView) -> [NSButton] {
  var out: [NSButton] = []
  for s in v.subviews {
    if let b = s as? NSButton { out.append(b) }
    out += buttons(in: s)
  }
  return out
}

@MainActor private func content(_ p: NSPanel) throws -> NSView { try #require(p.contentView) }

@Suite("Needs-you popup: the window", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct NeedsYouPopupGuiTests {
  @Test func thePanelNeverActivatesTheAppNeverTakesKeyAndHasNoDefaultButton() throws {
    _ = NSApplication.shared
    let panel = NeedsYouPopupController.makePanel(for: popup(item(idA)), onClick: { _ in }, onClose: {})
    #expect(panel.styleMask.contains(.nonactivatingPanel), "set in the initializer: assigning it later does not take")
    #expect(panel.becomesKeyOnlyIfNeeded)
    #expect(panel.isFloatingPanel && panel.level == .floating)
    #expect(!panel.canBecomeKey && !panel.canBecomeMain)
    #expect(!panel.hidesOnDeactivate)
    #expect(panel.sharingType == .none, "it carries a folder path and a thread name")
    #expect(panel.defaultButtonCell == nil, "Return does nothing")
    #expect(!panel.isVisible && !panel.isKeyWindow && !panel.isMainWindow)
    #expect(!ActivationPolicyController.counts(panel), "a panel is not a Talos window: no Dock icon for it")
  }

  @Test func noButtonHasAKeyEquivalentAndAReturnOrEscapeKeystrokePressesNothing() throws {
    _ = NSApplication.shared
    for kind in [DialogReader.Kind.trust, .mcpConsent, .login] {
      var clicked: [Int] = [], closed = 0
      let panel = NeedsYouPopupController.makePanel(for: popup(item(idA, kind: kind)), onClick: { clicked.append($0) }, onClose: { closed += 1 })
      let all = buttons(in: try content(panel))
      #expect(all.count >= 2, "the answers and a close button")
      for b in all { #expect(b.keyEquivalent == "" && b.keyEquivalentModifierMask.isEmpty, "\(kind): \(b.title) has key equivalent \(b.keyEquivalent.debugDescription)") }
      for (code, chars) in [(UInt16(36), "\r"), (UInt16(76), "\u{3}"), (UInt16(49), " "), (UInt16(53), "\u{1b}")] {
        for type in [NSEvent.EventType.keyDown, .keyUp] {
          let e = try #require(NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber, context: nil, characters: chars, charactersIgnoringModifiers: chars, isARepeat: false, keyCode: code))
          panel.sendEvent(e)  // the way the app delivers an event to a window
          _ = panel.performKeyEquivalent(with: e)
        }
      }
      #expect(clicked.isEmpty && closed == 0, "\(kind): a key reached the popup: answered \(clicked), closed \(closed)")
    }
  }

  // MARK: only the owner's own click answers

  /// A real mouse click on an answer button; Accessibility presses and AppleScript send no mouse event, so the button's action is judged by the
  /// event the app is handling when it runs. `pid` and `state` are the source fields the system stamps: 0 and the hardware state for the mouse
  /// itself, the poster's process id for a click a program posted. The event is only made here, never posted.
  private func mouse(
    _ type: NSEvent.EventType, on b: NSButton, at: NSPoint? = nil, age: TimeInterval = 0, window: Int? = nil, pid: Int64 = 0,
    state: Int64 = PopupClickCheck.hidSystemStateId
  ) throws -> NSEvent {
    let p = at ?? b.convert(NSPoint(x: b.bounds.midX, y: b.bounds.midY), to: nil)
    let e = try #require(
      NSEvent.mouseEvent(
        with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime - age, windowNumber: window ?? b.window?.windowNumber ?? 0,
        context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
    let cg = try #require(e.cgEvent)
    cg.setIntegerValueField(.eventSourceUnixProcessID, value: pid)
    cg.setIntegerValueField(.eventSourceStateID, value: state)
    // A CGEvent's location is global with a top-left origin; how NSEvent(cgEvent:) maps it into a window that is never on screen depends on
    // where AppKit thinks the window is. Measure that offset once (x keeps its direction, y flips), then aim at the button with it.
    // Only move it when it misses (as `guiMouse`): in a VM session any write to `cg.location` makes AppKit read it back outside the window.
    let probe = try #require(NSEvent(cgEvent: cg)).locationInWindow
    if abs(probe.x - p.x) > 0.5 || abs(probe.y - p.y) > 0.5 {
      cg.location = CGPoint(x: cg.location.x + p.x - probe.x, y: cg.location.y - (p.y - probe.y))
    }
    let stamped = try #require(NSEvent(cgEvent: cg))
    try #require(stamped.type == e.type)
    if window == nil {
      try #require(
        stamped.windowNumber == e.windowNumber && abs(stamped.locationInWindow.x - p.x) <= 0.5 && abs(stamped.locationInWindow.y - p.y) <= 0.5,
        "test error: the stamped copy reads back at \(stamped.locationInWindow) in window \(stamped.windowNumber), not \(p) in \(e.windowNumber)")
    }
    return stamped
  }

  @Test func onlyAFreshLeftMouseClickInsideTheButtonCountsAsAnAnswer() throws {
    _ = NSApplication.shared
    let panel = NeedsYouPopupController.makePanel(for: popup(item(idA)), onClick: { _ in }, onClose: {})
    let b = try #require(buttons(in: try content(panel)).first { $0.tag >= 0 })
    #expect(NeedsYouPopupView.isRealClick(try mouse(.leftMouseUp, on: b), on: b))
    #expect(NeedsYouPopupView.isRealClick(try mouse(.leftMouseDown, on: b), on: b), "the mouse-down of that click")
    #expect(!NeedsYouPopupView.isRealClick(nil, on: b), "an Accessibility press or AppleScript: no event")
    #expect(!NeedsYouPopupView.isRealClick(try mouse(.leftMouseUp, on: b, age: 5), on: b), "a stale event")
    #expect(!NeedsYouPopupView.isRealClick(try mouse(.rightMouseUp, on: b), on: b))
    #expect(!NeedsYouPopupView.isRealClick(try mouse(.mouseMoved, on: b), on: b))
    #expect(!NeedsYouPopupView.isRealClick(try mouse(.leftMouseUp, on: b, at: NSPoint(x: -50, y: -50)), on: b), "a click somewhere else")
    #expect(!NeedsYouPopupView.isRealClick(try mouse(.leftMouseUp, on: b, window: b.window!.windowNumber + 1), on: b), "a click in another window")
    #expect(!NeedsYouPopupView.isRealClick(try mouse(.leftMouseUp, on: b, pid: 4242), on: b), "a click another program posted")
    #expect(!NeedsYouPopupView.isRealClick(try mouse(.leftMouseUp, on: b, state: 0), on: b), "a click posted from the combined session state")
    let key = try #require(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: b.window?.windowNumber ?? 0, context: nil, characters: "\r", charactersIgnoringModifiers: "\r", isARepeat: false, keyCode: 36))
    #expect(!NeedsYouPopupView.isRealClick(key, on: b))
  }

  @Test func theDefaultEventSourceIsTheAppsCurrentEventSoATestClickWithNoEventIsIgnored() throws {
    _ = NSApplication.shared
    var clicked: [Int] = []
    let panel = NeedsYouPopupController.makePanel(for: popup(item(idA)), onClick: { clicked.append($0) }, onClose: {})
    let b = try #require(buttons(in: try content(panel)).first { $0.tag == 0 })
    click(b)
    #expect(clicked.isEmpty, "NSApp.currentEvent is nil here, as it is for an Accessibility press")
  }

  /// Each of these answers a safety question, and only a person's own click at the Mac may answer it. No answer button reacts to an Accessibility
  /// or AppleScript press (no event), a click another program posted (it carries that program's process id), one from the combined session
  /// state or an old one; the owner's own click answers.
  @Test(arguments: [
    (DialogReader.Kind.trust, ["No, exit", "Yes, I trust this folder"]), (.apiKey, ApiKeyCard.buttons),
    (.mcpConsent, ["Use this connected tool", "Use this and all future connected tools in this project", "Continue without using this connected tool"]),
    (.devChannels, ["I am using this for local development", "Exit"]),
  ])
  func aSafetyQuestionIsAnsweredOnlyByARealClickNeverByAProgram(_ kind: DialogReader.Kind, _ titles: [String]) throws {
    _ = NSApplication.shared
    var clicked: [Int] = []
    var event: NSEvent?
    var q = item(idA, kind: kind)
    if kind != .mcpConsent { q.dialog.options = titles }
    let panel = NeedsYouPopupController.makePanel(for: popup(q), onClick: { clicked.append($0) }, onClose: {}, currentEvent: { event })
    let answers = buttons(in: try content(panel)).filter { $0.tag >= 0 }.sorted { $0.tag < $1.tag }
    #expect(answers.map(\.title) == titles)
    for b in answers {
      event = nil
      b.performClick(nil)
      for e in [nil, try mouse(.leftMouseUp, on: b, pid: 4242), try mouse(.leftMouseUp, on: b, state: 0), try mouse(.leftMouseUp, on: b, age: 5)] {
        event = e
        click(b)
      }
    }
    #expect(clicked.isEmpty, "a program answered: \(clicked)")
    event = try mouse(.leftMouseUp, on: answers[1])
    click(answers[1])
    #expect(clicked == [1], "the owner's own click answers")
  }

  @Test func aFailureReplacesTheButtonsWithTheWords() throws {
    _ = NSApplication.shared
    var p = popup(item(idA))
    p.phase = .failed("Already answered on Ada's iPhone")
    let panel = NeedsYouPopupController.makePanel(for: p, onClick: { _ in }, onClose: {})
    let v = try #require(panel.contentView)
    #expect(buttons(in: v).filter { $0.tag >= 0 }.isEmpty)
    #expect(texts(v).contains("Already answered on Ada's iPhone"))
  }

  // MARK: the controller

  final class Box { var offers: [NeedsYouPopupItem] = []; var quiet: Bool? = false; var clock: Double = 1000; var asked = 0 }

  private func controller(_ b: Box) -> (NeedsYouPopupController, NeedsYouPopupCoordinator, Spy) {
    let c = NeedsYouPopupCoordinator(offers: { b.offers }, quiet: { b.quiet }, now: { b.clock }, answer: { _, _, _, _ in b.asked += 1 })
    let ctl = NeedsYouPopupController(coordinator: c)
    let spy = Spy()
    ctl.orderFront = {
      spy.fronted.append($0)
      spy.origins.append($0.frame.origin)
    }
    return (ctl, c, spy)
  }
  /// `orderFront` is replaced by this: it records which panels were put on the screen and where they stood at that moment, and shows nothing.
  final class Spy {
    var fronted: [NSPanel] = []
    var origins: [NSPoint] = []
  }

  @Test func theWindowGoesWhenTheDialogGoesAndNotBeforeQuietEnds() {
    _ = NSApplication.shared
    let b = Box()
    b.offers = [item(idA)]
    b.quiet = true
    let (ctl, _, spy) = controller(b)
    ctl.tick()
    #expect(ctl.panels.isEmpty && spy.fronted.isEmpty, "quiet hours: no popup")
    b.quiet = false
    ctl.tick()
    #expect(Set(ctl.panels.keys) == [idA])
    b.offers = []
    ctl.tick()
    #expect(ctl.panels.isEmpty)
  }

  /// A popup that slides under the cursor (the one above it closed or grew) must not be answered by the click meant for what was there.
  @Test func aPanelThatMovesHasItsClickDelayRestarted() throws {
    _ = NSApplication.shared
    let b = Box()
    b.offers = [item(idA, thread: "a", seen: "2026-11-07T10:00:01.000Z"), item(idB, thread: "b", seen: "2026-11-07T10:00:02.000Z")]
    let (ctl, _, _) = controller(b)
    ctl.tick()
    let panelB = try #require(ctl.panels[idB])
    let yBefore = panelB.frame.origin.y
    let btn = try #require(buttons(in: try content(panelB)).first { $0.tag == 1 })
    var event: NSEvent?
    ctl.currentEvent = { event }
    b.clock += NeedsYouPopupCoordinator.clickDelay + 1
    b.offers = [item(idB, thread: "b", seen: "2026-11-07T10:00:02.000Z")]  // the popup above it is gone: this one moves up
    ctl.tick()
    #expect(ctl.panels[idB] === panelB && panelB.frame.origin.y != yBefore, "control: the same panel moved")
    event = try mouse(.leftMouseUp, on: btn)
    click(btn)
    #expect(b.asked == 0, "it moved just now: the click was ignored")
    b.clock += NeedsYouPopupCoordinator.clickDelay + 0.1
    ctl.tick()
    click(btn)
    #expect(b.asked == 1)
  }

  // MARK: the live wiring

  final class FakeSource: NeedsYouPopupSource, @unchecked Sendable {
    private let lock = NSLock()
    private var _asked: [String] = []
    var asked: [String] { lock.withLock { _asked } }
    func popupOffers() -> [NeedsYouPopupItem] { [item(idA)] }
    func popupAnswer(thread: String, dialogId: String, action: NeedsYouPopupAction, completion: @escaping @Sendable (PopupAnswerResult) -> Void) {
      lock.withLock { _asked.append("\(thread)|\(dialogId)|\(action)") }
      // the worker queue: not the main thread
      DispatchQueue.global().asyncAfter(deadline: .now() + 0.05) { completion(.nothing(.screenChanged)) }
    }
  }

  /// Waits without holding the main actor, so the timer, the main queue and the tasks the app uses all run as they do in the app.
  private func until(_ timeout: TimeInterval, _ cond: () -> Bool) async -> Bool {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
      if cond() { return true }
      try? await Task.sleep(for: .milliseconds(20))
    }
    return cond()
  }

  private func texts(_ v: NSView) -> [String] {
    var out: [String] = []
    for s in v.subviews {
      if let t = s as? NSTextField { out.append(t.stringValue) }
      out += texts(s)
    }
    return out
  }

  @Test func theLiveWiringTicksByItselfAndAnAnswerComesBackToTheMainThread() async throws {
    _ = NSApplication.shared
    let source = FakeSource()
    let ctl = NeedsYouPopupController(source: source, quiet: { false }, interval: 0.05)
    defer { ctl.stop() }
    let spy = Spy()
    ctl.orderFront = { spy.fronted.append($0) }
    #expect(await until(5) { ctl.panels[idA] != nil }, "the timer never put the popup up")
    #expect(spy.fronted.count == 1)
    var event: NSEvent?
    ctl.currentEvent = { event }
    try await Task.sleep(for: .seconds(0.9))  // let the first moment pass (0.6 s, the real clock here)
    let panel = try #require(ctl.panels[idA])
    let btn = try #require(buttons(in: try content(panel)).first { $0.tag == 1 })
    event = try mouse(.leftMouseUp, on: btn)
    click(btn)
    #expect(await until(5) { source.asked.count == 1 })
    #expect(source.asked.first?.contains("garden|\(idA)|choose(1") == true, "\(source.asked)")
    #expect(await until(5) { ctl.panels[idA].flatMap { $0.contentView }.map { texts($0).contains { $0.hasPrefix("Nothing pressed") } } == true }, "the answer never reached the popup: \(ctl.panels[idA].flatMap { $0.contentView }.map { texts($0) } ?? [])")
  }

  @Test func theQuietDecisionIsTheStatusCoordinatorsAndUnknownShows() {
    _ = NSApplication.shared
    let sc = StatusCoordinator.shared
    let saved = sc.now
    defer { sc.now = saved; sc.setQuietForTest(nil) }
    let q = QuietWindow.read(Data(#"{"quiet_window":{"start":"22:00","end":"06:00"},"timezone":"Etc/GMT+5"}"#.utf8))
    sc.setQuietForTest(q)
    sc.now = { Date(timeIntervalSince1970: 1_793_455_200 + 14 * 3600) }  // 23:00 in the UTC-5 zone: inside the window
    #expect(NeedsYouPopupController.statusQuiet() == true)
    sc.now = { Date(timeIntervalSince1970: 1_793_455_200 + 22 * 3600) }  // 07:00, after the window
    #expect(NeedsYouPopupController.statusQuiet() == false)
  }

}
