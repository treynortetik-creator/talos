import Foundation
import Testing
import TalosTestSupport
@testable import TalosDesktopCore

/// Main's auto-memory as thread sessions mirror it. The TypeScript side is apps/bridge/src/supervisor/main-auto-memory.ts, and
/// every case here is one of its rules; swift-parity.test.ts pins the constants.
@Suite("Main auto-memory (Swift twin of main-auto-memory.ts)")
struct MainAutoMemoryTests {
  let home = "/home/alex"
  let claude = "/home/alex/.claude"
  let agent = "/home/alex/agent"

  /// A disk made of a table of file texts; the agent folder is its own project folder.
  func disk(_ files: [String: String], project: String? = nil) -> MainAutoMemory.Disk {
    MainAutoMemory.Disk(read: { files[$0] }, real: { $0 }, projectFolder: { project ?? $0 })
  }

  func resolve(_ files: [String: String] = [:], args: [String] = [], env: [String: String] = [:], project: String? = nil) -> MainAutoMemory? {
    MainAutoMemory.resolve(claudeDir: claude, agentDir: agent, home: home, args: args, env: env, disk: disk(files, project: project))
  }

  let project = "/home/alex/agent/.claude/settings.json"
  let local = "/home/alex/agent/.claude/settings.local.json"

  @Test func aLinkedWorktreeIsNamedAfterTheMainCheckoutAndASubmoduleAfterItself() throws {
    let root = try TestTemp.real(TestTemp.base) + "/talos-automem-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: root) }
    let fm = FileManager.default
    let main = root + "/main", wt = root + "/wt", sub = root + "/sub"
    for d in [main + "/.git/worktrees/wt", wt, sub, main + "/.git/modules/sub"] { try fm.createDirectory(atPath: d, withIntermediateDirectories: true) }
    try "../..\n".write(toFile: main + "/.git/worktrees/wt/commondir", atomically: true, encoding: .utf8)
    try "gitdir: \(main)/.git/worktrees/wt\n".write(toFile: wt + "/.git", atomically: true, encoding: .utf8)
    try "gitdir: \(main)/.git/modules/sub\n".write(toFile: sub + "/.git", atomically: true, encoding: .utf8)
    #expect(MainAutoMemory.projectFolder(wt) == MainOwnSettings.real(main))
    #expect(MainAutoMemory.projectFolder(sub) == MainOwnSettings.real(sub))
    #expect(MainAutoMemory.projectFolder(main) == MainOwnSettings.real(main))
    #expect(MainAutoMemory.projectFolder(root + "/not-a-repo") == root + "/not-a-repo")
  }
}

@Suite("The worker's settings carry Main's auto-memory and the usage-limit switch")
struct WorkerSpecMemoryTests {
  func inputs() -> WorkerSpec.Inputs {
    WorkerSpec.Inputs(
      threadId: "trip", claudePath: "/usr/local/bin/claude", baseEnv: ["PATH": "/usr/bin:/bin", "HOME": "/home/alex"],
      talosHome: "/home/alex/.talos", agentDir: "/home/alex/agent", permissionHook: testHook,
      sessionId: "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41", resume: false, nonce: "n0nce-0123456789abcdef")
  }

  func settings(_ i: WorkerSpec.Inputs) throws -> [String: Any] {
    let s = try WorkerSpec.build(i)
    try s.validate()
    return try #require(try JSONSerialization.jsonObject(with: Data(s.settingsJSON.utf8)) as? [String: Any])
  }

  @Test func memoryOffWritesTheSwitchOffWhateverMainHas() throws {
    var i = inputs()
    i.memory = false
    i.autoMemory = nil
    #expect(try settings(i)["autoMemoryEnabled"] as? Bool == false)
  }
}
