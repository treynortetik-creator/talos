import Foundation
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

/// "Allow Talos to update itself?": what may count as accepted without a click, the words, and that no screen points at a window that
/// is gone. The prompt itself (the real click) is in AllowUpdatesGuiTests.
@Suite("Allow updates: words and the own-clone rule")
struct AllowUpdatesCoreTests {
  /// A scratch home with the app's own folder, a whole clone at the app's fixed place and the app's own record of it.
  struct Home {
    let scratch = AgentFolderSetupTests.Scratch()
    let home: String
    let clone: String
    let record: String
    init() throws {
      home = try TestTemp.real(scratch.root)
      clone = AutoSetup.cloneFolder(home: home)
      record = AutoSetup.appFolder(home: home) + "/checkout"
      try Self.makeClone(clone)
      try Self.write(record, clone + "\n")
    }
    static func makeClone(_ dir: String) throws {
      for f in ["install.sh", "plugins/talos-app-mod/x", "apps/bridge/src/cli.ts"] {
        try write(dir + "/" + f, "x\n")
      }
    }
    static func write(_ path: String, _ text: String) throws {
      try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      try Data(text.utf8).write(to: URL(fileURLWithPath: path))
    }
    var rec: (clone: String, file: String) { (clone, record) }
  }

  // MARK: the onboarding's own clone may count as accepted, a planted one may not

  @Test func theAppsOwnFixedPlaceCloneThatPassesTheChecksCountsAsAccepted() throws {
    let h = try Home()
    #expect(AgentFolderSetup.ownCloneMayBeAccepted(clone: h.clone, record: h.rec, home: h.home, unsafe: []))
  }

  @Test func aPlantedCloneIsStillAsked() throws {
    let h = try Home()
    // a whole, tidy clone somewhere else, recorded by hand in the app's own record file
    let planted = h.home + "/planted"
    try Home.makeClone(planted)
    try Home.write(h.record, planted + "\n")
    #expect(!AgentFolderSetup.ownCloneMayBeAccepted(clone: planted, record: (planted, h.record), home: h.home, unsafe: []), "not the fixed place")
    // the fixed place, but the record that names it is the old folder's (an install.sh run from Terminal wrote it)
    let old = h.home + "/Library/Application Support/Talos/checkout"
    try Home.write(old, h.clone + "\n")
    #expect(!AgentFolderSetup.ownCloneMayBeAccepted(clone: h.clone, record: (h.clone, old), home: h.home, unsafe: []), "not the app's own record")
    // the record names another clone than the one the app says it made
    #expect(!AgentFolderSetup.ownCloneMayBeAccepted(clone: h.clone, record: (planted, h.record), home: h.home, unsafe: []))
    // no record at all
    #expect(!AgentFolderSetup.ownCloneMayBeAccepted(clone: h.clone, record: nil, home: h.home, unsafe: []))
  }

  @Test func theFixedPlaceCloneStillHasToPassEveryCheck() throws {
    let h = try Home()
    chmod(h.clone, 0o777)
    #expect(!AgentFolderSetup.ownCloneMayBeAccepted(clone: h.clone, record: h.rec, home: h.home, unsafe: []), "writable by others")
    chmod(h.clone, 0o755)
    #expect(AgentFolderSetup.ownCloneMayBeAccepted(clone: h.clone, record: h.rec, home: h.home, unsafe: []))
    #expect(!AgentFolderSetup.ownCloneMayBeAccepted(clone: h.clone, record: h.rec, home: h.home, unsafe: [h.home]), "inside a session folder")
    #expect(!AgentFolderSetup.ownCloneMayBeAccepted(clone: h.clone, record: h.rec, home: h.home, unsafe: [], uid: getuid() + 1), "another user's")
    try FileManager.default.removeItem(atPath: h.clone + "/install.sh")
    #expect(!AgentFolderSetup.ownCloneMayBeAccepted(clone: h.clone, record: h.rec, home: h.home, unsafe: []), "not whole")
  }

  // MARK: the words

  // MARK: no user string sends the owner to a window that was renamed

  private static let desktop = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()

}
