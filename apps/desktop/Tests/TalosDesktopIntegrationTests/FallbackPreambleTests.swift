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

  // outside the agent folder: the state file is named by its absolute path (the TypeScript twin: worker-preamble.ts, same words)

  /// `folder`: a thread folder made beside the agent folder (a lead's when `lead`), the manager's own agent folder `agent`.
  private func outside(_ id: String = "trip", lead: Bool = false, markerThread: String? = nil, workerMd: String? = nil, inside: Bool = false) throws -> (text: String, agent: String, folder: String) {
    let base = (TestTemp.base as NSString).appendingPathComponent("talos-preamble-\(UUID().uuidString.prefix(8))")
    let agent = base + "/agent"
    let folder = inside ? agent + "/proj" : base + "/proj"
    for d in [agent + "/threads/\(id)", folder] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
    defer { try? FileManager.default.removeItem(atPath: base) }
    if lead { try "{\"thread\":\"\(markerThread ?? id)\"}\n".write(toFile: folder + "/.talos-lead", atomically: true, encoding: .utf8) }
    if let workerMd { try workerMd.write(toFile: agent + "/threads/\(id)/WORKER.md", atomically: true, encoding: .utf8) }
    let o = WorkerManager.Options(
      talosHome: base, agentDir: agent, claudePath: "claude", permissionFlag: nil, tmux: "tmux", tmuxConf: base + "/tmux.conf")
    let m = WorkerManager(options: o, probe: LiveSystem(loginEnv: { [:] }), baseEnv: { [:] })
    return (m.preamble(id, folder: folder), agent, folder)
  }

  @Test func aWorkerOutsideTheAgentFolderIsToldTheAbsolutePathOfTheFileTheStartSeeds() throws {
    let r = try outside()
    #expect(r.text.contains("Keep \(r.agent)/threads/trip.state.md current the same turn an owner ask"))
    #expect(!r.text.contains("Keep threads/trip.state.md"))
    #expect(r.text.hasPrefix("You are the dedicated session for the Talos thread \"trip\". "))
    #expect(r.text.hasSuffix("In the agent folder: no git commands."))
    #expect(r.text == (try fallback("trip")).replacingOccurrences(of: "Keep threads/trip.state.md", with: "Keep \(r.agent)/threads/trip.state.md"))
  }

  @Test func aLeadIsToldItsOwnBoardNotAStateFileUnderTheAgentFolder() throws {
    let r = try outside(lead: true)
    #expect(r.text.contains("Keep \(r.folder)/BOARD.md current the same turn an owner ask"))
    #expect(!r.text.contains("trip.state.md"))
  }

  /// One decision (ThreadStateSeed.leadBoard): a marker in a folder inside the agent folder makes no lead, so the preamble names the state
  /// file the start seeds, never a BOARD.md in the agent folder (where a lead's fence denies the edit).
  @Test func aMarkerInAFolderInsideTheAgentFolderIsNoLeadAndTheStateFileIsNamed() throws {
    let r = try outside(lead: true, inside: true)
    #expect(r.text.contains("Keep \(r.agent)/threads/trip.state.md current the same turn"), Comment(rawValue: r.text))
    #expect(!r.text.contains("BOARD.md"))
  }

  @Test func aMarkerThatNamesAnotherThreadIsNoLeadAndTheStateFileIsNamed() throws {
    // the marker names "trip": a sub-thread in the same folder is told its own state file, in the folder
    let r = try outside("sub", lead: true, markerThread: "trip")
    // under the lead's fence the agent folder is denied, so it keeps its file in the shared folder, outside the fence
    #expect(r.text.contains("Keep \(r.folder)/.talos-threads/sub.state.md current the same turn"), Comment(rawValue: r.text))
    #expect(!r.text.contains("BOARD.md") && !r.text.contains("\(r.agent)/threads"))
  }

  @Test func aWorkerMdIsLeftAsWrittenOutsideToo() throws {
    #expect(try outside(workerMd: "Work on the trip.\n").text == "Work on the trip.\n")
    #expect(try outside(lead: true, workerMd: "Work on the trip.\n").text == "Work on the trip.\n")
  }

  @Test func inTheAgentFolderTheTextIsUnchangedWhateverIsNamedAMarker() throws {
    // folder nil is how the start asks for a thread in the agent folder: byte for byte the bridge's text (isTheBridgesDefaultWordForWord)
    #expect(try fallback("trip").contains("Keep threads/trip.state.md current"))
  }
}
