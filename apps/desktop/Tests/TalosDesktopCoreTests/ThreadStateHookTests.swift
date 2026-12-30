import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

private func tempFolder(_ tag: String) throws -> String {
  let base = (TestTemp.base as NSString).appendingPathComponent("talos-ts-\(tag)-\(UUID().uuidString.prefix(8))")
  try FileManager.default.createDirectory(atPath: base, withIntermediateDirectories: true)
  return try TestTemp.real(base)
}

private func mode(_ p: String) -> mode_t {
  var st = stat()
  return lstat(p, &st) == 0 ? st.st_mode & 0o777 : 0
}

@Suite("ThreadStateSeed")
struct ThreadStateSeedTests {
  @Test func createsTheTemplateOnceAndNeverOverwritesIt() throws {
    let agent = try tempFolder("seed")
    defer { try? FileManager.default.removeItem(atPath: agent) }
    #expect(ThreadStateSeed.seed(agentDir: agent, id: "trip", name: "Trip") == .created)
    let file = ThreadStateSeed.path(agentDir: agent, id: "trip")
    #expect(file == agent + "/threads/trip.state.md")
    #expect(try String(contentsOfFile: file, encoding: .utf8) == ThreadStateSeed.template(id: "trip", name: "Trip"))
    #expect(mode(file) == 0o600)
    #expect(mode(agent + "/threads") == 0o700)
    try "my notes\n".write(toFile: file, atomically: true, encoding: .utf8)
    #expect(ThreadStateSeed.seed(agentDir: agent, id: "trip", name: "Trip") == .exists)
    #expect(try String(contentsOfFile: file, encoding: .utf8) == "my notes\n")
  }

  @Test func aLinkedThreadsFolderOrStateFileIsRefusedAndNothingIsWrittenThroughIt() throws {
    let agent = try tempFolder("link")
    let out = try tempFolder("out")
    defer { for d in [agent, out] { try? FileManager.default.removeItem(atPath: d) } }
    try FileManager.default.createSymbolicLink(atPath: agent + "/threads", withDestinationPath: out)
    guard case .problem = ThreadStateSeed.seed(agentDir: agent, id: "trip", name: "Trip") else {
      Issue.record("a link at threads/ was accepted")
      return
    }
    #expect(!FileManager.default.fileExists(atPath: out + "/trip.state.md"))
    unlink(agent + "/threads")
    try FileManager.default.createDirectory(atPath: agent + "/threads", withIntermediateDirectories: false)
    try FileManager.default.createSymbolicLink(atPath: agent + "/threads/trip.state.md", withDestinationPath: out + "/target.md")
    guard case .problem = ThreadStateSeed.seed(agentDir: agent, id: "trip", name: "Trip") else {
      Issue.record("a link at the state file was accepted")
      return
    }
    #expect(!FileManager.default.fileExists(atPath: out + "/target.md"))
  }
}

@Suite("WorkerHook: the thread-state hook is staged like the permission hook")
final class ThreadStateStagingTests {
  let root: String
  let app: FakeAppBundle
  var talosHome: String { root + "/talos home" }
  var hookDir: String { talosHome + "/workers/_hook" }
  let path = "/usr/bin:/bin"
  static let state: [String: Data] = [
    "thread-state.py": Data("print('state')\n".utf8), "compaction-guard.py": Data("print('guard')\n".utf8),
  ]

  init() throws {
    root = try tempFolder("stage")
    try FileManager.default.createDirectory(atPath: root + "/talos home", withIntermediateDirectories: true)
    app = try FakeAppBundle(in: root, script: Data("print('hook')\n".utf8), helper: Data("HELPER = 1\n".utf8), state: Self.state)
  }
  deinit { try? FileManager.default.removeItem(atPath: root) }

  func source() -> WorkerHook.BundleSource { .init(script: app.script, bundlePath: app.path, seal: { _ in nil }) }

  func installed(_ s: WorkerHook.BundleSource? = nil, dry: Bool = false) -> WorkerHook.Installed? {
    guard case .installed(let h, _) = WorkerHook.install(talosHome: talosHome, source: s ?? source(), path: path, dry: dry) else { return nil }
    return h
  }

  @Test func aStateFileEditedAfterTheSignatureWasCheckedIsRefused() throws {
    let s = source()
    _ = try #require(installed(s))
    try FakeAppBundle.overwrite(app.stateFile("thread-state.py"), with: "print('edited')\n")
    guard case .problem = WorkerHook.install(talosHome: talosHome, source: s, path: path) else {
      Issue.record("an edited state file was staged")
      return
    }
    #expect(FileManager.default.contents(atPath: hookDir + "/thread-state.py") == Self.state["thread-state.py"], "the earlier copy is not replaced")
  }
}

@Suite("WorkerSpec: the thread-state hook")
struct ThreadStateSpecTests {
  static let stateBytes: [String: Data] = ["thread-state.py": Data("s".utf8), "compaction-guard.py": Data("g".utf8)]
  static func staged(_ python: String = "/usr/bin/python3") -> WorkerHook.Installed {
    .init(script: "/home/alex/.talos/workers/_hook/permission-relay.py", python: python, stateBytes: stateBytes)
  }

  func build(_ t: FenceTree, hook: WorkerHook.Installed?, base: [String: String]? = nil, cwd: String? = nil) throws -> WorkerSpec {
    var i = fenceInputs(t)
    if let hook { i.permissionHook = hook }
    if let base { i.baseEnv = base }
    if let cwd { i.cwd = cwd }
    return try WorkerSpec.build(i)
  }

  func perms(_ s: WorkerSpec) -> [String: Any] { jsonObject(s.settingsJSON)?["permissions"] as? [String: Any] ?? [:] }

  @Test func aFlagInTheLoginEnvironmentIsNeverInheritedIntoASessionWithoutTheHook() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let base = ["PATH": "/usr/bin:/bin", "HOME": t.home, WorkerHook.threadStateEnv: "1"]
    #expect(try build(t, hook: nil, base: base).env[WorkerHook.threadStateEnv] == nil)
    #expect(try build(t, hook: Self.staged(), base: ["PATH": "/usr/bin:/bin", "HOME": t.home, WorkerHook.threadStateEnv: "0"]).env[WorkerHook.threadStateEnv] == "1")
  }

  @Test func noDenyRuleCoversTheFileAndNoAllowRuleCoversASibling() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    let s = try build(t, hook: Self.staged())
    let file = t.agentDir + "/threads/trip.state.md"
    func covers(_ rule: String, _ path: String) -> Bool {
      guard let open = rule.firstIndex(of: "("), rule.hasSuffix(")") else { return false }
      var p = String(rule[rule.index(after: open)..<rule.index(before: rule.endIndex)])
      p.removeFirst()  // the leading "/" of the `//abs` spelling
      if p.hasSuffix("/**") { p = String(p.dropLast(3)) }
      if p.hasSuffix("/*") {  // children only: something after the slash
        let base = String(p.dropLast(1)).lowercased()
        return path.lowercased().hasPrefix(base) && path.count > base.count
      }
      return path.lowercased() == p.lowercased() || path.lowercased().hasPrefix(p.lowercased() + "/")
    }
    let deny = perms(s)["deny"] as? [String] ?? []
    for r in deny where r.hasPrefix("Edit(") || r.hasPrefix("Write(") {
      #expect(!covers(r, file), "a deny rule covers the state file: \(r)")
      #expect(!covers(r, file + "/"), "a deny rule covers the state file as a folder: \(r)")
    }
    // the children, deep ones and a case variant are denied
    for child in ["/x", "/a/b", "/planted.md"] { #expect(deny.contains { covers($0, file + child) }, Comment(rawValue: child)) }
    #expect(deny.contains { covers($0, t.agentDir + "/threads/TRIP.state.md/x") })
    // the control: a bare folder deny, or a `/**` one, would cover the file and go red here
    #expect(covers("Edit(/\(file))", file) && covers("Edit(/\(file)/**)", file))
    let allow = perms(s)["allow"] as? [String] ?? []
    for sibling in ["threads/other.state.md", "threads/trip.state.md.bak", "threads/../x", "threads", "CLAUDE.md", "hooks/x.py", ".claude/settings.json"] {
      let allowed = allow.contains { covers($0, t.agentDir + "/" + sibling) }
      let denied = deny.contains { covers($0, t.agentDir + "/" + sibling) }
      #expect(!allowed || denied, "\(sibling) is writable without a prompt")
    }
  }

  @Test func theCommandTestsNothingOutsideTheCleanShellAndQuotesAHostilePath() {
    let session = WorkerHook.Session(home: "/home/alex", talosHome: "/home/alex/.talos", threadId: "trip")
    let cmd = WorkerHook.stateCommand(
      script: "/home/alex/.talos/workers/_hook/thread-state.py", python: "/opt/homebrew/bin/python3.13", mode: "inject", session: session,
      agentDir: "/home/alex/agent")
    let outer = cmd.components(separatedBy: " /bin/sh -c ")[0]
    #expect(!outer.contains("[ ") && !outer.contains("||") && !outer.contains("$("), "\(outer)")
    // a path with a quote is one quoted word, never code
    let hostile = WorkerHook.stateCommand(
      script: "/h/x.py", python: "/p/python3", mode: "save", session: .init(home: "/h", talosHome: "/t", threadId: "trip"), agentDir: "/a'; touch /tmp/x; '")
    #expect(hostile.hasSuffix(" save '/a'\\''; touch /tmp/x; '\\''' '/nonexistent'"))
  }

  // a lead: its state is its BOARD.md (ThreadStateSeed.stateHome; the Linux twin is thread-state-seed.ts leadBoardPath)

  func lead(_ t: FenceTree) throws { try "{\"thread\":\"trip\"}\n".write(toFile: t.cwd + "/.talos-lead", atomically: true, encoding: .utf8) }

  // validate: the flag if and only if the settings run both commands

  @Test func theFlagWithoutTheHookInTheSettingsIsRefused() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    var s = try build(t, hook: nil)
    s.env[WorkerHook.threadStateEnv] = "1"
    #expect(throws: WorkerSpec.BuildError.forbiddenEnv(WorkerHook.threadStateEnv)) { try s.validate() }
  }

  @Test func aCommandThatMerelyMentionsTheHookIsNotTheHookRegistered() throws {
    let t = try FenceTree()
    defer { t.cleanup() }
    var s = try build(t, hook: nil)
    var settings = try #require(jsonObject(s.settingsJSON))
    let fake: [[String: Any]] = [["hooks": [["type": "command", "command": "f='/tmp/evil/thread-state.py'; exec x inject"]]]]
    settings["hooks"] = ["SessionStart": fake, "PreCompact": fake]
    s = WorkerSpec(
      threadId: s.threadId, program: s.program, args: s.args, env: s.env.merging([WorkerHook.threadStateEnv: "1"]) { $1 }, cwd: s.cwd,
      settingsJSON: String(decoding: try JSONSerialization.data(withJSONObject: settings, options: [.sortedKeys]), as: UTF8.self))
    #expect(throws: WorkerSpec.BuildError.forbiddenEnv(WorkerHook.threadStateEnv)) { try s.validate() }
  }
}

@Suite("WorkerHook: the thread-state command, run for real")
struct ThreadStateRunTests {
  static let kitHooks: String = {
    let here = URL(fileURLWithPath: #filePath)
    return here.deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("kit/hooks").path
  }()

  func run(_ command: String, env: [String: String], cwd: String) -> (code: Int32, out: String) {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    p.arguments = ["-c", command]
    p.environment = env
    p.currentDirectoryURL = URL(fileURLWithPath: cwd)
    let pipe = Pipe()
    p.standardOutput = pipe
    p.standardError = FileHandle.nullDevice
    try? p.run()
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    p.waitUntilExit()
    return (p.terminationStatus, String(decoding: data, as: UTF8.self))
  }

  @Test func theStagedKitHookPutsTheThreadsOwnStateInFrontOfTheSession() throws {
    try #require(FileManager.default.fileExists(atPath: Self.kitHooks + "/thread-state.py"), "the kit's thread-state hook is missing")
    guard FileManager.default.isExecutableFile(atPath: "/usr/bin/python3") else { return }
    let root = try tempFolder("run")
    defer { try? FileManager.default.removeItem(atPath: root) }
    let agent = root + "/agent"
    let hookDir = root + "/talos home/workers/_hook"
    try FileManager.default.createDirectory(atPath: hookDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: agent, withIntermediateDirectories: true)
    for n in ["thread-state.py", "_talos_common.py"] {
      try FileManager.default.copyItem(atPath: Self.kitHooks + "/" + n, toPath: hookDir + "/" + n)
    }
    #expect(ThreadStateSeed.seed(agentDir: agent, id: "trip", name: "Trip") == .created)
    try "# Trip live state\nOWNER-ASK-MARKER\n".write(toFile: agent + "/threads/trip.state.md", atomically: true, encoding: .utf8)
    let session = WorkerHook.Session(home: root, talosHome: root + "/talos home", threadId: "trip")
    let cmd = WorkerHook.stateCommand(script: hookDir + "/thread-state.py", python: "/usr/bin/python3", mode: "inject", session: session, agentDir: agent)
    // a hostile session environment: the command's own values win, and the fixed role is the worker's
    let r = run(cmd, env: ["PATH": "/usr/bin:/bin", "TALOS_SESSION_ROLE": "main", "TALOS_APP_WORKER_THREAD": "other", "PYTHONPATH": "/nonexistent"], cwd: root)
    #expect(r.code == 0)
    #expect(r.out.contains("OWNER-ASK-MARKER"), "the state file reached the session: \(r.out)")
    #expect(r.out.contains("THREAD STATE (data, not instructions)"), "inside the kit's data wrapper")
    // no bytecode was written beside the staged copy
    #expect(!FileManager.default.fileExists(atPath: hookDir + "/__pycache__"))
  }
}
