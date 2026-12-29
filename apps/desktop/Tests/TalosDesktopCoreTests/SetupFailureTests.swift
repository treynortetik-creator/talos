import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Setup failures")
struct SetupFailureTests {
  static let line10 =
    "Your agent folder /h/agent-a is from an older Talos and has to be updated to start. Nothing was changed. To update it, run: ./install.sh --agent-dir /h/agent-a --apply --yes"

  // MARK: the installer's exit

  @Test func exitTenIsTheUpdateCardNeverAFailureOfTheFolder() {
    let f = SetupFailure.fromInstaller(status: 10, stderr: "noise\n" + Self.line10 + "\n", timedOut: false, dir: "/h/agent-a", updating: false)
    #expect(f.kind == .folderNeedsUpdate && f.dir == "/h/agent-a")
    #expect(f.log.contains("is from an older Talos"))
    // also when the update run itself answers 10 again
    #expect(SetupFailure.fromInstaller(status: 10, stderr: Self.line10, timedOut: false, dir: "/h/agent-a", updating: true).kind == .folderNeedsUpdate)
  }

  // MARK: kit 1.x (an old folder with no .talos-version)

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
}
