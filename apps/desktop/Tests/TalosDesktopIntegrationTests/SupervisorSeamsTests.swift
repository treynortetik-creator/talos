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
}
