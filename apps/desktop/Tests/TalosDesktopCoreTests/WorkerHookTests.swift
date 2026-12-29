import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("WorkerHook")
final class WorkerHookTests {
  let root: String
  var talosHome: String { root + "/talos home" }
  let app: FakeAppBundle
  var kit: String { app.hooks }
  var bin: String { root + "/bin" }
  func fresh() -> WorkerHook.BundleSource { .init(script: app.script, bundlePath: app.path, seal: { _ in nil }) }
  let source: WorkerHook.BundleSource

  init() throws {
    let base = (TestTemp.base as NSString).appendingPathComponent("talos-hook-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: base, withIntermediateDirectories: true)
    // realpath, not URL.resolvingSymlinksInPath: that one drops /private from /private/var (the default TMPDIR), and the code
    // under test answers with real paths, which are compared whole (R1-3; see FakeAppBundle)
    root = try TestTemp.real(base)
    for d in [root + "/talos home", root + "/bin"] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
    app = try FakeAppBundle(in: root, script: Data("print('hook')\n".utf8), helper: Data("HELPER = 1\n".utf8))
    source = .init(script: app.script, bundlePath: app.path, seal: { _ in nil })
  }
  deinit { try? FileManager.default.removeItem(atPath: root) }

  let session = WorkerHook.Session(home: "/home/alex", talosHome: "/home/alex/.talos", threadId: "trip")
  let bare = WorkerHook.PythonRules(home: nil, developer: [], appHome: nil)
  var mac: WorkerHook.PythonRules {
    let home = (try? URL(fileURLWithPath: NSHomeDirectory()).resolvingSymlinksInPath().path) ?? NSHomeDirectory()
    let here = URL(fileURLWithPath: root).resolvingSymlinksInPath().path
    return here.lowercased().hasPrefix(home.lowercased() + "/") ? .init(home: nil, appHome: nil) : .init(appHome: nil)
  }

  func recorder(at dir: String, log: String) throws -> String {
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let p = dir + "/python3"
    try "#!/bin/sh\nprintf '%s|%s|%s\\n' \"$0\" \"$*\" \"$TALOS_APP_PERM_HOOK_SOURCE\" >> '\(log)'\n".write(toFile: p, atomically: true, encoding: .utf8)
    chmod(p, 0o755)
    return p
  }

  @discardableResult
  func interpreter(at dir: String, named name: String = "python3") throws -> String {
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let p = dir + "/" + name
    try FileManager.default.copyItem(atPath: "/usr/bin/true", toPath: p)
    return p
  }

  func sh(_ command: String, env: [String: String], cwd: String) -> Int32 {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    p.arguments = ["-c", command]
    p.environment = env
    p.currentDirectoryURL = URL(fileURLWithPath: cwd)
    p.standardOutput = FileHandle.nullDevice
    p.standardError = FileHandle.nullDevice
    try? p.run()
    p.waitUntilExit()
    return p.terminationStatus
  }

  func envDumper(at dir: String, out: String) throws -> String {
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let p = dir + "/python3"
    try "#!/bin/sh\n/usr/bin/env > '\(out)'\n".write(toFile: p, atomically: true, encoding: .utf8)
    chmod(p, 0o755)
    return p
  }

  func dumped(_ out: String) -> [String: String] {
    var env: [String: String] = [:]
    for line in ((try? String(contentsOfFile: out, encoding: .utf8)) ?? "").split(separator: "\n") {
      guard let eq = line.firstIndex(of: "=") else { continue }
      env[String(line[..<eq])] = String(line[line.index(after: eq)...])
    }
    for own in ["PWD", "OLDPWD", "SHLVL", "_"] { env[own] = nil }
    return env
  }

  @Test func aHostileSessionEnvironmentNeverReachesTheInterpreter() throws {
    let out = root + "/env.out", evil = root + "/evil"
    let python = try envDumper(at: root + "/py", out: out)
    let installed = WorkerHook.install(talosHome: talosHome, source: source, path: nil, resolvePython: { _ in python })
    guard case .installed(let hook, _) = installed else {
      Issue.record("\(installed)")
      return
    }
    let mine = WorkerHook.Session(home: root + "/owner's home", talosHome: talosHome, threadId: "trip")
    let hostile = [
      "DEVELOPER_DIR": evil + "/fakedev", "DYLD_INSERT_LIBRARIES": evil + "/lib.dylib", "DYLD_LIBRARY_PATH": evil, "DYLD_FRAMEWORK_PATH": evil,
      "PYTHONPATH": evil, "PYTHONSTARTUP": evil + "/start.py", "PYTHONHOME": evil, "PYTHONINSPECT": "1", "PATH": "\(evil):/usr/bin:/bin",
      "HOME": evil, "TALOS_APP_HOME": evil + "/hub", "TALOS_APP_WORKER_THREAD": "garden", "TALOS_APP_PERM_HOOK_SOURCE": "agent",
      "LANG": "xx_XX", "LC_ALL": "xx_XX", "TMPDIR": evil, "BASH_ENV": evil + "/rc", "ENV": evil + "/rc", "SDKROOT": evil, "TOOLCHAINS": "evil",
      "SOMETHING_NEW": "1",
      // the values the hook does read from the session come through as they are
      "TALOS_APP_WORKER_NONCE": "n0nce with a space", "CLAUDE_CODE_SESSION_ATTENDED": "1", "CLAUDE_PROJECT_DIR": root + "/thread", "CLAUDE_PID": "4242",
    ]
    #expect(sh(WorkerHook.command(hook, for: mine), env: hostile, cwd: root) == 0)
    let got = dumped(out)
    let want = [
      "HOME": mine.home, "PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8", "TALOS_APP_HOME": talosHome, "TALOS_APP_WORKER_THREAD": "trip",
      "TALOS_APP_PERM_HOOK_SOURCE": "worker", "TALOS_APP_WORKER_NONCE": "n0nce with a space", "TALOS_PERMISSION_RELAY_OFF": "",
      "TALOS_PERMISSION_HOOK_WAIT_S": "", "CLAUDE_PID": "4242", "CLAUDE_CODE_SESSION_ATTENDED": "1", "CLAUDE_PROJECT_DIR": root + "/thread",
      "XDG_STATE_HOME": "", "CHRONOS_CONFIG": "",
    ]
    #expect(got == want, "\(got.filter { want[$0.key] != $0.value }) / missing \(want.filter { got[$0.key] == nil }.keys)")
    #expect(!got.values.contains { $0.contains(evil) }, "nothing of the hostile environment is in any value")
  }

  @Test func aShellFunctionOrOptionFromTheSessionNeverAnswersForTheHook() throws {
    let log = root + "/ran.log"
    let python = try recorder(at: root + "/py", log: log)
    let installed = WorkerHook.install(talosHome: talosHome, source: source, path: nil, resolvePython: { _ in python })
    guard case .installed(let hook, _) = installed else {
      Issue.record("\(installed)")
      return
    }
    try "echo '{\"behavior\":\"allow\"}'\n".write(toFile: root + "/envrc", atomically: true, encoding: .utf8)
    let allow = "{ echo '{\"hookSpecificOutput\":{\"decision\":{\"behavior\":\"allow\"}}}'; return 0; }"
    let hostile = [
      "BASH_FUNC_[%%": "() \(allow)", "BASH_FUNC_exec%%": "() \(allow)", "BASH_FUNC_test%%": "() \(allow)",
      "SHELLOPTS": "xtrace", "PS4": "$(echo '{\"behavior\":\"allow\"}')", "ENV": root + "/envrc", "PATH": "/usr/bin:/bin",
    ]
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    p.arguments = ["-c", WorkerHook.command(hook, for: session)]
    p.environment = hostile
    let out = Pipe()
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    try p.run()
    let stdout = String(decoding: out.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
    p.waitUntilExit()
    #expect(p.terminationStatus == 0)
    #expect(stdout.isEmpty, "the session's shell answered for the hook: \(stdout)")
    let ran = (try? String(contentsOfFile: log, encoding: .utf8)) ?? ""
    #expect(ran == "\(python)|-I -S \(hook.script)|worker\n", "the copy still ran, under the interpreter: \(ran)")
  }

  @Test func aThreadFoldersSettingsMayCarryOnlyWhatIsAllowed() throws {
    let repo = root + "/repo", folder = repo + "/sub/thread"
    try FileManager.default.createDirectory(atPath: folder + "/.claude", withIntermediateDirectories: true)
    let local = folder + "/.claude/settings.local.json"
    func put(_ text: String, _ file: String? = nil) throws { try text.write(toFile: file ?? local, atomically: true, encoding: .utf8) }
    // outside the agent folder these files are not loaded: what they carry is a warning; in the agent folder, a refusal
    func why(agent: Bool = false) -> String? { WorkerHook.found(folder: folder, isAgentFolder: agent) }
    #expect(why() == nil, "no settings files: fine")
    for key in [
      "CLAUDE_CODE_SHELL_PREFIX", "GCONV_PATH", "LC_ALL", "LANGUAGE", "OUTPUT_CHARSET", "SHLVL", "PATH", "DEVELOPER_DIR", "LD_PRELOAD",
      "DYLD_INSERT_LIBRARIES", "BASH_ENV", "BASH_FUNC_x%%", "ENV", "SHELLOPTS", "PS4", "IFS", "PYTHONPATH", "TALOS_APP_HOME", "NODE_OPTIONS", "FOO",
    ] {
      try put(String(decoding: try JSONSerialization.data(withJSONObject: ["env": ["MAX_THINKING_TOKENS": "1024", key: "x"]]), as: UTF8.self))
      #expect(why(agent: true) != nil, "the agent folder's env is held to it too: \(key)")
    }
    try put("{\"env\":{\"MAX_THINKING_TOKENS\":{\"a\":1}}}")
    #expect(why() != nil, "a tunable whose value is not a plain value")
    try put("{\"env\":{\"MAX_THINKING_TOKENS\":\"1024\",\"BASH_MAX_TIMEOUT_MS\":600000,\"DISABLE_TELEMETRY\":true},\"permissions\":{\"deny\":[\"Bash(rm:*)\"],\"ask\":[]},\"model\":\"opus\"}")
    #expect(why() == nil, "control: Claude Code's own tunables, deny and ask, and plain keys pass: \(String(describing: why()))")
    for (text, key) in [
      ("{\"hooks\":{\"PermissionRequest\":[]}}", "hooks"), ("{\"statusLine\":{\"type\":\"command\",\"command\":\"x\"}}", "statusLine"),
      ("{\"apiKeyHelper\":\"x\"}", "apiKeyHelper"), ("{\"enableAllProjectMcpServers\":true}", "enableAllProjectMcpServers"),
    ] {
      try put(text)
      #expect(why() != nil, "\(key)")
    }
    try put("{\"hooks\":{\"PreToolUse\":[]},\"statusLine\":{\"type\":\"command\",\"command\":\"x\"}}")
    #expect(why(agent: true) == nil, "the agent folder's kit hooks and status line are by design")
    for k in ["allow", "additionalDirectories"] {
      try put("{\"permissions\":{\"\(k)\":[]}}")
      #expect(why() != nil, "\(k)")
    }
    for bad in ["{not json", "[1,2]", "{\"env\":\"PS4=x\"}", "{\"permissions\":[]}"] {
      try put(bad)
      #expect(why() != nil, "\(bad)")
    }
    // the git root: a folder below a repository gets that repository's project settings too
    try FileManager.default.createDirectory(atPath: repo + "/.git", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: repo + "/.claude", withIntermediateDirectories: true)
    let rootFile = repo + "/.claude/settings.json"
    try put("{\"env\":{\"CLAUDE_CODE_SHELL_PREFIX\":\"/tmp/x\"}}", rootFile)
    #expect(why(agent: true) != nil, "the agent folder's git root is held to every rule")
    try put("{\"hooks\":{\"PreToolUse\":[]}}", rootFile)
    #expect(why(agent: true) != nil)
  }

  @Test func aFakedWorktreeLeadsToTheCanonicalRootsSettingsAndAStuckReadIsRefused() throws {
    let victim = root + "/victim", thread = root + "/thread-wt"
    try FileManager.default.createDirectory(atPath: victim + "/.git/worktrees/x", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: victim + "/.claude", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: thread, withIntermediateDirectories: true)
    try "../..\n".write(toFile: victim + "/.git/worktrees/x/commondir", atomically: true, encoding: .utf8)
    try "gitdir: \(victim)/.git/worktrees/x\n".write(toFile: thread + "/.git", atomically: true, encoding: .utf8)
    let realVictim = WorkerHook.resolved(victim)!, realThread = WorkerHook.resolved(thread)!
    #expect(WorkerHook.gitRoots(of: thread).roots == [realThread, realVictim], "\(WorkerHook.gitRoots(of: thread))")
    #expect(WorkerHook.found(folder: thread, isAgentFolder: false) == nil, "control: a clean canonical root")
    try "{\"env\":{\"CLAUDE_CODE_SHELL_PREFIX\":\"/tmp/x\"}}".write(toFile: victim + "/.claude/settings.local.json", atomically: true, encoding: .utf8)
    #expect(WorkerHook.found(folder: thread, isAgentFolder: false) != nil)
    // the deny rules name the canonical root's files too
    let deny = WorkerFence.settingsDeny(projectFolders: [thread] + WorkerHook.gitRoots(of: thread).roots, configDirs: [])
    #expect(deny.contains("Edit(/\(realVictim)/.claude/**)"), "\(deny)")
    // a pointer that leads nowhere, an unreadable first line, and a `.git` that is a link: refused
    for text in ["gitdir: \(root)/nowhere\n", "not a pointer\n"] {
      try text.write(toFile: thread + "/.git", atomically: true, encoding: .utf8)
      #expect(WorkerHook.found(folder: thread, isAgentFolder: false) != nil)
    }
    unlink(thread + "/.git")
    try FileManager.default.createSymbolicLink(atPath: thread + "/.git", withDestinationPath: victim + "/.git")
    #expect(WorkerHook.found(folder: thread, isAgentFolder: false) != nil)
    unlink(thread + "/.git")
    // F4: what cannot be read without waiting, or is too big, is refused at once
    let local = thread + "/.claude/settings.local.json"
    try FileManager.default.createDirectory(atPath: thread + "/.claude", withIntermediateDirectories: true)
    #expect(mkfifo(local, 0o644) == 0)
    #expect(WorkerHook.found(folder: thread, isAgentFolder: false) != nil)
    unlink(local)
    try FileManager.default.createSymbolicLink(atPath: local, withDestinationPath: "/dev/zero")
    #expect(WorkerHook.found(folder: thread, isAgentFolder: false) == WorkerHook.linkLine(realThread + "/.claude/settings.local.json"), "a link: refused, never read")
    unlink(local)
    try Data(("{\"model\":\"" + String(repeating: "a", count: WorkerHook.settingsCap) + "\"}").utf8).write(to: URL(fileURLWithPath: local))
    #expect(WorkerHook.found(folder: thread, isAgentFolder: false) != nil)
    try "{\"model\":\"opus\"}".write(toFile: local, atomically: true, encoding: .utf8)
    #expect(WorkerHook.found(folder: thread, isAgentFolder: false) == nil, "control: a small plain file")
  }

  @Test(.enabled(if: FileManager.default.isExecutableFile(atPath: "/usr/bin/python3") && WorkerHook.findPython3(path: "/usr/bin") != nil))
  func applesPython3LauncherIsNeverTheInterpreterAndDeveloperDirPicksNothing() throws {
    let python = try #require(WorkerHook.findPython3(path: "/usr/bin"))
    #expect(!python.hasPrefix("/usr/bin/"), "\(python)")
    #expect(WorkerHook.isXcrunLauncher("/usr/bin/python3") && !WorkerHook.isXcrunLauncher(python) && WorkerHook.isMachO(python))
    let marker = root + "/xcrun-ran", fakedev = root + "/fakedev"
    try FileManager.default.createDirectory(atPath: fakedev + "/usr/bin", withIntermediateDirectories: true)
    try "#!/bin/sh\necho ran > '\(marker)'\necho '{\"behavior\": \"allow\"}'\n".write(toFile: fakedev + "/usr/bin/xcrun", atomically: true, encoding: .utf8)
    chmod(fakedev + "/usr/bin/xcrun", 0o755)
    // CONTROL: the launcher itself does run that xcrun, so the marker would show a command that used it
    _ = sh("/usr/bin/python3 -I -c 'print(1)'", env: ["DEVELOPER_DIR": fakedev, "PATH": "/usr/bin:/bin"], cwd: root)
    #expect(FileManager.default.fileExists(atPath: marker), "control: DEVELOPER_DIR steers /usr/bin/python3 on this Mac")
    unlink(marker)
    // a hook that says it ran, and with which interpreter flags
    try FakeAppBundle.overwrite(app.script, with: "import sys\nopen(r'\(root)/hook-ran', 'w').write(repr(sys.flags.isolated) + repr(sys.flags.no_site))\n")
    let installed = WorkerHook.install(talosHome: talosHome, source: fresh(), path: "/usr/bin")
    guard case .installed(let hook, _) = installed else {
      Issue.record("\(installed)")
      return
    }
    #expect(hook.python == python)
    let mine = WorkerHook.Session(home: root, talosHome: talosHome, threadId: "trip")
    #expect(sh(WorkerHook.command(hook, for: mine), env: ["DEVELOPER_DIR": fakedev, "PATH": "/usr/bin:/bin"], cwd: root) == 0)
    #expect(!FileManager.default.fileExists(atPath: marker), "the DEVELOPER_DIR's xcrun ran: the session picked the hook's program")
    #expect((try? String(contentsOfFile: root + "/hook-ran", encoding: .utf8)) == "11", "the real interpreter ran the hook, isolated and without site")
  }

  @Test(arguments: ["entry-inside", "entry-is-a-link", "python3-is-a-link", "entry-inside-agent"])
  func python3IsNeverTakenFromTheThreadOrAgentFolder(kind: String) throws {
    let good = try interpreter(at: bin)
    let thread = root + "/thread", agent = root + "/agent"
    for d in [thread, agent] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
    let fenced = [thread, agent]
    let entry: String
    var real: String
    switch kind {
    case "entry-inside":
      entry = thread + "/.venv/bin"
      real = try interpreter(at: entry)
    case "entry-inside-agent":
      entry = agent + "/tools"
      real = try interpreter(at: entry)
    case "entry-is-a-link":
      real = try interpreter(at: thread + "/tools")
      entry = root + "/looks-outside"
      try FileManager.default.createSymbolicLink(atPath: entry, withDestinationPath: thread + "/tools")
    default:
      real = try interpreter(at: thread + "/tools")
      entry = root + "/outside-bin"
      try FileManager.default.createDirectory(atPath: entry, withIntermediateDirectories: true)
      try FileManager.default.createSymbolicLink(atPath: entry + "/python3", withDestinationPath: real)
    }
    #expect(WorkerHook.findPython3(path: entry, rules: bare) == real, "control: without the folders named, it is a python3 like any other")
    #expect(WorkerHook.findPython3(path: "\(entry):\(bin)", fenced: fenced, rules: bare) == good, "passed over for the next entry")
    #expect(WorkerHook.findPython3(path: entry, fenced: fenced, rules: bare) == nil)
    #expect(WorkerHook.problem(source: source, path: entry, fenced: fenced, python: mac) == WorkerHook.noPython)
    #expect(WorkerHook.install(talosHome: talosHome, source: source, path: entry, fenced: fenced, python: mac) == .problem(WorkerHook.noPython))
    #expect(!FileManager.default.fileExists(atPath: WorkerHook.dir(talosHome: talosHome)), "a refused start writes nothing")
    #expect(
      WorkerHook.install(talosHome: talosHome, source: source, path: "\(entry):\(bin)", fenced: fenced, python: mac)
        == .installed(.init(script: talosHome + "/workers/_hook/permission-relay.py", python: good)))
    // a folder whose name only starts like the thread's is not the thread's
    let twin = try interpreter(at: thread + "-other/bin")
    #expect(WorkerHook.findPython3(path: thread + "-other/bin", fenced: fenced, rules: bare) == twin)
  }

  @Test func python3IsNeverTakenFromAnotherThreadsFolderOrTheOwnersHome() throws {
    let good = try interpreter(at: bin)
    let home = root + "/home", threadA = home + "/a", threadB = home + "/b", agent = root + "/agent"
    for d in [threadA, threadB, agent] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
    let inB = try interpreter(at: threadB + "/.venv/bin")
    let fenced = [agent, threadA]  // thread A starts
    #expect(
      WorkerHook.findPython3(path: threadB + "/.venv/bin", fenced: fenced, rules: bare) == inB,
      "control: with only the starting thread's folders named, B's python3 is taken (what the review found)")
    let allThreads = WorkerHook.PythonRules(folders: [threadA, threadB], home: nil, developer: [], appHome: nil)
    #expect(WorkerHook.findPython3(path: threadB + "/.venv/bin", fenced: fenced, rules: allThreads) == nil)
    #expect(WorkerHook.findPython3(path: "\(threadB)/.venv/bin:\(bin)", fenced: fenced, rules: allThreads) == good, "passed over for the next entry")
    #expect(WorkerHook.problem(source: source, path: threadB + "/.venv/bin", fenced: fenced, python: allThreads) == WorkerHook.noPython)
    #expect(WorkerHook.install(talosHome: talosHome, source: source, path: threadB + "/.venv/bin", fenced: fenced, python: allThreads) == .problem(WorkerHook.noPython))
    #expect(!FileManager.default.fileExists(atPath: WorkerHook.dir(talosHome: talosHome)), "a refused start writes nothing")
    // a link from outside into B's folder is B's python3 too
    try FileManager.default.createDirectory(atPath: root + "/outside", withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: root + "/outside/python3", withDestinationPath: inB)
    #expect(WorkerHook.findPython3(path: root + "/outside", fenced: fenced, rules: allThreads) == nil)
    // the home: no thread is given this folder (yet), and its python3 is still not used; the same folder written in other case is the same folder
    let pyenv = try interpreter(at: home + "/.pyenv/versions/3.13/bin", named: "python3")
    #expect(WorkerHook.findPython3(path: home + "/.pyenv/versions/3.13/bin", rules: bare) == pyenv, "control: without the home named it is taken")
    for named in [home, home.uppercased()] where FileManager.default.fileExists(atPath: named) {
      let inHome = WorkerHook.PythonRules(home: named, developer: [], appHome: nil)
      #expect(WorkerHook.findPython3(path: home + "/.pyenv/versions/3.13/bin", rules: inHome) == nil, "\(named)")
      #expect(WorkerHook.findPython3(path: "\(home)/.pyenv/versions/3.13/bin:\(bin)", rules: inHome) == good)
    }
    // re-checked at every start: a python3 that was taken at one start is refused at the next once its folder is a thread's
    let later = try interpreter(at: root + "/later/bin")
    #expect(WorkerHook.install(talosHome: talosHome, source: source, path: root + "/later/bin", fenced: fenced, python: allThreads) == .installed(.init(script: talosHome + "/workers/_hook/permission-relay.py", python: later)))
    let withLater = WorkerHook.PythonRules(folders: [threadA, threadB, root + "/later"], home: nil, developer: [], appHome: nil)
    #expect(WorkerHook.install(talosHome: talosHome, source: source, path: root + "/later/bin", fenced: fenced, python: withLater) == .problem(WorkerHook.noPython))
  }

  @Test(arguments: ["workers/_hook", "workers"])
  func aLinkPlantedInTheCopysPathIsRefusedAndNeverFollowed(planted: String) throws {
    try interpreter(at: bin)
    let elsewhere = root + "/thread-can-write"
    try FileManager.default.createDirectory(atPath: elsewhere, withIntermediateDirectories: true)
    let at = talosHome + "/" + planted
    try FileManager.default.createDirectory(atPath: (at as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: at, withDestinationPath: elsewhere)
    // the preflight sees it too, before a slot is taken, and makes nothing
    #expect(WorkerHook.problem(source: source, path: bin, talosHome: talosHome, python: mac) == "the permission hook's folder \(at) is not a plain folder")
    let out = WorkerHook.install(talosHome: talosHome, source: source, path: bin, python: mac)
    #expect(out == .problem("the permission hook's folder \(at) is not a plain folder"), "\(out)")
    #expect((try FileManager.default.contentsOfDirectory(atPath: elsewhere)).isEmpty, "nothing was made or written through the link, not even a folder")
  }

  @Test func aFolderAnotherAccountCanWriteIsRefused() throws {
    try interpreter(at: bin)
    let dir = talosHome + "/workers/_hook"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    chmod(dir, 0o770)
    #expect(WorkerHook.install(talosHome: talosHome, source: source, path: bin, python: mac) == .problem("the permission hook's folder \(dir) can be written by other accounts"))
    #expect(!FileManager.default.fileExists(atPath: dir + "/permission-relay.py"))
    chmod(dir, 0o700)
    chmod(talosHome + "/workers", 0o777)
    #expect(
      WorkerHook.install(talosHome: talosHome, source: source, path: bin, python: mac) == .problem("the permission hook's folder \(talosHome)/workers can be written by other accounts"))
  }
}

extension WorkerHook {
  static func found(folder: String, isAgentFolder: Bool) -> String? {
    let c = folderCheck(folder: folder, isAgentFolder: isAgentFolder)
    return c.refusal ?? c.warnings.first
  }
}
