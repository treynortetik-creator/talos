import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

private func timings(_ edit: (inout Supervisor.Timings) -> Void = { _ in }) -> Supervisor.Timings {
  var t = Supervisor.Timings()
  t.tick = 0.2
  t.agentsPoll = 0.5
  t.backoff = Backoff(steps: [0.3, 0.5, 0.5, 0.5, 0.5], jitter: 0)
  t.dialogStall = 600
  t.stopGrace = 3
  edit(&t)
  return t
}

private let noDialogArgs = ["--dangerously-skip-permissions"]

private extension Rig {
  func count(_ event: String) -> Int { audit.components(separatedBy: " \(event)").count - 1 }
  var gaveUpPosts: [String] { phonePosts.filter { $0.contains("could not start it again") } }
  func tickUntil(_ timeout: Double = 30, _ cond: () -> Bool) -> Bool { wait(timeout) { sup.tickNow(); return cond() } }
  func tickAgain() {
    for _ in 0..<3 { sup.tickNow() }
  }
  /// How many tries of a restart that could not launch were logged for this reason (`restart_not_possible tries=<n> why=<reason>`).
  func notPossible(_ why: String) -> Int { audit.split(separator: "\n").filter { $0.contains(" restart_not_possible ") && $0.hasSuffix(" why=\(why)") }.count }
  func crashNow() { FileManager.default.createFile(atPath: stateDir + "/crash-now", contents: nil) }
}

// MARK: 1. desktop.json is there and cannot be read

@Suite("Main resilience: an unreadable desktop.json", .serialized)
struct UnreadableConfigTests {
  static let broken = ["{ \"agent_dir\": \"/home/alex/agent\", ", ""]  // a wrong type: the two cases below

  /// Every door that starts or saves is tried: the launch's attach-or-start, Start, Restart, a new conversation, Start anyway, a
  /// settings change, a setup that may create the file, and the phone's restart request. Nothing runs and the file keeps its bytes.
  @Test(arguments: broken)
  func nothingStartsAndNothingIsSavedByAnyDoor(text: String) throws {
    let r = try Rig(.direct, scenario: "dev-dialog.sh")
    defer { r.teardown() }
    let good = r.config
    try Data(text.utf8).write(to: URL(fileURLWithPath: r.configPath))
    let before = try #require(FileManager.default.contents(atPath: r.configPath))
    let s = r.makeSupervisor()  // the app is opened on the broken file
    #expect(s.status.configUnreadable)

    s.startTicking()
    s.attachOrStart(allowColdStart: true)
    s.drain()
    #expect(stopReason(s.status.phase) == .startFailed(SupervisorNotice.configUnreadableShort), "the reason is shown, not 'not started': \(s.status.phase)")
    s.start()
    s.restartCold()
    s.startNewConversation()
    s.startAnyway()
    s.updateConfig(good, createFile: true)
    s.mutateConfig { $0.autoRestart = false }
    s.mutateConfig(createFile: true) { $0.agentDir = "/home/alex/elsewhere" }
    s.drain()
    try #"{"v":1,"control_id":"ctl_restart_1","action":"restart","ts":\#(Int(r.clock.wallMs()))}"#.write(
      toFile: r.talosHome + "/" + AgentRequest.fileName, atomically: true, encoding: .utf8)
    r.tickAgain()

    #expect(r.starts.isEmpty, "nothing was launched: \(r.starts)")
    #expect(s.status.childPid == nil && stopReason(s.status.phase) != nil, "\(s.status.phase)")
    #expect(FileManager.default.contents(atPath: r.configPath) == before, "the file keeps every byte")
    let files = (try? FileManager.default.contentsOfDirectory(atPath: r.root)) ?? []
    #expect(!files.contains { $0.hasPrefix(".desktop.json.") && $0.hasSuffix(".tmp") }, "no half-written copy either: \(files)")
    #expect(r.allEvents.contains(.configUnreadable), "the app is told, so the menu can say why")
    #expect(s.currentConfig().agentDir != "/home/alex/elsewhere" && s.currentConfig().autoRestart, "not kept in memory either")
  }
}

// MARK: 2. a restart that cannot launch is a failed attempt, not the end

@Suite("Main resilience: a crash restart that cannot launch", .serialized)
struct RestartCannotLaunchTests {
  /// The folder is not there when the restart comes (a volume not mounted yet): it waits and tries again, and starts once it is back.
  @Test(.enabled(if: Rig.hasTmux))
  func aMissingFolderIsTriedAgainAndStartsOnceItIsBack() throws {
    let r = try Rig(
      .tmux, scenario: "crash-after.sh", env: ["FAKE_CRASH_ON_FILE": "1", "FAKE_CRASHES": "1"], timings: timings { $0.cannotLaunchTries = 200; $0.restartCap = 2 })
    defer { r.teardown() }
    try coldStartConfirmed(r)
    try FileManager.default.moveItem(atPath: r.agentDir, toPath: r.agentDir + ".away")
    r.crashNow()
    #expect(r.tickUntil { r.notPossible("folder_missing") >= 2 }, "tried more than once: \(r.phase()), audit: \(r.audit)")
    #expect(stopReason(r.phase()) == nil, "not the end: \(r.phase())")
    #expect(r.allEvents.contains { if case .restarting = $0 { return true } else { return false } })
    #expect(r.sup.status.restartsInWindow <= 1 && !r.audit.contains(" crash_loop"), "the tries are not the crash loop's (its cap here is 2): \(r.sup.status.restartsInWindow)")
    #expect(r.starts.count == 1)
    try FileManager.default.moveItem(atPath: r.agentDir + ".away", toPath: r.agentDir)
    #expect(r.tickUntil(60) { r.starts.count == 2 && isRunning(r.phase()) }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.starts.last?.contains("--resume=") == true, "the same conversation")
    usleep(300_000)  // timing-ok: a negative window, nothing may come in it
    #expect(r.gaveUpPosts.isEmpty && r.count("restart_gave_up") == 0, "nothing to tell the phone: \(r.posts)")
  }
}

// MARK: 6. attaching to a pane that is still on the warning

@Suite("Main resilience: re-attach while the warning is up", .serialized, .enabled(if: Rig.hasTmux))
struct AttachAtTheWarningTests {

  /// Even a launch the Mac would answer by itself on a cold start is not answered on an attach: an earlier copy of the app may
  /// already have pressed the one Enter. It is offered instead.
  @Test func theMacNeverPressesTheEnterForAnAttachedStart() throws {
    let r = try Rig(.tmux, scenario: "dev-dialog-wait.sh", timings: timings())
    defer { r.teardown() }
    r.start()
    #expect(r.wait(15) { r.starts.count == 1 && r.sup.status.childPid != nil }, "\(r.phase())")
    r.sup.detach()
    FileManager.default.createFile(atPath: r.stateDir + "/show", contents: nil)  // the warning comes up with no app watching
    #expect(r.wait(15) { r.screenContains(DialogMatcher.Strings.devConfirm) })

    let s2 = r.makeSupervisor()
    s2.startTicking()
    s2.attachOrStart(allowColdStart: true)
    #expect(r.wait(10) { s2.status.startKind == .attached && s2.status.phase == .starting }, "\(s2.status.phase), audit: \(r.audit)")
    #expect(r.waitForPopup() != nil, "offered: \(r.audit)")
    r.tickAgain()
    #expect(r.autoConfirms == 0, "no Enter from the Mac: \(r.audit)")
    #expect(r.screenContains(DialogMatcher.Strings.devConfirm) && s2.status.phase == .starting)
  }
}

// MARK: 7. a conversation nobody typed in was never saved

@Suite("Main resilience: a session that was never saved", .serialized)
struct SessionNotSavedTests {
  private static let onFile = ["FAKE_CRASH_ON_FILE": "1"]

  /// The review's hole (R1-1): Main HAD a conversation (the app saw its file), and the file is gone (retention deleted it). It
  /// must not come back quietly empty under the same id: it is resumed, and stops as "can't be resumed" with the owner's choice.
  @Test func aConversationTheAppSawAndThenLostIsResumedNotStartedOver() throws {
    let r = try Rig(
      .direct, scenario: "unsaved-session.sh", env: Self.onFile.merging(["FAKE_SAVE_AT_START": "1"]) { a, _ in a }, timings: timings(),
      configure: { $0.args = noDialogArgs })
    defer { r.teardown() }
    r.start()
    #expect(r.tickUntil { r.starts.count == 1 && isRunning(r.phase()) }, "\(r.phase())")
    let id = try #require(r.config.session.id)
    #expect(r.tickUntil(15) { r.config.session.conversationSeen == id }, "the running session's file is noticed: \(r.config.session)")
    try FileManager.default.removeItem(atPath: SessionTranscript.path(sessionId: id, folder: r.agentDir, claudeDir: r.home + "/.claude"))
    r.crashNow()
    #expect(r.tickUntil(60) { stopReason(r.phase()) == .resumeMissing(id) }, "\(r.phase()), starts \(r.starts), audit: \(r.audit)")
    #expect(r.starts.count == 2 && r.starts.last?.contains("--resume=\(id)") == true, "\(r.starts)")
    #expect(!r.audit.contains("session_not_saved") && r.config.session.id == id, "audit: \(r.audit)")
  }
}
