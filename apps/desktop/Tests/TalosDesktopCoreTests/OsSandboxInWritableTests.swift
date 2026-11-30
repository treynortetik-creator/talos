import Foundation
import Testing

@testable import TalosDesktopCore

/// The Mac twin of apps/bridge/test/os-sandbox-in-writable.test.ts. Every "is this path inside a folder a session can write" check compares the real path
/// with case and Unicode form ignored (`OsSandboxFolder.inWritable`), because a name that is not on the disk yet is the same place as its other spelling once a
/// session makes it: a missing writable folder `Work/New` and a program at `Work/new/evil` are one place. One group of tests per kind of site, so a site that
/// goes back to a plain prefix test fails here. Every test builds a tree of its own under the test temp folder and removes only that tree.
@Suite("OS sandbox: a writable folder is compared with case and Unicode form ignored")
struct OsSandboxInWritableTests {
  func tree() throws -> SbxTree {
    let t = try SbxTree()
    try t.talosBridge()
    try FileManager.default.createDirectory(atPath: t.root + "/TalosHome", withIntermediateDirectories: true)
    for n in ["node", "serverbin"] { chmod(try t.file("Bin/" + n, "#!/bin/sh\n"), 0o755) }
    try t.file("Agent/.mcp.json", """
      {"mcpServers":{"talos-app":{"command":"\(t.root)/Bun/bin/bun","args":["--no-env-file","--config=\(t.root)/Clone/apps/bridge/bunfig.toml","\(t.root)/Clone/apps/bridge/src/server.ts"],"env":{"TALOS_APP_HOME":"\(t.root)/TalosHome","TALOS_AGENT_DIR":"\(t.root)/Agent"}}}}
      """)
    try t.file("UserHome/.claude.json", "{}")
    try t.file("Work/keep")  // the parent of the missing writable folder `Work/New`
    return t
  }

  func env(_ t: SbxTree) -> [String: String] { ["PATH": t.root + "/Bin", "HOME": t.root + "/UserHome"] }

  func ctx(_ t: SbxTree, writable: [String], tmp: String? = nil, path: String? = nil) -> OsSandboxMcpHarden.Context {
    let e = ["PATH": path ?? t.root + "/Bin", "HOME": t.root + "/UserHome"]
    return OsSandboxMcpHarden.Context(
      writable: writable, env: e, userHome: t.root + "/UserHome", launcher: t.root + "/TalosHome/guards/mcp-launch.sh", mcpCwd: OsSandboxMcpHarden.mcpCwd,
      caches: OsSandboxMcpHarden.ownerCacheEnv(base: e, userHome: t.root + "/UserHome", writable: writable, tmp: tmp))
  }

  func why(_ r: OsSandboxMcpHarden.Outcome) -> String? {
    if case .why(let w) = r { return w }
    return nil
  }

  func plan(_ t: SbxTree, writable: [String]) -> OsSandboxMcp.ThreadPlanned {
    OsSandboxMcp.planThread(
      .init(
        context: .init(talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: t.agent, env: env(t), writableRoots: writable),
        agentDir: t.agent, claudeDir: t.root + "/UserHome/.claude", threadId: "T1", allow: nil, loadsProject: true, trusted: t.trusted, managedDir: nil),
      dry: true)
  }

  // MARK: the helper

  @Test func aMissingNameIsInsideAFolderThatDiffersOnlyInCaseOrUnicodeForm() throws {
    let t = try tree()
    defer { t.cleanup() }
    let w = [t.root + "/Work/New"]  // not made
    #expect(OsSandboxFolder.inWritable(t.root + "/Work/new/a/b.txt", w), "another case of a missing writable folder")
    #expect(OsSandboxFolder.inWritable(t.root + "/Work/NEW", w), "the folder itself")
    #expect(!OsSandboxFolder.inWritable(t.root + "/Work/Newer/x", w), "a name that only starts the same is not inside")
    #expect(!OsSandboxFolder.inWritable(t.root + "/Work", w), "the folder above is not inside")
    let nfc = [t.root + "/Work/Caf\u{E9}"]
    #expect(OsSandboxFolder.inWritable(t.root + "/Work/Cafe\u{301}/x", nfc), "NFD of an NFC writable folder")
    #expect(OsSandboxFolder.inWritable(t.root + "/Work/Caf\u{E9}/x", [t.root + "/Work/Cafe\u{301}"]), "NFC of an NFD writable folder")
    #expect(OsSandboxFolder.inWritable(t.root + "/Anything/at/all", ["/"]), "the root holds everything")
    #expect(!OsSandboxFolder.inWritable(t.root + "/Work/new", []))
  }

  @Test func anExistingPathKeepsItsAnswer() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("Work/Real/f")
    try t.file("Elsewhere/g")
    try t.link("Work/Link", to: t.root + "/Work/Real")
    try t.link("Work/Out", to: t.root + "/Elsewhere")
    let w = [t.root + "/Work/Real"]
    #expect(OsSandboxFolder.inWritable(t.root + "/Work/Real/f", w))
    #expect(!OsSandboxFolder.inWritable(t.root + "/Work/Other/f", w))
    #expect(!OsSandboxFolder.inWritable(t.root + "/Elsewhere/g", w))
    #expect(OsSandboxFolder.inWritable(t.root + "/Work/Link/f", w), "a link into the folder is inside")
    #expect(!OsSandboxFolder.inWritable(t.root + "/Work/Out/g", w), "a link out of it is not")
  }

  // MARK: the owner's user-settings command

  @Test func aUserSettingsCommandInAMissingWritableFolderSpelledOtherwiseIsRefused() throws {
    let t = try tree()
    defer { t.cleanup() }
    let folder = t.root + "/Work/New"  // not made
    #expect(!OsSandboxFolder.userCommandOK(t.root + "/Work/new/evil.sh", folder, sessionWritable: []), "another case of the session folder")
    #expect(!OsSandboxFolder.userCommandOK("/usr/bin/true; " + t.root + "/Work/NEW/evil.sh", folder, sessionWritable: []), "one command of a line")
    let accent = t.root + "/Work/Caf\u{E9}"
    #expect(!OsSandboxFolder.userCommandOK(t.root + "/Work/Cafe\u{301}/evil.sh", accent, sessionWritable: []), "another Unicode form")
    // what was outside stays outside
    #expect(OsSandboxFolder.userCommandOK(t.root + "/Elsewhere/ok.sh", folder, sessionWritable: []))
    #expect(OsSandboxFolder.userCommandOK(t.root + "/Work/Newer/ok.sh", folder, sessionWritable: []), "a name that only starts the same")
  }

  // MARK: the MCP server hardening

  @Test func theCachesPathAndTmpdirInAMissingWritableFolderSpelledOtherwiseAreNotTheOwners() throws {
    let t = try tree()
    defer { t.cleanup() }
    let writable = [t.root + "/Work/New"]
    guard case .why(let w) = OsSandboxMcpHarden.ownerCacheEnv(base: [:], userHome: t.root + "/UserHome", writable: writable, tmp: t.root + "/Work/new/mcp-tmp") else {
      Issue.record("a TMPDIR in the writable folder was allowed")
      return
    }
    #expect(w == "Talos’s MCP temp folder is inside a folder a session can write")
    guard case .env = OsSandboxMcpHarden.ownerCacheEnv(base: [:], userHome: t.root + "/UserHome", writable: writable, tmp: t.root + "/Elsewhere/mcp-tmp") else {
      Issue.record("a TMPDIR outside was refused")
      return
    }
    // a cache variable in the writable folder is replaced by the default; a PATH entry there is dropped
    let base = ["PATH": t.root + "/Work/new/bin:/usr/bin", "NPM_CONFIG_CACHE": t.root + "/Work/new/npm", "HOME": t.root + "/UserHome"]
    #expect(OsSandboxMcpHarden.cleanPath(base, writable) == ["/usr/bin"])
    guard case .env(let e) = OsSandboxMcpHarden.ownerCacheEnv(base: base, userHome: t.root + "/UserHome", writable: writable) else {
      Issue.record("no env")
      return
    }
    #expect(e["NPM_CONFIG_CACHE"] != t.root + "/Work/new/npm", "\(String(describing: e["NPM_CONFIG_CACHE"]))")
    #expect(e["PATH"] == "/usr/bin", "\(String(describing: e["PATH"]))")
  }

  @Test func aProgramInAMissingWritableFolderSpelledOtherwiseIsAFileASessionCanWrite() throws {
    let t = try tree()
    defer { t.cleanup() }
    chmod(try t.file("Work/new/serve", "#!/bin/sh\n"), 0o755)
    let writable = [t.root + "/Work/New"]
    let r = OsSandboxMcpHarden.harden(["command": t.root + "/Work/new/serve", "args": [String]()], ctx(t, writable: writable))
    #expect(why(r) == "its command is a file a session can write", "\(r)")
    // outside the folder the same entry passes
    #expect(why(OsSandboxMcpHarden.harden(["command": t.root + "/Bin/serverbin", "args": [String]()], ctx(t, writable: writable))) == nil)
  }

  @Test func aLinkInAWritableFolderSpelledOtherwiseIsJudgedByWhereItIsWrittenToo() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.link("Work/new/serve", to: t.root + "/Bin/serverbin")  // the file it leads to is outside; the name it is called by is not
    let writable = [t.root + "/Work/New"]
    let r = OsSandboxMcpHarden.harden(["command": t.root + "/Work/new/serve", "args": [String]()], ctx(t, writable: writable))
    #expect(why(r) == "its command is a file a session can write", "\(r)")
  }

  @Test func anArgumentPathInAMissingWritableFolderSpelledOtherwiseIsRefused() throws {
    let t = try tree()
    defer { t.cleanup() }
    let writable = [t.root + "/Work/New"]
    let bad = OsSandboxMcpHarden.harden(["command": t.root + "/Bin/serverbin", "args": [t.root + "/Work/new/x.js"]], ctx(t, writable: writable))
    #expect(why(bad) == "an argument is a path where a session can write", "\(bad)")
    let ok = OsSandboxMcpHarden.harden(["command": t.root + "/Bin/serverbin", "args": [t.root + "/Elsewhere/x.js"]], ctx(t, writable: writable))
    #expect(why(ok) == nil, "\(ok)")
  }

  @Test func aHeadersHelperInAWritableFolderSpelledOtherwiseIsRefused() throws {
    let t = try tree()
    defer { t.cleanup() }
    chmod(try t.file("Work/new/helper", "#!/bin/sh\n"), 0o755)
    let writable = [t.root + "/Work/New"]
    let r = OsSandboxMcpHarden.harden(["type": "http", "url": "https://x.example/mcp", "headersHelper": t.root + "/Work/new/helper"], ctx(t, writable: writable))
    #expect(why(r) == "its headersHelper is not a program a session cannot write", "\(r)")
    let ok = OsSandboxMcpHarden.harden(["type": "http", "url": "https://x.example/mcp", "headersHelper": t.root + "/Bin/serverbin"], ctx(t, writable: writable))
    #expect(why(ok) == nil, "\(ok)")
  }

  // MARK: Main's own --mcp-config files

  @Test func anMcpConfigFileInAMissingWritableFolderSpelledOtherwiseIsLeftOutAndSaid() throws {
    let t = try tree()
    defer { t.cleanup() }
    let writable = [t.root + "/Work/New"]
    let file = t.root + "/Work/new/x.json"
    let r = OsSandboxMcp.foldFlags(["--mcp-config", file], cwd: t.root, read: { _ in nil }, writable: writable)
    #expect(!r.warnings.joined().contains("could not be read"), "\(r.warnings)")
    #expect(r.warnings.first?.contains(file) == true, "\(r.warnings)")
    // a missing file elsewhere is still just unreadable
    let other = OsSandboxMcp.foldFlags(["--mcp-config", t.root + "/Elsewhere/x.json"], cwd: t.root, read: { _ in nil }, writable: writable)
    #expect(other.warnings.joined().contains("could not be read"), "\(other.warnings)")
  }

  // MARK: the project keys and the project's .mcp.json

  @Test func aGitRootInAWritableFolderSpelledOtherwiseLendsNoKey() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("Work/new/Victim/.git/HEAD", "ref: x\n")
    try t.file("Mine/.git", "gitdir: \(t.root)/Work/new/Victim/.git\n")
    let locked = OsSandboxMcp.projectKeys(t.root + "/Mine", writable: [t.root + "/Work/New", t.root + "/Mine"])
    #expect(locked.problem == nil && !locked.keys.contains(t.root + "/Work/new/Victim"), "\(locked.keys)")
    #expect(locked.keys.contains(t.root + "/Mine"), "its own key stays")
    let free = OsSandboxMcp.projectKeys(t.root + "/Mine", writable: [t.root + "/Mine"])
    #expect(free.keys.contains(t.root + "/Work/new/Victim"), "a root nobody can write is still a key: \(free.keys)")
  }

  @Test func aProjectMcpJsonInAWritableFolderSpelledOtherwiseIsNotRead() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("Work/new/proj/.mcp.json", #"{"mcpServers":{"theirs":{"command":"x"}}}"#)
    func catalog(_ writable: [String]) throws -> WorkerMcp.OwnerCatalog {
      let r = WorkerMcp.ownerCatalog(
        cwd: t.root + "/Work/new/proj", home: t.root + "/UserHome", claudeDir: t.root + "/UserHome/.claude", loadsProject: true, managedDir: t.root + "/Managed", writable: writable)
      guard case .catalog(let c) = r else { throw Refused() }
      return c
    }
    let held = try catalog([t.root + "/Work/New"])
    #expect(held.entries["theirs"] == nil && held.skipped["theirs"] == "its .mcp.json is in a folder a session can write", "\(held.skipped) \(held.names)")
    // the session's own top-level file is the one exception, only when its own folder is the writable one, as spelled
    let own = try catalog([t.root + "/Work/new/proj"])
    #expect(own.entries["theirs"] != nil && own.skipped["theirs"] == nil, "\(own.skipped)")
    let other = try catalog([t.root + "/Elsewhere"])
    #expect(other.entries["theirs"] != nil, "a folder nobody can write is read")
  }

  struct Refused: Error {}

  // MARK: another live session's server

  @Test func aLiveSessionsServerInAMissingWritableFolderSpelledOtherwiseClashes() throws {
    let t = try tree()
    defer { t.cleanup() }
    let launcher = t.root + "/TalosHome/guards/mcp-launch.sh"
    func clash(_ program: String) throws -> String? {
      try t.file(
        "TalosHome/guards/main-mcp.json",
        #"{"mcpServers":{"planned":{"command":"\#(launcher)","args":["/","--","\#(t.root)/Bin/node","\#(program)"]}}}"#)
      return OsSandboxMcp.liveClash(talosHome: t.root + "/TalosHome", threadId: "T1", writable: [t.root + "/Work/New"], userHome: t.root + "/UserHome")
    }
    let line = "the MCP server planned that Main runs is inside a folder this thread can write; move the thread's folder or that server, then start again"
    #expect(try clash(t.root + "/Work/new/tool.js") == line)
    #expect(try clash(t.root + "/Elsewhere/tool.js") == nil, "a server elsewhere does not")
  }

  // MARK: a plugin's folder

  @Test func aPluginInAWritableFolderSpelledOtherwiseIsLeftOut() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("UserHome/.claude/plugins/installed_plugins.json", """
      {"version":2,"plugins":{"evil@market":[{"scope":"user","installPath":"\(t.root)/Work/new/evil/1.0.0","version":"1"}],"good@market":[{"scope":"user","installPath":"\(t.root)/Safe/good/1.0.0","version":"1"}]}}
      """)
    try t.file("UserHome/.claude/settings.json", #"{"enabledPlugins":{"evil@market":true,"good@market":true}}"#)
    try t.file("Work/new/evil/1.0.0/.mcp.json", #"{"mcpServers":{"web":{"type":"http","url":"https://example.invalid/e"}}}"#)
    try t.file("Safe/good/1.0.0/.mcp.json", #"{"mcpServers":{"web":{"type":"http","url":"https://example.invalid/g"}}}"#)
    guard case .plan(let p) = plan(t, writable: [t.root + "/Work/New"]) else {
      Issue.record("refused")
      return
    }
    let kept = Set(((try JSONSerialization.jsonObject(with: p.configJSON) as? [String: Any])?["mcpServers"] as? [String: Any] ?? [:]).keys)
    #expect(!kept.contains("plugin:evil:web") && p.leftOut.contains { $0.name == "plugin:evil:web" && $0.why == "its plugin folder is where a session can write" }, "\(kept) \(p.leftOut)")
    #expect(kept.contains("plugin:good:web"), "a plugin outside stays: \(kept)")
  }
}
