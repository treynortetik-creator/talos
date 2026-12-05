import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// A lead's state is its BOARD.md, decided in ONE place (ThreadStateSeed.leadBoard) for the preamble, the seed, the hook environment, the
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

  /// The lead's own fence, as `lead init` writes it into the folder: no Edit or Write under the agent folder (carried into the spec).
  func fence(_ t: FenceTree, folder: String? = nil) throws {
    let f = folder ?? t.cwd
    try t.write(f + "/.claude/settings.json", ["permissions": ["deny": ["Edit(/\(t.agentDir)/**)", "Write(/\(t.agentDir)/**)", "Read(/\(t.talosHome)/**)"]]])
  }

  // the lead's fence stays whole

  /// Claim: a lead's rules are exactly a plain thread's, less the state file's own allow and deny; its BOARD.md is not denied, the agent
  /// folder stays denied, and no rule opens anything new.
  @Test func aLeadsFenceIsAPlainThreadsFenceLessTheStateFileRulesAndNothingIsOpened() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try fence(t)
    let plain = try build(t, cwd: t.cwd)
    #expect(plain.settingsJSON.contains("trip.state.md"), "the control: a plain thread has its state file's rules")
    let plainDeny = perms(plain, "deny")
    let plainAllow = perms(plain, "allow")
    try mark(t.cwd)
    let lead = try build(t, cwd: t.cwd)
    let state = WorkerHook.stateAllowRules(agentDir: t.agentDir, threadId: "trip") + WorkerHook.stateDenyRules(agentDir: t.agentDir, threadId: "trip")
    #expect(!state.isEmpty)
    let deny = perms(lead, "deny")
    // the same deny list in the same order, the state file's children aside; the fence rules are all still there
    #expect(deny == plainDeny.filter { !state.contains($0) }, "\(deny)")
    for r in ["Edit(/\(t.agentDir)/**)", "Write(/\(t.agentDir)/**)", "Read(/\(t.talosHome)/**)"] { #expect(deny.contains(r), "\(r)") }
    // nothing was added: every allow rule a lead has is one a plain thread has
    let allow = perms(lead, "allow")
    #expect(allow == plainAllow.filter { !state.contains($0) }, "\(allow)")
    #expect(!allow.contains { $0.contains("state.md") } && !deny.contains { $0.contains("state.md") })
    // no deny or allow rule is the agent folder's own carve-out, and BOARD.md (in the lead's own folder) is not denied
    #expect(!deny.contains { $0.contains("BOARD.md") })
    #expect(!allow.contains { $0.contains(t.agentDir) })
    try lead.validate(stateBoard: t.cwd + "/BOARD.md")
  }

  // a state file or marker is never in the agent folder

  func expectNoLead(_ t: FenceTree, cwd: String, _ why: String) throws {
    let s = try build(t, cwd: cwd)
    #expect(boardEnv(s) == nil, "\(why): a board was named: \(commands(s))")
    #expect(!s.settingsJSON.contains("TALOS_APP_THREAD_BOARD"), Comment(rawValue: why))
    // a thread whose folder is the agent folder, or in it, keeps its state file's rules: that file is edited by the session, not a board
    #expect(perms(s, "allow") == WorkerHook.stateAllowRules(agentDir: t.agentDir, threadId: "trip"), "\(why): \(perms(s, "allow"))")
    try s.validate()
  }

  @Test func aMarkerInAFolderInsideTheAgentFolderMakesNoLead() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try mark(t.agentDir + "/sub")
    try expectNoLead(t, cwd: t.agentDir + "/sub", "a subfolder of the agent folder")
    try mark(t.agentDir + "/sub/deeper")
    try expectNoLead(t, cwd: t.agentDir + "/sub/deeper", "a deeper folder")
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

  /// The board named is the folder's own, written the way the bridge writes it (a normalised path): a trailing slash, a `.` or a `..`
  /// never gives a path that is not the folder's, or one that reads as inside the agent folder.
  @Test func theBoardIsTheLeadsOwnFolderWrittenAsANormalisedPath() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try mark(t.cwd)
    for spelling in [t.cwd + "/", t.cwd + "/.", t.agentDir + "/sub/../../proj", t.cwd + "//"] {
      try FileManager.default.createDirectory(atPath: t.agentDir + "/sub", withIntermediateDirectories: true)
      let s = try build(t, cwd: spelling)
      #expect(boardEnv(s) == t.cwd + "/BOARD.md", "\(spelling) -> \(String(describing: boardEnv(s)))")
    }
    // and one whose link is in the way: the board is named in the folder as given, outside the agent folder
    try FileManager.default.createSymbolicLink(atPath: t.root + "/lead", withDestinationPath: t.cwd)
    let s = try build(t, cwd: t.root + "/lead")
    let board = try #require(boardEnv(s))
    #expect(!board.hasPrefix(t.agentDir + "/") && !board.contains("/../") && !board.contains("//"), Comment(rawValue: board))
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

  func board(_ t: FenceTree, _ id: String) -> String? { ThreadStateSeed.leadBoard(cwd: t.cwd, agentDir: t.agentDir, threadId: id) }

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

  @Test func aMarkerWithNoThreadANonTextOneBadJsonOrTooLargeMakesNoLead() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    for (why, text) in [
      ("no thread field", "{}\n"), ("an empty file", ""), ("a number", "{\"thread\":7}"), ("a list", "{\"thread\":[\"trip\"]}"),
      ("null", "{\"thread\":null}"), ("bad JSON", "{not json"), ("not an object", "[\"trip\"]"), ("a string", "\"trip\""),
      ("too large", "{\"thread\":\"trip\",\"pad\":\"" + String(repeating: "x", count: ThreadStateSeed.markerCap) + "\"}"),
    ] {
      try writeMarker(t, text)
      #expect(board(t, "trip") == nil, Comment(rawValue: why))
    }
    // an unreadable marker
    try writeMarker(t, "{\"thread\":\"trip\"}")
    #expect(board(t, "trip") != nil, "control")
    chmod(t.cwd + "/.talos-lead", 0)
    defer { chmod(t.cwd + "/.talos-lead", 0o600) }
    if getuid() != 0 { #expect(board(t, "trip") == nil, "unreadable") }
  }

  /// Claim: a sub-thread in a lead's folder keeps its state file in `<folder>/.talos-threads` (named to the hook, with its own rules,
  /// the agent-folder path never used) while the lead keeps BOARD.md.
  @Test func aSubThreadSharingTheLeadsFolderKeepsItsStateFileInTheFolderAndTheLeadKeepsBoard() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try fence(t)
    try writeMarker(t, "{\"thread\":\"trip\"}\n")
    let sub = try buildAs(t, "sub")
    let file = t.cwd + "/.talos-threads/sub.state.md"
    #expect(boardEnv(sub) == file, "\(commands(sub))")
    #expect(perms(sub, "allow") == WorkerHook.stateAllowRules(agentDir: t.cwd, threadId: "sub", dir: ".talos-threads"), "\(perms(sub, "allow"))")
    #expect(perms(sub, "allow").contains("Edit(/\(file))"))
    #expect(!perms(sub, "allow").contains { $0.contains(t.agentDir) }, "no rule names the agent folder")
    try sub.validate(stateBoard: file)
    #expect(throws: WorkerSpec.BuildError.self, "the lead's board is not the sub-thread's") { try sub.validate(stateBoard: t.cwd + "/BOARD.md") }
    #expect(throws: WorkerSpec.BuildError.self, "no board named is not the sub-thread's") { try sub.validate() }
    let lead = try build(t, cwd: t.cwd)
    #expect(boardEnv(lead) == t.cwd + "/BOARD.md")
    #expect(perms(lead, "allow").isEmpty)
    try lead.validate(stateBoard: t.cwd + "/BOARD.md")
  }

  func buildAs(_ t: FenceTree, _ id: String, cwd: String? = nil) throws -> WorkerSpec {
    var i = fenceInputs(t)
    i.permissionHook = staged()
    i.cwd = cwd ?? t.cwd
    i.threadId = id
    return try WorkerSpec.build(i)
  }

  /// A garbage marker is still a lead's folder (its fence is there): the thread keeps its file in `.talos-threads`, never the agent folder.
  @Test func aMarkerThatCannotBeReadAsNamingAnyoneStillMakesTheFolderASharedOne() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    for text in ["{}", "", "{not json", "[]", "null", "{\"thread\":7}", "{\"thread\":[\"trip\"]}", "{\"thread\":\"\(String(repeating: "x", count: 5000))\"}"] {
      try writeMarker(t, text)
      let h = ThreadStateSeed.stateHome(cwd: t.cwd, agentDir: t.agentDir, threadId: "trip")
      #expect(h.kind == .shared && h.file == t.cwd + "/.talos-threads/trip.state.md", Comment(rawValue: text))
    }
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

  /// The thread id is compared byte for byte: a name that is the same text in another Unicode form is another thread.
  @Test func theMarkersThreadIsComparedByteForByte() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    try writeMarker(t, "{\"thread\":\"caf\u{e9}\"}")  // precomposed
    #expect(ThreadStateSeed.stateHome(cwd: t.cwd, agentDir: t.agentDir, threadId: "cafe\u{301}").kind == .shared)
    #expect(ThreadStateSeed.stateHome(cwd: t.cwd, agentDir: t.agentDir, threadId: "caf\u{e9}").kind == .lead)
  }

  // the state file a thread is given is outside every deny its settings carry

  /// Whether Claude Code's rule `rule` (absolute `//path` forms, as the fence and the state rules write them) names `path`, for the tool.
  func denies(_ rule: String, tool: String, path: String) -> Bool {
    let want = tool == "Read" ? ["Read"] : ["Edit", "Write"]
    guard let open = rule.firstIndex(of: "("), rule.hasSuffix(")"), want.contains(String(rule[..<open])) else { return false }
    var spec = String(rule[rule.index(after: open)..<rule.index(before: rule.endIndex)])
    guard spec.hasPrefix("//") else { return false }
    spec.removeFirst()
    let (p, r) = (path.lowercased(), spec.lowercased())
    if r.hasSuffix("/**") { return p.hasPrefix(String(r.dropLast(2))) }
    if r.hasSuffix("/*") {
      let dir = String(r.dropLast(1))
      return p.hasPrefix(dir) && !p.dropFirst(dir.count).contains("/")
    }
    return p == r || p.hasPrefix(r + "/")
  }

  /// The file the spec's hook is told to inject, else the agent folder's own: the file the thread is given.
  func givenFile(_ s: WorkerSpec, _ t: FenceTree, id: String) -> String { boardEnv(s) ?? ThreadStateSeed.path(agentDir: t.agentDir, id: id) }

  func expectReachable(_ s: WorkerSpec, _ t: FenceTree, id: String, _ why: String) {
    let file = givenFile(s, t, id: id)
    for tool in ["Edit", "Write", "Read"] {
      let hit = perms(s, "deny").filter { denies($0, tool: tool, path: file) }
      #expect(hit.isEmpty, "\(why): \(tool) of \(file) is denied by \(hit)")
    }
  }

  /// Claim, for every kind of thread: the state file it is told to keep is not under any Edit, Write or Read deny its settings carry,
  /// the lead's fence included (a deny beats an allow, so a file under one is refused every edit and the seed is injected empty).
  @Test func theStateFileEveryThreadIsGivenIsOutsideEveryDenyItsSettingsCarry() throws {
    // the control: the matcher sees the fence's own denies
    let c = try FenceTree()
    defer { c.cleanup() }
    try fence(c)
    let ctl = try build(c, cwd: c.cwd)
    #expect(perms(ctl, "deny").contains { denies($0, tool: "Edit", path: c.agentDir + "/threads/x.state.md") }, "control: the agent folder is denied")
    #expect(perms(ctl, "deny").contains { denies($0, tool: "Read", path: c.talosHome + "/x") }, "control: Read is seen too")

    // a lead (its own BOARD.md) and an unnamed sub-thread in the lead's folder, both under the lead's fence
    let t = try FenceTree()
    defer { t.cleanup() }
    try fence(t)
    try writeMarker(t, "{\"thread\":\"trip\"}\n")
    expectReachable(try buildAs(t, "trip"), t, id: "trip", "the lead")
    expectReachable(try buildAs(t, "sub"), t, id: "sub", "an unnamed sub-thread in the lead's folder")
    for text in ["{}", "{not json"] {  // a garbage marker: the fence is still there
      try writeMarker(t, text)
      expectReachable(try buildAs(t, "trip"), t, id: "trip", "a garbage marker \(text)")
    }
    // a plain thread in a folder of its own (no marker, no lead fence), and one in the agent folder
    let p = try FenceTree()
    defer { p.cleanup() }
    expectReachable(try buildAs(p, "trip"), p, id: "trip", "a plain thread in its own folder")
    try FileManager.default.createDirectory(atPath: p.agentDir, withIntermediateDirectories: true)
    expectReachable(try buildAs(p, "trip", cwd: p.agentDir), p, id: "trip", "a thread in the agent folder")
  }

  // one decision, one place

  /// The marker is read in ThreadStateSeed alone: the preamble, the seed, the environment and the rules all ask it (the one other
  /// mention in code is the sandbox's list of file names a session may not write, which decides nothing about a lead).
  @Test func onlyThreadStateSeedReadsTheMarker() throws {
    let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources")
    var hits: Set<String> = []
    for case let u as URL in FileManager.default.enumerator(at: sources, includingPropertiesForKeys: nil)! where u.pathExtension == "swift" {
      let code = try String(contentsOf: u, encoding: .utf8).split(separator: "\n").filter { !$0.trimmingCharacters(in: .whitespaces).hasPrefix("//") }
      if code.contains(where: { $0.contains(".talos-lead") || $0.contains("leadMarker") }) { hits.insert(u.lastPathComponent) }
    }
    #expect(hits == ["ThreadStateSeed.swift", "OsSandboxFolder.swift"], "\(hits)")
  }
}
