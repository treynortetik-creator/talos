import Foundation
import Testing

@testable import TalosDesktopCore

/// A locked server's command, and a headersHelper line, may not start another program from their arguments (#2042). The
/// shared recipe (Tests/Fixtures/os-sandbox) holds the same cases for both sides.
/// Throwaway folders and fake programs; nothing is started.
@Suite("OS sandbox: a command that starts another program")
struct OsSandboxMcpWrappersTests {
  static let programs = ["caffeinate", "arch", "time", "script", "find", "env", "python3", "sh", "perl", "bash", "node", "get-token", "runit",
    "ssh", "git", "vim", "lockf", "leaks", "ssh-agent", "dtrace", "xctrace", "pypy", "pypy3", "pypy3.10", "nu", "xonsh", "elvish", "mksh", "ash", "yash", "r", "Rscript", "java", "jshell",
    "npx", "npm", "pnpm", "bun", "yarn",
  ]

  func tree(spaced: Bool = false) throws -> SbxTree {
    let t = try SbxTree(spaced: spaced)
    for n in Self.programs { chmod(try t.file("Bin/" + n, "#!/bin/sh\n"), 0o755) }
    try t.file("Opt/example/p.json", "{}")
    try t.file("Opt/example/server.py", "")
    // a program no list names, reached under a harmless name
    try t.link("Bin/helper-link", to: t.root + "/Bin/python3")
    return t
  }

  func ctx(_ t: SbxTree) -> OsSandboxMcpHarden.Context {
    let env = ["PATH": t.root + "/Bin", "HOME": t.root + "/UserHome"]
    return OsSandboxMcpHarden.Context(
      writable: [t.agent], env: env, userHome: t.root + "/UserHome", launcher: t.root + "/TalosHome/guards/mcp-launch.sh",
      mcpCwd: OsSandboxMcpHarden.mcpCwd, caches: OsSandboxMcpHarden.ownerCacheEnv(base: env, userHome: t.root + "/UserHome", writable: [t.agent]))
  }

  func kept(_ t: SbxTree, _ def: [String: Any]) -> Bool {
    if case .ok = OsSandboxMcpHarden.harden(def, ctx(t)) { return true }
    return false
  }

  func whyOf(_ t: SbxTree, _ def: [String: Any]) -> String? {
    if case .why(let w) = OsSandboxMcpHarden.harden(def, ctx(t)) { return w }
    return nil
  }

  func web(_ line: String) -> [String: Any] { ["type": "http", "url": "https://x.example/mcp", "headersHelper": line] }

  @Test func aPlainHelperIsKeptThroughTheLauncher() throws {
    let t = try tree()
    defer { t.cleanup() }
    let helper = t.root + "/Bin/get-token", p = t.root + "/Opt/example/p.json"
    guard case .ok(let out) = OsSandboxMcpHarden.harden(web("\(helper) --profile \(p)"), ctx(t)) else { Issue.record("refused"); return }
    #expect(out["headersHelper"] as? String == "\(ctx(t).launcher) / -- \(helper) --profile \(p)")
  }

  @Test func aHelperIsOneProgramByAbsolutePathThatIsNotAnInterpreter() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/", o = t.root + "/Opt/example/"
    for i in ["python3", "node", "perl", "sh", "bash"] { #expect(!kept(t, web("\(b + i) \(o)server.py")), "\(i) with a script file") }
    #expect(!kept(t, web("get-token --flag")), "a bare name")
    #expect(!kept(t, web("\(b)helper-link \(o)server.py")), "a link that leads to an interpreter")
    #expect(!kept(t, web("\(b)get-token \(b)sh")), "a shell among its arguments")
  }

  @Test func aHelperInAFolderASessionCanWriteIsRefusedByItsWrittenPathToo() throws {
    let t = try tree()
    defer { t.cleanup() }
    chmod(try t.file("Agent/tok", "#!/bin/sh\n"), 0o755)
    try t.link("Agent/tok-link", to: t.root + "/Bin/get-token")
    #expect(!kept(t, web(t.agent + "/tok")))
    #expect(!kept(t, web(t.agent + "/tok-link")))
  }

  // MARK: review round 1 (#2042): non-ASCII, runner shell lines, a command line in one word, more names

  @Test(arguments: [
    ("npx", ["-c", "id"]), ("npx", ["--call", "id"]), ("npx", ["--call=id"]), ("npm", ["exec", "--call", "id"]), ("npm", ["exec", "-c", "id"]),
    ("npm", ["exec", "--call=id"]), ("pnpm", ["exec", "--shell-mode", "id"]), ("pnpm", ["exec", "-c", "id"]), ("bun", ["exec", "id"]), ("yarn", ["exec", "id"]),
  ] as [(String, [String])]) func aRunnerGivenAShellLineIsRefused(prog: String, args: [String]) throws {
    let t = try tree()
    defer { t.cleanup() }
    #expect(!kept(t, ["command": t.root + "/Bin/" + prog, "args": args]), "\(prog) \(args)")
  }

  @Test func javaWithAnySourceIsRefusedAndWithAJarKept() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/", o = t.root + "/Opt/example/"
    #expect(!kept(t, ["command": b + "java", "args": ["--source", "17", o + "X.java"]]))
    #expect(!kept(t, ["command": b + "java", "args": ["--source=17", o + "X.java"]]))
    #expect(kept(t, ["command": b + "java", "args": ["-jar", o + "server.jar"]]))
  }

  /// the lock refuses a character a shell reads, and judges a relative piece as the path the launcher makes of it (the program starts from "/")
  @Test func anArgumentThatHidesAProgramNameIsRefused() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/"
    let rel = String(t.agent.dropFirst())
    let cases: [(String, [String], [String])] = [
      ("ssh", ["quoted sh"], ["-oProxyCommand='sh' \(rel)/evil", "h"]),
      ("ssh", ["backslash sh"], ["-oProxyCommand=\\sh \(rel)/evil", "h"]),
      ("ssh", ["redirect"], ["-oProxyCommand=sh<\(rel)/evil", "h"]),
      ("ssh", ["semicolon dot"], ["-oProxyCommand=true;. \(rel)/evil", "h"]),
      ("ssh", ["empty quotes"], ["-o", "ProxyCommand=s\"\"h \(rel)/evil", "h"]),
      ("git", ["quoted sshCommand"], ["-c", "core.sshCommand='sh' \(rel)/evil", "fetch", "ssh://h/repo"]),
      ("git", ["alias bang"], ["-c", "alias.x=!'sh' \(rel)/evil", "x"]),
      ("vim", ["quoted bang sh"], ["-c", "'!sh'"]),
      ("runit", ["a glob"], ["--glob=*.md"]),
    ]
    for (prog, label, args) in cases {
      #expect(whyOf(t, ["command": b + prog, "args": args]) == "an argument has a character a shell reads", "\(label)")
    }
    #expect(!kept(t, web("\(b)get-token --x='sh'")))
  }

  @Test func aRelativePieceIsJudgedAsThePathFromSlash() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/"
    let rel = String(t.agent.dropFirst())
    for a in ["ProxyCommand=true \(rel)/evil", "x:\(rel)/evil", "a,\(rel)/evil", "-oProxyCommand=true \(rel)/evil"] {
      #expect(whyOf(t, ["command": b + "ssh", "args": [a, "h"]]) == "an argument is a path where a session can write", "\(a)")
    }
    #expect(!kept(t, ["command": b + "ssh", "args": ["-o", "ProxyCommand=true a/../tmp/evil"]]))
  }

  @Test func plainValuesStayKeptAndTheLetterRIsANameOnlyAsAWholeWord() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/", o = t.root + "/Opt/example/"
    #expect(kept(t, ["command": b + "runit", "args": ["--port=8080", "--log-level=debug", o + "server.js"]]))
    #expect(kept(t, ["command": b + "runit", "args": ["--url=https://x.example/a/b", "@scope/pkg@1.2.3", "--name=a b"]]))
    #expect(kept(t, ["command": b + "npm", "args": ["exec", "--", "some-pkg"]]))
    for a in ["ssh://h/r", "-vr", "--mode=r"] { #expect(kept(t, ["command": b + "runit", "args": [a]]), "\(a)") }
    for a in ["r", "R", b + "r", "--tool=" + b + "r"] { #expect(!kept(t, ["command": b + "runit", "args": [a]]), "\(a)") }
  }

  @Test func aFolderWithASpaceInItsNameIsCheckedLikeAnyOther() throws {
    let t = try tree(spaced: true)
    defer { t.cleanup() }
    try t.link("my link", to: t.agent)
    let b = t.root + "/Bin/", a = t.agent, rel = String(t.agent.dropFirst())
    for w in ["x=\(a)/evil", "x:\(rel)/evil", "-ox=\(a)", "a,/\(a)//evil b", "x=\(t.root)/my link/evil", "x=\(a.lowercased())/evil", "--tool=\(b)r",
      "x:\(a.replacingOccurrences(of: "/", with: String(repeating: "/", count: 200)))/evil", String(repeating: "a ", count: 50_000) + a] {
      #expect(!kept(t, ["command": b + "runit", "args": [w]]), "\(w)")
    }
    for w in ["x=\(a)2/evil", "x:\(rel)-old", "--name=a b", "--tool=\(b)get-token"] { #expect(kept(t, ["command": b + "runit", "args": [w]]), "\(w)") }
  }

  @Test func aHelperInAFolderWithASpaceIsUsedWhenItsPathAloneIsInSingleQuotes() throws {
    let t = try tree(spaced: true)
    defer { t.cleanup() }
    chmod(try t.file("Agent/mine", "#!/bin/sh\n"), 0o755)
    let h = t.root + "/Bin/get-token"
    guard case .ok(let out) = OsSandboxMcpHarden.harden(web("'\(h)' --flag"), ctx(t)) else { Issue.record("refused"); return }
    #expect(ShellLine.split(out["headersHelper"] as? String ?? "") == [ctx(t).launcher, "/", "--", h, "--flag"])
    for w in ["'\(h)';x", "'\(h)' ;x", "'\(h);x'", "'\(h)' '\(h)'", "'\(h)", "'\(h)'-x", "\"\(h)\"", "'\(t.agent)/mine'"] { #expect(!kept(t, web(w)), "\(w)") }
  }
}
