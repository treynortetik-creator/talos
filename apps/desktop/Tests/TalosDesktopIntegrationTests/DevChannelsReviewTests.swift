import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// Review fixes for Main's auto-accept of the development-channels warning (2026-11-08): cold starts do not spend the crash loop's
/// budget; the last look is the last thing before the Enter; a refusal that may clear by itself does not page the phone; a stall
/// is still raised for a later dev-channel dialog; a refusal for a screen reason pages the phone exactly once.
private func timings(_ edit: (inout Supervisor.Timings) -> Void = { _ in }) -> Supervisor.Timings {
  var t = Supervisor.Timings()
  t.tick = 0.2
  t.agentsPoll = 0.5
  t.backoff = Backoff(steps: [0.3, 0.5, 0.5, 0.5, 0.5], jitter: 0)
  t.dialogStall = 600
  t.stopGrace = 3
  t.hangPolls = 20  // a crashed pane is "alive" until the host reports the exit; see `Rig.crashTolerantTimings`
  edit(&t)
  return t
}

private extension Rig {
  /// The phone's restart request (what `AgentRecoveryTests` writes with its own file-private helper).
  func askForRestart(_ action: String, id: String) throws {
    if action == "restart" { return try writeOwnerRequest(id) }
    let ts = Int(clock.wallMs())
    try #"{"v":1,"control_id":"\#(id)","action":"\#(action)","ts":\#(ts)}"#.write(
      toFile: talosHome + "/" + AgentRequest.fileName, atomically: true, encoding: .utf8)
  }
  /// What the phone was told about the dev-channel warning.
  var devChannelPosts: [String] { phonePosts.filter { $0.contains(NeedsYouPopupContent.devWaitingPhone) } }
  func tickThrough(_ timeout: Double = 30, _ cond: () -> Bool) -> Bool { wait(timeout) { sup.tickNow(); return cond() } }
}

/// Where the Enter (`if-shell`) stands among the verbs logged: after the last look at the clients, with only screen reads between them
/// and at least one (the fresh read). The tmux host's own poll also takes a capture now and then, from its own thread, so a read more
/// than one is fine; any other verb there, or no read at all, means the order was broken. nil when it holds.
private func whatIsWrongWithTheEnterOrder(_ verbs: [String]) -> String? {
  guard let send = verbs.firstIndex(of: "if-shell") else { return "no Enter was sent" }
  guard let lastClients = verbs[..<send].lastIndex(of: "list-clients") else { return "the clients were never looked at before the Enter" }
  let between = verbs[(lastClients + 1)..<send]
  if between.isEmpty { return "no fresh read between the last look at the clients and the Enter" }
  if let other = between.first(where: { $0 != "capture-pane" }) { return "\(other) sits between the last look at the clients and the Enter" }
  return nil
}

private func answers(_ r: Rig) -> [String] {
  r.audit.split(separator: "\n").filter { $0.contains(" auto_confirm ") }.map(String.init)
}

@Suite("Main accepts the development-channels warning: review fixes", .serialized)
struct DevChannelsReviewTests {
  // MARK: cold starts and the crash loop's budget

  /// Three owner resets in an hour, then one real crash: the cold starts spent nothing of the crash loop's cap, so the fourth reset is
  /// answered, and the crash restarts (and is answered) instead of being stopped as a crash loop.
  @Test(.enabled(if: Rig.hasTmux))
  func threeColdResetsThenACrashStillRestarts() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog-crash-fourth.sh", env: ["FAKE_CRASH_START": "4", "FAKE_CRASH_AFTER": "5"], timings: timings())
    defer { r.teardown() }
    r.start()
    for n in 1...4 {
      if n > 1 { r.sup.restartCold() }
      #expect(
        r.wait(60) { r.sup.tickNow(); return r.starts.count == n && isRunning(r.phase()) },
        "start \(n): phase \(r.phase()), needsYou \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    }
    #expect(r.wait(60) { r.sup.tickNow(); return r.starts.count >= 5 && isRunning(r.phase()) }, "after the crash: \(r.phase()), audit: \(r.audit)")
    #expect(answers(r).count == 5, "four cold starts and the restart: \(answers(r))")
    #expect(answers(r).last?.contains(" kind=supervisorRestart") == true)
    #expect(!r.audit.contains(" crash_loop"), "\(r.audit)")
    #expect(stopReason(r.phase()) == nil)
    #expect(!r.allEvents.contains { if case .needsYou = $0 { return true } else { return false } }, "told needsYou: \(r.allEvents), audit: \(r.audit)")
  }

  /// The auto-confirm cap counts crash restarts only (the cold start before spent none of it), and reaching it ends the pressing, not
  /// the restarting: with a cap of one, the first restart is answered; after the second crash the agent is restarted again and its
  /// warning waits for the owner. It used to be stopped there as a "crash loop", which also put back the last good setup.
  @Test(.enabled(if: Rig.hasTmux))
  func pastTheAutoConfirmCapTheRestartWaitsForTheOwnerAndIsNotACrashLoop() throws {
    let r = try Rig(
      .tmux, scenario: "crash-after.sh", env: ["FAKE_CRASH_SECONDS": "1", "FAKE_CRASHES": "2"], timings: timings { $0.confirmCap = 1 })
    defer { r.teardown() }
    r.start()
    #expect(r.wait(60) { r.sup.tickNow(); return r.starts.count >= 2 && answers(r).count == 2 }, "the restart was answered: \(r.phase()), audit: \(r.audit)")
    #expect(answers(r).last?.contains(" kind=supervisorRestart") == true, "\(answers(r))")
    #expect(r.wait(60) { r.sup.tickNow(); return r.starts.count == 3 }, "the second crash is restarted too: \(r.phase()), audit: \(r.audit)")
    #expect(
      r.tickThrough { r.sup.status.needsYou == .restartNotConfirmed(.rateLimited) },
      "its warning waits for the owner: \(String(describing: r.sup.status.needsYou)), audit: \(r.audit)")
    #expect(r.tickThrough { r.sup.mainPopupItem() != nil }, "offered on the popup: \(r.audit)")
    for _ in 0..<3 {
      usleep(150_000)
      r.sup.tickNow()
    }
    #expect(r.allEvents.filter { if case .autoConfirmed = $0 { return true } else { return false } }.count == 1, "the answered restart's note only")
    #expect(r.phase() == .starting && r.starts.count == 3 && answers(r).count == 2, "held, not pressed: \(r.phase())")
    #expect(!r.audit.contains(" crash_loop") && !r.allEvents.contains(.stoppedRestarting), "not a crash loop: \(r.audit)")
    #expect(!r.audit.contains("restore_start") && !r.posts.contains { $0.hasPrefix("restore-last-good") }, "no restore: \(r.posts)")
    #expect(r.crashPosts.isEmpty && r.devChannelPosts.count == 1, "the phone hears Main is waiting, once: \(r.posts)")
  }

  // MARK: the last look is the last thing before the Enter

  /// tmux, with a log of the verbs that matter. The Enter (`if-shell … send-keys`) comes straight after the fresh screen read, which
  /// comes after the last look at the clients.
  @Test(.enabled(if: Rig.hasTmux))
  func theFreshReadIsTheLastThingBeforeTheEnter() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog.sh", timings: timings())
    defer { r.teardown() }
    let log = r.root + "/verbs"
    let shim = r.root + "/tmux-verbs-shim"
    try """
    #!/bin/bash
    for a in "$@"; do
      case "$a" in list-clients|capture-pane|if-shell) echo "$a" >> '\(log)'; break ;; esac
    done
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: shim, atomically: true, encoding: .utf8)
    chmod(shim, 0o755)
    r.tmuxBin = shim
    r.hostPollInterval = 600  // the host's own poll reads the pane too; keep it out of the window being ordered
    r.makeSupervisor()
    r.start()
    #expect(r.wait(30) { r.sup.tickNow(); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
    let verbs = ((try? String(contentsOfFile: log, encoding: .utf8)) ?? "").split(separator: "\n").map(String.init)
    let send = try #require(verbs.firstIndex(of: "if-shell"), "no Enter was sent: \(verbs)")
    // the sender's fresh read, then the key guard's own read right before the key (`KeyGuard`): only reads sit between the clients and it
    #expect(send >= 2 && verbs[send - 1] == "capture-pane", "the Enter follows a fresh read: \(verbs)")
    #expect(whatIsWrongWithTheEnterOrder(verbs) == nil, "\(String(describing: whatIsWrongWithTheEnterOrder(verbs))): \(verbs)")
  }

  // MARK: a refusal that may clear by itself does not page the phone

  /// tmux, except that `list-clients` reports a client that typed just now while `typing` exists. The passes are the test's own
  /// (`tick` is far longer than the test), and the second start is the phone's restart, so a held-back refusal would page the phone.
  private func typingRig() throws -> (Rig, String) {
    let r = try Rig(.tmux, scenario: "dev-dialog-late.sh", timings: timings { $0.tick = 600; $0.agentsPoll = 600 })
    let flag = r.root + "/typing"
    let shim = r.root + "/tmux-typing-shim"
    try """
    #!/bin/bash
    for a in "$@"; do
      if [ "$a" = list-clients ]; then if [ -e '\(flag)' ]; then date +%s; fi; exit 0; fi
    done
    exec '\(Rig.tmuxPath!)' "$@"
    """.write(toFile: shim, atomically: true, encoding: .utf8)
    chmod(shim, 0o755)
    r.tmuxBin = shim
    r.makeSupervisor()
    return (r, flag)
  }

  @Test(.enabled(if: Rig.hasTmux), arguments: [2, 3])
  func aRefusalThatMayClearIsHeldForThreePasses(passes: Int) throws {
    let (r, flag) = try typingRig()
    defer { r.teardown() }
    r.start()
    #expect(r.wait(30) { r.sup.tickNow(); return isRunning(r.phase()) }, "the first start: \(r.phase()), audit: \(r.audit)")
    FileManager.default.createFile(atPath: flag, contents: Data())  // a client is typing from here
    try r.askForRestart("restart", id: "c1")  // the phone's restart: a cold start that would page the phone
    #expect(r.wait(30) { r.sup.tickNow(); return r.starts.count == 2 }, "\(r.phase()), audit: \(r.audit)")
    r.showDialog()
    #expect(r.wait(10) { r.screenContains("1. I am using this") }, "the whole warning is on screen")
    for _ in 0..<passes { r.sup.tickNow() }
    #expect(r.audit.contains("auto_confirm_refused kind=cold reason=clientsMayBeTyping"), "audit: \(r.audit)")
    if passes < 3 {
      #expect(r.sup.status.needsYou == nil, "held back: \(String(describing: r.sup.status.needsYou))")
      try FileManager.default.removeItem(atPath: flag)  // the client stops typing
      #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) }, "answered by itself: \(r.phase()), audit: \(r.audit)")
      r.sup.drain()
      usleep(300_000)  // timing-ok: a negative window, nothing may come in it
      #expect(r.devChannelPosts.isEmpty, "nobody was paged: \(r.posts)")
      #expect(!r.allEvents.contains { if case .needsYou = $0 { return true } else { return false } }, "\(r.allEvents)")
      #expect(answers(r).count == 2)
    } else {
      #expect(r.sup.status.needsYou == .confirmColdStart, "\(String(describing: r.sup.status.needsYou))")
      #expect(r.wait(30) { r.sup.tickNow(); return r.devChannelPosts.count == 1 }, "posts: \(r.posts), audit: \(r.audit)")
      try FileManager.default.removeItem(atPath: flag)
      #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
      r.sup.drain()
      #expect(r.devChannelPosts.count == 1, "once: \(r.posts)")
    }
  }

}
