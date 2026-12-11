import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

/// #301: setup's first save of desktop.json on a new install starts Main on the SDK; an upgrade's file is not touched. Temp homes only.
@Suite("New install: Main starts on the SDK (real supervisor)", .serialized)
struct NewInstallSdkTests {
  private func rig(fileThere: Bool) throws -> Rig {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { $0.readsMainRuntime = true }
    r.makeSupervisor()
    if !fileThere { try FileManager.default.removeItem(atPath: r.configPath) }
    return r
  }

  private func keys(_ r: Rig) throws -> [String: Any] {
    try #require(try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: r.configPath))) as? [String: Any])
  }

  private func runtime(_ r: Rig) -> MainRuntime? {
    MainRuntimeChoice.read(desktop: FileManager.default.contents(atPath: r.configPath), bridgeConfig: nil).runtime
  }

  @Test func aNewInstallsFirstSetupWritesTheSwitchAndNoRuntime() throws {
    let r = try rig(fileThere: false)
    defer { r.teardown() }
    var c = DesktopConfig.defaults
    c.agentDir = "/home/alex/agent"
    c.autoUpdate = true
    r.sup.createConfig(c, newInstall: true)
    r.sup.drain()
    let o = try keys(r)
    #expect(o["sdk_default"] as? Bool == true)
    #expect((o["main"] as? [String: Any])?["runtime"] == nil, "main.runtime stays the hand-written override: \(o)")
    #expect(r.config.agentDir == "/home/alex/agent" && r.config.autoUpdate, "the config's other keys are intact")
    #expect(runtime(r) == .sdk)
  }

  @Test func theFirstStartAfterSetupRunsNoPane() throws {
    let r = try rig(fileThere: false)
    defer { r.teardown() }
    r.sup.createConfig(.defaults, newInstall: true)
    r.sup.drain()
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.starts.isEmpty, "Main is on the SDK from its first start: \(r.starts)")
  }

  @Test func aReopenedAppAfterSetupStillRunsMainOnTheSdk() throws {
    // #1386: setup, quit, reopen. The second launch is no new install, so the switch must come from the file alone, and Main must not start a pane.
    let r = try rig(fileThere: false)
    defer { r.teardown() }
    r.sup.createConfig(.defaults, newInstall: true, appVersion: "0.1.19")
    r.sup.drain()
    r.sup.detach()
    r.makeSupervisor()  // a fresh supervisor over the same temp home: the relaunch
    r.sup.attachOrStart(allowColdStart: true)
    #expect(r.wait(10) { r.sup.tickNow(); return r.sup.status.mainRuntime == .sdk && r.phase() == .idle }, "\(r.phase()), audit: \(r.audit)")
    #expect(r.starts.isEmpty, "no pane after a reopen: \(r.starts)")
    #expect(try keys(r)["sdk_default"] as? Bool == true, "the save of a relaunch never drops the switch")
  }

  @Test func anUpgradeKeepsItsFileWithoutTheSwitch() throws {
    let r = try rig(fileThere: true)
    defer { r.teardown() }
    var c = r.config
    c.autoUpdate = !c.autoUpdate
    r.sup.createConfig(c, newInstall: false)
    r.sup.drain()
    let o = try keys(r)
    #expect(o["sdk_default"] == nil, "an upgrade never gets the key: \(o)")
    #expect(runtime(r) == .cli)
  }

  @Test func theSetupThatMakesTheFileStampsIt() throws {
    let r = try rig(fileThere: false)
    defer { r.teardown() }
    r.sup.createConfig(.defaults, newInstall: false, appVersion: "0.1.19")  // an Adopt creates the file too: stamped, no switch
    r.sup.drain()
    let o = try keys(r)
    #expect((o["setup_by"] as? [String: Any])?["app_version"] as? String == "0.1.19", "\(o)")
    #expect(o["sdk_default"] == nil)
  }

  @Test func aSaveOverAnExistingFileDoesNotStampIt() throws {
    let r = try rig(fileThere: true)
    defer { r.teardown() }
    r.sup.createConfig(r.config, newInstall: true, appVersion: "0.1.19")
    r.sup.drain()
    #expect(try keys(r)["setup_by"] == nil, "only the setup that creates the file stamps it; an older file stays as it was")
  }

  @Test func aFileThatAppearedMeanwhileIsNotGivenTheSwitchEvenIfLaunchSaidNew() throws {
    let r = try rig(fileThere: true)
    defer { r.teardown() }
    r.sup.createConfig(r.config, newInstall: true)
    r.sup.drain()
    #expect(try keys(r)["sdk_default"] == nil, "only the setup that creates the file writes the switch")
  }

  @Test func theSettingsSwitchStillTurnsItOffAfterANewInstall() throws {
    let r = try rig(fileThere: false)
    defer { r.teardown() }
    r.sup.createConfig(.defaults, newInstall: true)
    r.sup.drain()
    #expect(runtime(r) == .sdk)
    r.sup.setSdkDefault(false)
    r.sup.drain()
    #expect(runtime(r) == .cli)
    #expect(try keys(r)["sdk_default"] as? Bool == false)
  }

  @Test func aWriteThatIsNotWrittenIsAuditedNotDropped() throws {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    r.tuneOptions = { $0.readsMainRuntime = true; $0.configKnownUnreadable = true }
    r.makeSupervisor()
    defer { r.teardown() }
    try FileManager.default.removeItem(atPath: r.configPath)
    r.sup.createConfig(.defaults, newInstall: true)
    r.sup.drain()
    #expect(r.audit.contains("sdk_default_new_install_failed"), "audit: \(r.audit)")
    #expect(r.audit.contains("unreadable"), "the result is named: \(r.audit)")
  }

  @Test func theCreateAndTheWriteAreOneBlockOnTheQueue() throws {
    let r = try rig(fileThere: false)
    defer { r.teardown() }
    // An event queued behind createConfig must see the switch already there: nothing runs between the create and the write.
    r.sup.createConfig(.defaults, newInstall: true)
    nonisolated(unsafe) var seen: Bool?
    let path = r.configPath
    r.sup.q.async { seen = (try? Data(contentsOf: URL(fileURLWithPath: path))).flatMap { String(data: $0, encoding: .utf8) }?.contains("sdk_default") }
    r.sup.drain()
    #expect(seen == true)
  }
}
