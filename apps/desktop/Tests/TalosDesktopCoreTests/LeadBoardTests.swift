import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// A lead's state is its BOARD.md, decided in ONE place (ThreadStateSeed.stateHome) for the preamble, the seed, the hook environment, the
/// rules and the validator. The lead's fence stays whole, and nothing the thread is told about its state ever points into the agent
/// folder for a lead, whatever the folder's spelling. The Linux twin is lead-thread-state.test.ts. Fictional paths only.
@Suite("Lead board")
struct LeadBoardTests {
  func staged() -> WorkerHook.Installed {
    .init(script: "/home/alex/.talos/workers/_hook/permission-relay.py", python: "/usr/bin/python3", stateBytes: ThreadStateSpecTests.stateBytes)
  }

  func build(_ t: FenceTree, cwd: String) throws -> WorkerSpec {
    var i = fenceInputs(t)
    i.permissionHook = staged()
    i.cwd = cwd
    return try WorkerSpec.build(i)
  }

  func json(_ s: WorkerSpec) -> [String: Any] { jsonObject(s.settingsJSON) ?? [:] }
  func perms(_ s: WorkerSpec, _ key: String) -> [String] { (json(s)["permissions"] as? [String: Any])?[key] as? [String] ?? [] }

  /// The thread-state commands the spec runs (SessionStart and PreCompact).
  func commands(_ s: WorkerSpec) -> [String] {
    let hooks = json(s)["hooks"] as? [String: Any] ?? [:]
    return ["SessionStart", "PreCompact"].compactMap { e in
      (((hooks[e] as? [[String: Any]])?.first?["hooks"] as? [[String: Any]])?.first)?["command"] as? String
    }
  }

  /// The board a spec's state commands name (the one value of TALOS_APP_THREAD_BOARD), or nil when none does.
  func boardEnv(_ s: WorkerSpec) -> String? {
    let found = commands(s).compactMap { c -> String? in
      guard let a = c.range(of: " TALOS_APP_THREAD_BOARD='"), let b = c.range(of: "' XDG_STATE_HOME=", range: a.upperBound..<c.endIndex) else { return nil }
      return String(c[a.upperBound..<b.lowerBound])
    }
    return Set(found).count == 1 ? found[0] : nil
  }

  func mark(_ folder: String) throws {
    try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
    try "{\"thread\":\"trip\"}\n".write(toFile: folder + "/.talos-lead", atomically: true, encoding: .utf8)
  }

  // a state file or marker is never in the agent folder

  func expectNoLead(_ t: FenceTree, cwd: String, _ why: String) throws {
    let s = try build(t, cwd: cwd)
    #expect(boardEnv(s) == nil, "\(why): a board was named: \(commands(s))")
    #expect(!s.settingsJSON.contains("TALOS_APP_THREAD_BOARD"), Comment(rawValue: why))
    // a thread whose folder is the agent folder, or in it, keeps its state file's rules: that file is edited by the session, not a board
    #expect(perms(s, "allow") == WorkerHook.stateAllowRules(agentDir: t.agentDir, threadId: "trip") + WorkerSpec.noteTools, "\(why): \(perms(s, "allow"))")
    try s.validate()
  }

  @Test func aLinkOrARelativeSpellingIntoTheAgentFolderMakesNoLead() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try mark(t.agentDir)
    try mark(t.agentDir + "/sub")
    try FileManager.default.createSymbolicLink(atPath: t.root + "/link", withDestinationPath: t.agentDir + "/sub")
    try FileManager.default.createSymbolicLink(atPath: t.root + "/linkroot", withDestinationPath: t.agentDir)
    try expectNoLead(t, cwd: t.root + "/link", "a link to a subfolder")
    try expectNoLead(t, cwd: t.root + "/linkroot", "a link to the agent folder")
    try expectNoLead(t, cwd: t.cwd + "/../agent/sub", "a relative spelling of a subfolder")
    try expectNoLead(t, cwd: t.cwd + "/../agent", "a relative spelling of the agent folder")
    try expectNoLead(t, cwd: t.agentDir.uppercased() + "/sub", "a case variant")
  }

  // the validator: the board a start's commands carry is the supervisor's own

  func mutated(_ s: WorkerSpec, _ change: (String) -> String) -> WorkerSpec {
    var out = s
    out.settingsJSON = change(s.settingsJSON.replacingOccurrences(of: "\\/", with: "/"))  // the file escapes a slash; the same JSON without
    return out
  }

  @Test func theValidatorRefusesABoardThatIsNotTheSupervisorsOwn() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try mark(t.cwd)
    let board = t.cwd + "/BOARD.md"
    let lead = try build(t, cwd: t.cwd)
    try lead.validate(stateBoard: board)
    // a lead that was started without its board in the commands, and with another file named
    let removed = mutated(lead) { $0.replacingOccurrences(of: " TALOS_APP_THREAD_BOARD='\(board)'", with: "") }
    #expect(removed.settingsJSON != lead.settingsJSON.replacingOccurrences(of: "\\/", with: "/"))
    #expect(throws: WorkerSpec.BuildError.self) { try removed.validate(stateBoard: board) }
    let other = mutated(lead) { $0.replacingOccurrences(of: "TALOS_APP_THREAD_BOARD='\(board)'", with: "TALOS_APP_THREAD_BOARD='\(t.agentDir)/CLAUDE.md'") }
    #expect(throws: WorkerSpec.BuildError.self) { try other.validate(stateBoard: board) }
    // the supervisor's own read says no lead: a board in the commands is refused (a marker it did not see)
    #expect(throws: WorkerSpec.BuildError.self) { try lead.validate() }
    // a plain thread's spec with a board added is refused
    try FileManager.default.removeItem(atPath: t.cwd + "/.talos-lead")
    let plain = try build(t, cwd: t.cwd)
    try plain.validate()
    let added = mutated(plain) { $0.replacingOccurrences(of: " XDG_STATE_HOME=", with: " TALOS_APP_THREAD_BOARD='\(board)' XDG_STATE_HOME=") }
    #expect(added.settingsJSON != plain.settingsJSON.replacingOccurrences(of: "\\/", with: "/"))
    #expect(throws: WorkerSpec.BuildError.self) { try added.validate() }
  }

  // the marker must name the thread being started

  func writeMarker(_ t: FenceTree, _ text: String) throws {
    try text.write(toFile: t.cwd + "/.talos-lead", atomically: true, encoding: .utf8)
  }

  func board(_ t: FenceTree, _ id: String) -> String? {
    let h = ThreadStateSeed.stateHome(cwd: t.cwd, agentDir: t.agentDir, threadId: id)
    return h.kind == .lead ? h.file : nil
  }

  /// Claim: a thread is a lead only when the marker's `thread` is its own id (the Linux twin: lead-thread-state.test.ts).
  @Test func aMarkerMakesALeadOfTheThreadItNamesAndOfNoOther() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try writeMarker(t, "{\"thread\":\"trip\",\"protect\":[]}\n")
    #expect(board(t, "trip") == t.cwd + "/BOARD.md")
    #expect(board(t, "sub") == nil, "another thread's name")
    #expect(ThreadStateSeed.stateHome(cwd: t.cwd, agentDir: t.agentDir, threadId: "sub").file == t.cwd + "/.talos-threads/sub.state.md")
    #expect(board(t, "Trip") == nil && board(t, "trip2") == nil && board(t, "") == nil)
  }

  /// A link, a FIFO or a folder is no marker (the thread keeps the agent folder's file); an agent folder that does not resolve is no lead.
  @Test func aLinkAFifoOrAFolderIsNoMarkerAndAnUnresolvableAgentFolderIsNoLead() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let agentFile = t.agentDir + "/threads/trip.state.md"
    let marker = t.cwd + "/.talos-lead"
    try "{\"thread\":\"trip\"}".write(toFile: t.root + "/elsewhere", atomically: true, encoding: .utf8)
    try FileManager.default.createSymbolicLink(atPath: marker, withDestinationPath: t.root + "/elsewhere")
    #expect(ThreadStateSeed.stateHome(cwd: t.cwd, agentDir: t.agentDir, threadId: "trip").file == agentFile, "a link")
    try FileManager.default.removeItem(atPath: marker)
    #expect(mkfifo(marker, 0o600) == 0)
    #expect(ThreadStateSeed.stateHome(cwd: t.cwd, agentDir: t.agentDir, threadId: "trip").file == agentFile, "a FIFO")
    try FileManager.default.removeItem(atPath: marker)
    try FileManager.default.createDirectory(atPath: marker, withIntermediateDirectories: true)
    #expect(ThreadStateSeed.stateHome(cwd: t.cwd, agentDir: t.agentDir, threadId: "trip").file == agentFile, "a folder")
    try FileManager.default.removeItem(atPath: marker)
    try writeMarker(t, "{\"thread\":\"trip\"}")
    #expect(ThreadStateSeed.stateHome(cwd: t.cwd, agentDir: t.agentDir, threadId: "trip").kind == .lead, "control")
    let gone = t.root + "/no-such-agent"
    #expect(ThreadStateSeed.stateHome(cwd: t.cwd, agentDir: gone, threadId: "trip").kind == .agent, "an agent folder that does not resolve")
  }
}
