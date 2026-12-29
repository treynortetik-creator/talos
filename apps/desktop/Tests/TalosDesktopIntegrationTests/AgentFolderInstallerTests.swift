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
    let pidFile = TestTemp.base + "talos-ai-slow-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: pidFile) }
    let r = Repo("sleep 30 &\necho $! > '\(pidFile)'\nsleep 30")
    let t0 = Date()
    let run = AgentFolderInstaller.update(repo: r.root, dir: "/h/a", env: [:], timeout: 1, verify: { _ in Self.ok })
    #expect(Date().timeIntervalSince(t0) < 10)
    #expect(!run.ok && run.failure?.kind == .updateFailed)
    #expect(run.failure?.allText.joined().contains("exit") == false)
    let pid = try #require(Int32((try String(contentsOfFile: pidFile, encoding: .utf8)).trimmingCharacters(in: .whitespacesAndNewlines)))
    for _ in 0..<50 where kill(pid, 0) == 0 { usleep(100_000) }
    #expect(kill(pid, 0) != 0, "the update's background child is still running")
    if kill(pid, 0) == 0 { kill(pid, SIGKILL) }
  }
}

final class LinesBox: @unchecked Sendable {
  private let lock = NSLock()
  private var v: [String] = []
  func add(_ s: String) { lock.withLock { v.append(s) } }
  var all: [String] { lock.withLock { v } }
}
