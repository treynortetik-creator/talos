import AppKit
import Foundation
import SwiftTerm
import Testing
import TalosDesktopCore
@testable import TalosDesktop
import TalosTestSupport

/// The app's own enroll: the four words in the app's sign-in window, "The words match" writes `y` once to the enroll child's pty,
/// "They don't match" ends it. A real child on a real pty (a script that prints what `talos-app enroll` prints); no tmux, no Terminals window.
@Suite("Pairing confirm", .serialized, .guiExclusive, .enabled(if: guiTestsEnabled))
@MainActor
struct PairingConfirmGuiTests {
  struct World {
    var dir: String
    var web: WebController
    var relay: FakeRelay
    var cfg: DesktopConfig
  }

  /// `prompt`: what the child prints after the link; it then reads one answer line into `answer` and exits.
  func world(prompt: String, then: String = "IFS= read -r ans; printf '%s' \"$ans\" > ANSWER") async throws -> World {
    let dir = (TestTemp.base as NSString).appendingPathComponent("pairing-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let relay = try FakeRelay { _ in
      .init(body: "<script>window.talosNative={receive:function(j){}};\(talosPost)({type:'ready',shell_api:1,features:[],signed_in:false})</script>")
    }
    let web = WebController()
    web.openExternal = { _ in }
    web.configure(relay: relay.relay)
    web.prepare()
    #expect(await pumpUntil(4) { web.pageReady })
    writeScript(dir + "/talos-app", """
      #!/bin/bash
      echo run >> '\(dir)/runs'
      echo 'Open this link on the device you want to add (it works once, for 10 minutes):'
      echo '\(relay.origin)/enroll#0123456789ABCDEFGHJKMNPQRS'
      sleep 0.2
      \(prompt)
      \(then.replacingOccurrences(of: "ANSWER", with: "'\(dir)/answer'"))
      echo "ended" > '\(dir)/ended'
      """)
    var cfg = DesktopConfig.defaults
    cfg.talosAppCommand = [dir + "/talos-app"]
    return World(dir: dir, web: web, relay: relay, cfg: cfg)
  }

  func armed(_ p: PairingController) {
    // the controller is a shared singleton: every test starts from the same settings, whatever the one before changed
    p.readDelay = 0.05
    p.pinWait = PairingSession.defaultPinWait
    p.exitGrace = 15
    p.renewGrace = 0
    p.writeOverride = nil
    p.now = Date.init
    p.front = { _ in }
  }

  /// The panel with its words drawn, its approve button, and a click event on it from a given origin (pid 0 and the hardware state: the owner's hand).
  func approveSetup(_ p: PairingController) throws -> (panel: PairingPanel, button: NSButton) {
    let panel = try #require(p.panelForTest)
    panel.render()
    panel.contentView?.layoutSubtreeIfNeeded()
    return (panel, try #require(panel.approveButton, "no approve button: the words are not up"))
  }

  func clickEvent(_ panel: PairingPanel, _ b: NSButton, pid: Int64 = 0) throws -> NSEvent {
    try guiMouse(.leftMouseUp, in: panel, at: b.convert(NSPoint(x: b.bounds.midX, y: b.bounds.midY), to: nil), pid: pid)
  }

  /// The button's own action, run while the app is handling `event` (nil: an Accessibility press or AppleScript, which send no mouse event).
  func press(_ p: PairingController, event: NSEvent?) throws {
    let (panel, b) = try approveSetup(p)
    panel.handlingEvent = { event }
    click(b)
  }

  func humanApprove(_ p: PairingController) throws {
    let (panel, b) = try approveSetup(p)
    try press(p, event: try clickEvent(panel, b))
  }

  func answer(_ w: World) -> String { (try? String(contentsOfFile: w.dir + "/answer", encoding: .utf8)) ?? "" }

  let whole = "printf 'Pin \"Mac app\" [aardvark adroitness absurd adviser]? [y/N] '"

  @Test func theWordsAppearAndConfirmSendsYExactlyOnce() async throws {
    let w = try await world(prompt: whole)
    defer { w.relay.stop() }
    let p = PairingController.shared
    armed(p)
    let details = p.detailsShown
    p.start(config: w.cfg, web: w.web)
    #expect(await pumpUntil(8) { p.phase == .confirm(["aardvark", "adroitness", "absurd", "adviser"]) }, "phase \(p.phase)")
    #expect(await pumpUntil(2) { p.confirmEnabled })
    try humanApprove(p)
    p.panelForTest?.render()
    #expect(p.panelForTest?.approveButton == nil, "a second press: there is no button any more")
    #expect(await pumpUntil(5) { answer(w).hasPrefix("y") }, "the child got: \(answer(w).debugDescription)")
    #expect(answer(w) == "y", "exactly one y: \(answer(w).debugDescription)")
    // a whole setup run, and no Terminals window was ever shown
    #expect(p.detailsShown == details, "a whole setup run opened the terminal pane")  // (not the global show counter: other suites' controllers may open it)
    p.cancel()
    #expect(await pumpUntil(5) { !p.isRunning })
  }

  @Test func theyDontMatchSendsNoEndsTheChildAndOffersANewCode() async throws {
    let w = try await world(prompt: whole)
    defer { w.relay.stop() }
    let p = PairingController.shared
    armed(p)
    p.start(config: w.cfg, web: w.web)
    #expect(await pumpUntil(8) { p.confirmEnabled })
    p.mismatch()
    #expect(p.phase == .mismatch)
    p.panelForTest?.render()
    #expect(p.panelForTest?.approveButton == nil, "nothing confirms after They don't match")
    #expect(await pumpUntil(5) { !p.isRunning }, "child still running")
    #expect(!answer(w).hasPrefix("y"))
    p.cancel()
  }

  func runs(_ w: World) -> Int { ((try? String(contentsOfFile: w.dir + "/runs", encoding: .utf8)) ?? "").split(separator: "\n").count }

  static func iso(_ d: Date) -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: d)
  }

  /// The code's time passes while a phone is on it, with words that can be answered or with ones that cannot be read: no second code.
  /// The controller's clock is moved past the code's time, so nothing waits for it.
  @Test func aCodeAPhoneIsOnIsNeverReplaced() async throws {
    for (words, readable) in [("aardvark adroitness absurd adviser", true), ("a b c d", false)] {
      let w = try await world(
        prompt: "echo 'This link works until: \(Self.iso(Date().addingTimeInterval(30)))'; printf 'Pin \"iPhone (Home Screen)\" [\(words)]? [y/N] '",
        then: "sleep 30")
      defer { w.relay.stop() }
      let p = PairingController.shared
      armed(p)
      p.start(config: w.cfg, web: w.web, purpose: .phone, ownWindow: true)
      let want: PairingPhase = readable ? .confirm(words.split(separator: " ").map(String.init)) : .waiting
      #expect(await pumpUntil(8) { p.expiresAt != nil && p.phase == want }, "\(words): \(p.phase)")
      await pump(0.3)  // the whole question is on the screen
      p.now = { Date().addingTimeInterval(45) }  // past the code's time and its grace, inside the time to answer
      await pump(2.2)  // two ticks of the watch
      #expect(runs(w) == 1 && p.isRunning && !p.renewing, "\(words): the code was replaced under a phone")
      #expect(p.phase == want, "\(words): \(p.phase)")
      if !readable {
        p.panelForTest?.render()
        #expect(p.panelForTest?.approveButton == nil && !p.confirmEnabled, "nothing confirms words that cannot be read")
        #expect(answer(w) == "")
      }
      p.cancel()
      #expect(await pumpUntil(5) { !p.isRunning })
    }
  }

  // MARK: only a real human click on the button approves (R1-1)

  @Test func noSyntheticKeyOrClickAndNoAccessibilityPressApproves() async throws {
    let w = try await world(prompt: whole, then: "IFS= read -r ans; printf '%s' \"$ans\" > ANSWER")
    defer { w.relay.stop() }
    let p = PairingController.shared
    armed(p)
    p.start(config: w.cfg, web: w.web)
    #expect(await pumpUntil(8) { p.confirmEnabled })
    let (panel, b) = try approveSetup(p)
    // an agent's screen_key "enter" or an osascript keystroke: dropped at the app's gate because this is a prompt window
    #expect(SyntheticInputGuard.isPromptWindow(panel))
    let key = try guiKey(.keyDown, in: panel, pid: 4242)
    #expect(SyntheticInputGuard.admit(key, flight: SyntheticInput.Flight()) == false)
    // even a Return that gets through (hardware origin) finds no default button, no key equivalent, and a window that is never key
    let hw = try guiKey(.keyDown, in: panel)
    #expect(panel.performKeyEquivalent(with: hw) == false)
    panel.sendEvent(hw)
    #expect(b.keyEquivalent == "" && panel.defaultButtonCell == nil)
    #expect(panel.canBecomeKey == false && panel.canBecomeMain == false)
    // a click a program posted (cliclick, a computer-use tool) carries its pid
    let posted = try clickEvent(panel, b, pid: 4242)
    #expect(SyntheticInputGuard.admit(posted, flight: SyntheticInput.Flight()) == false, "dropped at the gate before it reaches the panel")
    try press(p, event: posted)  // and if it got to the action anyway
    #expect(p.approve(clickedBy: posted, on: b) == false)
    #expect(b.isAccessibilityElement() == false, "the approve button is not offered to Accessibility")
    try press(p, event: nil)  // an AXPress runs the action with no mouse event
    await pump(0.3)
    #expect(answer(w) == "", "the child got: \(answer(w).debugDescription)")
    #expect(p.phase == .confirm(["aardvark", "adroitness", "absurd", "adviser"]), "nothing was approved: \(p.phase)")
    p.cancel()
    #expect(await pumpUntil(5) { !p.isRunning })
  }

  // MARK: the window never takes the keyboard, is kept out of screenshots (R1-2, R1-7)

  @Test func theSignInWindowTakesNoKeyAndIsSecret() async throws {
    let w = try await world(prompt: whole, then: "sleep 30")
    defer { w.relay.stop() }
    let p = PairingController.shared
    armed(p)
    p.front = { PairingPanel.bringToFront($0) }  // the real fronting this time
    p.start(config: w.cfg, web: w.web)
    #expect(await pumpUntil(8) { p.confirmEnabled })
    let panel = try #require(p.panelForTest)
    #expect(panel.isVisible)
    #expect(panel.isKeyWindow == false && panel.canBecomeKey == false)
    #expect(panel.styleMask.contains(.nonactivatingPanel))
    #expect(ScreenSecretWindows.current.contains(UInt32(panel.windowNumber)), "a screenshot would show the four words")
    #expect(panel.sharingType == .none)
    let number = UInt32(panel.windowNumber)
    p.cancel()
    #expect(!ScreenSecretWindows.current.contains(number), "forgotten once it is closed")
    #expect(await pumpUntil(5) { !p.isRunning })
  }

  @Test func theXBeforeConfirmDeclinesAndEndsTheChild() async throws {
    let w = try await world(prompt: whole, then: "sleep 30")
    defer { w.relay.stop() }
    let p = PairingController.shared
    armed(p)
    p.start(config: w.cfg, web: w.web)
    #expect(await pumpUntil(8) { p.confirmEnabled })
    let panel = try #require(p.panelForTest)
    #expect(panel.windowShouldClose(panel) == false)
    #expect(await pumpUntil(5) { !p.isRunning })
    #expect(p.phase == .idle)
  }
}
