import Foundation
import Testing

@testable import TalosDesktopCore

/// Why setup stopped: each kind has its own heading and plain sentence, only the offline one retries by itself, and an installer exit 10
/// is the "Update your agent folder" card. Neutral folder names only.
@Suite("Setup failures")
struct SetupFailureTests {
  static let line10 =
    "Your agent folder /h/agent-a is from an older Talos and has to be updated to start. Nothing was changed. To update it, run: ./install.sh --agent-dir /h/agent-a --apply --yes"

  static var every: [SetupFailure] {
    let u = FolderUpdate(dir: "/h/agent-a", staleHooks: [StaleHook(file: "/h/agent-a/.claude/settings.json", event: "PreToolUse", command: "/old/x.sh")], dropsPairing: true)
    return [
      .network(), .download(log: "x"), .versionCheck(log: "x"), .needsChoice(log: "x"), .folderNeedsUpdate(u, log: "x"),
      .folderRefused(dir: "/h/agent-a", log: "x"), .updateFailed(dir: "/h/agent-a", why: "It took too long.", log: "x"),
      .other(log: "x"),
    ]
  }

  @Test func onlyTheOfflineStopChecksAgainByItself() {
    for f in Self.every { #expect(f.retriesByItself == (f.kind == .network), Comment(rawValue: "\(f.kind)")) }
    for f in Self.every where f.kind != .network {
      #expect(!f.allText.joined(separator: " ").contains("every few seconds"), Comment(rawValue: "\(f.kind)"))
      #expect(!f.allText.joined(separator: " ").contains("checks again"), Comment(rawValue: "\(f.kind)"))
    }
  }

  @Test func eachKindHasItsOwnHeading() {
    let headings = Self.every.map(\.heading)
    #expect(Set(headings).count == headings.count)
    #expect(!SetupFailure.download(log: "").heading.isEmpty)
    #expect(SetupFailure.folderNeedsUpdate(FolderUpdate(dir: "/h/a"), log: "").heading == "Update your agent folder")
  }

  @Test func theUpdateCardSaysTheOwnersWords() {
    let u = FolderUpdate(dir: "/h/agent-a", staleHooks: [StaleHook(file: "/h/agent-a/.claude/settings.json", event: "PreToolUse", command: "/old/x.sh")], dropsPairing: true)
    let f = SetupFailure.folderNeedsUpdate(u, log: "")
    #expect(f.sentence == "Your agent folder is from an older version of Talos. Update it to start. Your notes and memory are kept.")
    #expect(f.primary == .updateIt && f.primaryLabel == "Update it" && f.offersAnotherFolder)
    #expect(f.lines.count == 2)
    #expect(f.lines.contains("An old Talos setting will be replaced."))
    #expect(f.lines.contains { $0.contains("phone") })
    #expect(!f.lines.joined().contains("settings.json") && !f.lines.joined().contains("PreToolUse"), "no file or event names")
    #expect(!f.lines.joined().contains("/old/x.sh"))  // a command is developer text
    #expect(SetupFailure.folderNeedsUpdate(FolderUpdate(dir: "/h/a", dropsPairing: false), log: "").lines.isEmpty)
  }

  @Test func buttonsFitEachProblem() {
    #expect(SetupFailure.folderRefused(dir: "/h/a", log: "").primary == nil)
    #expect(SetupFailure.folderRefused(dir: "/h/a", log: "").offersAnotherFolder)
    #expect(SetupFailure.versionCheck(log: "").primary == .tryAgain && !SetupFailure.versionCheck(log: "").offersAnotherFolder)
    #expect(SetupFailure.download(log: "").primary == .tryAgain && !SetupFailure.download(log: "").offersAnotherFolder)
    #expect(SetupFailure.updateFailed(dir: "/h/a", why: nil, log: "").offersAnotherFolder)
    // an app bug has only Report a bug: no Try again, no folder to choose
    let other = SetupFailure.other(log: "x")
    #expect(other.primary == nil && !other.offersAnotherFolder && !other.mayBeNetwork)
    // a stop to try again checks for the internet first
    #expect(SetupFailure.needsChoice(log: "").mayBeNetwork && SetupFailure.needsChoice(log: "").primary == .tryAgain)
    #expect(!SetupFailure.folderRefused(dir: "/h/a", log: "").mayBeNetwork && !SetupFailure.folderNeedsUpdate(FolderUpdate(dir: "/h/a"), log: "").mayBeNetwork)
  }

  @Test func noDeveloperTextOnScreenAndTheRawWordsStayInTheLog() {
    let raw = "FAILED at \"2/7\": /h/a exists. mv /h/a /h/a.partial and run ./install.sh again. talos-app adopt --repoint"
    let fs: [SetupFailure] = Self.every + [
      SetupFailure.fromInstaller(status: 1, stderr: raw, timedOut: false, dir: "/h/a", updating: false),
      SetupFailure.fromInstaller(status: 3, stderr: raw, timedOut: false, dir: "/h/a", updating: false),
      SetupFailure.fromInstaller(status: 1, stderr: raw, timedOut: true, dir: "/h/a", updating: false),
      SetupFailure.fromInstaller(status: 1, stderr: raw, timedOut: false, dir: "/h/a", updating: true),
    ]
    for f in fs {
      let text = f.allText.joined(separator: "\n")
      for bad in [".partial", "mv ", "Adopt", "adopt", "Create again", "press Create", "install.sh", "talos-app", "--", "FAILED", "exit "] {
        #expect(!text.contains(bad), Comment(rawValue: "\(f.kind) shows \(bad)"))
      }
      #expect(OnboardingCopy.forbiddenWords(in: text).isEmpty, Comment(rawValue: "\(f.kind): \(OnboardingCopy.forbiddenWords(in: text))"))
    }
    #expect(fs.last?.log == raw)
  }

  @Test func eachStepOfGettingTheCodeHasItsOwnKind() {
    #expect(SetupFailure.fromProvisionStep("claude", log: "x").kind == .versionCheck)
    for step in ["lookup", "clone", "verify", "dependencies"] { #expect(SetupFailure.fromProvisionStep(step, log: "x").kind == .download, Comment(rawValue: step)) }
    for step in ["prerequisites", "record", nil] { #expect(SetupFailure.fromProvisionStep(step, log: "x").kind == .needsChoice) }
    #expect(SetupFailure.fromProvisionStep("claude", log: "raw words").log == "raw words")
  }

  // MARK: the installer's exit

  @Test func exitTenIsTheUpdateCardNeverAFailureOfTheFolder() {
    let f = SetupFailure.fromInstaller(status: 10, stderr: "noise\n" + Self.line10 + "\n", timedOut: false, dir: "/h/agent-a", updating: false)
    #expect(f.kind == .folderNeedsUpdate && f.dir == "/h/agent-a")
    #expect(f.log.contains("is from an older Talos"))
    // also when the update run itself answers 10 again
    #expect(SetupFailure.fromInstaller(status: 10, stderr: Self.line10, timedOut: false, dir: "/h/agent-a", updating: true).kind == .folderNeedsUpdate)
  }

  /// The installer's real exit-1 lines (install.sh in this tree; `theInstallerLinesAreTheScriptsOwn` pins them).
  static let refusedLine = "FAILED at \"2/7 Agent folder\": /h/a exists, is not empty and is not a Talos agent. Nothing was touched. To keep it and start a fresh agent here, run: ./install.sh --move-existing-aside (quit the Talos app and stop agent sessions first). Or pick a new folder with --agent-dir. If it is a partial copy from an earlier run of this script, move it aside (for example: mv /h/a /h/a.partial) and run ./install.sh again."
  static let exit1Lines = [
    "FAILED at \"3/7\": pnpm install failed in /r. Nothing in /h/a was changed.",
    "FAILED at \"4/7\": The kit copy stopped part-way. /h/a now holds a partial copy. Move it aside (for example: mv /h/a /h/a.partial) and run ./install.sh again.",
    "FAILED at \"4/7\": the kit installer failed before copying anything (its output is above). Fix that, then run ./install.sh again.",
    "FAILED at \"7/7\": talos-app install-mcp failed.",
    "FAILED at \"5/7\": the first commit failed in /h/a (git init had already run there; the folder has no commits yet). Fix git, then run ./install.sh again: it retries the commit.",
  ]

  @Test func exitOneIsToldByWhatTheInstallerSaid() {
    func f(_ err: String, updating: Bool = false) -> SetupFailure {
      SetupFailure.fromInstaller(status: 1, stderr: err, timedOut: false, dir: "/h/a", updating: updating)
    }
    #expect(f(Self.refusedLine).kind == .folderRefused && f(Self.refusedLine, updating: true).kind == .folderRefused)
    for line in Self.exit1Lines {
      let g = f(line)
      #expect(g.kind == .needsChoice && g.primary == .tryAgain && g.mayBeNetwork && !g.offersAnotherFolder, Comment(rawValue: line))
      #expect(f(line, updating: true).kind == .updateFailed, Comment(rawValue: line))
    }
  }

  @Test func exitTwoIsAnAppBugWithOnlyReportABug() {
    let g = SetupFailure.fromInstaller(
      status: 2, stderr: "There is no terminal to ask on, so this will not go ahead silently.", timedOut: false, dir: "/h/a", updating: false)
    #expect(g.kind == .other && g.primary == nil && !g.offersAnotherFolder && g.log.contains("no terminal"))
    #expect(SetupFailure.fromInstaller(status: 2, stderr: "unknown option: --x", timedOut: false, dir: "/h/a", updating: true).kind == .other)
  }

  @Test func theInstallerLinesAreTheScriptsOwn() throws {
    let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().deletingLastPathComponent().path
    let root = try String(contentsOfFile: repo + "/install.sh", encoding: .utf8)
    #expect(root.contains("exists, is not empty and is not a Talos agent. Nothing was touched."))
    #expect(root.contains("The kit copy stopped part-way."))
    #expect(root.contains("the kit installer failed before copying anything"))
    #expect(root.contains("talos-app install-mcp failed."))
    #expect(root.contains("is from an older Talos and has to be updated to start. Nothing was changed. To update it, run: ./install.sh --agent-dir"))
    #expect(root.contains("Next: ./install.sh --agent-dir"))
    #expect(AgentFolderSetup.updateNeedsPlainInstall(stdout: "Done: x\nNext: ./install.sh --agent-dir /h/a   (it now finds a Talos agent)\n"))
    #expect(!AgentFolderSetup.updateNeedsPlainInstall(stdout: "Done: x\n"))
  }

  @Test func otherExitsAreCategorised() {
    func kind(_ s: Int32?, timedOut: Bool = false, updating: Bool = false) -> SetupFailure.Kind {
      SetupFailure.fromInstaller(status: s, stderr: "", timedOut: timedOut, dir: "/h/a", updating: updating).kind
    }
    #expect(kind(1) == .needsChoice && kind(3) == .needsChoice && kind(nil) == .needsChoice && kind(7) == .needsChoice)
    #expect(kind(2) == .other)
    #expect(kind(nil, timedOut: true) == .needsChoice)
    #expect(kind(1, updating: true) == .updateFailed && kind(nil, timedOut: true, updating: true) == .updateFailed)
  }

  @Test func theOutcomeOfAnInstallerRunOrAdoptDryRunCarriesTheUpdate() {
    guard case .needsUpdate(let u) = AgentFolderSetup.createOutcome(status: 10, stderr: Self.line10) else { Issue.record("create 10"); return }
    #expect(u.dir == "/h/agent-a")
    // adopt's exit 10 is "adopting would change things": a plan to confirm, never the older-Talos update
    guard case .wouldChange(let plan) = AgentFolderSetup.adoptOutcome(status: 10, output: "would write the talos-app server into /h/agent-b/.mcp.json\n", dir: "/h/agent-b") else {
      Issue.record("adopt 10"); return
    }
    #expect(plan.contains("would write the talos-app server"))
    #expect(AgentFolderSetup.createOutcome(status: 0, stderr: "") == .done)
    #expect(AgentFolderSetup.adoptOutcome(status: 0, output: "") == .done)
  }

  @Test func theUpdateRunsTheInstallersOwnApplyCommand() {
    #expect(
      AgentFolderSetup.updateArguments(repo: "/r", dir: "/h/agent-a")
        == ["/r/install.sh", "--agent-dir", "/h/agent-a", "--no-app", "--yes", "--apply"])
  }

  @Test func staleHooksAndPairingAreReadWhenPrintedAndToleratedWhenNot() {
    let out = "plan\n{\"stale_hooks\":[{\"file\":\"/h/a/.claude/settings.json\",\"event\":\"Stop\",\"command\":\"/old/y.sh\"}],\"drops_pairing\":false}\nmore\n"
    let u = FolderUpdate.parse(output: out, dir: "/h/a")
    #expect(u.staleHooks == [StaleHook(file: "/h/a/.claude/settings.json", event: "Stop", command: "/old/y.sh")] && u.dropsPairing == false)
    for none in ["", "plain text", "{\"other\":1}", "{broken"] {
      let n = FolderUpdate.parse(output: none, dir: "/h/a")
      #expect(n.staleHooks.isEmpty && n.dropsPairing == nil)
    }
  }

  @Test func theRepairReportIsReadFromItsOneJsonLine() {
    let r = RepairReport.parse("log line\n{\"ok\":true,\"verified\":true,\"changed\":[],\"why\":\"All good.\"}\n")
    #expect(r == RepairReport(ok: true, verified: true, why: "All good."))
    #expect(RepairReport.parse("{\"ok\":false,\"verified\":false,\"why\":\"No. Nothing was changed.\"}")?.verified == false)
    #expect(RepairReport.parse("{\"ok\":true}")?.verified == false)  // not said: not verified
    #expect(RepairReport.parse("nothing here") == nil)
  }

  // MARK: kit 1.x (an old folder with no .talos-version)

  @Test func eachOldKitMarkerMakesAKitOneFolder() {
    let s = AgentFolderSetupTests.Scratch()
    #expect(AgentFolderSetup.kit1Version(in: s.folder("a", files: ["VERSION": "1.4.0\n", "SETUP-INTERVIEW.md": "x", "hooks/other.py": "x"])) == "1.4.0")
    #expect(AgentFolderSetup.kit1Version(in: s.folder("b", files: ["VERSION": "1.0.2\n", "APPLE-NOTES.md": "x", "hooks/other.py": "x"])) == "1.0.2")
    #expect(AgentFolderSetup.kit1Version(in: s.folder("c", files: ["VERSION": "1.1.0\n", "hooks/_talos_common.py": "x"])) == "1.1.0")
  }

  @Test func theMarkerFilesWithoutAHooksFolderAreNotKitOne() {
    let s = AgentFolderSetupTests.Scratch()
    for (i, marker) in ["SETUP-INTERVIEW.md", "APPLE-NOTES.md"].enumerated() {
      #expect(AgentFolderSetup.kit1Version(in: s.folder("m\(i)", files: ["VERSION": "1.4.0\n", marker: "x"])) == nil, Comment(rawValue: marker))
    }
    // a hooks entry that is a file, not a folder
    #expect(AgentFolderSetup.kit1Version(in: s.folder("f", files: ["VERSION": "1.4.0\n", "SETUP-INTERVIEW.md": "x", "hooks": "x"])) == nil)
  }

  @Test func theVersionFilesNumberIsNotJudgedAndTheFullCopyCounts() {
    let s = AgentFolderSetupTests.Scratch()
    // the installer's rule has no "1." test on VERSION
    #expect(AgentFolderSetup.kit1Version(in: s.folder("v", files: ["VERSION": "2.0.0\n", "SETUP-INTERVIEW.md": "x", "hooks/a.py": "x"])) == "2.0.0")
    // the full copy (CLAUDE.md, memory/, hooks/, scripts/) with no stamp
    let full = s.folder("full", files: ["CLAUDE.md": "x", "memory/a.md": "x", "hooks/a.py": "x", "scripts/a.py": "x"])
    #expect(AgentFolderSetup.kit1Version(in: full) == "1")
    #expect(AgentFolderSetup.kit1Version(in: s.folder("part", files: ["CLAUDE.md": "x", "memory/a.md": "x", "hooks/a.py": "x"])) == nil)
  }

  @Test func aVersionFileAndHooksAloneAreAnyProjectsNotAKit() {
    let s = AgentFolderSetupTests.Scratch()
    #expect(AgentFolderSetup.kit1Version(in: s.folder("a", files: ["VERSION": "1.4.0\n"])) == nil)
    #expect(AgentFolderSetup.kit1Version(in: s.folder("b", files: ["VERSION": "1.4.0\n", "hooks/other.py": "x"])) == nil)
    #expect(AgentFolderSetup.kit1Version(in: s.folder("d", files: ["SETUP-INTERVIEW.md": "x"])) == nil)
    // the stamped one still wins
    #expect(AgentFolderSetup.kit1Version(in: s.folder("f", files: [".talos-version": "1.2.0-cli\n", "VERSION": "1.1.0\n", "SETUP-INTERVIEW.md": "x", "hooks/a.py": "x"])) == nil, "a stamp ends it")
    // a stamp that is a link to nowhere is no stamp: the folder is an old kit again
    let dangling = s.folder("g", files: ["VERSION": "1.1.0\n", "SETUP-INTERVIEW.md": "x", "hooks/a.py": "x"])
    try? FileManager.default.createSymbolicLink(atPath: dangling + "/.talos-version", withDestinationPath: dangling + "/nowhere")
    #expect(AgentFolderSetup.kit1Version(in: dangling) == "1.1.0")
  }

  @Test func theInstallersPairingSentenceIsShownAndTheStaleHookLinesOfTheDryRunAreRead() {
    let out = "plan\n  stale hook in .claude/settings.json (PreToolUse): /gone/guard.sh\nstale hook in .claude/settings.json (PreToolUse): /gone/guard.sh\n"
      + "{\"stale_hooks\":[],\"drops_pairing\":true,\"pairing_note\":\"Your phone pairing from the other folder is not used any more.\"}\n"
    let u = FolderUpdate.parse(output: out, dir: "/h/a")
    #expect(u.staleHooks == [StaleHook(file: ".claude/settings.json", event: "PreToolUse", command: "/gone/guard.sh")], "listed once")
    #expect(u.lines.contains(FolderUpdate.pairingLine), "the owner reads our words, not the bridge's")
    #expect(u.lines.count == 2)
  }

  @Test func theAdoptDryRunAsksForTheExitPlanSoAnOlderFolderIsNeverFine() {
    #expect(AgentFolderSetup.adoptArguments(dir: "/h/a", dryRun: true, repoint: false) == ["adopt", "--agent-dir", "/h/a", "--dry-run", "--exit-plan"])
    #expect(AgentFolderSetup.adoptArguments(dir: "/h/a", dryRun: false, repoint: false) == ["adopt", "--agent-dir", "/h/a", "--yes"])
    #expect(AgentFolderSetup.adoptArguments(dir: "/h/a", dryRun: false, repoint: true) == ["adopt", "--agent-dir", "/h/a", "--yes", "--repoint"])
    // exit 10 from that dry run is the Update card, in Choose as in Adopt
    guard case .wouldChange = AgentFolderSetup.adoptOutcome(status: 10, output: "", dir: "/h/a") else { Issue.record("exit 10"); return }
  }

  @Test func hooksTheOwnerWroteAreListedAsKeptAndNeverPromisedForRemoval() {
    let out = "{\"stale_hooks\":[{\"file\":\".claude/settings.json\",\"event\":\"Stop\",\"command\":\"/gone/a.sh\"},"
      + "{\"file\":\".claude/settings.local.json\",\"event\":\"PreToolUse\",\"command\":\"/mine/b.sh\",\"removable\":false}],\"drops_pairing\":false}"
    let u = FolderUpdate.parse(output: out, dir: "/h/a")
    #expect(u.staleHooks.map(\.removable) == [true, false])
    let lines = u.lines
    #expect(lines.count == 2)
    #expect(lines[0] == "An old Talos setting will be replaced.")
    #expect(lines[1] == "Kept: a setting you wrote." && !lines[1].contains("replaced"))
  }
}
