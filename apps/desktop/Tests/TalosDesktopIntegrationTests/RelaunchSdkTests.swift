import Foundation
import Testing
import TalosDesktopCore
@testable import TalosSupervisor
import TalosTestSupport

@Suite("SDK Main on relaunch", .serialized)
struct RelaunchSdkTests {
  @Test func aServerOfOursAliveNeverLetsAnSdkMainStartWhateverTheHostSays() throws {
    for coldStart in [false, true] {
      let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
      defer { r.teardown() }
      r.tuneOptions = {
        $0.readsMainRuntime = true
        $0.ownTmuxSocket = "talos-test"
        $0.serverCheck = { _ in true }
      }
      #expect(SdkDefault.write(true, atPath: r.configPath) == .written)
      r.makeSupervisor()
      r.sup.attachOrStart(allowColdStart: coldStart)
      #expect(r.wait(10) { r.sup.tickNow(); if case .stopped = r.phase() { return true }; return false }, "cold \(coldStart): \(r.phase()), audit: \(r.audit)")
      #expect(r.sup.status.mainRuntime != .sdk, "cold \(coldStart)")
      let pane = (try? String(contentsOfFile: r.talosHome + "/run/main-app-pane", encoding: .utf8)) ?? ""
      #expect(!pane.contains("sdk"), "no pane file saying sdk beside a live pane Main: \(pane)")
      #expect(r.starts.isEmpty)
    }
  }
}
