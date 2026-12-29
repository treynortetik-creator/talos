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
  @Test func noButtonHasAKeyEquivalentAndAReturnOrEscapeKeystrokePressesNothing() throws {
    _ = NSApplication.shared
    for kind in [DialogReader.Kind.trust, .mcpConsent, .login] {
      var clicked: [Int] = [], closed = 0
      let panel = NeedsYouPopupController.makePanel(for: popup(item(idA, kind: kind)), onClick: { clicked.append($0) }, onClose: { closed += 1 })
      let all = buttons(in: try content(panel))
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
  final class Spy {
    var fronted: [NSPanel] = []
    var origins: [NSPoint] = []
  }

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
}
