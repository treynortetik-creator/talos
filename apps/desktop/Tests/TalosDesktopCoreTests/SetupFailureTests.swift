import Foundation
import Testing

@testable import TalosDesktopCore

/// Why setup stopped: each kind has its own heading and plain sentence, only the offline one retries by itself, and an installer exit 10
/// is the "Update your agent folder" card. Neutral folder names only.
@Suite("Setup failures")
struct SetupFailureTests {
  static let line10 =
    "Your agent folder /h/agent-a is from an older Talos and has to be updated to start. Nothing was changed. To update it, run: ./install.sh --agent-dir /h/agent-a --apply --yes"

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

  @Test func aPythonThatCouldNotBeSetUpIsSaidAsThatAndNotAsADownload() {
    let f = SetupFailure.python(log: "x")
    #expect(f.heading != SetupFailure.download(log: "").heading && f.sentence.contains("Python"), "\(f.allText)")
    #expect(!f.allText.joined(separator: " ").contains("download"))
    #expect(f.primary == .tryAgain && !f.offersAnotherFolder && !f.mayBeNetwork, "it is not the internet")
  }

  @Test func theWelcomePageSpeaksOfApplesToolsOnlyWhereTheRouteNeedsThem() {
    #expect(OnboardingCopy.welcome(toolsRoute: true).contains("tools from Apple"))
    #expect(!OnboardingCopy.welcome(toolsRoute: false).contains("Apple"))
    #expect(OnboardingCopy.welcome(toolsRoute: false).contains("about 10 minutes."))
  }

  // MARK: the installer's exit

  @Test func exitTenIsTheUpdateCardNeverAFailureOfTheFolder() {
    let f = SetupFailure.fromInstaller(status: 10, stderr: "noise\n" + Self.line10 + "\n", timedOut: false, dir: "/h/agent-a", updating: false)
    #expect(f.kind == .folderNeedsUpdate && f.dir == "/h/agent-a")
    #expect(f.log.contains("is from an older Talos"))
    // also when the update run itself answers 10 again
    #expect(SetupFailure.fromInstaller(status: 10, stderr: Self.line10, timedOut: false, dir: "/h/agent-a", updating: true).kind == .folderNeedsUpdate)
  }

  /// The installer's real exit-1 lines (install.sh in this tree).
  static let refusedLine = "FAILED at \"2/7 Agent folder\": /h/a exists, is not empty and is not a Talos agent. Nothing was touched. To keep it and start a fresh agent here, run: ./install.sh --move-existing-aside (quit the Talos app and stop agent sessions first). Or pick a new folder with --agent-dir. If it is a partial copy from an earlier run of this script, move it aside (for example: mv /h/a /h/a.partial) and run ./install.sh again."
  static let exit1Lines = [
    "FAILED at \"3/7\": pnpm install failed in /r. Nothing in /h/a was changed.",
    "FAILED at \"4/7\": The kit copy stopped part-way. /h/a now holds a partial copy. Move it aside (for example: mv /h/a /h/a.partial) and run ./install.sh again.",
    "FAILED at \"4/7\": the kit installer failed before copying anything (its output is above). Fix that, then run ./install.sh again.",
    "FAILED at \"7/7\": talos-app install-mcp failed.",
    "FAILED at \"4/7\": git init failed in /h/a.",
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

  // MARK: kit 1.x (an old folder with no .talos-version)

  @Test func theVersionFilesNumberIsNotJudgedAndTheFullCopyCounts() {
    let s = AgentFolderSetupTests.Scratch()
    // the installer's rule has no "1." test on VERSION
    #expect(AgentFolderSetup.kit1Version(in: s.folder("v", files: ["VERSION": "2.0.0\n", "SETUP-INTERVIEW.md": "x", "hooks/a.py": "x"])) == "2.0.0")
    // the full copy (CLAUDE.md, memory/, hooks/, scripts/) with no stamp and no VERSION: any one file only the kit ships marks it
    let four = ["CLAUDE.md": "x", "memory/a.md": "x", "hooks/a.py": "x", "scripts/a.py": "x"]
    for (i, marker) in ["SETUP-INTERVIEW.md", "APPLE-NOTES.md", "hooks/_talos_common.py", "scripts/talos-jobs.py"].enumerated() {
      let full = s.folder("full\(i)", files: four.merging([marker: "x"]) { a, _ in a })
      #expect(AgentFolderSetup.kit1Version(in: full) == "1", Comment(rawValue: marker))
    }
    // the four names alone are an owner's own project (#2210), with a VERSION file or not
    #expect(AgentFolderSetup.kit1Version(in: s.folder("own", files: four)) == nil)
    #expect(AgentFolderSetup.kit1Version(in: s.folder("ownv", files: four.merging(["VERSION": "1.4.0\n"]) { a, _ in a })) == nil)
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
