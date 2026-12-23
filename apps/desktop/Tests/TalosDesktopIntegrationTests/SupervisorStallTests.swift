import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// What the owner is told when the session needs them, and that a warning is neither lost nor said twice as the screen changes
/// under it. Real pty or real private tmux, the fake `claude`; every wait only caps a hang. A deadline is passed by moving the
/// supervisor's clock on, never by waiting for it.
@Suite("Supervisor stall warnings (real pty, real tmux)", .serialized)
struct SupervisorStallTests {
  private static func timings() -> Supervisor.Timings {
    var t = Supervisor.Timings()
    t.tick = 0.2
    t.agentsPoll = 0.5
    t.backoff = Backoff(steps: [0.3, 0.5, 0.5, 0.5, 0.5], jitter: 0)
    t.dialogStall = 0  // the dialog has been up long enough as soon as it is up
    t.stopGrace = 3
    return t
  }

  private let login = Supervisor.NeedsYou.dialog("login expired")
  private let loginKey = "needs_you why=stall:login expired"

  private func count(_ needle: String, in text: String) -> Int { text.components(separatedBy: needle).count - 1 }

  /// Passes the start deadline: each poll moves the clock on, until the supervisor says it has waited too long.
  private func startStalls(_ r: Rig) -> Bool {
    r.wait(60) { r.clock.advance(60); r.sup.tickNow(); return r.sup.status.needsYou == .startStalled }
  }

  /// The message of a red wait on `.stuck`: what the supervisor said, then every agents call it made, so the failure tells a poll
  /// that never ran from a slow `claude agents` or an unreadable (nil) answer.
  private func why(_ r: Rig) -> String {
    "needsYou \(String(describing: r.sup.status.needsYou)), \(r.agentsSummary), audit: \(r.audit)"
  }

  /// #1453: a resumed Main whose pane keeps the old "Login expired" transcript line above a normal input box is quiet: no sign-in
  /// needs-you, however long it stays, so an update that waits on `main needs the owner` goes ahead.
  @Test(arguments: bothHosts)
  func aStaleLoginExpiredLineInTheResumedTranscriptIsNoStall(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "resumed-stale-login.sh", timings: Self.timings())
    defer { r.teardown() }
    try coldStartConfirmed(r)
    #expect(r.wait(30) { r.screenContains("Login expired") }, "control: the stale line is on the pane")
    for _ in 0..<12 {
      r.clock.advance(20)
      r.sup.tickNow()
      #expect(r.sup.status.needsYou == nil, "a quiet Main, so Update now applies; audit: \(r.audit)")
    }
    #expect(count(loginKey, in: r.audit) == 0, "audit: \(r.audit)")
  }

  @Test(arguments: bothHosts)
  func aStartStalledWarningTheLoginDialogTookIsBackWhenTheDialogIsAnswered(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "silent-then-login.sh", timings: Self.timings())
    defer { r.teardown() }
    r.start()
    #expect(startStalls(r), "needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    r.humanEnter()  // the CLI shows a login dialog
    #expect(
      r.wait(30) { r.sup.tickNow(); return r.sup.status.needsYou == login },
      "needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    r.humanEnter()  // answered; it still has not finished starting
    #expect(
      r.wait(10) { r.sup.tickNow(); return r.sup.status.needsYou == .startStalled },
      "the start is still stalled, so the owner is still told: \(String(describing: r.sup.status.needsYou))")
    #expect(r.phase() == .starting)
    #expect(count("needs_you why=start", in: r.audit) == 1, "told once, shown again, not told twice")
  }

  @Test(arguments: bothHosts)
  func eachDialogThatReplacesAnotherIsToldAndTheFirstIsToldAgainWhenItComesBack(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "login-trust-login.sh", timings: Self.timings())
    defer { r.teardown() }
    try coldStartConfirmed(r)
    r.humanEnter()
    #expect(r.wait(30) { r.sup.tickNow(); return r.sup.status.needsYou == login }, "audit: \(r.audit)")
    r.humanEnter()  // folder trust replaces it on the screen, with no empty screen between
    #expect(
      r.wait(30) { r.sup.tickNow(); return r.sup.status.needsYou == .dialog("folder trust") },
      "needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    r.humanEnter()  // and the login dialog replaces that
    #expect(
      r.wait(30) { r.sup.tickNow(); return r.sup.status.needsYou == login },
      "the login dialog is a new question: needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    #expect(count(loginKey, in: r.audit) == 2)
    #expect(count("needs_you why=stall:folder trust", in: r.audit) == 1)
  }

  /// tmux, except that `capture-pane` fails while the returned flag file exists. Takes effect at once for this rig's supervisor.
  /// With `flagAfterTheSupervisorSends`, the shim itself creates the flag the moment the supervisor's first `send-keys` has
  /// returned, so no supervision pass can read the screen between that key and the outage, however loaded the Mac is.
  private func captureFailsWhileFlagged(_ r: Rig, flagAfterTheSupervisorSends: Bool = false) throws -> String {
    let flag = r.root + "/capture-fails"
    let armed = r.root + "/armed"
    let shim = r.root + "/tmux-capture-shim"
    let flagAfterSend = flagAfterTheSupervisorSends ? "true" : "false"
    try """
    #!/bin/bash
    for a in "$@"; do
      if [ "$a" = capture-pane ] && [ -e '\(flag)' ]; then echo 'capture failed' >&2; exit 1; fi
    done
    if \(flagAfterSend); then
      for a in "$@"; do
        if [ "$a" = send-keys ] && [ -e '\(armed)' ]; then '\(Rig.tmuxPath!)' "$@"; rc=$?; : > '\(flag)'; exit $rc; fi
      done
    fi
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: shim, atomically: true, encoding: .utf8)
    chmod(shim, 0o755)
    r.tmuxBin = shim
    r.makeSupervisor()
    return flag
  }

  @Test(.enabled(if: Rig.hasTmux))
  func aScreenReadThatFailsIsNotTakenForNoDialog() throws {
    let r = try Rig(.tmux, scenario: "login-once.sh", timings: Self.timings())
    defer { r.teardown() }
    let flag = try captureFailsWhileFlagged(r)
    try coldStartConfirmed(r)
    r.humanEnter()
    #expect(r.wait(30) { r.sup.tickNow(); return r.sup.status.needsYou == login }, "audit: \(r.audit)")
    #expect(count(loginKey, in: r.audit) == 1)

    FileManager.default.createFile(atPath: flag, contents: Data())
    for _ in 0..<5 { r.sup.tickNow() }  // five passes that cannot read the screen
    #expect(r.sup.status.needsYou == login, "a screen that could not be read does not end the warning")
    try FileManager.default.removeItem(atPath: flag)
    r.sup.tickNow()
    r.sup.tickNow()
    #expect(r.sup.status.needsYou == login)
    #expect(count(loginKey, in: r.audit) == 1, "and the owner is not told a second time when it can be read again")
  }

  @Test(.enabled(if: Rig.hasTmux))
  func aScreenReadOutagePastTheNoticeDeadlineLeavesAHealthyRestartRunning() throws {
    var t = Self.timings()
    t.dialogStall = 60  // the dialog stays up until the test's second Enter; it is not what this test is about
    // Start 1 crashes when the test says so (FAKE_CRASH_ON_FILE), so a Mac that pauses the test cannot let the restart's Enter go before
    // the shim is armed.
    let r = try Rig(.tmux, scenario: "restart-late-notice.sh", env: ["FAKE_CRASH_ON_FILE": "1"], timings: t)
    defer { r.teardown() }
    // The restart's dialog stays on screen after the supervisor's Enter (the fake waits for the test's second one). A pass that
    // read it 0.4 s after the Enter would call it "pressed twice" and hold that question, which an unreadable screen never
    // replaces. So the outage starts inside the shim, as the Enter returns, not from a file the test creates a moment later.
    let flag = try captureFailsWhileFlagged(r, flagAfterTheSupervisorSends: true)
    try coldStartConfirmed(r)  // start 1's warning answered (it crashes when the test says so); the restart shows the dialog
    // The outage starts with the RESTART's Enter, not the cold start's (also the supervisor's since 2026-11-07): the shim is armed now.
    FileManager.default.createFile(atPath: r.root + "/armed", contents: Data())
    FileManager.default.createFile(atPath: r.stateDir + "/crash-now", contents: Data())
    #expect(r.wait(30) { r.sup.tickNow(); return r.autoConfirms >= 2 }, "audit: \(r.audit)")
    #expect(FileManager.default.fileExists(atPath: flag), "the Enter is sent; now the screen cannot be read")
    let pid = try #require(r.sup.status.childPid)
    r.clock.advance(20)  // past the notice deadline (15 s), well short of the start deadline (120 s)
    for _ in 0..<5 { r.sup.tickNow() }
    #expect(r.phase() == .starting, "an unreadable screen is no evidence the notice is missing: \(r.phase())")
    #expect(!r.audit.contains("auto_confirm_no_notice"), "audit: \(r.audit)")
    #expect(!r.allEvents.contains(.confirmFailed))
    #expect(ProcessInspect.alive(pid), "the agent was not stopped")
    // it warns instead, once the start deadline passes
    #expect(
      r.wait(30) { r.clock.advance(60); r.sup.tickNow(); return r.sup.status.needsYou == .startStalled },
      "needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    // the screen can be read again, and the notice is honoured
    try FileManager.default.removeItem(atPath: flag)
    r.humanEnter()  // the fake prints the registration notice
    #expect(
      r.wait(30) { r.sup.tickNow(); return isRunning(r.phase()) && r.sup.status.needsYou == nil },
      "phase \(r.phase()), needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    #expect(ProcessInspect.alive(pid))
  }

  /// The cold-start question is the one `needsYou` slot's answer for the dev-channel dialog. Another dialog takes the slot (the
  /// folder-trust stall), and when the dev-channel dialog is up again the question must be back before the stall check can say
  /// the vaguer "a dialog needs you" for it (the stall limit is already due, so the order of the two checks decides it).
  @Test(arguments: bothHosts)
  func theColdStartQuestionComesBackWhenTheDevChannelDialogReturnsAfterAnotherDialog(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "dev-dialog-trust-dev-dialog.sh", timings: Self.timings(), configure: { $0.autoConfirmRestart = false })
    defer { r.teardown() }
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.sup.status.needsYou == .confirmColdStart }, "cold-start question")
    r.humanEnter()
    #expect(r.wait(10) { r.screenContains("Yes, I trust this folder") }, "the second dialog is up")
    #expect(
      r.wait(20) { r.sup.tickNow(); return r.sup.status.needsYou == .dialog("folder trust") },
      "needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    r.humanEnter()
    #expect(r.wait(10) { r.screenContains(DialogMatcher.Strings.devTitle) }, "the dev-channel dialog is up again")
    #expect(
      r.wait(20) { r.sup.tickNow(); return r.sup.status.needsYou == .confirmColdStart },
      "needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    for _ in 0..<5 { r.sup.tickNow() }
    #expect(r.sup.status.needsYou == .confirmColdStart, "later passes: \(String(describing: r.sup.status.needsYou))")
    #expect(count("why=stall:", in: r.audit) == 1, "only one stall was raised: \(r.audit)")
    #expect(r.audit.contains("why=stall:folder trust"), "and it was the folder-trust stall: \(r.audit)")
    #expect(!r.audit.contains("stall:dev-channel"), "never a stall for the dev-channel dialog: \(r.audit)")
    #expect(r.phase() == .starting)
  }

}
