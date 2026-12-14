import AppKit
import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

@testable import TalosDesktop
@testable import TalosSupervisor

/// #1487 review round 1: the press check on real events (built here, never read from the screen), and the pty runner a press starts
/// `talos-app supervise start` with, run for real against small shell scripts. The host is the shared one, put back by `scratchWorld`.
@Suite("Owner press, real events and the pty runner", .serialized, .guiExclusive, .scratchWorld, .enabled(if: guiTestsEnabled))
@MainActor
struct OwnerPressGuiTests {
  // MARK: events

  /// A mouse-up as the hardware makes it: source state 1 (the HID system state); `pid` is the posting process (0 for hardware).
  func cgMouseUp(pid: Int64 = 0, state: Int64? = nil) throws -> NSEvent {
    let cg = try #require(
      CGEvent(
        mouseEventSource: CGEventSource(stateID: .hidSystemState), mouseType: .leftMouseUp, mouseCursorPosition: .zero, mouseButton: .left))
    return try stamp(cg, pid: pid, state: state)
  }

  func cgKey(_ code: CGKeyCode, repeating: Bool = false, pid: Int64 = 0) throws -> NSEvent {
    let cg = try #require(CGEvent(keyboardEventSource: CGEventSource(stateID: .hidSystemState), virtualKey: code, keyDown: true))
    if repeating { cg.setIntegerValueField(.keyboardEventAutorepeat, value: 1) }
    return try stamp(cg, pid: pid, state: nil)
  }

  private func stamp(_ cg: CGEvent, pid: Int64, state: Int64?) throws -> NSEvent {
    cg.timestamp = DispatchTime.now().uptimeNanoseconds
    cg.setIntegerValueField(.eventSourceUnixProcessID, value: pid)
    if let state { cg.setIntegerValueField(.eventSourceStateID, value: state) }
    return try #require(NSEvent(cgEvent: cg))
  }

  /// The host's clock, 0.1 s after the event (the age a real click has when its action runs).
  func clock(after e: NSEvent) {
    let at = e.timestamp + 0.1
    SuperviseAgentHost.shared.pressClock = { at }
  }

  /// An AppKit mouse-up in window `n`; it has no hardware source of its own, so the test says the source is the hardware's.
  func windowClick(_ n: Int) throws -> NSEvent {
    SuperviseAgentHost.shared.eventSource = { _ in (0, PopupClickCheck.hidSystemStateId) }
    let e = try #require(
      NSEvent.mouseEvent(
        with: .leftMouseUp, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: n,
        context: nil, eventNumber: 1, clickCount: 1, pressure: 0))
    clock(after: e)
    return e
  }

  @Test func theSourceFieldsComeOffTheEventsCGEvent() throws {
    let host = SuperviseAgentHost.shared
    let hardware = try cgMouseUp()
    #expect(host.eventSource(hardware) == (0, PopupClickCheck.hidSystemStateId))
    let posted = try cgMouseUp(pid: 4242)
    #expect(host.eventSource(posted).pid == 4242)
    clock(after: hardware)
    host.notePress(hardware, site: .statusMenu)
    #expect(host.ownerPress != nil, "a hardware mouse-up in the status menu counts")
    host.ownerPress = nil
    clock(after: posted)
    host.notePress(posted, site: .statusMenu)
    #expect(host.ownerPress == nil, "an event another process posted does not")
  }

  @Test func aSourceStateThatIsNotTheHardwaresCountsForNothing() throws {
    let host = SuperviseAgentHost.shared
    let e = try cgMouseUp(state: 0)
    clock(after: e)
    host.notePress(e, site: .statusMenu)
    #expect(host.ownerPress == nil)
  }

  @Test func onlyReturnAndSpaceKeyPressesCountAndAHeldKeyDoesNot() throws {
    let host = SuperviseAgentHost.shared
    for code: CGKeyCode in [36, 49] {
      let e = try cgKey(code)
      #expect(SuperviseAgentHost.pressKind(e) == (code == 36 ? .returnKeyDown : .spaceKeyDown))
      clock(after: e)
      host.notePress(e, site: .statusMenu)
      #expect(host.ownerPress != nil, "key \(code)")
      host.ownerPress = nil
    }
    let held = try cgKey(36, repeating: true)
    #expect(SuperviseAgentHost.pressKind(held) == .other, "a held key repeating is not a press")
    clock(after: held)
    host.notePress(held, site: .statusMenu)
    #expect(host.ownerPress == nil)
    let letter = try cgKey(0)
    clock(after: letter)
    host.notePress(letter, site: .statusMenu)
    #expect(host.ownerPress == nil, "any other key")
  }

  @Test func anEventOlderThanASecondCountsForNothing() throws {
    let host = SuperviseAgentHost.shared
    let e = try cgMouseUp()
    let at = e.timestamp + 1.5
    host.pressClock = { at }
    host.notePress(e, site: .statusMenu)
    #expect(host.ownerPress == nil)
  }

  // R1-1
  @Test func aSettingsButtonCountsOnlyAnEventOfTheSettingsWindow() throws {
    let host = SuperviseAgentHost.shared
    PressWindows.register(.settings) { 12 }
    defer { PressWindows.forget(.settings) }
    host.notePress(try windowClick(12), site: .settings)
    #expect(host.ownerPress != nil, "a real click in the settings window")
    host.ownerPress = nil
    host.notePress(try windowClick(31), site: .settings)
    #expect(host.ownerPress == nil, "a real click in another Talos window is not this button's press")
    host.notePress(try windowClick(0), site: .settings)
    #expect(host.ownerPress == nil)
  }

  @Test func aButtonWhoseWindowIsNotKnownCountsForNothing() throws {
    PressWindows.forget(.setup)
    SuperviseAgentHost.shared.notePress(try windowClick(12), site: .setup)
    #expect(SuperviseAgentHost.shared.ownerPress == nil, "fail closed")
  }

  @Test func theStatusMenusPressIsNotAClickInAWindowOfOurs() throws {
    let host = SuperviseAgentHost.shared
    host.notePress(try windowClick(0), site: .statusMenu)
    #expect(host.ownerPress != nil, "the live menu click carried window 0")
    host.ownerPress = nil
    host.notePress(try windowClick(31), site: .statusMenu)
    #expect(host.ownerPress == nil, "a click in a Talos window, borrowed by an Accessibility press of the menu's Restart")
  }

  // MARK: the pty runner

  func pty(_ script: String, timeout: Double = 20) -> RunResult {
    SuperviseAgentHost.ptyRun(["/bin/sh", "-c", script], ["PATH": "/usr/bin:/bin"], timeout)
  }

  @Test func theChildRunsOnATerminalAndItsOutputIsStdout() {
    let r = pty("test -t 0 && test -t 1 && test -t 2 && echo ready")
    #expect(r.status == 0)
    #expect(r.out == "ready\n")
    #expect(r.err.isEmpty)
    #expect(!r.timedOut)
  }

  @Test func aFailureGivesItsStatusAndItsTextAsStderr() {
    let r = pty("echo 'talos-app: the owner stopped Main'; exit 3")
    #expect(r.status == 3)
    #expect(r.out.isEmpty)
    #expect(r.err == "talos-app: the owner stopped Main\n")
    #expect(!r.timedOut)
  }

  @Test func aProgramThatIsNotThereIsStatus127AndNotATimeout() {
    let r = SuperviseAgentHost.ptyRun(["/home/alex/bin/no-such-talos-app", "supervise", "start"], [:], 5)
    #expect(r.status == 127)
    #expect(!r.timedOut)
    #expect(!r.err.isEmpty, "the owner sees why")
  }

  // R1-2
  @Test func aStartThatHangsIsATimeoutNotAMissingProgram() {
    let r = SuperviseAgentHost.ptyRun(["/bin/sleep", "60"], [:], 1)
    #expect(r.timedOut, "a hung start is not 'talos-app could not run'")
    #expect(r.status != 127)
    let out = SuperviseAgentRunner.run(
      arguments: ["60"], command: ["/bin/sleep"], env: [:], home: "/home/alex/.config/talos/app", timeout: 1, via: SuperviseAgentHost.ptyRun)
    #expect(out.timedOut || out.note == "timed out", "the note is the one the plain runner gives: \(out)")
    #expect(out.note == "timed out")
  }

  // R1-3
  @Test func aTimeoutEndsTheWholeGroupAndALeftGrandchildHoldingTheTerminalDoesNotLeak() throws {
    let pidFile = TestTemp.base + "talos-testtemp-\(getpid())-ownerpress-grandchild.pid"
    try? FileManager.default.removeItem(atPath: pidFile)
    defer { try? FileManager.default.removeItem(atPath: pidFile) }
    let started = Date()
    // the shell waits on a long sleep it started (a hung bun or node under a wrapper); the sleep inherits the terminal and ignores
    // the plain stop, so only a kill of the whole group ends it
    let r = pty("(trap '' TERM HUP; exec sleep 300) & echo $! > '\(pidFile)'; wait", timeout: 2)
    var grandchild: Int32 = 0
    defer { if grandchild > 0 { kill(grandchild, SIGKILL) } }  // never leave it, whatever the result
    let text = try #require(try? String(contentsOfFile: pidFile, encoding: .utf8), "the script never ran")
    grandchild = try #require(Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)))
    #expect(r.timedOut)
    #expect(Date().timeIntervalSince(started) < 15, "the reader never ended: the run waited on the grandchild's terminal")
    var gone = false
    for _ in 0..<50 where !gone {
      if kill(grandchild, 0) != 0 && errno == ESRCH { gone = true } else { usleep(100_000) }
    }
    #expect(gone, "the grandchild \(grandchild) outlived the timeout")
  }

  @Test func aCleanExitEndsWhatTheStartLeftBehindOnTheTerminalToo() throws {
    let pidFile = TestTemp.base + "talos-testtemp-\(getpid())-ownerpress-holder.pid"
    try? FileManager.default.removeItem(atPath: pidFile)
    defer { try? FileManager.default.removeItem(atPath: pidFile) }
    let started = Date()
    let r = pty("sleep 300 & echo $! > '\(pidFile)'; echo done", timeout: 20)
    var holder: Int32 = 0
    defer { if holder > 0 { kill(holder, SIGKILL) } }
    let text = try #require(try? String(contentsOfFile: pidFile, encoding: .utf8), "the script never ran")
    holder = try #require(Int32(text.trimmingCharacters(in: .whitespacesAndNewlines)))
    #expect(r.status == 0)
    #expect(r.out == "done\n")
    #expect(Date().timeIntervalSince(started) < 15, "the run waited for the holder to let go of the terminal")
    var gone = false
    for _ in 0..<50 where !gone {
      if kill(holder, 0) != 0 && errno == ESRCH { gone = true } else { usleep(100_000) }
    }
    #expect(gone, "the holder \(holder) outlived the start")
  }

  @Test func thePtyOutcomesMapToRunResultsTheWayThePlainRunnerShapesThem() {
    let ok = SuperviseAgentHost.ptyResult(.finished(status: 0, text: "started\n"))
    #expect(ok == RunResult(status: 0, stdout: Data("started\n".utf8), stderr: Data(), timedOut: false))
    let failed = SuperviseAgentHost.ptyResult(.finished(status: 2, text: "boom\n"))
    #expect(failed == RunResult(status: 2, stdout: Data(), stderr: Data("boom\n".utf8), timedOut: false))
    let hung = SuperviseAgentHost.ptyResult(.timedOut(text: "partial"))
    #expect(hung.timedOut && hung.status != 0 && hung.status != 127 && hung.stdout.isEmpty)
    let none = SuperviseAgentHost.ptyResult(.couldNotRun("could not start /x (error 2)"))
    #expect(none == RunResult(status: 127, stdout: Data(), stderr: Data("could not start /x (error 2)".utf8), timedOut: false))
  }

  @Test func aLongWarningBeforeTheRefusalDoesNotCutTheRefusalOutOfTheNote() {
    let warning = String(repeating: "w", count: 500)
    let text = warning + "\r\n" + SuperviseAgent.ownerStoppedRefusal + "; he can start it from the phone\r\n"
    let out = SuperviseAgentRunner.run(
      arguments: [], command: ["/x"], env: [:], home: "/home/alex/.config/talos/app", via: { _, _, _ in
        SuperviseAgentHost.ptyResult(.finished(status: 1, text: text))
      })
    #expect(!out.ok)
    #expect(SuperviseAgent.hasLine(out.note, startingWith: SuperviseAgent.ownerStoppedRefusal), "the note kept only the warning")
  }

  // R1-5
  @Test func aWarningBeforeTheLineStillMatches() {
    let warned = "(node:1) Warning: something\n\u{1B}[33mnotice\u{1B}[0m\r\n" + SuperviseAgent.noSupervisorLine + " (start it with: x)\r\n"
    #expect(SuperviseAgent.hasLine(warned, startingWith: SuperviseAgent.noSupervisorLine))
    #expect(!SuperviseAgent.hasLine(warned, startingWith: SuperviseAgent.ownerStoppedRefusal))
    #expect(!SuperviseAgent.hasLine("nothing talos-app: no supervisor is running", startingWith: SuperviseAgent.noSupervisorLine), "a line starts with it")
  }
}
