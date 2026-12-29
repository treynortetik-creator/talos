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

  @Test func aFileThatAppearedMeanwhileIsNotGivenTheSwitchEvenIfLaunchSaidNew() throws {
    let r = try rig(fileThere: true)
    defer { r.teardown() }
    r.sup.createConfig(r.config, newInstall: true)
    r.sup.drain()
    #expect(try keys(r)["sdk_default"] == nil, "only the setup that creates the file writes the switch")
  }
}
