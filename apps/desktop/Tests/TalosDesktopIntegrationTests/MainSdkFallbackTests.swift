import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// #1814: the check before the pane is stopped for the SDK, and the way back to the pane when the SDK gives up. The real supervisor, a real pty
/// and the fake claude; the status and login files are the ones the helper and the app write.
@Suite("Main's SDK fallback and config-folder check (real pty)", .serialized)
struct MainSdkFallbackTests {
  private func rig(_ runtime: String) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { $0.readsMainRuntime = true }
    r.makeSupervisor()
    try setRuntime(r, runtime)
    return r
  }

  private func setRuntime(_ r: Rig, _ value: String) throws {
    let url = URL(fileURLWithPath: r.configPath)
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    o["main"] = ["runtime": value]
    try JSONSerialization.data(withJSONObject: o).write(to: url)
  }

  private func settle(_ r: Rig, _ n: Int = 6) {
    for _ in 0..<n {
      r.clock.advance(6)
      r.sup.tickNow()
      usleep(100_000)
    }
    r.sup.drain()
  }

  private func alive(_ pid: Int32) -> Bool { kill(pid, 0) == 0 }

  private func runningFirstStart(_ r: Rig) {
    r.start()
    #expect(r.wait(20) { r.sup.tickNow(); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), audit: \(r.audit)")
    r.sup.useProcessTable { [] }
  }

  private func setLoginFolder(_ r: Rig, _ folder: String) throws {
    let path = SdkHostFacts.loginEnvPath(talosHome: r.talosHome)
    var env = (try? JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: String]) ?? [:]
    env["CLAUDE_CONFIG_DIR"] = folder
    try JSONSerialization.data(withJSONObject: env).write(to: URL(fileURLWithPath: path))
  }

  private func writeStatus(_ r: Rig, reason: String, atMs: Double, startId: String? = nil, signedOut: Bool = false) throws {
    let stamp = ISO8601DateFormatter.string(from: Date(timeIntervalSince1970: atMs / 1000), timeZone: .gmt, formatOptions: [.withInternetDateTime, .withFractionalSeconds])
    var o: [String: Any] = ["phase": "stopped", "stopReason": reason, "startId": startId ?? "s-\(Int(atMs))", "supervisor": ["updated": stamp]]
    if signedOut { o["needsYou"] = ["kind": "dialog", "dialog": "login"] }
    try JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: r.talosHome + "/supervisor-status.json"))
  }

  /// What the caller reads before it sends the start: the attempt on file.
  private func onFile(_ r: Rig) -> String? {
    SdkMainStop.anyStartId(of: FileManager.default.contents(atPath: r.talosHome + "/supervisor-status.json"))
  }

  private func folder(_ r: Rig, _ name: String, create: Bool = true) throws -> String {
    let path = r.root + "/" + name
    if create { try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true) }
    return path
  }

  // MARK: the check before the pane stops

  /// R1-3: the pane runs with folder X; the config's folder is Y by the time of the switch, so the SDK would run under Y (the next publish writes
  /// it). The old check compared today's environment with the file written from it, so it never saw this.
  @Test func aSwitchWhoseSdkFolderIsAnotherOneLeavesThePaneRunningAndTellsOnce() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    let x = try folder(r, "claude-x")
    r.sup.mutateConfig { $0.env["CLAUDE_CONFIG_DIR"] = x }
    r.sup.drain()
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    let y = try folder(r, "claude-y")
    r.sup.mutateConfig { $0.env["CLAUDE_CONFIG_DIR"] = y }  // the folder changed after the pane started
    r.sup.drain()
    try setRuntime(r, "sdk")
    settle(r, 10)
    #expect(r.sup.status.mainRuntime == .cli && alive(pid) && isRunning(r.phase()) && r.starts.count == 1, "the pane stays: \(r.phase()), \(r.audit)")
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/run/main-sdk-switch"), "no hold was left")
    #expect(r.audit.components(separatedBy: "main_sdk_switch_refused").count == 2, "said once: \(r.audit)")
    #expect(!r.audit.contains("main_runtime_switch"), Comment(rawValue: r.audit))
    #expect(
      r.wait(10) { r.phonePosts.contains { $0.contains("uses the Claude folder \(x)") && $0.contains("SDK would use \(y)") } },
      "the pane's folder is named as the pane's: \(r.phonePosts)")
    // the folders agree again: the same wish now goes through
    r.sup.mutateConfig { $0.env["CLAUDE_CONFIG_DIR"] = x }
    r.sup.drain()
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), \(r.audit)")
    #expect(r.wait(10) { !alive(pid) }, "the pane stopped only now")
  }

  /// R1-3: a pane this app did not start has an environment nobody knows: the switch is refused, not guessed.
  @Test(.enabled(if: Rig.hasTmux)) func aPaneAdoptedFromAnEarlierRunIsNotSwitchedOnAGuess() throws {
    let r = try Rig(.tmux, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { $0.readsMainRuntime = true }
    let s1 = r.makeSupervisor()
    try setRuntime(r, "cli")
    s1.start()
    #expect(r.wait(20) { s1.status.phase == .running }, "\(s1.status.phase)")
    s1.detach()  // the app quits, the pane stays
    let s2 = r.makeSupervisor()
    defer { s2.detach(); r.teardown() }
    s2.attachOrStart(allowColdStart: true)
    #expect(r.wait(10) { s2.status.phase == .running && s2.status.startKind == .attached }, "\(s2.status.phase)")
    let pid = try #require(s2.status.childPid)
    s2.startTicking()
    try setRuntime(r, "sdk")
    for _ in 0..<10 { r.clock.advance(6); s2.tickNow(); usleep(100_000) }
    s2.drain()
    #expect(s2.status.mainRuntime == .cli && s2.status.phase == .running && alive(pid), "\(s2.status.phase), \(r.audit)")
    #expect(r.audit.contains("main_sdk_switch_refused") && !r.audit.contains("main_runtime_switch"), Comment(rawValue: r.audit))
    #expect(r.wait(10) { r.phonePosts.contains { $0.contains("cannot tell which Claude folder") } }, "\(r.phonePosts)")
  }

  @Test func aSwitchWhoseFolderIsNotThereLeavesThePaneRunning() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    let gone = try folder(r, "claude-gone", create: false)
    r.sup.mutateConfig { $0.env["CLAUDE_CONFIG_DIR"] = gone }
    r.sup.drain()
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    try FileManager.default.removeItem(atPath: gone)  // the pane's start made it; now it is gone
    try setRuntime(r, "sdk")
    settle(r, 10)
    #expect(r.sup.status.mainRuntime == .cli && alive(pid) && r.starts.count == 1, "\(r.phase()), \(r.audit)")
    #expect(r.audit.contains("main_sdk_switch_refused") && !r.audit.contains("main_runtime_switch"), Comment(rawValue: r.audit))
    #expect(r.wait(10) { r.phonePosts.contains { $0.contains("claude-gone") && $0.contains("not there") } }, "\(r.phonePosts)")
  }

  // MARK: the helper is made current before a switch (#1806)

  /// A recorder for the switch's helper check: what it answers now, and how many times it was asked.
  final class Prep: @unchecked Sendable {
    private let lock = NSLock()
    private var _answer = SdkSwitchPrep.ready, _asked = 0
    var answer: SdkSwitchPrep { get { lock.withLock { _answer } } set { lock.withLock { _answer = newValue } } }
    var asked: Int { lock.withLock { _asked } }
    func ask() -> SdkSwitchPrep { lock.withLock { _asked += 1; return _answer } }
  }

  private func prepRig(_ prep: Prep) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { $0.readsMainRuntime = true }
    r.makeSupervisor()
    r.sup.setSdkSwitchPrep { prep.ask() }
    r.sup.drain()
    try setRuntime(r, "cli")
    return r
  }

  /// R1-4/R1-3: the check runs at the start of the switch, before the pane is held or stopped, and an idle pane (no start request ever follows) too.
  @Test func theHelperIsCheckedBeforeThePaneStopsAndBeforeMainSettlesOnTheSdk() throws {
    let prep = Prep()
    prep.answer = .busy  // holds the switch, so the look at what happened before the answer is stable
    let r = try prepRig(prep)
    defer { r.teardown() }
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    try setRuntime(r, "sdk")
    settle(r, 3)
    #expect(prep.asked >= 1 && alive(pid) && !r.audit.contains("main_runtime_switch"), "asked first, pane still up: \(r.audit)")
    prep.answer = .ready
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), \(r.audit)")
  }

  /// R1-1: a helper that could not be restarted keeps Main on its pane, tells the owner once, and the next look asks again.
  @Test func aRefusedHelperRestartKeepsThePaneAndTellsOnce() throws {
    let prep = Prep()
    prep.answer = .refused
    let r = try prepRig(prep)
    defer { r.teardown() }
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    try setRuntime(r, "sdk")
    settle(r, 12)
    #expect(r.sup.status.mainRuntime == .cli && alive(pid) && r.starts.count == 1 && !r.audit.contains("main_runtime_switch"), "\(r.phase()), \(r.audit)")
    #expect(prep.asked >= 2, "asked again, not a cached no")
    #expect(r.phonePosts.filter { $0.contains("older code") }.count == 1, "said once: \(r.phonePosts)")
    prep.answer = .ready
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "goes through once the helper is current: \(r.audit)")
  }

  /// R1-2: SDK work in a turn holds the switch (the pane stays), and the owner is told once; it goes on when quiet.
  @Test func aBusyHelperHoldsTheSwitchUntilQuiet() throws {
    let prep = Prep()
    prep.answer = .busy
    let r = try prepRig(prep)
    defer { r.teardown() }
    runningFirstStart(r)
    let pid = try #require(r.sup.status.childPid)
    try setRuntime(r, "sdk")
    settle(r, 40)
    #expect(r.sup.status.mainRuntime == .cli && alive(pid) && !r.audit.contains("main_runtime_switch"), "\(r.audit)")
    #expect(r.phonePosts.filter { $0.contains("turn") && $0.contains("helper") }.count == 1, "said once: \(r.phonePosts)")
    prep.answer = .ready
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.audit)")
  }

  // MARK: the way back when the SDK gives up

  private func onTheSdk(_ r: Rig) {
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase())")
  }

  /// A stop the helper wrote now (after the app settled), as the helper would publish a give-up.
  private func giveUp(_ r: Rig, _ reason: String = "crash_loop") throws {
    r.clock.advance(6)
    try writeStatus(r, reason: reason, atMs: r.clock.wallMs() + 1000)
  }

  private func told(_ r: Rig) -> [String] { r.phonePosts.filter { $0.contains("back on Terminal") } }

  @Test func whenTheSdkGivesUpMainGoesBackToItsPaneAndTheOwnerIsToldOnce() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    #expect(r.starts.isEmpty)
    try giveUp(r)
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "the pane started: \(r.phase()), \(r.audit)")
    #expect(r.sup.status.mainRuntime == .cli && r.sup.status.mainFellBack && r.audit.contains("main_sdk_gave_up reason=crash_loop"), Comment(rawValue: r.audit))
    #expect(r.wait(10) { settle(r, 1); return told(r).count == 1 }, "told once: \(r.phonePosts)")
    #expect(told(r)[0].contains("because the SDK stopped") && !told(r)[0].contains("could not start") && !told(r)[0].contains("Settings"), "one plain thing: \(told(r))")
    // the config still says sdk: the app does not push Main back at it
    settle(r, 12)
    #expect(r.sup.status.mainRuntime == .cli && r.starts.count == 1 && r.sup.status.mainRuntimeChange == nil, "\(r.phase()), \(r.audit)")
    #expect(told(r).count == 1)
  }

  /// R2-4: a start that failed says so; an SDK that started and then stopped does not claim it could not start.
  @Test(arguments: [("start_failed", "could not start"), ("clean_exit_loop", "stopped")])
  func theLineSaysWhatHappenedToTheSdk(reason: String, words: String) throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    try giveUp(r, reason)
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(r.audit.contains("main_sdk_gave_up reason=\(reason)"), Comment(rawValue: r.audit))
    #expect(r.wait(10) { settle(r, 1); return told(r).count == 1 }, "\(r.phonePosts)")
    #expect(told(r)[0].contains("because the SDK \(words)"), "\(told(r))")
    if reason == "clean_exit_loop" { #expect(!told(r)[0].contains("could not start")) }
  }

  /// R2-4: the owner turned auto-restart off, so a crash that stays stopped is not a give-up to fall back from.
  @Test func aCrashWithAutoRestartOffStaysWhereTheOwnerLeftIt() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    try giveUp(r, "crashed_no_auto_restart")
    settle(r, 10)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
  }

  @Test func aStopThatIsNotAGiveUpIsLeftAlone() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    try giveUp(r, "user")
    settle(r, 10)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
  }

  /// R1-1: after a crash or relaunch the fallback is still there, though the give-up is older than the new launch.
  @Test func aRelaunchAfterTheFallbackKeepsMainOnItsPane() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    try giveUp(r)
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    let pane = try #require(r.sup.status.childPid)
    r.sup.detach()
    kill(pane, SIGKILL)  // the app crashed and the pane went with it
    r.clock.advance(60)
    r.makeSupervisor()
    r.start()
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 2 }, "Main is on its pane again: \(r.phase()), \(r.audit)")
    #expect(r.sup.status.mainRuntime == .cli && r.sup.status.mainFellBack, "\(r.audit)")
  }

  /// R1-1, the other way round: the app was not running when the helper gave up (no fallback file); the give-up is on file at launch.
  @Test func aGiveUpOnFileAtLaunchSendsMainToItsPane() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() - 600_000)
    r.start()
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(r.sup.status.mainRuntime == .cli && r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
  }

  /// The owner's own Start for the SDK: a give-up from before it is not this start's.
  @Test func aGiveUpFromBeforeAnSdkStartWasAskedForIsNotThisOnes() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    r.clock.advance(6)
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() - 600_000)
    r.sup.noteSdkStartAsked(startId: onFile(r))
    r.sup.drain()
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase())")
    settle(r, 10)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
  }

  /// R2-2: the helper restamps `updated` at every republish, so an old give-up republished after the ask looks newer than it. Its start attempt
  /// is what tells it apart: only a give-up of a later attempt counts.
  @Test func anOldGiveUpRepublishedAfterTheAskIsStillOld() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() - 600_000, startId: "attempt-1")
    r.sup.noteSdkStartAsked(startId: onFile(r))
    r.sup.drain()
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase())")
    r.clock.advance(30)
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() + 1000, startId: "attempt-1")  // republished: newer stamp, same attempt
    settle(r, 10)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() + 1000, startId: "attempt-2")  // control: a later attempt gave up
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
  }

  /// R3-2: the ask's attempt is read by the caller before the start is sent. Here the queue is busy when the ask is processed, and by then the NEW
  /// attempt (the one the start began) has already given up: its own give-up must count, not be taken for the old attempt's.
  @Test func theNewAttemptsOwnGiveUpCountsEvenWhenTheAskIsProcessedLate() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() - 600_000, startId: "attempt-1")
    r.sup.noteSdkStartAsked(startId: onFile(r))  // the owner's first press: attempt-1 is the old one
    r.sup.drain()
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase())")
    settle(r, 3)
    #expect(r.starts.isEmpty && !r.audit.contains("main_sdk_gave_up"), "still on the SDK: \(r.audit)")
    let asked = onFile(r)  // a second press: the caller reads the attempt on file, then sends the start
    #expect(asked == "attempt-1")
    // timing-ok: the busy queue is the behaviour under test; the late ask only has to land after the new attempt's status is written
    r.sup.q.async { Thread.sleep(forTimeInterval: 0.6) }  // the queue is busy: the ask is processed late
    r.sup.noteSdkStartAsked(startId: asked)
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() + 5_000, startId: "attempt-2")  // the new attempt began and gave up meanwhile
    #expect(r.wait(40) { settle(r, 1); return r.audit.contains("main_sdk_gave_up") }, "the new attempt's own give-up counted: \(r.audit)")
  }

  /// R3-1: the heartbeat the bridge reads says this app falls back, and keeps saying it.
  @Test func theHeartbeatCarriesTheFallbackField() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    settle(r, 2)
    let text = try String(contentsOfFile: r.talosHome + "/run/main-app-pane", encoding: .utf8)
    let o = try #require(try JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
    #expect(o["fallback"] as? Int == 1 && o["active"] as? String == "sdk", "\(text)")
  }

  /// R1-2: after the fallback the owner flips cli, then sdk. The pane stops, the helper is stopped and never restarts by itself: the app asks it to.
  @Test func switchingBackToTheSdkAfterAFallbackReallyAsksForAnSdkStart() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    try giveUp(r)
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    r.sup.useProcessTable { [] }
    #expect(!r.allEvents.contains(.sdkStartWanted), "nothing asked for yet")
    try setRuntime(r, "cli")
    settle(r, 3)
    #expect(!r.sup.status.mainFellBack && !FileManager.default.fileExists(atPath: r.talosHome + "/run/talos-main-sdk-fellback"), "the owner's own choice clears it")
    try setRuntime(r, "sdk")
    #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), \(r.audit)")
    #expect(r.allEvents.contains(.sdkStartWanted) && r.audit.contains("main_sdk_start_asked"), "an SDK start was requested: \(r.audit)")
    settle(r, 10)
    #expect(r.audit.components(separatedBy: "main_sdk_gave_up").count == 2, "the old give-up did not fire again: \(r.audit)")
    #expect(r.sup.status.mainRuntime == .sdk && r.starts.count == 1)
  }

  /// R1-6: a pane whose start has stalled is stopped by the same switch, and the check holds there too (first, the control: with a folder that
  /// matches, the stalled pane is stopped as before).
  @Test(.enabled(if: Rig.hasTmux), arguments: [true, false])
  func aStalledStartIsStoppedForTheSdkOnlyWhenTheCheckPasses(folderIsThere: Bool) throws {
    var t = Supervisor.Timings()
    t.tick = 0.2
    t.agentsPoll = 0.5
    t.dialogStall = 0
    t.stopGrace = 3
    let r = try Rig(.tmux, scenario: "silent-then-login.sh", timings: t)
    r.tuneOptions = { $0.readsMainRuntime = true }
    r.makeSupervisor()
    defer { r.teardown() }
    let dir = try folder(r, "claude-stalled", create: true)
    r.sup.mutateConfig { $0.env["CLAUDE_CONFIG_DIR"] = dir }
    r.sup.drain()
    r.start()
    #expect(r.wait(60) { r.clock.advance(60); r.sup.tickNow(); return r.sup.status.needsYou == .startStalled }, "audit: \(r.audit)")
    let pane = try #require(r.sup.status.childPid)
    if !folderIsThere { try FileManager.default.removeItem(atPath: dir) }
    try setRuntime(r, "sdk")
    if folderIsThere {
      #expect(r.wait(30) { settle(r, 1); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
      #expect(!alive(pane) && !r.audit.contains("main_sdk_switch_refused"), Comment(rawValue: r.audit))
    } else {
      settle(r, 15)
      #expect(alive(pane) && r.sup.status.mainRuntime == .cli && !r.audit.contains("main_runtime_switch"), Comment(rawValue: r.audit))
      #expect(r.audit.contains("main_sdk_switch_refused"), Comment(rawValue: r.audit))
    }
  }

  /// R1-6: the refusal comes before the hold: a refused switch never writes the hold, even for a moment.
  @Test func aRefusedSwitchNeverWritesTheHold() throws {
    let r = try rig("cli")
    defer { r.teardown() }
    let gone = try folder(r, "claude-gone", create: false)
    r.sup.mutateConfig { $0.env["CLAUDE_CONFIG_DIR"] = gone }
    r.sup.drain()
    runningFirstStart(r)
    try FileManager.default.removeItem(atPath: gone)
    try setRuntime(r, "sdk")
    for _ in 0..<10 {
      r.clock.advance(6)
      r.sup.tickNow()
      #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/run/main-sdk-switch") && !FileManager.default.fileExists(atPath: r.talosHome + "/run/main-sdk-switch-first"), "no hold")
    }
    r.sup.drain()
    // a hold written and then let go again would leave this stamp behind: the check comes first
    #expect(r.sup.mainRuntime.heldAt == -.infinity, "the hold was never written, not even for a moment")
  }

  // MARK: an update still waiting for its health proof, and a foreign bridge (0.1.36 batch B: never two Mains, never none)

  private final class Flag: @unchecked Sendable {
    private let lock = NSLock()
    private var v: Bool
    init(_ v: Bool) { self.v = v }
    var value: Bool { get { lock.withLock { v } } set { lock.withLock { v = newValue } } }
  }

  private final class Calls: @unchecked Sendable {
    private let lock = NSLock()
    private var items: [[String]] = []
    func add(_ a: [String]) { lock.withLock { items.append(a) } }
    var all: [[String]] { lock.withLock { items } }
  }

  private let commit = "c0ffee0123456789c0ffee0123456789c0ffee01"
  private let startedAt = "2026-12-16T00:00:00Z"

  /// A rig on the SDK whose "helper is running" answer a test flips (the test hook `sdkMainIdle`: true means nothing runs).
  private func rigWithLive(_ live: Flag) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = {
      $0.readsMainRuntime = true
      $0.sdkMainIdle = { !live.value }
    }
    r.makeSupervisor()
    try setRuntime(r, "sdk")
    return r
  }

  /// The old app's record for this version (as `prepare` leaves it): the swap's process is "alive" (a pid and a start the hook below answers), so
  /// the new app only waits. `ranAs`: what Main ran as when the swap began.
  private func writePending(_ r: Rig, ranAs: String = "sdk") throws {
    var p = AutoUpdate.Pending(
      version: "1.5.0", old_version: "1.4.0", checkout: r.root + "/co", old_ref: "main", old_head: "a", helper_pid: getpid(), started_at: ISOTime.string(Date().timeIntervalSince1970),
      helper_started: 4242)
    p.commit = commit
    p.main_runtime = ranAs
    try FileManager.default.createDirectory(atPath: r.talosHome + "/" + AutoUpdate.folder, withIntermediateDirectories: true)
    try JSONEncoder().encode(p).write(to: URL(fileURLWithPath: r.talosHome + "/" + AutoUpdate.folder + "/pending.json"))
  }

  /// The new app (1.5.0) with the wiring's own pieces: the gate answer to the supervisor, the health proof of `AutoUpdateWiring` (here: Main on the
  /// SDK is not up, the pane proof is what a fallen-back pane would pass), and the helper's kickstart recorded by a fake `launchctl`.
  private func newApp(_ r: Rig, kicks: Calls, asked: Calls) -> AutoUpdater {
    var o = AutoUpdater.Options(talosHome: r.talosHome, appPath: r.root + "/Talos.app", appVersion: "1.5.0", keys: ReleaseTrust.testKeys)
    o.auditLogPath = r.root + "/updater-audit.log"
    var h = AutoUpdater.Hooks(settings: { (false, nil) }, checkout: { nil }, look: { [] }, post: { _ in }, env: { [:] })
    h.processStart = { _ in 4242 }
    let sup = r.sup!
    let home = r.talosHome
    let run: SuperviseAgentRunner.Run = { argv, _, _ in
      kicks.add(argv)
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    let helper = SdkHelperRestarter(uid: 501, via: run, started: { _ in nil })
    helper.beforeKick = {
      asked.add(["kick"])
      sup.noteSdkStartAsked(startId: SdkMainStop.anyStartId(of: FileManager.default.contents(atPath: home + "/" + SdkMainStop.statusFile)))
    }
    h.restartMainForUpdate = { c in helper.restartForUpdate(commit: c, bridgeOnOlderCode: true) {} }
    h.healthyAfterUpdate = { c, _ in
      let prior = AutoUpdate.priorProof(FileManager.default.contents(atPath: home + "/" + AutoUpdate.folder + "/pending.json"), commit: c)
      let b = BridgeStatus.decode(
        Data(
          (#"{"v":1,"pid":4242,"mode":"live","relay":{"connected":true},"started_at":"\#(ISOTime.string(Date().timeIntervalSince1970 + 5))","updated_at":"\#(ISOTime.string(Date().timeIntervalSince1970))","bridge_commit":"\#(c.prefix(7))"}"#).utf8))
      let onSdk = sup.status.mainRuntime == .sdk
      return AutoUpdate.healthyAfterUpdate(
        mainRunning: sup.status.phase == .running, bridge: b, now: Date(), pidAlive: { $0 == 4242 }, commit: c, since: Date(timeIntervalSince1970: 0), bridgeUnderMain: true,
        sdk: onSdk ? AutoUpdate.SdkProof(mainUp: sup.status.sdkMainUp, helperStart: nil, mainStart: nil) : nil,
        bridgeWasOnTarget: prior.bridge, helperWasOnTarget: prior.helper, fellBackFromSdk: prior.onSdk && sup.status.mainFellBack)
    }
    let u = AutoUpdater(options: o, hooks: h)
    sup.setUpdateGate { [weak u] in u?.healthGateOpen() ?? false }
    return u
  }

  private func tellsBackOnTerminal(_ r: Rig) -> Bool { !told(r).isEmpty }
  private func markExists(_ r: Rig) -> Bool { FileManager.default.fileExists(atPath: r.talosHome + "/run/talos-main-sdk-fellback") }

  /// R1-6 A, B, D: the release is pending and unproven. A give-up of the old helper's child (S0, on file before the kickstart) and the kickstarted
  /// helper's own (S1) both leave Main where it is: the gate decides (it cannot pass), and no pane, no mark and no line say otherwise.
  @Test func anUnsettledUpdateIsNotAnsweredByAFallbackAndTheGateRollsBack() throws {
    let live = Flag(false)
    let r = try rigWithLive(live)
    defer { r.teardown() }
    onTheSdk(r)
    try writePending(r)
    let kicks = Calls(), asked = Calls()
    let u = newApp(r, kicks: kicks, asked: asked)
    // (A) S0: the old helper's child gave up during the swap, and is on file before the kickstart
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() + 1000, startId: "S0")
    u.tick()  // reportHealthIfDue: the helper is kickstarted onto the release
    #expect(kicks.all.contains { $0.contains("kickstart") } && asked.all.count == 1, "the kick was made and noted: \(kicks.all)")
    settle(r, 6)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !markExists(r) && !tellsBackOnTerminal(r) && !r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
    // (B) S1: the kickstarted helper gives up too: still no fallback, the proof cannot pass, so the gate (not this app) rolls the update back
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() + 5000, startId: "S1")
    settle(r, 6)
    u.tick()
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !markExists(r) && !tellsBackOnTerminal(r), Comment(rawValue: r.audit))
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/" + AutoUpdate.folder + "/" + AutoUpdate.healthFileName("1.5.0")), "no health report: the swap rolls back")
    #expect(u.healthGateOpen())
    // the control: with the gate closed (the update settled) the same give-up IS answered by the pane
    try FileManager.default.removeItem(atPath: r.talosHome + "/" + AutoUpdate.folder + "/pending.json")
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(markExists(r) && r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
  }

  /// R1-6 D: the kickstarted helper wins `main-sdk-live` before the give-up is looked at: nothing falls back, whatever is on file.
  @Test func aKickstartedHelperThatIsUpBeforeTheGiveUpIsLookedAtLeavesNoLineAndNoMark() throws {
    let live = Flag(true)
    let r = try rigWithLive(live)
    defer { r.teardown() }
    onTheSdk(r)
    try writePending(r)
    let u = newApp(r, kicks: Calls(), asked: Calls())
    try writeStatus(r, reason: "crash_loop", atMs: r.clock.wallMs() + 1000, startId: "S0")
    u.tick()
    settle(r, 8)
    #expect(r.starts.isEmpty && !markExists(r) && !tellsBackOnTerminal(r) && r.sup.status.mainRuntime == .sdk, Comment(rawValue: r.audit))
    try FileManager.default.removeItem(atPath: r.talosHome + "/" + AutoUpdate.folder + "/pending.json")  // even once the update has settled: the helper is up
    settle(r, 8)
    #expect(r.starts.isEmpty && !markExists(r) && !tellsBackOnTerminal(r), Comment(rawValue: r.audit))
  }

  /// R2-1: a start that stopped because Claude is signed out is the sign-in flow's: the app does not fall back (the helper keeps its bridge and
  /// stays on the SDK, so a pane would meet it Blocked and leave no Main), whatever the heartbeat and the gate say.
  @Test func aSignedOutStopIsNotAGiveUpToFallBackFrom() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    try writeStatus(r, reason: "start_failed", atMs: r.clock.wallMs() + 1000, startId: "login-1", signedOut: true)
    settle(r, 10)
    #expect(r.starts.isEmpty && r.sup.status.mainRuntime == .sdk && !markExists(r) && !tellsBackOnTerminal(r) && !r.audit.contains("main_sdk_gave_up"), Comment(rawValue: r.audit))
    try writeStatus(r, reason: "start_failed", atMs: r.clock.wallMs() + 2000, startId: "plain-1")  // the control: the same stop with no login pending falls back
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(markExists(r))
  }

  /// R1-2 (2): the release was reached from Main on the SDK, the SDK gave up and a pane runs: the pane proof must not keep the release.
  @Test func aPaneAfterAFallbackNeverPassesTheProofOfAReleaseReachedFromTheSdk() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    try writePending(r, ranAs: "sdk")
    let pending = FileManager.default.contents(atPath: r.talosHome + "/" + AutoUpdate.folder + "/pending.json")
    let prior = AutoUpdate.priorProof(pending, commit: commit)
    #expect(prior.onSdk)
    let now = Date()
    let b = BridgeStatus.decode(
      Data(
        (#"{"v":1,"pid":4242,"mode":"live","relay":{"connected":true},"started_at":"\#(ISOTime.string(now.timeIntervalSince1970 + 5))","updated_at":"\#(ISOTime.string(now.timeIntervalSince1970))","bridge_commit":"\#(commit.prefix(7))"}"#).utf8))
    func healthy(fellBack: Bool) -> Bool {
      AutoUpdate.healthyAfterUpdate(
        mainRunning: true, bridge: b, now: now, pidAlive: { $0 == 4242 }, commit: commit, since: Date(timeIntervalSince1970: 0), bridgeUnderMain: true, fellBackFromSdk: prior.onSdk && fellBack)
    }
    #expect(healthy(fellBack: false), "the control: the same pane proof passes when the SDK did not give up")
    #expect(!healthy(fellBack: true))
    try writePending(r, ranAs: "cli")
    #expect(!AutoUpdate.priorProof(FileManager.default.contents(atPath: r.talosHome + "/" + AutoUpdate.folder + "/pending.json"), commit: commit).onSdk)
  }

  /// R1-2 (3): the fall-back line comes only once the pane runs; a pane that never starts leaves no false "back on Terminal".
  @Test func theFallbackLineWaitsForThePaneToRun() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    try giveUp(r)
    let missing = r.root + "/no-such-claude"
    r.sup.mutateConfig { $0.claudePath = missing }  // the pane cannot start
    r.sup.drain()
    settle(r, 8)
    #expect(r.audit.contains("main_sdk_gave_up") && !isRunning(r.phase()), "\(r.phase()), \(r.audit)")
    #expect(told(r).isEmpty, "nothing was said about a pane that is not there: \(r.phonePosts)")
  }

  /// R1-5: the mark remembers the setting it was made under: the owner choosing another way (here: sdk again by sdk_default instead of main.runtime)
  /// ends the fall-back, even when the setting never read `cli` in between.
  @Test func aChangedRuntimeSettingEndsTheFallbackEvenIfItNeverReadCli() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    try giveUp(r)
    #expect(r.wait(30) { settle(r, 1); return isRunning(r.phase()) && r.starts.count == 1 }, "\(r.phase()), \(r.audit)")
    #expect(markExists(r) && r.sup.status.mainFellBack)
    let stamp = try String(contentsOfFile: r.talosHome + "/run/talos-main-sdk-fellback", encoding: .utf8)
    #expect(stamp.hasPrefix("sdk|"), "the mark holds the setting's stamp: \(stamp)")
    // the owner rewrites the setting between two reads: main.runtime unset and sdk_default on (the same answer, another choice)
    let url = URL(fileURLWithPath: r.configPath)
    var o = try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any])
    o["main"] = nil
    o["sdk_default"] = true
    try JSONSerialization.data(withJSONObject: o).write(to: url)
    settle(r, 4)
    #expect(!r.sup.status.mainFellBack && !markExists(r), "the stamp differs: \(r.audit)")
  }

  /// R1-1, the app's side: the helper's bridge is still up when the pane's start looks (bridge.pid names a live server.ts that is not ours). The
  /// start is Blocked at first and goes on by itself when that bridge exits (the helper closes it right after its give-up).
  @Test func aFallbackStartBlockedByTheHelpersBridgeReachesRunningOnceItExits() throws {
    let r = try rig("sdk")
    defer { r.teardown() }
    onTheSdk(r)
    let bridge = Process()
    bridge.executableURL = URL(fileURLWithPath: "/bin/bash")
    bridge.arguments = ["-c", "exec -a \"bun apps/bridge/src/server.ts\" /bin/sleep 120"]
    bridge.standardInput = FileHandle.nullDevice
    bridge.standardOutput = FileHandle.nullDevice
    bridge.standardError = FileHandle.nullDevice
    try bridge.run()
    defer { if bridge.isRunning { bridge.terminate() } }
    let pid = bridge.processIdentifier
    #expect(r.wait(10) { ProcessInspect.snapshot(pid)?.commandLine.contains("apps/bridge/src/server.ts") == true }, "the stand-in looks like the bridge")
    // timing-ok: a bound on one ps call, not a wait for a condition
    let ps = ProcessRunner.run(["/bin/ps", "-p", "\(pid)", "-o", "lstart="], env: ["LC_ALL": "C"], timeout: 10)
    let lstart = ps.out.trimmingCharacters(in: .whitespacesAndNewlines)
    try Data(#"{"pid":\#(pid),"started_at":"\#(lstart)","instance":"fake"}"#.utf8).write(to: URL(fileURLWithPath: r.bridgePidPath))
    try giveUp(r)
    #expect(r.wait(30) { settle(r, 1); return blockers(r.phase()) != nil }, "the live bridge blocks the pane's start: \(r.phase()), \(r.audit)")
    bridge.terminate()
    bridge.waitUntilExit()
    #expect(r.wait(40) { settle(r, 1); return isRunning(r.phase()) }, "the block cleared when the bridge exited: \(r.phase()), \(r.audit)")
  }

  /// R1-3: after a give-up the helper is on the app's pane side (phase idle, not stopped): a later switch to the SDK still asks it to start.
  @Test func anIdleHelperAfterAGiveUpIsStillAskedForAnSdkStart() {
    func status(_ phase: String) -> Data { Data(#"{"phase":"\#(phase)"}"#.utf8) }
    for phase in ["stopped", "blocked", "idle"] { #expect(SdkMainStop.helperNotRunning(status(phase)), "\(phase)") }
    for phase in ["running", "starting", "waiting_to_restart", "stopping"] { #expect(!SdkMainStop.helperNotRunning(status(phase)), "\(phase)") }
    #expect(!SdkMainStop.helperNotRunning(nil) && !SdkMainStop.helperNotRunning(Data("x".utf8)))
  }
}
