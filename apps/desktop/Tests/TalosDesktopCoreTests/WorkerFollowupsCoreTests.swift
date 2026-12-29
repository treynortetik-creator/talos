import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("Mac twins of the Linux supervisor fixes: the pure parts")
struct WorkerFollowupsCoreTests {
  // MARK: 5. the bypass flag of a claude opened by hand

  @Test(arguments: [
    (["--dangerously-skip-permissions"], true),
    (["--model", "opus", "--dangerously-skip-permissions", "--", "hello"], true),
    (["--", "--dangerously-skip-permissions"], false),  // after `--` it is the prompt
    (["--append-system-prompt", "--dangerously-skip-permissions"], false),  // another flag's value
    (["--resume", "--dangerously-skip-permissions"], true),  // an optional value never takes a flag
    (["--permission-mode", "plan"], false),
    ([], false),
  ] as [([String], Bool)])
  func theBypassFlagIsReadAsClaudeCodeReadsIt(args: [String], bypass: Bool) throws {
    #expect(MainArgs.bypassFlag(args) == (bypass ? "--dangerously-skip-permissions" : nil), "\(args)")
    var e = WorkersFile.Entry(threadId: "q", cwd: "/home/alex/proj")
    e.state = "failed"
    e.error = .init(code: "needs_mac", detail: "trust", at: "2026-11-11T00:00:00Z")
    let workers = WorkersFile(supervisor: .init(pid: 1, heartbeat_at: "2026-11-11T00:00:00Z", workers_supported: true, main_pane_pid: 2), threads: ["q": e])
    let row = try #require(ThreadSessions.rows(from: workers).first)
    let inv = try #require(
      ThreadSessions.claudeInvocation(for: row, claudePath: "claude", permissionFlag: MainArgs.bypassFlag(args), talosHome: "/home/alex/.talos"))
    #expect(inv.args.contains("--dangerously-skip-permissions") == bypass, "\(inv.args)")
  }
}
