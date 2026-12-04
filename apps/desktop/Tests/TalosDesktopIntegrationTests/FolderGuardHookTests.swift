import Foundation
import Testing
import TalosDesktopCore
import TalosSupervisor

/// A guard hook an older install left in the agent folder's own settings, naming a bun that is gone, denies every tool call. The start of
/// Main reads the folder's two settings files and says so; nothing in the folder is changed by the app.
@Suite("A stale guard hook in the agent folder", .serialized)
struct FolderGuardHookTests {
  private func staleLocal(_ r: Rig, bun: String = "/opt/old/bun") throws -> String {
    let cmd = "\"\(bun)\" \"/home/alex/clone/apps/bridge/src/cli.ts\" guard-hook --config \"/home/alex/g.json\" --sha aa"
    let o: [String: Any] = ["hooks": ["PreToolUse": [["matcher": "Bash", "hooks": [["type": "command", "command": cmd]]]]]]
    try FileManager.default.createDirectory(atPath: r.agentDir + "/.claude", withIntermediateDirectories: true)
    let path = r.agentDir + "/.claude/settings.local.json"
    try JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: path))
    return path
  }

  @Test func theStartReportsItOnceAndLeavesTheFileAlone() throws {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    defer { r.teardown() }
    let path = try staleLocal(r)
    let before = try Data(contentsOf: URL(fileURLWithPath: path))
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) }, "\(r.phase())")
    #expect(r.audit.contains("folder_hook_stale count=1 files=.claude/settings.local.json"), Comment(rawValue: r.audit))
    #expect(r.wait(10) { r.phonePosts.contains { $0.contains("old Talos guard setting in settings.local.json") && $0.contains("/opt/old/bun") } }, "\(r.posts)")
    for _ in 0..<4 {
      r.clock.advance(120)  // each later look at the running agent (the recheck window passes)
      r.sup.tickNow()
    }
    #expect(r.audit.components(separatedBy: "folder_hook_stale").count - 1 == 1, "told once: \(r.audit)")
    #expect(r.phonePosts.filter { $0.contains("old Talos guard setting") }.count == 1)
    #expect(try Data(contentsOf: URL(fileURLWithPath: path)) == before, "the app never writes the folder's settings")
  }

  @Test func aFolderWithNoStaleHookSaysNothing() throws {
    let r = try Rig(.direct, scenario: "idle.sh") { $0.args = ["--dangerously-skip-permissions"] }
    defer { r.teardown() }
    r.start()
    #expect(r.wait(10) { r.sup.tickNow(); return isRunning(r.phase()) })
    #expect(!r.audit.contains("folder_hook_stale"))
  }
}
