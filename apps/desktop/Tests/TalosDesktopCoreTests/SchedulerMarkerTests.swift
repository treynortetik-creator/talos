import Foundation
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

// What the app reads of the installer's "scheduler not added" marker (docs/SETUP.md, "When the scheduler could not be added"):
// where it is, whether anything is there (lstat, never parsed), and what one installer run's exit means for the folder.
@Suite("Scheduler marker: read, never written")
struct SchedulerMarkerTests {
  final class Dir {
    let root = TestTemp.base + "talos-onerun-" + UUID().uuidString
    init() { try? FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true) }
    deinit {
      chmod(root, 0o700)
      try? FileManager.default.removeItem(atPath: root)
    }
    func put(_ name: String, _ text: String = "") -> String {
      let p = root + "/" + name
      try? FileManager.default.createDirectory(atPath: (p as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      FileManager.default.createFile(atPath: p, contents: Data(text.utf8))
      return p
    }
  }

  static let kitLine = AgentFolderSetup.kitAddFailedPhrase + " (its output is above)."

  func result(_ status: Int32?, _ err: String, existed: Bool, marker: Bool, connected: Bool = true) -> AgentFolderSetup.InstallResult {
    AgentFolderSetup.installResult(status: status, stderr: err, agentExisted: existed, markerPresent: marker, connected: connected)
  }

  @Test func oneRunsExitMeansWhatTheSpecSays() {
    // exit 0: fine, and the marker alone decides the scheduler line
    #expect(result(0, "", existed: false, marker: false) == .init(outcome: .done, schedulerLater: false))
    #expect(result(0, "", existed: false, marker: true) == .init(outcome: .done, schedulerLater: true))
    // nonzero on a fresh folder is the folder failing, marker or not, whatever it says
    #expect(result(1, Self.kitLine, existed: false, marker: true).schedulerLater == false)
    #expect(result(1, Self.kitLine, existed: false, marker: true).outcome != .done)
  }

  @Test func aFolderCountsAsAnExistingAgentOnlyWhenItIsFinished() {
    let d = Dir()
    let repo = d.root + "/repo"
    _ = d.put("repo/kit/CLAUDE.md", "# placeholder")
    func agent(_ name: String, version: Bool, claude: String?) -> String {
      let dir = d.root + "/" + name
      try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
      if version { _ = d.put(name + "/.talos-version", "2.0.0") }
      if let claude { _ = d.put(name + "/CLAUDE.md", claude) }
      return dir
    }
    #expect(AgentFolderSetup.agentExisted(dir: agent("done", version: true, claude: "# mine"), repo: repo))
    #expect(!AgentFolderSetup.agentExisted(dir: agent("unfinished", version: true, claude: "# placeholder"), repo: repo), "CLAUDE.md is still the kit's")
    let linked = agent("linked", version: false, claude: "# mine")
    try? FileManager.default.createSymbolicLink(atPath: linked + "/.talos-version", withDestinationPath: d.root + "/done/.talos-version")
    #expect(!AgentFolderSetup.agentExisted(dir: linked, repo: repo), "a link is not a stamp")
  }
}
