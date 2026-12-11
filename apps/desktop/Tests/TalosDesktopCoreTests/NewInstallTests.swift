import Foundation
import Testing

@testable import TalosDesktopCore
import TalosTestSupport

/// #301, #1362: "new" is decided from two paths: no desktop.json, and no supervisor.json that this app stamped. A leftover supervisor.json
/// (an old install, the CLI kit) is not an upgrade: it must not keep a fresh setup off the SDK.
@Suite("A new install is told by two files")
struct NewInstallTests {
  private func scratch() throws -> String {
    let dir = (TestTemp.base as NSString).appendingPathComponent("talos-cfgread-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    return dir
  }

  private func put(_ path: String) throws { try Data("{}".utf8).write(to: URL(fileURLWithPath: path)) }

  @Test func neitherFileMeansNew() throws {
    let d = try scratch()
    defer { try? FileManager.default.removeItem(atPath: d) }
    #expect(NewInstall.isNew(desktopJson: d + "/support/desktop.json", supervisorJson: d + "/home/supervisor.json"))
  }

  @Test func aDesktopFileMeansUpgrade() throws {
    let d = try scratch()
    defer { try? FileManager.default.removeItem(atPath: d) }
    try put(d + "/desktop.json")
    #expect(!NewInstall.isNew(desktopJson: d + "/desktop.json", supervisorJson: d + "/supervisor.json"))
  }

  @Test func aLeftoverSupervisorFileWithoutOurStampStillMeansNew() throws {
    let d = try scratch()
    defer { try? FileManager.default.removeItem(atPath: d) }
    try put(d + "/supervisor.json")
    #expect(NewInstall.isNew(desktopJson: d + "/desktop.json", supervisorJson: d + "/supervisor.json"))
  }

  @Test func aSupervisorFileThatIsNotJsonStillMeansNew() throws {
    let d = try scratch()
    defer { try? FileManager.default.removeItem(atPath: d) }
    try Data("not json".utf8).write(to: URL(fileURLWithPath: d + "/supervisor.json"))
    #expect(NewInstall.isNew(desktopJson: d + "/desktop.json", supervisorJson: d + "/supervisor.json"))
  }

  @Test func aSupervisorFileWithAStampFromThisAppMeansUpgrade() throws {
    let d = try scratch()
    defer { try? FileManager.default.removeItem(atPath: d) }
    try Data(#"{"setup_by": {"app_version": "0.1.19", "at": "2026-12-10T12:00:00Z"}}"#.utf8).write(to: URL(fileURLWithPath: d + "/supervisor.json"))
    #expect(!NewInstall.isNew(desktopJson: d + "/desktop.json", supervisorJson: d + "/supervisor.json"))
    #expect(NewInstall.supervisorIsOurs(atPath: d + "/supervisor.json"))
  }

  @Test func aBrokenStampOnTheSupervisorFileDoesNotCount() throws {
    let d = try scratch()
    defer { try? FileManager.default.removeItem(atPath: d) }
    try Data(#"{"setup_by": "me"}"#.utf8).write(to: URL(fileURLWithPath: d + "/supervisor.json"))
    #expect(!NewInstall.supervisorIsOurs(atPath: d + "/supervisor.json"))
    #expect(!NewInstall.supervisorIsOurs(atPath: d + "/none.json"))
  }
}
