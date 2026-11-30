import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor
import TalosTestSupport

/// The worker preamble the app writes when a thread has no `WORKER.md`. No tmux, no process: `preamble` only reads a file.
@Suite("Fallback worker preamble")
struct FallbackPreambleTests {
  /// What the bridge tells a thread's own session (WORKER_INSTRUCTIONS), as pinned by apps/bridge/test/tool-lists.test.ts.
  /// Read at test time so the Swift text cannot drift from it unseen.
  private static func bridgeWorkerText() throws -> String {
    let here = URL(fileURLWithPath: #filePath).deletingLastPathComponent()  // .../Tests/TalosDesktopIntegrationTests
    let repo = here.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let path = repo.appendingPathComponent("apps/bridge/test/fixtures/agent-instructions/worker.txt").path
    return try String(contentsOfFile: path, encoding: .utf8)
  }

  private func fallback(_ id: String = "trip") throws -> String {
    let dir = (TestTemp.base as NSString).appendingPathComponent("talos-preamble-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let o = WorkerManager.Options(
      talosHome: dir, agentDir: dir, claudePath: "claude", permissionFlag: nil, tmux: "tmux", tmuxConf: dir + "/tmux.conf")
    let m = WorkerManager(options: o, probe: LiveSystem(loginEnv: { [:] }), baseEnv: { [:] })
    return m.preamble(id)
  }

  @Test func namesNoTelegram() throws {
    #expect(!(try fallback()).localizedCaseInsensitiveContains("telegram"))
  }

  @Test func pointsAtTheToolInstructionsAndRepeatsNoneOfThem() throws {
    let p = try fallback()
    #expect(p.contains("How to use the Talos tools is in the Talos tool instructions the server gave you at start."))
    // the tool rules have one home, the bridge's WORKER_INSTRUCTIONS: none of them is repeated here
    let bridge = try Self.bridgeWorkerText()
    #expect(bridge.contains("read_inbound"), "the bridge fixture no longer names read_inbound")
    for word in ["read_inbound", "handoff", "schedule_propose", "schedules_list", "schedule_run_start", "schedule_run_done", "card first"] {
      #expect(!p.contains(word), "the fallback preamble repeats a tool rule: \(word)")
    }
  }

  @Test func isTheBridgesDefaultWordForWord() throws {
    #expect(
      try fallback("trip")
        == "You are the dedicated session for the Talos thread \"trip\". How to use the Talos tools is in the Talos tool instructions the server gave you at start. Keep threads/trip.state.md current the same turn an owner ask, a decision, a landing or a hold changes (under 8,000 characters; history goes elsewhere), and read it first after a restart or compaction. In the agent folder: no git commands."
    )
  }

  @Test func staysOneLine() throws {
    // the fake claude's log (and any `ps` line) holds one argv per line: a newline in the preamble splits it
    #expect(!(try fallback()).contains("\n"))
  }

  @Test func keepsTheRulesItAlreadyHad() throws {
    let p = try fallback("trip")
    #expect(p.contains("You are the dedicated session for the Talos thread \"trip\""))
    #expect(p.contains("Keep threads/trip.state.md current"))  // the live state file (07ab2a06d), not the old threads/<id>.md log
    #expect(p.contains("read it first after a restart or compaction"))
    #expect(p.contains("no git commands"))
  }
}
