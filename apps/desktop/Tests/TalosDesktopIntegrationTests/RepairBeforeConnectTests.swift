import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// Connect removes the stale hooks Talos wrote first: the repair runs with a scrubbed environment, bounded, in the clone's own CLI.
@Suite("Repair before Connect")
struct RepairBeforeConnectTests {
  private func fakeBun(_ dir: String, output: String, sleep: Int = 0) throws -> String {
    let path = dir + "/bun"
    let script = """
      #!/bin/bash
      echo "$@" > "\(dir)/args"
      echo "claudecode=${CLAUDECODE-unset} nonce=${TALOS_APP_WORKER_NONCE-unset}" > "\(dir)/env"
      [ \(sleep) -gt 0 ] && /bin/sleep \(sleep)
      echo '\(output)'
      """
    try Data(script.utf8).write(to: URL(fileURLWithPath: path))
    chmod(path, 0o755)
    return path
  }

  @Test func theRepairRunsWithYesAndNoLayoutAndNoAgentSessionInItsEnvironment() throws {
    let dir = NSTemporaryDirectory() + "talos-repair-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let bun = try fakeBun(dir, output: "{\"ok\": true, \"verified\": false, \"why\": \"Removed an old setting.\"}")
    let report = AgentFolderInstaller.removeStaleHooks(
      bun: bun, repo: dir, dir: "/home/alex/agent", env: ["PATH": "/usr/bin:/bin", "CLAUDECODE": "1", "TALOS_APP_WORKER_NONCE": "n"])
    #expect(report?.ok == true)
    let args = try String(contentsOfFile: dir + "/args", encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)
    #expect(args == "--no-env-file run \(dir)/apps/bridge/src/cli.ts repair-agent-folder /home/alex/agent --yes --no-layout --json")
    #expect(try String(contentsOfFile: dir + "/env", encoding: .utf8).contains("claudecode=unset nonce=unset"), "it refuses inside an agent session")
  }

  @Test func aRefusalOrASilentRunIsNotOkAndATimeoutIsNoAnswer() throws {
    let dir = NSTemporaryDirectory() + "talos-repair-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let refused = try fakeBun(dir, output: "{\"ok\": false, \"why\": \"Nothing was changed.\"}")
    #expect(AgentFolderInstaller.removeStaleHooks(bun: refused, repo: dir, dir: "/x", env: [:])?.ok == false)
    let silent = try fakeBun(dir, output: "not json")
    #expect(AgentFolderInstaller.removeStaleHooks(bun: silent, repo: dir, dir: "/x", env: [:]) == nil)
    let slow = try fakeBun(dir, output: "{\"ok\": true}", sleep: 20)
    #expect(AgentFolderInstaller.removeStaleHooks(bun: slow, repo: dir, dir: "/x", env: [:], timeout: 1) == nil)
  }

  @Test func theUpdatePlanSaysSoWhenItCouldNotBeRead() throws {
    let dir = NSTemporaryDirectory() + "talos-repair-" + UUID().uuidString
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let silent = try fakeBun(dir, output: "no json at all")
    let plan = AgentFolderInstaller.updatePlan(bun: silent, repo: dir, dir: "/x", env: [:])
    #expect(plan.unreadable && plan.lines == [FolderUpdate.unreadableLine])
    let slow = try fakeBun(dir, output: "{}", sleep: 20)
    #expect(AgentFolderInstaller.updatePlan(bun: slow, repo: dir, dir: "/x", env: [:], timeout: 1).unreadable)
    let good = try fakeBun(dir, output: "{\"stale_hooks\": [], \"drops_pairing\": true, \"pairing_note\": \"x\"}")
    let ok = AgentFolderInstaller.updatePlan(bun: good, repo: dir, dir: "/x", env: [:])
    #expect(!ok.unreadable && ok.dropsPairing == true && ok.lines == [FolderUpdate.pairingLine])
  }
}
