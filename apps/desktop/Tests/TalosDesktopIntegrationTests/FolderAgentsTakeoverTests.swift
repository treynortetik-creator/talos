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
  func markerRead(_ key: String) -> MarkerRead { read ?? (marker.map { .set($0) } ?? .absent) }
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

  @Test func theAppsOwnAgentIsNotAnotherAgentOnTheNextStart() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    try coldStartConfirmed(r)
    r.sup.restartCold()
    #expect(r.wait(30) { r.sup.tickNow(); return r.starts.count >= 2 && isRunning(r.phase()) }, "\(r.phase()), \(r.audit)")
    #expect(!r.audit.contains(" blocked "), Comment(rawValue: r.audit))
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

  @Test func aSessionTalosStartedForThisFolderIsStillAttachedTo() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let pane = try r.spawn(["/bin/bash", oldKitClaude], cwd: r.agentDir)
    r.sup.detach()
    r.wrapHost = { OldSessionHost($0, pane: pane, marker: "abc") }
    r.makeSupervisor()
    r.sup.attachOrStart(allowColdStart: false)
    #expect(r.wait(10) { r.sup.drain(); return r.sup.status.childPid == pane }, "\(r.phase()), \(r.audit)")
    #expect(!r.audit.contains("attach_refused"))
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

  @Test func aPidFileThatNamesNoLiveProcessIsClearedNotABlock() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let file = r.home + "/.claude/channels/telegram/bot.pid"
    try Data("2999999\n".utf8).write(to: URL(fileURLWithPath: file))
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(!FileManager.default.fileExists(atPath: file), "the dead pid file is removed")
    #expect(r.audit.contains("bot_pid_cleared pid=2999999"), Comment(rawValue: r.audit))
    #expect(blockers(r.phase()) == nil)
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

  @Test func aHeadlessClaudeInTheFolderAndOneInASubfolderDoNotBlockAndAreNeverStopped() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let sub = r.agentDir + "/notes"
    try FileManager.default.createDirectory(atPath: sub, withIntermediateDirectories: true)
    let job = try r.spawn(
      ["/usr/bin/perl", "-e", "setpgrp(0,0); exec @ARGV", "/bin/bash", oldKitClaude, "-p", "a scheduled job"], cwd: r.agentDir, commandLineHas: "old-kit/claude")
    let deeper = try spawnClaude(r, cwd: sub)
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(blockers(r.phase()) == nil)
    #expect(ProcessInspect.alive(job) && ProcessInspect.alive(deeper))
    #expect(!r.audit.contains("stop_other"), Comment(rawValue: r.audit))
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

  @Test func aThreadSessionOnTalosOwnSocketInTheFolderIsNeverListedAtColdStart() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let worker = try spawnClaude(r, cwd: r.agentDir)  // a live thread session: claude in the folder, as WorkerLaunchPlan starts it
    r.tuneOptions = { $0.tmuxPath = "/usr/bin/true" }
    r.sup.detach()
    r.makeSupervisor()
    r.agentsProbe.panesOverride = { [TmuxPane(socket: "/private/tmp/tmux-501/talos", session: "w-trip", panePid: worker, cwd: r.agentDir)] }
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(blockers(r.phase()) == nil)
    #expect(ProcessInspect.alive(worker))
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

  @Test func aTerminalServerThatDoesNotAnswerIsAlsoNotKnown() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.tuneOptions = { $0.tmuxPath = "/usr/bin/true" }
    r.sup.detach()
    r.makeSupervisor()
    r.agentsProbe.panesOverride = { nil }
    r.start()
    #expect(r.wait(10) { foundBlock(r, .folderUnknown) }, "\(r.phase())")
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

  @Test func aLaunchMarkerThatCannotBeStoredIsTriedAgainAndThenSaid() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    r.sup.detach()
    r.wrapHost = { MarkerFailHost($0, failures: 2) }
    r.makeSupervisor()
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 1 })
    #expect(!r.audit.contains("marker_not_stored"), "stored on the third try")
    let h = try #require(r.host as? MarkerFailHost)
    #expect(h.stored.contains("talos_launch"))
    let r2 = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r2.teardown() }
    r2.sup.detach()
    r2.wrapHost = { MarkerFailHost($0, failures: 100) }
    r2.makeSupervisor()
    r2.start()
    #expect(r2.wait(20) { r2.sup.tickNow(); return r2.starts.count == 1 })
    #expect(r2.audit.contains("marker_not_stored key=talos_launch"), Comment(rawValue: r2.audit))
  }
}

/// The real host, except that the first `failures` writes of a launch marker fail.
private final class MarkerFailHost: PtyHost, @unchecked Sendable {
  private let base: PtyHost
  private let lock = NSLock()
  private var left: Int
  private var _stored: [String] = []
  var stored: [String] { lock.withLock { _stored } }
  init(_ base: PtyHost, failures: Int) { (self.base, self.left) = (base, failures) }
  func setMarkerChecked(_ key: String, _ value: String) -> Bool {
    let fail = lock.withLock { () -> Bool in
      if left > 0 { left -= 1; return true }
      return false
    }
    if fail { return false }
    lock.withLock { _stored.append(key) }
    base.setMarker(key, value)
    return true
  }
  var kind: HostKind { base.kind }
  func start(executable: String, args: [String], env: [String: String], cwd: String) throws { try base.start(executable: executable, args: args, env: env, cwd: cwd) }
  func restart(executable: String, args: [String], env: [String: String], cwd: String) throws { try base.restart(executable: executable, args: args, env: env, cwd: cwd) }
  func attachIfRunning() -> Bool { base.attachIfRunning() }
  func send(keys: [UInt8]) -> SendOutcome { base.send(keys: keys) }
  func sendDialogKey(_ key: DialogKey) -> SendOutcome { base.sendDialogKey(key) }
  func visibleRows() -> [String]? { base.visibleRows() }
  func lastOutputAt() -> Date? { base.lastOutputAt() }
  func terminate(graceSeconds: Double) { base.terminate(graceSeconds: graceSeconds) }
  func close() { base.close() }
  func detach() { base.detach() }
  func clientActivity() -> Double? { base.clientActivity() }
  func clientActivities() -> [Double]? { base.clientActivities() }
  var childPid: Int32? { base.childPid }
  var onExit: (@Sendable (ExitInfo) -> Void)? {
    get { base.onExit }
    set { base.onExit = newValue }
  }
  func setMarker(_ key: String, _ value: String) { base.setMarker(key, value) }
  func marker(_ key: String) -> String? { base.marker(key) }
}
