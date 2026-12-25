import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// The key guard (`KeyGuard`) through the real senders, on real panes (a private tmux server, never `-L talos`, and the app-owned pty), where
/// the guard is the only thing between the key and the screen: every other check the sender makes says yes.
@Suite("The key guard on real panes", .serialized)
struct KeyGuardIntegrationTests {
  /// Main's auto-accept: the warning's words sit in the scrollback above a frame rule, and the live select below it reads like the warning's
  /// options. `classify` on the whole pane names the warning and `AutoConfirmGuard` allows the Enter; the guard reads the live region alone,
  /// refuses, and the owner is asked (the cold start's Needs-you), with no key sent.
  @Test(arguments: bothHosts)
  func mainsAutoAcceptPressesNothingWhenOnlyTheScrollbackNamesTheWarning(kind: HostKind) throws {
    let r = try Rig(kind, scenario: "dev-dialog-scrollback.sh")
    defer { r.teardown() }
    r.start()
    let cap: Double = kind == .tmux ? 30 : 10
    #expect(r.wait(cap) { r.screenContains("Pick how this session pays") })
    if case .devChannels = DialogMatcher.classify(r.host.visibleRows() ?? []) {} else { Issue.record("control: the whole pane reads as the warning") }
    r.expectHeldAtNeedsYou("screenChanged")
    #expect(r.audit.contains("key_refused intent=dev_channels session=main why=not_dev_channels"), "audit: \(r.audit)")
  }

  /// The owed pointer: an unknown menu drawn under Claude's empty input box (SYNTHETIC: Fixtures/synthetic/unknown-menu-under-box.txt). The
  /// key guard refuses (a row under the box that Claude Code never draws there), so nothing is typed, and the deaf-thread alarm
  /// (WorkerDeaf.swift) restarts the session by itself. The new one shows the same: no second restart, Needs you, `deaf-threads.json` for
  /// the doctor and the Health page. Not a word in the thread. When the screen clears the message goes in and the flag goes.
  @Test(.enabled(if: Rig.hasTmux))
  func aStuckSessionIsRestartedOnceThenShownAndClears() throws {
    let switchFile = TestTemp.base + "talos-deaf-switch-\(UUID().uuidString.prefix(6))"
    let r = try WorkerRig(scenario: "worker-real.sh", extraEnv: [
      "FAKE_REAL_START": "screen:unknown-menu-under-box", "FAKE_REAL_SWITCH": switchFile, "FAKE_REAL_THEN": "empty-input",
    ])
    defer {
      r.teardown()
      unlink(switchFile)
    }
    let log = NoticeLog()
    r.trackNotices(log)
    let audit = r.root + "/audit.log"
    r.mgr.tune {
      $0.deafAfter = (1.5, 3, 1.5)
      $0.deafAtWork = (0, 0)  // the session has only just started
      $0.auditLogPath = audit
    }
    r.mgr.startTicking()
    try r.wake("trip")
    #expect(r.wait(30) { r.mgr.needsYou()["trip"] == WorkerNotice.refusedKind }, "\(r.mgr.needsYou()) \(completeLines(audit).suffix(14))")
    #expect(r.starts.count == 2, "restarted once before the owner is shown it: \(r.starts.count)")
    #expect(completeLines(audit).filter { $0.contains("worker_restart_stuck thread=trip") }.count == 1, "\(completeLines(audit))")
    #expect(completeLines(audit).contains { $0.contains("deaf_thread thread=trip step=notice why=row_under_box") }, "\(completeLines(audit))")
    let listed = { DeafThreadsFile.runs(DeafThreadsFile.read(talosHome: r.talosHome), now: Date().timeIntervalSince1970)["trip"] != nil }
    #expect(r.wait(10) { listed() })
    #expect(r.typedLines.isEmpty && log.all.isEmpty, "\(r.typedLines) \(log.all)")
    FileManager.default.createFile(atPath: switchFile, contents: nil)
    #expect(r.wait(15) { r.mgr.needsYou().isEmpty && r.typedLines.count == 1 }, "\(r.mgr.needsYou()) \(r.typedLines)")
    #expect(r.wait(20) { !listed() }, "the file no longer lists the thread")
    #expect(r.starts.count == 2 && log.all.isEmpty, "\(r.starts.count) \(log.all)")
  }
}
