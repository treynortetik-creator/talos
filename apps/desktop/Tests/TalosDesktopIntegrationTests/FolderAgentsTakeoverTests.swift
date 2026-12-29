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

    // Cancel ends nothing and gives the start up; a new Start finds it again
    r.sup.cancelBlocked()
    r.sup.drain()
    #expect(stopReason(r.phase()) == .user, "\(r.phase())")
    #expect(ProcessInspect.alive(old) && r.starts.isEmpty)
    r.start()
    #expect(r.wait(10) { foundBlock(r, .folderAgent) }, "\(r.phase())")

    r.sup.stopOthersAndContinue()
    #expect(r.wait(30) { r.sup.tickNow(); return !ProcessInspect.alive(old) }, "the claude and its group are gone: \(r.audit)")
    #expect(ProcessInspect.alive(bystander), "a claude in another folder was not touched")
    #expect(r.wait(30) { r.sup.tickNow(); return r.phase() != .idle && blockers(r.phase()) == nil && r.starts.count == 1 }, "the start went on: \(r.phase()), \(r.audit)")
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
    #expect(r.sup.status.childPid == nil, "not attached")
    #expect((r.host as? OldSessionHost)?.detached == 1, "its pane is not watched as ours")
    #expect(r.starts.isEmpty)
    let shown = blockers(r.phase()) ?? []
    #expect(!BlockedText.offersStopIt(shown) && shown.allSatisfy { $0.stop == nil })
    r.sup.stopOthersAndContinue()
    r.sup.drain()
    #expect(ProcessInspect.alive(old), "nothing shown to stop: it is never signalled")
    // Start anyway: the owner says it is this agent's
    #expect(BlockedText.offersStartAnyway(shown))
    r.sup.startAnyway()
    #expect(r.wait(10) { r.sup.drain(); return r.sup.status.childPid == old }, "\(r.phase()), \(r.audit)")
    #expect(ProcessInspect.alive(old))
  }
  @Test func theOwnersPlainClaudeInTheFolderIsToldOnceAndNeverBlocksOrStopped() throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    // no old kit's channels, no launcher, no pane of someone else's terminal: the owner's own Claude
    let mine = try r.spawn(["/usr/bin/perl", "-e", "setpgrp(0,0); exec @ARGV", "/bin/bash", oldKitClaude], cwd: r.agentDir, commandLineHas: "old-kit/claude")
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return r.starts.count == 1 }, "the start goes on: \(r.phase()), \(r.audit)")
    #expect(blockers(r.phase()) == nil)
    #expect(r.wait(10) { r.phonePosts.contains { $0.contains("Claude is also open in this folder.") } }, "\(r.posts)")
    #expect(ProcessInspect.alive(mine) && !r.audit.contains("stop_other"))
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
    #expect(blockers(r.phase())?.first?.message.hasSuffix("It was started again after Talos stopped it.") == true)
    #expect(r.starts.isEmpty)
  }
}
