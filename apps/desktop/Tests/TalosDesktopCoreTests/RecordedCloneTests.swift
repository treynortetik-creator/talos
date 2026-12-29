import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Recorded clone, checked first")
struct RecordedCloneTests {
  static let sha = String(repeating: "a", count: 40)
  static let other = String(repeating: "b", count: 40)
  static let session = "export const CLAUDE_CODE_MIN_VERSION = '2.1.304'\n"
  static var whole: [String: String] {
    [
      "install.sh": "#!/bin/bash\n", "apps/bridge/src/cli.ts": "x", "plugins/talos-app-mod/x": "x",
      "packages/protocol/src/session.ts": session, ".talos-commit": sha + "\n",
    ]
  }

  @Test func aCloneAtAnotherVersionIsStale() {
    let s = AgentFolderSetupTests.Scratch()
    #expect(AgentFolderSetup.recordedCloneStale(s.folder("current", files: Self.whole), expectedCommit: Self.sha) == nil)
    var f = Self.whole
    f[".talos-commit"] = Self.other + "\n"
    #expect(AgentFolderSetup.recordedCloneStale(s.folder("old", files: f), expectedCommit: Self.sha) != nil)
    f[".talos-commit"] = nil
    #expect(AgentFolderSetup.recordedCloneStale(s.folder("unknown", files: f), expectedCommit: Self.sha) != nil, "an unreadable version is not proof")
  }

  @Test func onlyTheAppsOwnFixedPlaceCopyIsMovedAsideAndNeverDeleted() {
    let s = AgentFolderSetupTests.Scratch()
    let home = s.root
    let own = AutoSetup.cloneFolder(home: home)
    try? FileManager.default.createDirectory(atPath: own, withIntermediateDirectories: true)
    let target = AgentFolderSetup.moveAsideTarget(clone: own, home: home, now: Date(timeIntervalSince1970: 1_700_000_000))
    #expect(target == own + ".old-1700000000")
    #expect(AgentFolderSetup.moveAsideTarget(clone: s.folder("elsewhere"), home: home) == nil, "a clone the owner made is theirs")
    #expect(AgentFolderSetup.moveAsideTarget(clone: home + "/nothing-here", home: home) == nil)
    let link = s.root + "/link"
    try? FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: own)
    #expect(AgentFolderSetup.moveAsideTarget(clone: link, home: home) == nil)
  }
}
