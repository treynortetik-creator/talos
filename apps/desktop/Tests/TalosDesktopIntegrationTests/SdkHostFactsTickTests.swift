import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// The SDK host's facts from the supervisor's tick (SdkHostFactsTick.swift): the real supervisor, a real pty and the fake claude.
/// The seal's timestamp is the supervisor's wall clock (`Options.wallClock`), moved by the test.
private final class WallBox: @unchecked Sendable {
  private let lock = NSLock()
  private var v: Double
  init(_ ms: Double) { v = ms }
  var ms: Double { get { lock.withLock { v } } set { lock.withLock { v = newValue } } }
}

private func factsRig(wall: WallBox, hook: WorkerHook.BundleSource? = Rig.hookSource) throws -> Rig {
  let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
  r.tuneOptions = { o in
    o.sdkHostHook = hook
    o.wallClock = { wall.ms }
  }
  _ = r.makeSupervisor()
  return r
}

private func startMain(_ r: Rig) {
  r.start()
  #expect(r.wait(10) { r.sup.tickNow(); if case .running = r.phase() { return true }; return false }, "\(r.phase())")
}

/// config.json with the lock `on` or off and these threads: (id, runtime, folder).
private func writeConfig(_ r: Rig, lock: Bool = false, threads: [(id: String, sdk: Bool, folder: String)]) throws {
  let list = threads.map { t in
    #"{"id":"\#(t.id)","kind":"agent","session":"dedicated"\#(t.sdk ? #","runtime":"sdk""# : ""),"session_opts":{"cwd":"\#(t.folder)"}}"#
  }.joined(separator: ",")
  let text = #"{"agent":{"name":"Testagent"},"default_thread":"general","os_sandbox":\#(lock),"dedicated":{"enabled":true},"threads":[\#(list)]}"#
  try Data(text.utf8).write(to: URL(fileURLWithPath: r.talosHome + "/config.json"))
}

private func makeFolder(_ r: Rig, _ n: String) throws -> String {
  let f = r.root + "/" + n
  try FileManager.default.createDirectory(atPath: f, withIntermediateDirectories: true)
  return Rig.realPath(f)
}

private func profileText(_ r: Rig, _ folder: String) -> String? {
  try? String(contentsOfFile: SdkHostFacts.profilePath(talosHome: r.talosHome, folder: folder), encoding: .utf8)
}

/// A protected name that is a symbolic link: the lock refuses a folder that holds one.
private func spoil(_ folder: String) throws {
  try Data("x".utf8).write(to: URL(fileURLWithPath: folder + "/real-mcp"))
  try FileManager.default.createSymbolicLink(atPath: folder + "/.mcp.json", withDestinationPath: folder + "/real-mcp")
}

private func installGuards(_ r: Rig) throws {
  try FileManager.default.createDirectory(atPath: r.talosHome + "/guards", withIntermediateDirectories: true)
  try Data(#"{"permissions":{"deny":[]}}"#.utf8).write(to: URL(fileURLWithPath: r.talosHome + "/guards/settings.json"))
}

private func seal(_ r: Rig) -> String? { try? String(contentsOfFile: SdkHostFacts.sealPath(talosHome: r.talosHome), encoding: .utf8) }

/// A bundle shaped like the app, holding the repo's own hook, under `dir`; the signature check is taken as passed.
private func bundleSource(in dir: String) throws -> WorkerHook.BundleSource {
  let kit = (Rig.kitHook as NSString).deletingLastPathComponent
  let state = Dictionary(uniqueKeysWithValues: WorkerHook.stateFileNames.map { ($0, FileManager.default.contents(atPath: kit + "/" + $0)!) })
  let b = try FakeAppBundle(
    in: dir, script: FileManager.default.contents(atPath: Rig.kitHook)!, helper: FileManager.default.contents(atPath: kit + "/_talos_common.py"), state: state)
  return .init(script: b.script, bundlePath: b.path, seal: { _ in nil })
}

@Suite("The SDK host's facts from the supervisor's tick", .serialized)
struct SdkHostFactsTickTests {
  /// R1-3: the 10 s throttle runs on the supervisor's monotonic clock, not on wall-clock time.
  @Test func theSealIsRewrittenAfterTenSecondsOfTheTickClockAndNotBefore() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    startMain(r)
    #expect(seal(r) == "ok 1700000000\n", "\(String(describing: seal(r)))")
    // wall-clock time runs on, the tick clock has not moved: no new check
    wall.ms += 30_000
    r.sup.tickNow()
    #expect(seal(r) == "ok 1700000000\n", "not before 10 s of the tick clock")
    r.clock.advance(9)
    r.sup.tickNow()
    #expect(seal(r) == "ok 1700000000\n", "9 s is not 10")
    r.clock.advance(2)
    r.sup.tickNow()
    #expect(seal(r) == "ok 1700000030\n", "after 10 s of the tick clock the flag is rewritten: \(String(describing: seal(r)))")
  }

  /// R1-3: a tick clock that goes backward never freezes the flag until it catches up.
  @Test func aTickClockThatGoesBackwardStillRefreshesTheSeal() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    startMain(r)
    r.clock.advance(100)
    wall.ms += 5_000
    r.sup.tickNow()
    #expect(seal(r) == "ok 1700000005\n", "\(String(describing: seal(r)))")
    r.clock.advance(-60)  // the clock steps back
    wall.ms += 5_000
    r.sup.tickNow()
    #expect(seal(r) == "ok 1700000010\n", "a step back is read as time passed, not as a freeze: \(String(describing: seal(r)))")
  }

  /// R1-4: the hook check is the one a CLI thread start makes, with the agent folder fenced: a Talos app inside it means no seal.
  @Test func theAppInsideTheAgentFolderWithholdsTheSeal() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    let inside = try bundleSource(in: r.agentDir + "/app")
    r.tuneOptions = { o in
      o.sdkHostHook = inside
      o.wallClock = { wall.ms }
    }
    _ = r.makeSupervisor()
    startMain(r)
    #expect(seal(r) == nil, "the app sits in a folder a session works in: \(String(describing: seal(r)))")
  }

  /// R1-4: and in the folder of a thread the config says is an SDK thread.
  @Test func theAppInsideAnSdkThreadFolderWithholdsTheSeal() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    let folder = r.root + "/sdkfolder"
    let inside = try bundleSource(in: folder + "/app")
    let config = #"{"agent":{"name":"Testagent"},"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"sdkt","kind":"agent","session":"dedicated","runtime":"sdk","session_opts":{"cwd":"\#(folder)"}}]}"#
    try Data(config.utf8).write(to: URL(fileURLWithPath: r.talosHome + "/config.json"))
    r.tuneOptions = { o in
      o.sdkHostHook = inside
      o.wallClock = { wall.ms }
    }
    _ = r.makeSupervisor()
    startMain(r)
    #expect(seal(r) == nil, "\(String(describing: seal(r)))")
  }

  /// #240 R1-3: the switch is the file's, read on each check: an SDK thread that only inherits it is fenced after a hand edit, with no restart.
  @Test func anInheritedSdkThreadsFolderIsFencedAfterAHandEditOfTheSwitchWithNoRestart() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    let folder = try makeFolder(r, "inherits")
    let inside = try bundleSource(in: folder + "/app")
    try writeConfig(r, threads: [("inh", false, folder)])  // a dedicated thread with no `runtime` of its own
    r.tuneOptions = { o in
      o.sdkHostHook = inside
      o.wallClock = { wall.ms }
    }
    _ = r.makeSupervisor()
    // Main publishes the initial facts during start. Drain that work before editing the file.
    r.sup.start()
    r.sup.drain()
    let ticksAreManual = r.sup.q.sync { r.sup.timer == nil }
    try #require(ticksAreManual, "only the test may tick between switch edits")
    #expect(seal(r) != nil, "with the switch off the thread is a pane thread, and the app in its folder is no problem: \(r.audit)")
    // the owner edits desktop.json by hand while the app runs
    #expect(SdkDefault.write(true, atPath: r.configPath) == .written)
    r.clock.advance(Supervisor.sdkFactsEvery)
    r.sup.tickNow()
    #expect(seal(r) == nil, "the thread now inherits the SDK and its folder is fenced: \(String(describing: seal(r)))")
    // and back, again with no restart
    #expect(SdkDefault.write(false, atPath: r.configPath) == .written)
    r.clock.advance(Supervisor.sdkFactsEvery)
    r.sup.tickNow()
    #expect(seal(r) != nil, "\(r.audit)")
  }

  /// #240 R1-3: a save of the app's config for an unrelated reason writes no stale copy of the switch over a hand edit.
  @Test func aSaveForAnotherReasonLeavesAHandEditedSwitchInTheFile() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    #expect(SdkDefault.write(true, atPath: r.configPath) == .written)  // after the supervisor read the file at launch
    let was = r.config.autoRestart
    r.sup.mutateConfig { $0.autoRestart = !was }
    r.sup.drain()
    #expect(r.config.autoRestart == !was, "the unrelated save happened")
    #expect(SdkDefault.read(atPath: r.configPath), "the save wrote its launch-time copy of the switch over the hand edit")
  }

  /// #240 R1-1: the app's one writer of the switch runs on the supervisor's queue, keeps the other keys, and the supervisor's own saves keep it.
  @Test func theSupervisorsSwitchWriterKeepsTheOtherKeysAndIsKeptBySaves() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    r.sup.mutateConfig { $0.autoUpdate = true }
    r.sup.drain()
    r.sup.setSdkDefault(true)
    r.sup.drain()
    #expect(SdkDefault.read(atPath: r.configPath))
    #expect(r.config.autoUpdate, "the other keys stay")
    r.sup.mutateConfig { $0.unstickMain = false }
    r.sup.drain()
    #expect(SdkDefault.read(atPath: r.configPath), "a later save keeps the switch")
    r.sup.setSdkDefault(false)
    r.sup.drain()
    #expect(!SdkDefault.read(atPath: r.configPath))
    #expect(!r.config.unstickMain)
  }

  /// R1-5: a clean quit takes the flag away at once, and no later tick brings it back.
  @Test func aCleanQuitRemovesTheSealAndNoTickWritesItAgain() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    startMain(r)
    #expect(seal(r) != nil)
    r.sup.withdrawSdkHostFacts()
    #expect(seal(r) == nil, "gone at once")
    r.clock.advance(30)
    r.sup.tickNow()
    r.sup.tickNow()
    #expect(seal(r) == nil, "a tick after the quit began writes nothing: \(String(describing: seal(r)))")
  }

  /// A reopened app that finds Main's pane still running attaches to it and starts nothing, so no start publishes the facts: the quit took the
  /// seal away and the SDK threads stayed held ("waiting for the Talos app to open") for as long as that pane lived. The attach publishes too.
  @Test(.enabled(if: Rig.hasTmux))
  func anAttachToARunningPaneAfterAQuitWritesTheSealAgain() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try Rig(.tmux, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { o in
      o.sdkHostHook = Rig.hookSource
      o.wallClock = { wall.ms }
    }
    let s1 = r.makeSupervisor()
    defer { r.teardown() }
    s1.start()
    #expect(r.wait(10) { s1.tickNow(); return seal(r) != nil }, "the first run wrote the seal")
    s1.withdrawSdkHostFacts()  // the owner quits the app
    #expect(seal(r) == nil, "the quit took it away")
    wall.ms += 10_000
    let s2 = r.makeSupervisor()  // the app opens again: its Main pane is still there
    defer { s2.detach(); s1.detach() }
    s2.attachOrStart(allowColdStart: true)
    #expect(r.wait(5) { s2.status.phase == .running && s2.status.startKind == .attached }, "\(s2.status.phase)")
    #expect(seal(r) == "ok 1700000010\n", "an attached start publishes the facts: \(String(describing: seal(r)))")
  }

  /// R1-6: a seal that stays withheld for the same reason is in the audit log once, however many checks run; the reason is in `why`.
  @Test func aSealWithheldForOneReasonIsAuditedOnceAndWrittenToWhy() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall, hook: nil)
    defer { r.teardown() }
    startMain(r)
    for _ in 0..<5 {
      r.clock.advance(11)
      r.sup.tickNow()
    }
    #expect(seal(r) == nil)
    let line = try String(contentsOfFile: SdkHostFacts.sealWhyPath(talosHome: r.talosHome), encoding: .utf8)
    #expect(line.hasSuffix("\n") && line.dropLast().contains("permission hook") && !line.dropLast().contains("\n"), "\(line)")
    let rows = r.audit.split(separator: "\n").filter { $0.contains("sdk_host_seal_withheld") }
    #expect(rows.count == 1, "once per change of reason: \(rows.count)")
  }

  /// R1-6: and the why goes when the seal comes back.
  @Test func theWhyFileGoesWhenTheSealIsOk() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    try FileManager.default.createDirectory(atPath: SdkHostFacts.whyDir(talosHome: r.talosHome), withIntermediateDirectories: true)
    try Data("old reason\n".utf8).write(to: URL(fileURLWithPath: SdkHostFacts.sealWhyPath(talosHome: r.talosHome)))
    startMain(r)
    #expect(seal(r) != nil)
    #expect(!FileManager.default.fileExists(atPath: SdkHostFacts.sealWhyPath(talosHome: r.talosHome)))
  }

  /// R1-2: with the switch off, Main's folder and each SDK thread's folder get a file saying so; a thread that is not SDK gets none; old files go.
  @Test func eachSdkThreadFolderAndMainGetTheirOwnOffFileAndStaleOnesGo() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    let a = try makeFolder(r, "sdk-a"), cli = try makeFolder(r, "cli-b")
    try writeConfig(r, threads: [("sdka", true, a), ("clib", false, cli)])
    let dir = SdkHostFacts.sandboxDir(talosHome: r.talosHome)
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try Data("{}".utf8).write(to: URL(fileURLWithPath: dir + "/0000000000000000.json"))  // a folder no longer listed
    startMain(r)
    let main = Rig.realPath(r.agentDir)
    #expect(profileText(r, main) == #"{"env":{},"folder":"\#(main)","sandbox":{"enabled":false}}"#, "\(String(describing: profileText(r, main)))")
    #expect(profileText(r, a) == #"{"env":{},"folder":"\#(a)","sandbox":{"enabled":false}}"#)
    #expect(profileText(r, cli) == nil, "a CLI thread's folder is not the SDK host's")
    #expect(!FileManager.default.fileExists(atPath: dir + "/0000000000000000.json"), "stale")
    #expect(!FileManager.default.fileExists(atPath: r.talosHome + "/sdk-host/sandbox-profile.json"))
    #expect(seal(r) != nil)
  }

  /// R1-2: with the switch on, a thread folder gets the block built with a CLI thread's arguments (it loads the owner's settings only); a refused one
  /// gets no file, and the seal stays: the reason is in `why`.
  @Test func withTheSwitchOnABlockPerFolderAndARefusedFolderGetsNone() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    let good = try makeFolder(r, "sdk-good"), bad = try makeFolder(r, "sdk-bad")
    try spoil(bad)
    try writeConfig(r, lock: true, threads: [("good", true, good), ("bad", true, bad)])
    try installGuards(r)
    startMain(r)
    let main = Rig.realPath(r.agentDir)
    for f in [main, good] {
      let text = try #require(profileText(r, f), "no file for \(f): \(r.audit)")
      let o = try #require(SettingsJSON.object(Data(text.utf8)))
      #expect(o["folder"] as? String == f)
      #expect((o["sandbox"] as? [String: Any])?["enabled"] as? Bool == true)
    }
    #expect(profileText(r, bad) == nil, "refused: no file")
    #expect(seal(r) != nil, "a thread folder's refusal does not take the seal: \(r.audit)")
    let why = (try? String(contentsOfFile: SdkHostFacts.whyPath(talosHome: r.talosHome, folder: bad), encoding: .utf8)) ?? ""
    #expect(why.contains("symbolic link"), "the folder's own reason is in why/<h>: \(why)")
    #expect(!FileManager.default.fileExists(atPath: SdkHostFacts.sealWhyPath(talosHome: r.talosHome)), "the seal is not withheld")
    #expect(r.audit.contains("sdk_host_folder_refused"))
  }

  /// The folder's block is the one a CLI thread start would build, not Main's: it does not load the folder's own project files.
  @Test func aThreadFoldersBlockIsBuiltWithTheThreadArguments() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    let a = try makeFolder(r, "sdk-a")
    try writeConfig(r, lock: true, threads: [("sdka", true, a)])
    try installGuards(r)
    startMain(r)
    let text = try #require(profileText(r, a))
    let o = try #require(SettingsJSON.object(Data(text.utf8)))
    let block = try #require(o["sandbox"] as? [String: Any])
    let denyWrite = try #require((block["filesystem"] as? [String: Any])?["denyWrite"] as? [String])
    #expect(denyWrite.contains(a + "/.mcp.json"), "the folder's own protected names: \(denyWrite.suffix(6))")
    // the block a CLI thread in this folder gets (WorkerManager.osSandboxForStart: loadsProject false outside the agent folder)
    let expected = OsSandboxLaunch.prepare(
      talosHome: r.talosHome, home: r.home, folder: a, claudeDir: WorkerMcp.claudeDir(home: r.home, env: r.loginEnv), env: r.loginEnv,
      loadsProject: false, dry: true, agentDir: Rig.realPath(r.agentDir), audit: { _, _ in })
    guard case .ready(let p) = expected else { Issue.record("a CLI thread in the folder would be refused: \(expected)"); return }
    #expect(OsSandbox.canonical(block) == OsSandbox.canonical(p.sandbox), "the same block a CLI thread in this folder gets")
    #expect(o["env"] as? [String: String] == p.env, "and the same env: the cache dirs and the git excludes entries")
    #expect(p.env["GIT_CONFIG_VALUE_0"] == r.talosHome + "/sandbox/gitignore")
    // the excludes file a CLI start writes before it starts is written by the facts check too (Main's start wrote it first: take it away)
    unlink(p.excludesPath)
    r.clock.advance(11)
    r.sup.tickNow()
    #expect(try String(contentsOfFile: p.excludesPath, encoding: .utf8) == p.excludesLines.joined(separator: "\n") + "\n", "written for the SDK folder by the check")
  }

  /// Requests from the bridge: a folder it asks for gets its profile at the next tick, and the request goes.
  @Test func aRequestedFolderGetsItsProfileAndTheRequestIsDeleted() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    startMain(r)
    let asked = try makeFolder(r, "asked")
    #expect(profileText(r, asked) == nil)
    let dir = SdkHostFacts.requestsDir(talosHome: r.talosHome)
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let file = dir + "/" + SdkHostFacts.folderHash(asked) + ".json"
    try Data(#"{"folder":"\#(asked)","sandbox":{"enabled":false,"forged":true}}"#.utf8).write(to: URL(fileURLWithPath: file))
    r.sup.tickNow()
    #expect(profileText(r, asked) == #"{"env":{},"folder":"\#(asked)","sandbox":{"enabled":false}}"#, "built by the app, nothing taken from the request: \(String(describing: profileText(r, asked)))")
    #expect(!FileManager.default.fileExists(atPath: file))
    r.clock.advance(11)
    r.sup.tickNow()
    #expect(profileText(r, asked) != nil, "kept and refreshed for the run, not removed as stale")
  }

  /// A requested folder the lock refuses gets no file, the reason is in `why`, and the request goes.
  @Test func aRequestedFolderTheLockRefusesGetsNoProfileAndTheReasonIsWritten() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    try writeConfig(r, lock: true, threads: [])
    try installGuards(r)
    startMain(r)
    let bad = try makeFolder(r, "asked-bad")
    try spoil(bad)
    let dir = SdkHostFacts.requestsDir(talosHome: r.talosHome)
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let file = dir + "/" + SdkHostFacts.folderHash(bad) + ".json"
    try Data(#"{"folder":"\#(bad)"}"#.utf8).write(to: URL(fileURLWithPath: file))
    r.sup.tickNow()
    #expect(profileText(r, bad) == nil)
    #expect(!FileManager.default.fileExists(atPath: file))
    let why = (try? String(contentsOfFile: SdkHostFacts.whyPath(talosHome: r.talosHome, folder: bad), encoding: .utf8)) ?? ""
    #expect(why.contains("symbolic link"), "\(why)")
  }

  /// A request whose hash is not its folder's is ignored: no profile, and the request is gone.
  @Test func aRequestWithTheWrongHashProducesNothing() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    startMain(r)
    let asked = try makeFolder(r, "asked"), other = try makeFolder(r, "other")
    let dir = SdkHostFacts.requestsDir(talosHome: r.talosHome)
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let file = dir + "/" + SdkHostFacts.folderHash(other) + ".json"
    try Data(#"{"folder":"\#(asked)"}"#.utf8).write(to: URL(fileURLWithPath: file))
    r.sup.tickNow()
    #expect(profileText(r, asked) == nil && profileText(r, other) == nil)
    #expect(!FileManager.default.fileExists(atPath: file))
  }

  /// R2-1: a quit that lands in the middle of a seal check (after the hook check and the prepares, before the flag is written) is not undone by it.
  @Test func aQuitInTheMiddleOfASealCheckLeavesNoSeal() throws {
    let wall = WallBox(1_700_000_000_000)
    let r = try factsRig(wall: wall)
    defer { r.teardown() }
    let armed = WallBox(0)  // 1 = the next check is interrupted by the quit
    let sup = SupBox()
    r.tuneOptions = { o in
      o.sdkHostHook = Rig.hookSource
      o.wallClock = { wall.ms }
      o.sdkFactsBeforeSeal = {
        if armed.ms == 1 { armed.ms = 0; sup.value?.withdrawSdkHostFacts() }
      }
    }
    sup.value = r.makeSupervisor()
    startMain(r)
    #expect(seal(r) != nil)
    armed.ms = 1
    r.clock.advance(11)
    r.sup.tickNow()
    #expect(armed.ms == 0, "the check ran and the quit landed inside it")
    #expect(seal(r) == nil, "the flag stays gone: \(String(describing: seal(r)))")
    r.clock.advance(11)
    r.sup.tickNow()
    #expect(seal(r) == nil, "and no later tick brings it back")
  }
}

private final class SupBox: @unchecked Sendable {
  private let lock = NSLock()
  private var v: Supervisor?
  var value: Supervisor? { get { lock.withLock { v } } set { lock.withLock { v = newValue } } }
}
