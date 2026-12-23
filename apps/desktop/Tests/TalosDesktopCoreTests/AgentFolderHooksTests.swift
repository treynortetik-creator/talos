import Foundation
import Testing

@testable import TalosDesktopCore

/// A guard hook in the agent folder's own settings that names a program that is gone denies every tool call. Main's launch loads those
/// files, and the guards' refresh used to read only its own.
@Suite("Stale guard hooks in the agent folder")
struct AgentFolderHooksTests {
  let dir = "/home/alex/agent"

  func hook(bun: String, cli: String = "/home/alex/clone/apps/bridge/src/cli.ts") -> String {
    "\"\(bun)\" \"\(cli)\" guard-hook --config \"/home/alex/.config/talos/app/guards/guards-aa.json\" --sha aa"
  }
  func settings(_ commands: [String], event: String = "PreToolUse") -> Data {
    let hooks = commands.map { ["type": "command", "command": $0] }
    let o: [String: Any] = ["hooks": [event: [["matcher": "Bash", "hooks": hooks]]], "other": 1]
    return try! JSONSerialization.data(withJSONObject: o)
  }
  func stale(_ files: [String: Data], have: Set<String> = []) -> [StaleFolderHook] {
    AgentFolderHooks.stale(
      agentDir: dir, read: { files[$0] }, isExecutable: { have.contains($0) }, exists: { have.contains($0) })
  }

  @Test func aGuardHookInTheLocalFileWhoseBunIsGoneIsFound() {
    let f = [dir + "/.claude/settings.local.json": settings([hook(bun: "/opt/old/bun")])]
    let s = stale(f)
    #expect(s == [StaleFolderHook(file: ".claude/settings.local.json", event: "PreToolUse", command: hook(bun: "/opt/old/bun"), missing: "the program at /opt/old/bun")])
  }

  @Test func aHookThatCanRunAndAnyOtherHookAreLeftAlone() {
    let f = [dir + "/.claude/settings.local.json": settings([hook(bun: "/opt/bun"), "python3 /home/alex/agent/hooks/x.py"])]
    #expect(stale(f, have: ["/opt/bun", "/home/alex/clone/apps/bridge/src/cli.ts"]).isEmpty)
    #expect(stale([:]).isEmpty, "no file, no finding")
    #expect(stale([dir + "/.claude/settings.json": Data("not json".utf8)]).isEmpty)
  }

}
