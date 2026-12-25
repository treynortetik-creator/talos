import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// The seams of the supervisor that decide what the owner sees: a start that never settles, the two off switches, following the
/// session id the CLI reports and the menu's Restart your agent. Real pty or real private tmux,
/// the fake `claude`; every wait only caps a hang.
@Suite("Supervisor seams (real pty, real tmux)")
struct SupervisorSeamsTests {
  private static func timings() -> Supervisor.Timings {
    var t = Supervisor.Timings()
    t.tick = 0.2
    t.agentsPoll = 0.5
    t.backoff = Backoff(steps: [0.3, 0.5, 0.5, 0.5, 0.5], jitter: 0)
    t.dialogStall = 2
    t.stopGrace = 3
    return t
  }

  private func count(_ needle: String, in text: String) -> Int { text.components(separatedBy: needle).count - 1 }

  /// Passes the start deadline without waiting for it: each poll moves the supervisor's clock on, until it says it has waited too long.
  private func startStalls(_ r: Rig) -> Bool {
    r.wait(60) { r.clock.advance(60); r.sup.tickNow(); return r.sup.status.needsYou == .startStalled }
  }

  // MARK: a start that never settles

  @Test(.enabled(if: Rig.hasTmux))
  func aRestartThatShowsNeitherDialogNorNoticeStopsWaitingAndTellsTheOwner() throws {
    // Start 1 crashes 6 s after the notice, not the fake's 1 s: the restart shows nothing, so a start 1 that dies before the
    // test or the supervisor has seen it running (a starved poll, a slow `tmux send-keys`) leaves the phase `.starting` for good.
    let r = try Rig(.tmux, scenario: "restart-silent.sh", env: ["FAKE_CRASH_AFTER": "6"], timings: Self.timings())
    defer { r.teardown() }
    try coldStartConfirmed(r)  // start 1 crashes some seconds after the Enter; the restart then shows nothing recognisable
    #expect(r.wait(60) { r.starts.count >= 2 }, "restarted")
    #expect(startStalls(r), "needsYou \(String(describing: r.sup.status.needsYou)), phase \(r.phase()), audit: \(r.audit)")
    #expect(r.phase() == .starting, "it is not called running: nothing confirmed it")
    #expect(r.allEvents.contains(.needsYou(.startStalled)))
    #expect(r.audit.contains("needs_you why=start"))
    #expect(count("needs_you why=start", in: r.audit) == 1, "told once, not every tick")
    // The first start was waiting on the human for far less than the limit; nothing was raised for it.
    #expect(r.starts.count == 2)
  }

  // MARK: the off switches

  @Test(.enabled(if: Rig.hasTmux))
  func withAutoRestartOffACrashStopsTheSessionAndNothingStartsAgain() throws {
    let r = try Rig(
      .tmux, scenario: "crash-after.sh", env: ["FAKE_CRASH_SECONDS": "1"], timings: Self.timings(),
      configure: { $0.autoRestart = false })
    defer { r.teardown() }
    let lookalike = try r.spawn([Rig.fixtures + "/lookalike.sh"], commandLineHas: "server.ts")
    try coldStartConfirmed(r)
    #expect(r.wait(30) { stopReason(r.phase()) == .crashedNoAutoRestart }, "phase \(r.phase()), audit: \(r.audit)")
    #expect(r.allEvents.contains(.stopped(.crashedNoAutoRestart)))
    #expect(!r.allEvents.contains { if case .restarting = $0 { return true } else { return false } })
    // Give a wrongly scheduled restart time to happen: its back-off here is 0.3 s.
    usleep(800_000)  // timing-ok: a negative window, longer than the 0.3 s back-off
    #expect(r.starts.count == 1, "no second start: \(r.starts)")
    #expect(stopReason(r.phase()) == .crashedNoAutoRestart)
    #expect(ProcessInspect.alive(lookalike), "only the dead child's own group is cleared")
  }

  @Test(.enabled(if: Rig.hasTmux))
  func withAutoEnterOffARestartWaitsForTheOwnerAndPressesNothing() throws {
    let r = try Rig(
      .tmux, scenario: "crash-after.sh", env: ["FAKE_CRASH_SECONDS": "1"], timings: Self.timings(),
      configure: { $0.autoConfirmRestart = false })
    defer { r.teardown() }
    try coldStartConfirmed(r)
    #expect(r.wait(30) { r.starts.count >= 2 }, "restarted")
    #expect(r.wait(10) { r.screenContains(DialogMatcher.Strings.devTitle) })
    #expect(
      r.wait(10) { r.sup.tickNow(); return r.sup.status.needsYou == .restartNotConfirmed(.disabled) },
      "needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    for _ in 0..<3 { r.sup.tickNow() }
    usleep(500_000)  // timing-ok: a negative window, nothing may come in it
    #expect(r.screenContains(DialogMatcher.Strings.devConfirm), "no keypress: the dialog is still up")
    #expect(r.phase() == .starting)
    #expect(!r.audit.contains(" auto_confirm "))
    #expect(!r.allEvents.contains { if case .autoConfirmed = $0 { return true } else { return false } })
    // The owner's own Enter still gets it going.
    r.humanEnter()
    #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) }, "running after the owner's Enter: \(r.phase())")
  }

  // MARK: following the id the CLI reports

  @Test(.enabled(if: Rig.hasTmux))
  func theSessionIdTheCliReportsIsFollowedAndTheConfirmationMovesWithIt() throws {
    let reported = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    let r = try Rig(.tmux, scenario: "dev-dialog.sh", env: ["FAKE_REPORT_SESSION_ID": reported], timings: Self.timings(), configure: { $0.autoConfirmRestart = false })
    defer { r.teardown() }
    try coldStartConfirmed(r)
    #expect(
      r.wait(30) { r.sup.tickNow(); return r.config.session.id == reported },
      "id \(String(describing: r.config.session.id)), audit: \(r.audit)")
    let s = r.config.session
    let launchedWith = s.previousIds.first ?? "-"
    #expect(s.previousIds.count == 1 && launchedWith != reported, "the id we launched with is remembered")
    #expect(s.confirmedAt != nil, "this start was confirmed by the owner, so the confirmation moves to the new id")
    #expect(s.confirmedCliVersion == nil, "no longer written")
    #expect(r.host.marker("talos_session") == reported, "a relaunch of the app sees the id we follow")
    #expect(r.audit.contains("session_id_changed from=\(launchedWith) to=\(reported)"))
    #expect(count("session_id_changed", in: r.audit) == 1, "followed once, not on every poll")
  }

  /// Choose into another folder restarts nothing: the old session keeps running in the old folder, and what it reports is
  /// the old folder's. It must not land in the config of the new one.
  @Test(.enabled(if: Rig.hasTmux))
  func anIdReportedByASessionInAnotherFolderThanTheConfiguredOneIsNotFollowed() throws {
    let reported = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee"
    // The owner's Enter is the point here: the app's own is off, or it would answer the dialog before the folder moves.
    let r = try Rig(
      .tmux, scenario: "dev-dialog.sh", env: ["FAKE_REPORT_SESSION_ID": reported], timings: Self.timings(),
      configure: { $0.autoConfirmRestart = false })
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.screenContains(DialogMatcher.Strings.devTitle) }, "dialog shown")
    let other = r.root + "/other-folder"
    r.sup.mutateConfig { $0.agentDir = other }  // Choose into B while A's session runs
    r.sup.drain()
    #expect(r.config.session.id == nil, "the new folder starts with no id")
    r.humanEnter()  // the old session goes on, and its list entry now carries a new id
    #expect(r.wait(20) { r.sup.tickNow(); return isRunning(r.phase()) })
    #expect(r.wait(30) { r.sup.tickNow(); return r.sup.status.agentActivity != nil }, "a poll of the CLI's agent list has been read")
    usleep(1_000_000)  // timing-ok: a negative window, nothing may come in it
    #expect(r.config.session.id == nil, "A's id is not B's: \(String(describing: r.config.session.id))")
    #expect(r.config.session.confirmedAt == nil)
    #expect(!r.audit.contains("session_id_changed"))
    let onDisk = try #require(try ConfigFile.load(r.configPath))
    #expect(onDisk.session.id == nil, "and the file never held it, so no restart resumes it")
  }

  @Test(.enabled(if: Rig.hasTmux))
  func anIdThatIsNotAUuidIsNotFollowed() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog.sh", env: ["FAKE_REPORT_SESSION_ID": "not-a-uuid"], timings: Self.timings())
    defer { r.teardown() }
    try coldStartConfirmed(r)
    let launchedWith = try #require(r.config.session.id)
    #expect(r.wait(30) { r.sup.status.agentActivity != nil }, "a poll of the CLI's agent list has been read")
    usleep(1_000_000)  // timing-ok: a negative window, nothing may come in it
    #expect(r.config.session.id == launchedWith)
    #expect(r.config.session.previousIds.isEmpty)
    #expect(!r.audit.contains("session_id_changed"))
  }

  // MARK: menu Restart your agent

  @Test(arguments: bothHosts)
  func restartSessionStopsTheOldChildThenStartsAColdResumeThatWaitsForTheOwner(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "dev-dialog.sh", timings: Self.timings(), configure: { $0.autoConfirmRestart = false })
    defer { r.teardown() }
    try coldStartConfirmed(r)
    let id = try #require(r.config.session.id)
    let oldPid = try #require(r.sup.status.childPid)

    r.sup.restartCold()

    #expect(r.wait(30) { r.starts.count >= 2 }, "a second start: \(r.starts), audit: \(r.audit)")
    #expect(r.wait(10) { !ProcessInspect.alive(oldPid) }, "the old child is gone")
    #expect((r.starts.dropFirst().first ?? "").contains("--resume=\(id)"), "the same conversation resumes")
    #expect(
      r.wait(15) { r.sup.tickNow(); return r.sup.status.needsYou == .confirmColdStart },
      "a menu restart is a cold start: the owner presses Enter. needsYou \(String(describing: r.sup.status.needsYou)), phase \(r.phase())")
    #expect(r.sup.status.startKind == .cold)
    #expect(!r.audit.contains(" auto_confirm "), "the app pressed nothing")
    // Asked for by the owner: not a crash, so no back-off, no restart count, no crash banner.
    #expect(!r.allEvents.contains { if case .restarting = $0 { return true } else { return false } })
    #expect(!r.allEvents.contains(.stoppedRestarting))
    r.humanEnter()
    #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) }, "running after the owner's Enter: \(r.phase())")
    #expect(r.starts.count == 2)
  }

  // MARK: the phone post after a crash loop

  @Test func aPostThatFailsIsRecordedAsFailedNeverAsSent() throws {
    let r = try Rig(
      .direct, scenario: "bad-flag.sh", session: confirmedSession,
      configure: { $0.talosAppCommand = [Rig.fixtures + "/talos-app-fails"] })
    defer { r.teardown() }
    r.start()
    #expect(r.wait(60) { stopReason(r.phase()) == .crashLoop }, "\(r.phase())")
    #expect(r.wait(10) { r.audit.contains(" post ok=0") }, "audit: \(r.audit)")
    #expect(r.crashPosts.count == 1, "it was tried")
    #expect(!r.audit.contains(" post ok=1"))
  }
}
