import Foundation
import Testing

@testable import TalosDesktopCore

/// An old install's record is checked before it is used: there, a whole source tree, readable minimum, the commit this Talos was released
/// from. Anything else is ignored and a fresh copy fetched; an old copy at the app's own place is moved aside, never deleted.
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

  @Test func aWholeCloneAtTheExpectedCommitIsUsed() {
    let s = AgentFolderSetupTests.Scratch()
    let c = s.folder("clone", files: Self.whole)
    #expect(AgentFolderSetup.recordedCloneStale(c, expectedCommit: Self.sha) == nil)
    #expect(AgentFolderSetup.recordedCloneStale(c, expectedCommit: nil) == nil, "a development build has no commit to hold it to")
  }

  @Test func aMovedOrDeletedCloneIsStale() {
    let s = AgentFolderSetupTests.Scratch()
    #expect(AgentFolderSetup.recordedCloneStale(s.root + "/gone", expectedCommit: Self.sha) != nil)
    #expect(AgentFolderSetup.recordedCloneStale("", expectedCommit: Self.sha) != nil)
  }

  @Test func aTreeMissingItsPartsIsStale() {
    let s = AgentFolderSetupTests.Scratch()
    for drop in ["install.sh", "apps/bridge/src/cli.ts", "plugins/talos-app-mod/x"] {
      var f = Self.whole
      f[drop] = nil
      #expect(AgentFolderSetup.recordedCloneStale(s.folder("c-" + drop.replacingOccurrences(of: "/", with: "-"), files: f), expectedCommit: Self.sha) != nil, Comment(rawValue: drop))
    }
  }

  @Test func aCloneWhoseMinimumCannotBeReadIsStale() {
    let s = AgentFolderSetupTests.Scratch()
    var f = Self.whole
    f["packages/protocol/src/session.ts"] = "export const SOMETHING_ELSE = 1\n"
    #expect(AgentFolderSetup.recordedCloneStale(s.folder("a", files: f), expectedCommit: Self.sha)?.contains("minimum") == true)
    f["packages/protocol/src/session.ts"] = nil
    #expect(AgentFolderSetup.recordedCloneStale(s.folder("b", files: f), expectedCommit: Self.sha) != nil)
  }

  @Test func aCloneAtAnotherVersionIsStale() {
    let s = AgentFolderSetupTests.Scratch()
    var f = Self.whole
    f[".talos-commit"] = Self.other + "\n"
    #expect(AgentFolderSetup.recordedCloneStale(s.folder("old", files: f), expectedCommit: Self.sha)?.contains("released from") == true)
    f[".talos-commit"] = nil
    #expect(AgentFolderSetup.recordedCloneStale(s.folder("unknown", files: f), expectedCommit: Self.sha) != nil, "an unreadable version is not proof")
  }

  @Test func gitsOwnHeadIsReadWithoutRunningGit() {
    let s = AgentFolderSetupTests.Scratch()
    var detached = Self.whole
    detached[".talos-commit"] = nil
    detached[".git/HEAD"] = Self.sha + "\n"
    #expect(AgentFolderSetup.cloneCommit(s.folder("d", files: detached)) == Self.sha)
    var branch = detached
    branch[".git/HEAD"] = "ref: refs/heads/main\n"
    branch[".git/refs/heads/main"] = Self.other + "\n"
    #expect(AgentFolderSetup.cloneCommit(s.folder("b", files: branch)) == Self.other)
    var packed = detached
    packed[".git/HEAD"] = "ref: refs/heads/main\n"
    packed[".git/packed-refs"] = "# pack-refs\n\(Self.sha) refs/heads/main\n"
    #expect(AgentFolderSetup.cloneCommit(s.folder("p", files: packed)) == Self.sha)
    #expect(AgentFolderSetup.cloneCommit(s.folder("none")) == nil)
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

  @Test func aStaleCopyAtTheFixedPlaceIsFoundWhateverTheRecordNames() {
    let s = AgentFolderSetupTests.Scratch()
    let home = s.root
    #expect(AgentFolderSetup.staleFixedCopy(home: home, expectedCommit: Self.sha) == nil, "nothing there")
    let own = AutoSetup.cloneFolder(home: home)
    try? FileManager.default.createDirectory(atPath: own, withIntermediateDirectories: true)
    #expect(AgentFolderSetup.staleFixedCopy(home: home, expectedCommit: Self.sha) == own, "an empty or partial folder is stale")
    for (f, t) in Self.whole {
      let path = own + "/" + f
      try? FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      FileManager.default.createFile(atPath: path, contents: Data(t.utf8))
    }
    #expect(AgentFolderSetup.staleFixedCopy(home: home, expectedCommit: Self.sha) == nil, "a whole copy at the expected commit stays")
    #expect(AgentFolderSetup.staleFixedCopy(home: home, expectedCommit: Self.other) == own, "another release is stale")
  }
}
