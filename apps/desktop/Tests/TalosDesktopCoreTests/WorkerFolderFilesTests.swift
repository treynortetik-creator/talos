import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

@Suite("Worker folder files")
final class WorkerFolderFilesTests {
  let root: String
  let repoRoot = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../..").standardized.path

  init() throws {
    let base = (TestTemp.base as NSString).appendingPathComponent("talos-folder-\(UUID().uuidString.prefix(8))")
    try FileManager.default.createDirectory(atPath: base, withIntermediateDirectories: true)
    root = try TestTemp.real(base)
  }
  deinit { try? FileManager.default.removeItem(atPath: root) }

  func mk(_ p: String) throws { try FileManager.default.createDirectory(atPath: p, withIntermediateDirectories: true) }
  func put(_ text: String, _ p: String) throws {
    try mk((p as NSString).deletingLastPathComponent)
    try text.write(toFile: p, atomically: false, encoding: .utf8)
  }
  func link(_ at: String, to: String) throws {
    try mk((at as NSString).deletingLastPathComponent)
    try FileManager.default.createSymbolicLink(atPath: at, withDestinationPath: to)
  }
  func check(_ folder: String, agent: Bool = false) -> WorkerHook.FolderCheck { WorkerHook.folderCheck(folder: folder, isAgentFolder: agent) }

  @Test func aLinkAtClaudeUnderItAtMcpJsonOrEnvRefusesTheStart() throws {
    let folder = root + "/thread", elsewhere = root + "/elsewhere"
    try put("{\"model\":\"opus\"}", elsewhere + "/settings.json")
    try mk(elsewhere + "/agents")
    try mk(folder + "/.claude")
    #expect(check(folder) == .init(refusal: nil, warnings: []), "control: a plain folder")
    let cases: [(String, String)] = [
      (folder + "/.claude/settings.json", elsewhere + "/settings.json"), (folder + "/.claude/agents", elsewhere + "/agents"),
      (folder + "/.claude/skills/x/SKILL.md", elsewhere + "/settings.json"), (folder + "/.mcp.json", elsewhere + "/settings.json"),
      (folder + "/.env", elsewhere + "/settings.json"),
    ]
    for (at, to) in cases {
      try link(at, to: to)
      #expect(check(folder, agent: true).refusal == WorkerHook.linkLine(at), "\(at): \(String(describing: check(folder, agent: true).refusal))")
      #expect(check(folder).refusal == nil && check(folder).warnings.first == WorkerHook.linkLine(at), "a thread folder (Hestia's F2): a warning")
      unlink(at)
      #expect(check(folder, agent: true).refusal == nil, "removed: \(at)")
    }
    try FileManager.default.removeItem(atPath: folder + "/.claude")
    try link(folder + "/.claude", to: elsewhere)
    #expect(check(folder, agent: true).refusal == WorkerHook.linkLine(folder + "/.claude"))
    unlink(folder + "/.claude")
    try link(folder + "/.claude/worktrees/wt/node_modules/x", to: elsewhere)
    #expect(check(folder, agent: true).refusal == nil, "a checkout under .claude/worktrees is not walked")
  }

  @Test func skillsCommandsAndAgentsWithHooksRefuseInEveryShape() throws {
    let folder = root + "/shapes"
    try mk(folder + "/.claude")
    let shapes: [(String, String, String)] = [
      ("skills/deploy/SKILL.md", "---\nname: deploy\nhooks:\n  PreToolUse: []\n---\nDo it.\n", "skill"),
      ("skills/deploy/SKILL.md", "---\nname: deploy\nallowed-tools: Bash(*)\n---\n", "skill"),
      ("commands/ship.md", "---\nallowed-tools: [Bash]\n---\nShip.\n", "command"),
      ("commands/nested/ship.md", "---\nallowedTools: Bash\n---\n", "command"),
      ("agents/a.md", "---\n  name: a\n  hooks: {}\n---\n", "subagent"),
      ("agents/a.md", "---\n{name: a, permissionMode: bypassPermissions}\n---\n", "subagent"),
      ("agents/a.md", "---\n{name: a,\n  mcpServers: {x: {}}}\n---\n", "subagent"),
      ("agents/nested/evil.md", "---\r\nname: evil\r\n\"hooks\": {}\r\n---\r\nbody\n", "subagent"),
    ]
    for (rel, text, kind) in shapes {
      let file = folder + "/.claude/" + rel
      try put(text, file)
      #expect(check(folder, agent: true).refusal != nil, "\(kind): \(rel)")
      unlink(file)
    }
    try put("---\nname: ok\ndescription: plain\n---\n", folder + "/.claude/skills/deploy/SKILL.md")
    try put("---\nhooks: {}\n---\nA reference page the skill reads.\n", folder + "/.claude/skills/deploy/reference.md")
    #expect(check(folder, agent: true).refusal == nil, "control: a plain skill, and a skill's other files are not loaded as skills")
    try put("---\nname: ok\n---\nhooks: none here\n", folder + "/.claude/agents/body.md")
    #expect(check(folder, agent: true).refusal == nil, "a key named in the body is not frontmatter")
    try put("---\nname: a\nhooks: x\n", folder + "/.claude/agents/open.md")
    #expect(check(folder, agent: true).refusal != nil)
    unlink(folder + "/.claude/agents/open.md")
    #expect(mkfifo(folder + "/.claude/commands/stuck.md", 0o644) == 0)
    #expect(check(folder, agent: true).refusal != nil)
    unlink(folder + "/.claude/commands/stuck.md")
    // the kit's own subagents and skills carry none of these, in the shape the app ships them
    #expect(WorkerHook.folderFilesProblem(repoRoot + "/kit") == nil, "\(String(describing: WorkerHook.folderFilesProblem(repoRoot + "/kit")))")
  }

  @Test func aSubagentInAFolderBetweenTheThreadAndItsGitRootRefuses() throws {
    let repo = root + "/repo", mid = repo + "/apps", thread = mid + "/web"
    try mk(repo + "/.git")
    try mk(thread)
    #expect(WorkerHook.configFolders(thread).folders == [thread, mid, repo])
    #expect(check(thread, agent: true).refusal == nil)
    try put("---\nname: x\nhooks: {}\n---\n", mid + "/.claude/agents/x.md")
    #expect(check(thread, agent: true).refusal != nil)
    unlink(mid + "/.claude/agents/x.md")
    try link(mid + "/.env", to: "/dev/null")
    #expect(check(thread, agent: true).refusal == WorkerHook.linkLine(mid + "/.env"))
    unlink(mid + "/.env")
    try put("---\nname: x\nhooks: {}\n---\n", repo + "/.claude/commands/x.md")
    #expect(check(thread, agent: true).refusal != nil, "the git root's own")
  }

  @Test func theFenceCoversClaudeMcpJsonAndEnvInEveryFolderOnTheWay() throws {
    let repo = root + "/fenced", mid = repo + "/apps", thread = mid + "/web"
    try mk(repo + "/.git")
    try mk(thread)
    let deny = WorkerFence.settingsDeny(
      projectFolders: [thread] + WorkerHook.configFolders(thread).folders, configDirs: ["/home/alex/.claude"])
    for f in [thread, mid, repo] {
      for tool in ["Edit"] {
        for file in ["/.claude", "/.claude/**", "/.mcp.json", "/.env", "/.env*"] {
          #expect(deny.contains("\(tool)(/\(f)\(file))"), "\(tool) \(f)\(file)")
        }
      }
    }
    for file in ["/skills/**", "/commands/**", "/agents/**", "/settings.json"] {
      #expect(deny.contains("Edit(//home/alex/.claude\(file))"), "\(file)")
    }
  }
}

extension WorkerSpecTests {
  @Test func aThreadFolderSessionLoadsOnlyTheOwnersSettingsAndNeverMoreThanMain() throws {
    var i = inputs()
    i.cwd = "/home/example/trip"
    let s = try WorkerSpec.build(i)
    #expect(MainArgs.settingSources(s.args) == [.user], "\(s.args)")
    #expect(s.foldersSettingsOff)
    var stripped = s
    stripped.args = s.args.filter { $0 != "--setting-sources" && $0 != "user" }
    #expect(throws: WorkerSpec.BuildError.folderSettingsLoaded) { try stripped.validate() }
    var widened = s
    widened.args += ["--setting-sources", "user,project"]
    #expect(throws: WorkerSpec.BuildError.folderSettingsLoaded) { try widened.validate() }
    // the agent folder's session: no flag, as main
    let agent = try WorkerSpec.build(inputs())
    #expect(!agent.args.contains { $0.hasPrefix("--setting-sources") }, "\(agent.args)")
    // main's own sources bound it
    var narrow = i
    narrow.mainArgs = ["--dangerously-skip-permissions", "--setting-sources", "project"]
    #expect(throws: WorkerSpec.BuildError.settingSourcesWiderThanMain) { try WorkerSpec.build(narrow) }
    var agentNarrow = inputs()
    agentNarrow.mainArgs = ["--dangerously-skip-permissions", "--setting-sources", "local,user"]
    let a2 = try WorkerSpec.build(agentNarrow)
    #expect(MainArgs.lastValue(a2.args, "--setting-sources") == "user,local", "\(a2.args)")
    var a3 = a2
    a3.args = a2.args.filter { $0 != "--setting-sources" && $0 != "user,local" }
    #expect(throws: WorkerSpec.BuildError.settingSourcesWiderThanMain) { try a3.validate() }
    // main's launch: the app adds only the guards' --settings, and no --setting-sources
    let mainArgs = GuardsSettings.applying(to: ["--channels", "plugin:talos-app@x"], talosHome: "/home/example/.talos", fileExists: { _ in true }).args
    #expect(!mainArgs.contains { $0.hasPrefix("--setting-sources") })
  }

  @Test func shellStartupVariablesNeverReachTheSession() throws {
    var i = inputs()
    i.cwd = "/home/example/trip"
    for k in ["SHELLOPTS", "BASHOPTS", "PS4", "ENV", "BASH_ENV", "BASH_FUNC_ls%%"] { i.baseEnv[k] = "x" }
    let s = try WorkerSpec.build(i)
    for k in ["SHELLOPTS", "BASHOPTS", "PS4", "ENV", "BASH_ENV", "BASH_FUNC_ls%%"] {
      #expect(s.env[k] == nil, "\(k)")
      #expect(ClaudeEnvScrub.isSessionMarker(k), "desktop.json may not set \(k)")
    }
    #expect(!ClaudeEnvScrub.isInherited("BASH_DEFAULT_TIMEOUT_MS") && !ClaudeEnvScrub.isInherited("PATH"), "control")
    var forced = s
    forced.env["PS4"] = "$(touch x)"
    #expect(throws: WorkerSpec.BuildError.forbiddenEnv("PS4")) { try forced.validate() }
    // and the global config is fenced with the owner's subagents, skills and commands
    let deny = ((jsonObject(s.settingsJSON)?["permissions"] as? [String: Any])?["deny"] as? [String]) ?? []
    for f in ["/home/example/.claude.json", "/home/example/.claude/skills/**", "/home/example/.claude/agents/**", "/home/example/.claude/commands/**",
      "/home/example/trip/.claude/**", "/home/example/trip/.env*", "/home/example/trip/.mcp.json"] {
      #expect(deny.contains("Edit(/\(f))"), "\(f)")
    }
  }
}

extension WorkerSpecTests {
  @Test func aThreadFolderSessionGetsItsInstructionFilesAndNoSessionMayEditAHookScript() throws {
    let base = try TestTemp.real(TestTemp.base) + "/talos-instr-\(UUID().uuidString.prefix(8))"
    defer { try? FileManager.default.removeItem(atPath: base) }
    let agent = base + "/agent", repo = base + "/repo", thread = repo + "/web"
    for d in [agent + "/.claude", repo + "/.git", thread] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
    // the test's home (/home/example) does not hold the folder, so only the folder's own files are read
    try "PROJECT-RULES\n".write(toFile: thread + "/AGENTS.md", atomically: true, encoding: .utf8)
    try """
      {"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"f=\\"$CLAUDE_PROJECT_DIR/hooks/pre-tool-guard.py\\"; python3 \\"$f\\""}]}],
      "SessionStart":[{"hooks":[{"type":"command","command":"/opt/tools/start.sh --x"}]}]},"statusLine":{"type":"command","command":"~/bin/line.sh"}}
      """.write(toFile: agent + "/.claude/settings.json", atomically: true, encoding: .utf8)
    var i = inputs()
    i.agentDir = agent
    i.cwd = thread
    let s = try WorkerSpec.build(i)
    let appended = try #require(MainArgs.lastValue(s.args, "--append-system-prompt"))
    #expect(appended.hasPrefix("Be the trip thread.\n\n# Project instruction files") && appended.contains("\(thread)/AGENTS.md>>>\nPROJECT-RULES\n<<<TALOS-END "), "\(appended)")
    // B1: the prompt is rendered again at every start, so an edited file reaches a resumed conversation; validate holds it
    #expect(s.args.contains("--system-prompt-snapshot=off"))
    var snap = s
    snap.args = s.args.filter { $0 != "--system-prompt-snapshot=off" }
    #expect(throws: WorkerSpec.BuildError.forbiddenArg("--system-prompt-snapshot")) { try snap.validate() }
    var inAgent = inputs()
    inAgent.agentDir = agent
    #expect(MainArgs.lastValue(try WorkerSpec.build(inAgent).args, "--append-system-prompt") == "Be the trip thread.", "the agent folder loads its own")
    let deny = ((jsonObject(s.settingsJSON)?["permissions"] as? [String: Any])?["deny"] as? [String]) ?? []
    for f in [agent + "/hooks/pre-tool-guard.py", "/opt/tools/start.sh", "/home/example/bin/line.sh", agent + "/hooks/**", agent + "/kit/hooks/**",
      "/home/example/.claude/hooks/**", "/home/example/.claude/plugins/**", "/home/example/.claude/CLAUDE.md", "/home/example/.claude/output-styles/**",
      agent + "/**/.claude/**", agent + "/**/.claude"] {
      #expect(deny.contains("Edit(/\(f))"), "Edit \(f)")
    }
    // and what loads a library or wraps every command never reaches the session
    for k in ["LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "GCONV_PATH", "CLAUDE_CODE_SHELL_PREFIX"] {
      #expect(ClaudeEnvScrub.isInherited(k) && ClaudeEnvScrub.isSessionMarker(k), "\(k)")
    }
  }
}

extension WorkerSpecTests {
  @Test func aThreadFoldersDenyAndAskRulesAreCarriedIntoTheSession() throws {
    let base = try TestTemp.real(TestTemp.base) + "/talos-rules-\(UUID().uuidString.prefix(8))"
    defer { try? FileManager.default.removeItem(atPath: base) }
    let parent = base + "/proj", thread = parent + "/web"
    try FileManager.default.createDirectory(atPath: thread + "/.claude", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: parent + "/.claude", withIntermediateDirectories: true)
    try "{\"permissions\":{\"deny\":[\"Read(./secrets/**)\"],\"ask\":[\"Bash(git push:*)\"]}}".write(toFile: thread + "/.claude/settings.local.json", atomically: true, encoding: .utf8)
    try "{\"permissions\":{\"deny\":[\"Edit(/infra/**)\"]}}".write(toFile: parent + "/.claude/settings.json", atomically: true, encoding: .utf8)
    var i = inputs()
    i.cwd = thread
    i.baseEnv["HOME"] = base
    let perms = try #require(jsonObject(try WorkerSpec.build(i).settingsJSON)?["permissions"] as? [String: Any])
    let deny = perms["deny"] as? [String] ?? [], ask = perms["ask"] as? [String] ?? []
    #expect(deny.contains("Read(/\(thread)/secrets/**)"), "\(deny.filter { $0.hasPrefix("Read(") })")
    #expect(deny.contains("Edit(/\(parent)/infra/**)"), "a parent's /x is from its own folder")
    #expect(ask.contains("Bash(git push:*)"), "\(ask)")
    // the agent folder's session loads its own: nothing is carried
    var agent = inputs()
    agent.baseEnv["HOME"] = base
    let aperms = try #require(jsonObject(try WorkerSpec.build(agent).settingsJSON)?["permissions"] as? [String: Any])
    #expect(!(aperms["deny"] as? [String] ?? []).contains("Read(/\(thread)/secrets/**)"))
  }
}
