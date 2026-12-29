import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Thread sessions list")
struct ThreadSessionsListTests {
  func file(_ entries: [String: (String, String?, String?)]) -> WorkersFile {
    var f = WorkersFile(supervisor: .init(pid: 1, heartbeat_at: "2026-11-01T00:00:00Z", workers_supported: true, main_pane_pid: 2))
    for (id, v) in entries {
      var e = WorkersFile.Entry(threadId: id, cwd: "/home/alex/proj-\(id)")
      e.state = v.0
      if let code = v.1 { e.error = .init(code: code, detail: v.2, at: "2026-11-01T00:00:00Z") }
      f.threads[id] = e
    }
    return f
  }

  @Test func theHandOpenedClaudeHasBothChannelPluginsOffAndTheWorkersPermissionFlag() throws {
    let r = ThreadSessions.rows(from: file(["q": ("failed", "needs_mac", "trust")])).first!
    let inv = try #require(
      ThreadSessions.claudeInvocation(
        for: r, claudePath: "/usr/local/bin/claude", permissionFlag: "--dangerously-skip-permissions", talosHome: "/home/alex/.talos"))
    #expect(inv.args.first == "--dangerously-skip-permissions")
    let i = try #require(inv.args.firstIndex(of: "--settings"))
    let json = inv.args[i + 1]
    #expect(json.contains("\"\(WorkerSpec.telegramPlugin)\":false"))
    #expect(json.contains("\"\(WorkerSpec.imessagePlugin)\":false"))
    let none = ThreadSessions.claudeInvocation(for: r, claudePath: "claude", talosHome: "/home/alex/.talos")!
    #expect(!none.args.contains("--dangerously-skip-permissions"))
  }

  @Test func theHandOpenedClaudeCannotFindTheMainAgentsTelegramToken() {
    let env = ThreadSessions.claudeEnvironment(
      from: ["PATH": "/opt/homebrew/bin", "TELEGRAM_STATE_DIR": "/home/alex/.claude/channels/telegram", "HOME": "/home/alex"],
      talosHome: "/home/alex/.config/talos/app")
    #expect(env["TELEGRAM_STATE_DIR"] == "/home/alex/.config/talos/app/workers/_nochannel")
    #expect(env["IMESSAGE_STATE_DIR"] == "/home/alex/.config/talos/app/workers/_nochannel")
    #expect(env["PATH"] == "/opt/homebrew/bin")
  }
}
