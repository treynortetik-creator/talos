import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor
import TalosTestSupport

/// The supervisor half of "Mac settings get one home". No tmux, no claude: the supervisor is built as SupervisorController
/// builds it and never started.
@Suite("Mac settings: config edits")
struct MacHomesConfigTests {
  private func world() throws -> (root: String, path: String, sup: Supervisor) {
    let root = TestTemp.base + "talos-mh-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
    let path = root + "/desktop.json"
    let sup = Supervisor(
      options: .init(name: "agent", configPath: path, home: root), host: SwiftTermPtyHost(), probe: LiveSystem(loginEnv: { [:] }))
    return (root, path, sup)
  }

  // A session id and a first-start confirmation belong to one folder (Claude Code keys sessions by project folder).
  private func confirmedIn(_ w: (root: String, path: String, sup: Supervisor), _ dir: String) {
    w.sup.mutateConfig(createFile: true) {
      $0.agentDir = dir
      $0.session = DesktopConfig.Session(id: "11111111-2222-4333-8444-555555555555", confirmedAt: "2026-11-01T10:00:00Z")
    }
    w.sup.drain()
  }

  @Test func aDifferentAgentFolderDropsTheSessionIdAndTheConfirmation() throws {
    let w = try world()
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    confirmedIn(w, w.root + "/old")
    w.sup.mutateConfig { $0.agentDir = w.root + "/new" }  // the Settings path
    w.sup.drain()
    #expect(w.sup.currentConfig().session.id == nil && w.sup.currentConfig().session.confirmedAt == nil)
    confirmedIn(w, w.root + "/old")
    var c = w.sup.currentConfig()
    c.agentDir = "~/elsewhere"
    w.sup.updateConfig(c)  // and every other path
    w.sup.drain()
    #expect(w.sup.currentConfig().session.id == nil && w.sup.currentConfig().session.confirmedAt == nil)
    let onDisk = try #require(try ConfigFile.load(w.path))
    #expect(onDisk.session.id == nil && onDisk.session.confirmedAt == nil, "and the file says so")
  }

  @Test func twoCallersEditingAtOnceBothKeepTheirEdit() throws {
    let w = try world()
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    w.sup.updateConfig(w.sup.currentConfig(), createFile: true)
    w.sup.drain()
    let n = 60
    DispatchQueue.concurrentPerform(iterations: n) { i in
      w.sup.mutateConfig { $0.args.append("--a\(i)") }
    }
    w.sup.drain()
    let args = w.sup.currentConfig().args
    #expect(args.count == n && Set(args).count == n, "no edit was lost")
    let disk = try #require(try ConfigFile.load(w.path))
    #expect(disk.args.count == n, "and the file agrees")
  }

  @Test func anEditNeverUndoesAConversationIdSetMeanwhile() throws {
    let w = try world()
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    var c = w.sup.currentConfig()
    c.session = DesktopConfig.Session(id: "11111111-2222-4333-8444-555555555555", previousIds: ["old"], confirmedAt: "t")
    w.sup.updateConfig(c, createFile: true)
    w.sup.drain()
    // the "read, edit, write back" way loses what changed between the read and the write:
    let stale = w.sup.currentConfig()
    w.sup.mutateConfig { $0.session.id = "22222222-2222-4333-8444-555555555555" }
    var staleEdit = stale
    staleEdit.args = ["--stale"]
    w.sup.updateConfig(staleEdit)
    w.sup.drain()
    #expect(w.sup.currentConfig().session.id == "11111111-2222-4333-8444-555555555555", "(the old way: the new id is gone)")
    // the way Mac settings saves: the edit runs on the supervisor's own queue against what is current
    w.sup.mutateConfig { $0.session.id = "33333333-2222-4333-8444-555555555555" }
    w.sup.mutateConfig { $0.args = ["--fresh"] }
    w.sup.drain()
    let now = w.sup.currentConfig()
    #expect(now.session.id == "33333333-2222-4333-8444-555555555555" && now.args == ["--fresh"])
    #expect(now.session.previousIds == ["old"])
  }
}
