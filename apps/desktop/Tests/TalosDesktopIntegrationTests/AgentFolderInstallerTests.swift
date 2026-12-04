import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The installer behind Create and "Update it", with a fake `install.sh` that exits 0, 10 or 1 with the real installer's words (the
/// contract of the bridge side), and a slow one for the time limit. Neutral folder names.
@Suite("Agent folder installer")
struct AgentFolderInstallerTests {
  static let line10 =
    "Your agent folder AGENT is from an older Talos and has to be updated to start. Nothing was changed. To update it, run: ./install.sh --agent-dir AGENT --apply --yes"

  final class Repo {
    let root: String
    let argsFile: String
    init(_ script: String) {
      root = TestTemp.base + "talos-ai-" + UUID().uuidString
      argsFile = root + "/args.txt"
      try? FileManager.default.createDirectory(atPath: root, withIntermediateDirectories: true)
      let body = "#!/bin/bash\necho \"$@\" >> \"\(argsFile)\"\necho \"CLAUDECODE=${CLAUDECODE-unset}\" >> \"\(argsFile)\"\n" + script
      FileManager.default.createFile(atPath: root + "/install.sh", contents: Data(body.utf8))
    }
    deinit { try? FileManager.default.removeItem(atPath: root) }
    var args: String { (try? String(contentsOfFile: argsFile, encoding: .utf8)) ?? "" }
  }

  static func exit10(_ dir: String) -> String { "echo '\(line10.replacingOccurrences(of: "AGENT", with: dir))' >&2; exit 10" }
  static let ok = RepairReport(ok: true, verified: true, why: "")

  // MARK: Create

  @Test func createExit10IsTheUpdateCardNotAFailure() {
    let r = Repo(Self.exit10("/h/agent-a"))
    let run = AgentFolderInstaller.create(repo: r.root, dir: "/h/agent-a", env: [:], home: "/h")
    guard case .needsUpdate(let u) = run.outcome else { Issue.record("\(run.outcome)"); return }
    #expect(u.dir == "/h/agent-a")
    #expect(run.failure?.kind == .folderNeedsUpdate)
    #expect(run.failure?.log.contains("is from an older Talos") == true)
    #expect(r.args.contains("--agent-dir /h/agent-a --no-app --yes"))
    #expect(!r.args.contains("--apply"))
  }

  @Test func createExitOneIsAFolderRefusalWithTheRawWordsKeptForTheLog() {
    let lines = LinesBox()
    let r = Repo("echo 'FAILED at \"2/7 Agent folder\": /h/a exists, is not empty and is not a Talos agent. Nothing was touched. mv /h/a /h/a.partial' >&2; exit 1")
    let run = AgentFolderInstaller.create(repo: r.root, dir: "/h/a", env: [:], home: "/h", log: { lines.add($0) })
    #expect(run.failure?.kind == .folderRefused)
    #expect(run.failure?.allText.joined().contains(".partial") == false)
    #expect(lines.all.contains { $0.contains(".partial") })
  }

  @Test func createExitZeroIsDone() {
    let r = Repo("exit 0")
    let run = AgentFolderInstaller.create(repo: r.root, dir: "/h/a", env: [:], home: "/h")
    #expect(run.outcome == .done && run.failure == nil)
  }

  // MARK: Update it

  @Test func updateRunsApplyYesWithAScrubbedEnvironmentAndSucceedsOnlyOnExitZeroAndAVerifiedRepair() {
    let r = Repo("exit 0")
    let env = ["CLAUDECODE": "1", "TALOS_APP_WORKER_NONCE": "x", "PATH": "/usr/bin:/bin"]
    let seen = LinesBox()
    let run = AgentFolderInstaller.update(repo: r.root, dir: "/h/agent-a", env: env, verify: { e in
      seen.add(e["CLAUDECODE"] ?? "unset")
      return Self.ok
    })
    #expect(run.ok && run.failure == nil)
    #expect(r.args.contains("--agent-dir /h/agent-a --no-app --yes --apply"))
    #expect(r.args.contains("CLAUDECODE=unset"), "the installer refuses inside an agent session")
    #expect(seen.all == ["unset"])
  }

  @Test func aKitOneUpdateThatSaysNextRunsThePlainInstallOnceBeforeTheCheck() {
    let r = Repo("case \" $* \" in *\" --apply \"*) echo 'Next: ./install.sh --agent-dir /h/a   (it now finds a Talos agent)'; exit 0 ;; esac\nexit 0")
    let order = LinesBox()
    let run = AgentFolderInstaller.update(repo: r.root, dir: "/h/a", env: [:], verify: { _ in order.add("verify"); return Self.ok })
    #expect(run.ok)
    let calls = r.args.split(separator: "\n").filter { $0.hasPrefix("--agent-dir") }
    #expect(calls.count == 2, "\(calls)")
    #expect(calls.first?.contains("--apply") == true && calls.last?.contains("--apply") == false && calls.last?.contains("--yes") == true)
    #expect(order.all == ["verify"])
    // no "Next:" line: one run only
    let plain = Repo("exit 0")
    _ = AgentFolderInstaller.update(repo: plain.root, dir: "/h/a", env: [:], verify: { _ in Self.ok })
    #expect(plain.args.split(separator: "\n").filter { $0.hasPrefix("--agent-dir") }.count == 1)
  }

  @Test func theSecondInstallFailingStopsBeforeTheCheck() {
    let r = Repo("case \" $* \" in *\" --apply \"*) echo 'Next: ./install.sh --agent-dir /h/a'; exit 0 ;; esac\necho 'FAILED at \"7/7\": talos-app install-mcp failed.' >&2; exit 1")
    let checked = LinesBox()
    let run = AgentFolderInstaller.update(repo: r.root, dir: "/h/a", env: [:], verify: { _ in checked.add("x"); return Self.ok })
    #expect(!run.ok && run.failure?.kind == .updateFailed && checked.all.isEmpty)
  }

  @Test func theUpdateHasCreatesTimeAndTheCheckKeepsItsOwnShortOne() {
    #expect(AgentFolderInstaller.createTimeout == 1800 && AgentFolderInstaller.updateTimeout == 1800)
    #expect(AgentFolderInstaller.checkTimeout == 60)
  }

  @Test func theUpdatePlanComesFromTheRepairsJsonWithoutYes() {
    let r = Repo("exit 0")
    let fakeBun = r.root + "/bun"
    let json = "{\"ok\":true,\"verified\":true,\"needs_consent\":true,\"stale_hooks\":[{\"file\":\".claude/settings.json\",\"event\":\"Stop\",\"command\":\"/gone/a.sh\"},"
      + "{\"file\":\".claude/settings.local.json\",\"event\":\"Stop\",\"command\":\"/mine/b.sh\",\"removable\":false}],\"drops_pairing\":true,\"pairing_note\":\"Your phone pairing will not be used any more.\"}"
    let script = "#!/bin/bash\necho \"$@\" > '\(r.root)/bunargs.txt'\necho '\(json)'\nexit 10\n"
    FileManager.default.createFile(atPath: fakeBun, contents: Data(script.utf8), attributes: [.posixPermissions: 0o755])
    let plan = AgentFolderInstaller.updatePlan(bun: fakeBun, repo: r.root, dir: "/h/a", env: [:])
    #expect(plan.staleHooks.map(\.removable) == [true, false] && plan.dropsPairing == true)
    #expect(plan.lines == ["An old Talos setting will be replaced.", "Kept: a setting you wrote.", FolderUpdate.pairingLine])
    let args = (try? String(contentsOfFile: r.root + "/bunargs.txt", encoding: .utf8)) ?? ""
    #expect(args.contains("repair-agent-folder /h/a --json") && !args.contains("--yes"))
    // no answer: the card says it could not read the plan, never an empty list that hides a pairing the update drops
    let none = AgentFolderInstaller.updatePlan(bun: r.root + "/missing", repo: r.root, dir: "/h/a", env: [:])
    #expect(none.unreadable && none.lines == [FolderUpdate.unreadableLine])
  }

  @Test func updateExitOneGoesBackToACategorisedFailure() {
    let r = Repo("echo 'boom' >&2; exit 1")
    let verified = LinesBox()
    let run = AgentFolderInstaller.update(repo: r.root, dir: "/h/a", env: [:], verify: { _ in verified.add("ran"); return Self.ok })
    #expect(!run.ok && run.failure?.kind == .updateFailed && verified.all.isEmpty)
  }

  @Test func updateExitTenAgainIsStillTheUpdateCard() {
    let r = Repo(Self.exit10("/h/a"))
    let run = AgentFolderInstaller.update(repo: r.root, dir: "/h/a", env: [:], verify: { _ in Self.ok })
    #expect(!run.ok && run.failure?.kind == .folderNeedsUpdate)
  }

  @Test func updateWithExitZeroButNoProofIsNotASuccess() {
    let r = Repo("exit 0")
    let unverified = AgentFolderInstaller.update(
      repo: r.root, dir: "/h/a", env: [:], verify: { _ in RepairReport(ok: true, verified: false, why: "The agent's entry did not start. Nothing was changed.") })
    #expect(!unverified.ok && unverified.failure?.kind == .updateFailed)
    #expect(unverified.failure?.lines == ["The agent's entry did not start. Nothing was changed."])
    let none = AgentFolderInstaller.update(repo: r.root, dir: "/h/a", env: [:], verify: { _ in nil })
    #expect(!none.ok && none.failure?.kind == .updateFailed)
  }

  @Test func aSlowUpdateIsStoppedAtTheLimitAndItsWholeProcessGroupWithIt() throws {
    let marker = TestTemp.base + "talos-ai-slow-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: marker) }
    let r = Repo("(sleep 30; touch '\(marker)') &\nsleep 30")
    let t0 = Date()
    let run = AgentFolderInstaller.update(repo: r.root, dir: "/h/a", env: [:], timeout: 1, verify: { _ in Self.ok })
    #expect(Date().timeIntervalSince(t0) < 10)
    #expect(!run.ok && run.failure?.kind == .updateFailed)
    #expect(run.failure?.allText.joined().contains("exit") == false)
    #expect(!FileManager.default.fileExists(atPath: marker))
  }

  // MARK: the check

  @Test func theCheckReadsTheRepairsJsonAndNeverPassesYes() {
    let r = Repo("exit 0")
    let fakeBun = r.root + "/bun"
    let script = "#!/bin/bash\necho \"$@\" > '\(r.root)/bunargs.txt'\necho '{\"ok\":true,\"verified\":true,\"changed\":[],\"why\":\"fine\"}'\n"
    FileManager.default.createFile(atPath: fakeBun, contents: Data(script.utf8), attributes: [.posixPermissions: 0o755])
    let report = AgentFolderInstaller.verifyWithCLI(bun: fakeBun, repo: r.root, dir: "/h/a", env: [:])
    #expect(report == RepairReport(ok: true, verified: true, why: "fine"))
    let args = (try? String(contentsOfFile: r.root + "/bunargs.txt", encoding: .utf8)) ?? ""
    #expect(args.contains("repair-agent-folder /h/a --json") && !args.contains("--yes"))
    #expect(AgentFolderInstaller.verifyWithCLI(bun: r.root + "/missing", repo: r.root, dir: "/h/a", env: [:]) == nil)
  }
}

final class LinesBox: @unchecked Sendable {
  private let lock = NSLock()
  private var v: [String] = []
  func add(_ s: String) { lock.withLock { v.append(s) } }
  var all: [String] { lock.withLock { v } }
}
