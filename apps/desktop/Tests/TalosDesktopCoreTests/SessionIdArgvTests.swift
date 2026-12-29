import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("Main's session id in the argv")
struct SessionIdArgvTests {
  static let hostile = ["--settings=/x", "11111111-2222-4333-8444-555555555555 --dangerously-skip-permissions", ""]

  @Test(arguments: hostile)
  func aSavedIdThatIsNotAUUIDNeverReachesTheArgv(_ id: String) {
    let base = ["--dangerously-load-development-channels", "server:talos-app"]
    for mode in [ResumeRewrite.Mode.resume(id), .newSession(id)] {
      let argv = ResumeRewrite.apply(base, mode)
      #expect(!argv.contains(id), "\(mode): \(argv)")
      #expect(!argv.contains { !id.isEmpty && $0.contains(id) }, "\(mode): \(argv)")
      #expect(argv == base, "no session flag at all for a non-id: \(argv)")
    }
  }

  @Test(arguments: hostile)
  func theCopiedTerminalCommandNeverCarriesABadId(_ id: String) {
    var c = DesktopConfig.defaults
    c.agentDir = "/home/alex/agent"
    c.session.id = id
    let cmd = LaunchSpec.rollback(c, home: "/home/alex").render()
    #expect(!cmd.contains("--resume"), "\(cmd)")
    #expect(id.isEmpty || !cmd.contains(id), "\(cmd)")
    // the renderer alone, given a bad id by some other caller
    let raw = LaunchSpec(agentDir: "/home/alex/agent", env: [:], program: "claude", args: [], resumeId: id).render()
    #expect(!raw.contains("--resume"), "\(raw)")
  }
}
