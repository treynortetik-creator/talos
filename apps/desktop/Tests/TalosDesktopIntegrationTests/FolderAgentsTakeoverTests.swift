import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// Two agents in one folder, with real processes: a claude an old kit left running in the agent folder, a session at Talos's own socket
/// that Talos did not start, a leftover Telegram connector. The supervisor looks at every process of this user, refuses the start, and ends
/// only what the owner pressed "Stop it and continue" for.
private let oldKitClaude = Rig.fixtures + "/old-kit/claude"

/// A claude lookalike that leads its own process group (perl's setpgrp, then exec): ending it signals the group, never the test's own.
private func spawnClaude(_ r: Rig, cwd: String) throws -> Int32 {
  try r.spawn(["/usr/bin/perl", "-e", "setpgrp(0,0); exec @ARGV", "/bin/bash", oldKitClaude, "--channels", "server:talos-app"], cwd: cwd, commandLineHas: "old-kit/claude")
}

/// The real host, except that it says a session already runs at its socket: the pane's pid, and the launch marker an app-started one has (or not).
private final class OldSessionHost: PtyHost, @unchecked Sendable {
  private let base: PtyHost
  private let pane: Int32
  private let marker: String?
  private let read: MarkerRead?
  private let lock = NSLock()
  private var _detached = 0
  var detached: Int { lock.withLock { _detached } }
  init(_ base: PtyHost, pane: Int32, marker: String?, read: MarkerRead? = nil) {
    (self.base, self.pane, self.marker, self.read) = (base, pane, marker, read)
  }
  /// When set, answers the marker read instead of `read`: a tmux that answers slowly once and then well.
  var readSequence: (@Sendable () -> MarkerRead)?
  func markerRead(_ key: String) -> MarkerRead { readSequence?() ?? read ?? (marker.map { .set($0) } ?? .absent) }
  var kind: HostKind { base.kind }
  func start(executable: String, args: [String], env: [String: String], cwd: String) throws {
    try base.start(executable: executable, args: args, env: env, cwd: cwd)
  }
  func restart(executable: String, args: [String], env: [String: String], cwd: String) throws {
    try base.restart(executable: executable, args: args, env: env, cwd: cwd)
  }
  func attachIfRunning() -> Bool { true }
  func attachState() -> AttachState { .running }
  func send(keys: [UInt8]) -> SendOutcome { base.send(keys: keys) }
  func sendDialogKey(_ key: DialogKey) -> SendOutcome { base.sendDialogKey(key) }
  func visibleRows() -> [String]? { [] }
  func lastOutputAt() -> Date? { nil }
  func terminate(graceSeconds: Double) { base.terminate(graceSeconds: graceSeconds) }
  func close() { base.close() }
  func detach() { lock.withLock { _detached += 1 } }
  func clientActivity() -> Double? { nil }
  func clientActivities() -> [Double]? { [] }
  var childPid: Int32? { pane }
  var onExit: (@Sendable (ExitInfo) -> Void)? {
    get { base.onExit }
    set { base.onExit = newValue }
  }
  func setMarker(_ key: String, _ value: String) { base.setMarker(key, value) }
  func marker(_ key: String) -> String? { key == "talos_launch" ? marker : nil }
}

@Suite("Another agent already in the folder", .serialized)
struct FolderAgentsTakeoverTests {
  private func foundBlock(_ r: Rig, _ resource: TakeoverCheck.Resource) -> Bool {
    r.sup.tickNow()
    return blockers(r.phase())?.contains { $0.resource == resource } == true
  }

  @Test func aClaudeAlreadyRunningInTheAgentFolderBlocksTheFirstStartAndStopItEndsOnlyItsGroup() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let old = try spawnClaude(r, cwd: r.agentDir)
    let bystander = try spawnClaude(r, cwd: NSTemporaryDirectory())  // another folder: not this agent's business
    let oldGroup = try #require(ProcessInspect.snapshot(old)?.pgid)
    #expect(oldGroup == old, "the lookalike leads its own group")
    r.start()
    #expect(r.wait(10) { foundBlock(r, .folderAgent) }, "\(r.phase())")
    #expect(blockers(r.phase())?.map(\.resource) == [.folderAgent])
    #expect(r.starts.isEmpty, "nothing was started beside it")
    #expect(BlockedText.lines(blockers(r.phase()) ?? []) == ["Another Talos agent is already running in this folder."])
    // a plain Start is refused again while it runs
    r.start()
    #expect(r.wait(5) { foundBlock(r, .folderAgent) } && r.starts.isEmpty)

    r.sup.stopOthersAndContinue()
    #expect(r.wait(30) { r.sup.tickNow(); return !ProcessInspect.alive(old) }, "the claude and its group are gone: \(r.audit)")
    #expect(ProcessInspect.alive(bystander), "a claude in another folder was not touched")
    #expect(r.wait(30) { r.sup.tickNow(); return r.phase() != .idle && blockers(r.phase()) == nil && r.starts.count == 1 }, "the start went on: \(r.phase()), \(r.audit)")
    #expect(r.audit.contains("stop_other mode=group pid=\(old) sent=yes"), Comment(rawValue: r.audit))
  }

  @Test func cancelEndsNothingAndGivesTheStartUp() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let old = try spawnClaude(r, cwd: r.agentDir)
    r.start()
    #expect(r.wait(10) { foundBlock(r, .folderAgent) })
    r.sup.cancelBlocked()
    r.sup.drain()
    #expect(stopReason(r.phase()) == .user, "\(r.phase())")
    #expect(ProcessInspect.alive(old))
    #expect(r.starts.isEmpty)
  }

  // MARK: a session at Talos's own socket that Talos did not start

  @Test func aSessionWithNoLaunchMarkerIsNotAttachedToAndIsNeverOfferedForStop() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let old = try spawnClaude(r, cwd: r.agentDir)
    r.sup.detach()
    r.wrapHost = { OldSessionHost($0, pane: old, marker: nil) }
    r.makeSupervisor()
    r.sup.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { foundBlock(r, .strangeSession) }, "\(r.phase()), \(r.audit)")
    #expect(r.audit.contains("attach_refused why=no_marker"), Comment(rawValue: r.audit))
    #expect(r.sup.status.childPid == nil, "not attached")
    #expect((r.host as? OldSessionHost)?.detached == 1, "its pane is not watched as ours")
    #expect(r.starts.isEmpty)
    let shown = blockers(r.phase()) ?? []
    #expect(!BlockedText.offersStopIt(shown) && shown.allSatisfy { $0.stop == nil })
    r.sup.stopOthersAndContinue()
    r.sup.drain()
    #expect(ProcessInspect.alive(old), "nothing shown to stop: it is never signalled")
    #expect(r.audit.contains("stop_others_refused"), Comment(rawValue: r.audit))
    // Start anyway: the owner says it is this agent's
    #expect(BlockedText.offersStartAnyway(shown))
    r.sup.startAnyway()
    #expect(r.wait(10) { r.sup.drain(); return r.sup.status.childPid == old }, "\(r.phase()), \(r.audit)")
    #expect(r.audit.contains("attach_anyway"), Comment(rawValue: r.audit))
    #expect(ProcessInspect.alive(old))
  }

  @Test func aSessionWhosePaneRunsInAnotherFolderIsNotAttachedToEvenWithAMarker() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let elsewhere = r.root + "/elsewhere"
    try FileManager.default.createDirectory(atPath: elsewhere, withIntermediateDirectories: true)
    let old = try spawnClaude(r, cwd: elsewhere)
    r.sup.detach()
    r.wrapHost = { OldSessionHost($0, pane: old, marker: "abc") }
    r.makeSupervisor()
    r.sup.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { foundBlock(r, .strangeSession) }, "\(r.phase()), \(r.audit)")
    #expect(r.audit.contains("attach_refused why=other_folder"), Comment(rawValue: r.audit))
    let b = try #require(blockers(r.phase())?.first)
    #expect(b.message.hasPrefix("An earlier Talos agent is still running") && b.stop == nil)
    r.sup.stopOthersAndContinue()
    r.sup.drain()
    #expect(ProcessInspect.alive(old))
  }

  // MARK: #1827: the agent an earlier version of this app started is not "another agent"

  /// Dante's Mac after 0.1.33 to 0.1.34: Main's claude, started by the old app in its own pane, held the channels, and the new app's cold start
  /// treated it as a stranger: Blocked, and nothing recovered it. The pane is Talos's own (its launch marker, the agent folder): it is attached to.
  @Test func theOwnPaneAnEarlierVersionStartedIsAdoptedAndNeverBlocksTheStart() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let old = try spawnClaude(r, cwd: r.agentDir)
    try r.registerAgent(pid: old, cwd: r.agentDir)
    r.sup.detach()
    r.wrapHost = { OldSessionHost($0, pane: old, marker: "abc") }
    r.makeSupervisor()
    r.start()  // the cold start, not the launch-time attach: the path that blocked
    #expect(r.wait(10) { r.sup.drain(); return r.sup.status.childPid == old }, "\(r.phase()), \(r.audit)")
    #expect(r.audit.contains("adopt_own_pane host=direct panes=\(old)"), Comment(rawValue: r.audit))
    #expect(!r.audit.contains(" blocked ") && blockers(r.phase()) == nil && r.starts.isEmpty, Comment(rawValue: r.audit))
    #expect(ProcessInspect.alive(old), "it is attached to, not ended")
  }

  // The host is the app's own terminal (the tmux probe failed earlier), but a tmux server of ours runs Main's old pane. tmux is asked directly.
  private func terminalHostWithOwnPane(_ r: Rig, panes: @escaping @Sendable (Int32) -> [TmuxPane]?) throws -> Int32 {
    let old = try spawnClaude(r, cwd: r.agentDir)
    try r.registerAgent(pid: old, cwd: r.agentDir)
    r.tuneOptions = {
      $0.directTmuxPath = "/usr/bin/true"
      $0.ownTmuxSocket = "talos"
    }
    r.sup.detach()
    r.makeSupervisor()
    r.agentsProbe.panesOverride = { panes(old) }
    return old
  }

  @Test func withATerminalHostAndOurServerRunningMainsOwnPaneIsNeverBlockedAndNoSecondAgentStarts() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let old = try terminalHostWithOwnPane(r) { [TmuxPane(socket: "/private/tmp/tmux-501/talos", session: "agent", panePid: $0, cwd: r.agentDir)] }
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.audit.contains("own_pane_not_attachable") }, "\(r.phase()), \(r.audit)")
    #expect(blockers(r.phase()) == nil && !r.audit.contains(" blocked "), Comment(rawValue: r.audit))
    #expect(stopReason(r.phase()) != nil, "said plainly, not a card: \(r.phase())")
    #expect(r.starts.isEmpty, "no second agent beside the live one")
    #expect(ProcessInspect.alive(old), "and it is not ended")
  }

  @Test func aHolderThatIsNotOurSessionsPanePidStillBlocksOnATerminalHost() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    _ = try terminalHostWithOwnPane(r) { _ in [TmuxPane(socket: "/private/tmp/tmux-501/talos", session: "agent", panePid: 2_999_999, cwd: r.agentDir)] }
    r.start()
    #expect(r.wait(10) { foundBlock(r, .channels) || foundBlock(r, .folderAgent) }, "\(r.phase()), \(r.audit)")
    #expect(!r.audit.contains("adopt_own_pane"))
  }

  @Test func aPaneOnSomeoneElsesSocketOrSessionIsNotOurs() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    _ = try terminalHostWithOwnPane(r) { [TmuxPane(socket: "/private/tmp/tmux-501/default", session: "agent", panePid: $0, cwd: r.agentDir), TmuxPane(socket: "/private/tmp/tmux-501/talos", session: "w-trip", panePid: $0, cwd: r.agentDir)] }
    r.start()
    #expect(r.wait(10) { foundBlock(r, .channels) || foundBlock(r, .folderAgent) }, "\(r.phase()), \(r.audit)")
  }

  /// A Blocked card whose holders are all gone continues by itself on the next look, with nobody pressing anything.
  @Test func aBlockedStartWhoseHoldersAreAllGoneContinuesByItself() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let old = try spawnClaude(r, cwd: r.agentDir)
    r.start()
    #expect(r.wait(10) { foundBlock(r, .folderAgent) }, "\(r.phase())")
    #expect(r.starts.isEmpty)
    kill(old, SIGKILL)  // ended by hand, as on Dante's Mac
    #expect(r.wait(30) { r.sup.tickNow(); return r.starts.count == 1 && blockers(r.phase()) == nil }, "\(r.phase()), \(r.audit)")
    #expect(r.audit.contains("blocked_cleared"), Comment(rawValue: r.audit))
  }

  // MARK: a leftover Telegram connector

  @Test func aLeftoverTelegramConnectorIsNamedAndEndedAndNothingElseIsTouched() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let file = r.home + "/.claude/channels/telegram/bot.pid"
    // a poller whose group leader is gone: the leader makes the group, starts the poller in it, writes the poller's pid to bot.pid and exits
    _ = try r.spawn([
      "/usr/bin/perl", "-e", "setpgrp(0,0); my $c = fork(); if ($c == 0) { shift; exec @ARGV } open(F, '>', $ARGV[0]); print F $c; close F; exit 0",
      file, "/bin/bash", Rig.fixtures + "/lookalike.sh",
    ])
    #expect(r.wait(10) { (try? String(contentsOfFile: file, encoding: .utf8)).flatMap { Int32($0.trimmingCharacters(in: .whitespacesAndNewlines)) } != nil }, "bot.pid written")
    let poller = try #require(Int32((try String(contentsOfFile: file, encoding: .utf8)).trimmingCharacters(in: .whitespacesAndNewlines)))
    defer { kill(poller, SIGKILL) }
    #expect(r.wait(10) { ProcessInspect.snapshot(poller)?.commandLine.contains("server.ts") == true }, "the poller shows its name")
    let bystander = try spawnClaude(r, cwd: NSTemporaryDirectory())
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return blockers(r.phase())?.contains { $0.resource == .telegram } == true }, "\(r.phase()), \(r.audit)")
    let b = try #require(blockers(r.phase())?.first { $0.resource == .telegram })
    #expect(b.holderPid == poller && b.isLeftoverTelegram, "\(b)")
    #expect(b.message.hasPrefix("A leftover Telegram connector (pid \(poller),"), Comment(rawValue: b.message))
    #expect(!BlockedText.offersStartAnyway(blockers(r.phase()) ?? []), "two pollers on one bot stays refused")
    r.sup.stopOthersAndContinue()
    #expect(r.wait(30) { r.sup.tickNow(); return ProcessInspect.snapshot(poller) == nil }, Comment(rawValue: r.audit))
    #expect(r.audit.contains("stop_other mode=pid pid=\(poller) sent=yes"), Comment(rawValue: r.audit))
    #expect(ProcessInspect.alive(bystander))
    #expect(r.wait(30) { r.sup.tickNow(); return r.starts.count == 1 }, "the start went on: \(r.phase()), \(r.audit)")
    #expect(!FileManager.default.fileExists(atPath: file), "its dead pid file is cleared")
  }

  // MARK: Talos's own sessions, jobs and the owner's own work are never "another agent"

  @Test func theOwnersPlainClaudeInTheFolderIsToldOnceAndNeverBlocksOrStopped() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    // no old kit's channels, no launcher, no pane of someone else's terminal: the owner's own Claude
    let mine = try r.spawn(["/usr/bin/perl", "-e", "setpgrp(0,0); exec @ARGV", "/bin/bash", oldKitClaude], cwd: r.agentDir, commandLineHas: "old-kit/claude")
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 1 }, "the start goes on: \(r.phase()), \(r.audit)")
    #expect(blockers(r.phase()) == nil)
    #expect(r.audit.contains("other_claude_in_folder count=1"), Comment(rawValue: r.audit))
    #expect(r.wait(10) { r.phonePosts.contains { $0.contains("Claude is also open in this folder.") } }, "\(r.posts)")
    #expect(ProcessInspect.alive(mine) && !r.audit.contains("stop_other"))
  }

  @Test func aClaudeUnderALeaderThatIsNotItsLauncherIsStoppedAloneAndTheLeaderLives() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    // a leader that is a plain sleep (as Claude Desktop's `disclaimer` is not claude), with the claude lookalike as its child in the group
    let pidFile = r.root + "/claude.pid"
    let leader = try r.spawn([
      "/usr/bin/perl", "-e",
      "setpgrp(0,0); my $c = fork(); if ($c == 0) { exec { '/bin/bash' } '/bin/bash', $ARGV[0], '--channels', 'server:talos-app' } open(F, '>', $ARGV[1]); print F $c; close F; exec { '/bin/sleep' } 'sleep', '120'",
      oldKitClaude, pidFile,
    ], cwd: r.agentDir)
    #expect(r.wait(10) { FileManager.default.fileExists(atPath: pidFile) })
    let claude = try #require(Int32(try String(contentsOfFile: pidFile, encoding: .utf8)))
    #expect(r.wait(10) { ProcessInspect.snapshot(claude)?.commandLine.contains("old-kit/claude") == true })
    #expect(ProcessInspect.snapshot(claude)?.pgid == leader, "the claude is in the leader's group")
    r.start()
    #expect(r.wait(10) { foundBlock(r, .folderAgent) }, "\(r.phase())")
    #expect(blockers(r.phase())?.first?.stop?.mode == .tree)
    r.sup.stopOthersAndContinue()
    #expect(r.wait(30) { r.sup.tickNow(); return ProcessInspect.snapshot(claude).map { $0.zombie } ?? true }, Comment(rawValue: r.audit))
    #expect(ProcessInspect.alive(leader), "the group's leader is not the claude and was not signalled")
    #expect(r.audit.contains("stop_other mode=tree"), Comment(rawValue: r.audit))
    kill(leader, SIGKILL)
  }

  // MARK: a look that could not be made

  @Test func anUnreadableProcessTableBlocksWithStartAnywayAndIsInTheLog() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.agentsProbe.tableUnreadable = true
    r.start()
    #expect(r.wait(10) { foundBlock(r, .folderUnknown) }, "\(r.phase())")
    #expect(r.audit.contains("folder_agents_unknown"), Comment(rawValue: r.audit))
    #expect(r.starts.isEmpty, "never read as nobody there")
    #expect(BlockedText.offersStartAnyway(blockers(r.phase()) ?? []))
    r.sup.startAnyway()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
  }

  // MARK: Stop signals what was shown, never what a second look finds

  @Test func anAgentThatCameBackAfterTheCardWasShownIsNotSignalledAndIsSaidToBeStartedAgain() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let first = try spawnClaude(r, cwd: r.agentDir)
    r.start()
    #expect(r.wait(10) { foundBlock(r, .folderAgent) })
    kill(first, SIGKILL)  // the one on the card goes away on its own; another one is there before Stop is pressed
    #expect(r.wait(10) { ProcessInspect.snapshot(first) == nil })
    let second = try spawnClaude(r, cwd: r.agentDir)
    r.sup.stopOthersAndContinue()
    // the shown target is gone: the start goes on, is checked again, and finds the new one: told it is there again, never ended unseen
    #expect(r.wait(30) { r.sup.tickNow(); return blockers(r.phase())?.first?.startedAgain == true }, "\(r.phase()), \(r.audit)")
    #expect(ProcessInspect.alive(second), "a process nobody showed the owner is never signalled")
    #expect(r.audit.contains("other_agent_started_again"), Comment(rawValue: r.audit))
    #expect(blockers(r.phase())?.first?.message.hasSuffix("It was started again after Talos stopped it.") == true)
    #expect(r.starts.isEmpty)
  }

  // MARK: the marker

  @Test func aMarkerTmuxDidNotAnswerNeverMakesTheSessionNotOursAndIsNotDetached() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let pane = try spawnClaude(r, cwd: r.agentDir)
    r.sup.detach()
    r.wrapHost = { OldSessionHost($0, pane: pane, marker: nil, read: .unknown) }
    r.makeSupervisor()
    r.sup.attachOrStart(allowColdStart: false)
    r.sup.drain()
    #expect(!r.audit.contains("attach_refused"), Comment(rawValue: r.audit))
    #expect(blockers(r.phase()) == nil && r.sup.status.childPid == nil)
    #expect((r.host as? OldSessionHost)?.detached == 0, "Talos's own agent is not let go over one slow read")
    #expect(r.audit.contains("attach_unanswered"), Comment(rawValue: r.audit))
    #expect(ProcessInspect.alive(pane))
  }

}
