import Foundation
import Testing

@testable import TalosDesktopCore

/// Every "is this path inside a folder a session can write" check compares the real path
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

  @Test func aLinkInAWritableFolderSpelledOtherwiseIsJudgedByWhereItIsWrittenToo() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.link("Work/new/serve", to: t.root + "/Bin/serverbin")  // the file it leads to is outside; the name it is called by is not
    let writable = [t.root + "/Work/New"]
    let r = OsSandboxMcpHarden.harden(["command": t.root + "/Work/new/serve", "args": [String]()], ctx(t, writable: writable))
    #expect(why(r) == "its command is a file a session can write", "\(r)")
  }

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
}
