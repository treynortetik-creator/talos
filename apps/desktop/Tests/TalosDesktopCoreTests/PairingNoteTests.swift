import Foundation
import Testing

@testable import TalosDesktopCore

/// Pointing the folder at this app can drop a phone pairing: the owner reads that before the yes, on every path that repoints.
@Suite("The pairing sentence")
struct PairingNoteTests {
  @Test func aPlanWithAStaleHookTalosWroteNeedsTheRepairBeforeConnecting() {
    let plan = "agent folder: /x\nstale hook in .claude/settings.local.json (PreToolUse): \"/opt/old/bun\" \"/c/apps/bridge/src/cli.ts\" guard-hook\n"
    #expect(AgentFolderSetup.connectNeedsRepair(plan: plan))
    #expect(!AgentFolderSetup.connectNeedsRepair(plan: "agent folder: /x\nhook in settings.json (Stop) that cannot run: x (y)\n"), "an owner's hook is kept, not removed")
    #expect(!AgentFolderSetup.connectNeedsRepair(plan: "agent folder: /x\n"))
    let args = AgentFolderSetup.repairArguments(repo: "/c", dir: "/x")
    #expect(args == ["--no-env-file", "run", "/c/apps/bridge/src/cli.ts", "repair-agent-folder", "/x", "--yes", "--no-layout", "--json"])
  }
}
