import Foundation
import Testing

@testable import TalosDesktopCore

/// Pointing the folder at this app can drop a phone pairing: the owner reads that before the yes, on every path that repoints.
@Suite("The pairing sentence")
struct PairingNoteTests {
  let sentence =
    "The talos-app server in .mcp.json used its own Talos home (/home/alex/other-home), which holds a phone pairing. It will use this app's home (/home/alex/home) instead, so that pairing is not used any more: pair the phone again from the app."

  @Test func theAdoptPlansTextLineBecomesTheUpdateCardsNote() {
    let out = "agent folder: /home/alex/agent\nwould write the talos-app server into /home/alex/agent/.mcp.json\n\(sentence)\nCLAUDE.md is not touched.\n"
    let u = FolderUpdate.parse(output: out, dir: "/home/alex/agent")
    #expect(u.dropsPairing == true && u.pairingNote == sentence)
    #expect(u.lines.contains(FolderUpdate.pairingLine))
    for l in u.lines { #expect(!l.contains(".mcp.json") && !l.contains("talos-app") && !l.contains("/home"), Comment(rawValue: l)) }
    #expect(MacWords.forbiddenWords(in: FolderUpdate.pairingLine).isEmpty)
  }

  @Test func aPlanWithAStaleHookTalosWroteNeedsTheRepairBeforeConnecting() {
    let plan = "agent folder: /x\nstale hook in .claude/settings.local.json (PreToolUse): \"/opt/old/bun\" \"/c/apps/bridge/src/cli.ts\" guard-hook\n"
    #expect(AgentFolderSetup.connectNeedsRepair(plan: plan))
    #expect(!AgentFolderSetup.connectNeedsRepair(plan: "agent folder: /x\nhook in settings.json (Stop) that cannot run: x (y)\n"), "an owner's hook is kept, not removed")
    #expect(!AgentFolderSetup.connectNeedsRepair(plan: "agent folder: /x\n"))
    let args = AgentFolderSetup.repairArguments(repo: "/c", dir: "/x")
    #expect(args == ["--no-env-file", "run", "/c/apps/bridge/src/cli.ts", "repair-agent-folder", "/x", "--yes", "--no-layout", "--json"])
  }
}
