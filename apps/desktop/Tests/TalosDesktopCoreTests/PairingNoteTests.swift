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

  @Test func aPlanWithoutItSaysNothingAboutAPairing() {
    let u = FolderUpdate.parse(output: "agent folder: /x\nwould write the talos-app server\n", dir: "/x")
    #expect(u.dropsPairing == nil && u.pairingNote == nil)
    #expect(u.lines.isEmpty)
  }

  @Test func theJsonFieldsStillWin() {
    let json = "{\"stale_hooks\": [], \"drops_pairing\": false, \"pairing_note\": \"\"}"
    let u = FolderUpdate.parse(output: sentence + "\n" + json, dir: "/x")
    #expect(u.dropsPairing == false)
  }

  @Test func theRepointCardCarriesItWhenTheAnotherCloneAnswerPrintedIt() {
    let out = "talos-app: /x/.mcp.json already has a talos-app server that runs /y. Nothing was changed. Run again with --repoint to point it here.\n\(sentence)\n"
    guard case .needsConfirm(let why) = AgentFolderSetup.adoptOutcome(status: 3, output: out, dir: "/x") else { Issue.record("not 3"); return }
    #expect(why.contains("already has a talos-app server") && why.contains(FolderUpdate.pairingLine) && !why.contains("other-home"))
    guard case .needsConfirm(let plain) = AgentFolderSetup.adoptOutcome(status: 3, output: "talos-app: /x/.mcp.json already has a server. Run again with --repoint to point it here.\n", dir: "/x")
    else { Issue.record("not 3"); return }
    #expect(plain == "/x/.mcp.json already has a server.")
  }

  @Test func onlyThatSentenceIsTaken() {
    #expect(FolderUpdate.pairingSentence(in: "The talos-app server in .mcp.json is fine\n") == nil)
    #expect(FolderUpdate.pairingSentence(in: "x\n  " + sentence + "  \n") == sentence)
  }

  @Test func aPlanThatCouldNotBeReadSaysSoInsteadOfListingNothing() {
    let u = FolderUpdate(dir: "/x", unreadable: true)
    #expect(u.lines == [FolderUpdate.unreadableLine])
    #expect(FolderUpdate.unreadableLine.contains("couldn\u{2019}t read what the update would change"))
    #expect(!FolderUpdate.parse(output: "no json here", dir: "/x").sawPlan)
    #expect(FolderUpdate.parse(output: "{\"stale_hooks\": [], \"drops_pairing\": false}", dir: "/x").sawPlan)
  }

  @Test func theConnectCardSaysItInPlainSentencesNotTheBridgesText() {
    let plan = "agent folder: /home/alex/agent\nwould write the talos-app server into /home/alex/agent/.mcp.json (other servers are kept)\nwould set the MCP-apps hooks in /home/alex/agent/.claude/settings.local.json\nCLAUDE.md, memory/, wiki/ and your skills are not touched.\n\(sentence)\n"
    let said = AdoptPlanText.sentences(plan)
    #expect(said.count == 4, Comment(rawValue: said.joined(separator: " | ")))
    for l in said {
      #expect(MacWords.forbiddenWords(in: l).isEmpty && !l.contains("/home") && !l.contains(".mcp.json") && !l.contains("talos-app"), Comment(rawValue: l))
    }
    #expect(said.contains(FolderUpdate.pairingLine))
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
