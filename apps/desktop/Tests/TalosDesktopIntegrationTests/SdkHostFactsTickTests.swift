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

  /// A Mac without Apple's developer tools: the app's own python is the only one on the PATH, and it is inside the owner's home. One of the
  /// owner's or a thread's is still refused, and so is (R1-4) an app inside the folder of a thread the config says is an SDK thread.
  @Test func theAppsOwnPythonRunsTheHookAndNoOtherInTheHomeOrAThreadsFolder() throws {
    let r = try factsRig(wall: WallBox(0))
    defer { r.teardown() }
    let folder = try makeFolder(r, "sdkfolder"), inside = try bundleSource(in: folder + "/app")
    try writeConfig(r, threads: [("sdkt", true, folder)])
    chmod(r.talosHome, 0o700)
    let app = r.talosHome + "/python/bin", own = r.root + "/.pyenv/bin", thread = folder + "/bin"
    for d in [app, own, thread] {
      try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      try FileManager.default.copyItem(atPath: "/bin/echo", toPath: d + "/python3")
    }
    func why(_ path: String, _ hook: WorkerHook.BundleSource? = Rig.hookSource) -> String? {
      r.tuneOptions = { $0.home = r.root; $0.sdkHostHook = hook }  // the home that holds all three
      return r.makeSupervisor().sdkHostHookProblem(env: ["PATH": path])
    }
    #expect(why(app) == nil)
    #expect(why(own) == WorkerHook.noPython && why(thread) == WorkerHook.noPython)
    #expect(why(app, inside) != nil, "the app sits in a thread's folder")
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
