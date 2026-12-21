import Foundation
import Testing

@testable import TalosDesktopCore

/// A locked server's command, and a headersHelper line, may not start another program from their arguments (#2042). The Mac twin of
/// apps/bridge/test/os-sandbox-mcp-wrappers.test.ts; the shared recipe (Tests/Fixtures/os-sandbox) holds the same cases for both sides.
/// Throwaway folders and fake programs; nothing is started.
@Suite("OS sandbox: a command that starts another program")
struct OsSandboxMcpWrappersTests {
  static let programs = ["caffeinate", "arch", "time", "script", "find", "env", "python3", "sh", "perl", "bash", "node", "get-token", "runit",
    "ssh", "git", "vim", "lockf", "leaks", "ssh-agent", "dtrace", "xctrace", "pypy", "pypy3", "pypy3.10", "nu", "xonsh", "elvish", "mksh", "ash", "yash", "r", "Rscript", "java", "jshell",
    "npx", "npm", "pnpm", "bun", "yarn",
  ]

  func tree() throws -> SbxTree {
    let t = try SbxTree()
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

  static let wrappers: [(String, [String])] = [
    ("caffeinate", ["-i"]), ("arch", ["-arm64"]), ("time", ["-p"]), ("script", ["-q", "/dev/null"]), ("find", ["/", "-xdev", "-exec"]), ("env", []),
  ]
  /// what the wrapper is given for a stdio server, then for a helper line (plain words only: a flag or an absolute path)
  func payloads(_ t: SbxTree, helper: Bool) -> [(String, [String])] {
    let b = t.root + "/Bin/", o = t.root + "/Opt/example/"
    return [
      ("python3 -c", [b + "python3", "-c", helper ? "-x" : "import os"]),
      ("sh -c", [b + "sh", "-c", o + "x.sh"]),
      ("perl -e", [b + "perl", "-e", helper ? "-x" : "1"]),
    ]
  }

  @Test(arguments: wrappers.map(\.0)) func aWrapperWithInlineCodeOrAShellBehindItIsRefused(wrapper: String) throws {
    let t = try tree()
    defer { t.cleanup() }
    let pre = Self.wrappers.first { $0.0 == wrapper }?.1 ?? []
    for (label, payload) in payloads(t, helper: false) {
      #expect(!kept(t, ["command": t.root + "/Bin/" + wrapper, "args": pre + payload]), "stdio: \(wrapper) \(label)")
    }
    for (label, payload) in payloads(t, helper: true) {
      #expect(!kept(t, web(([t.root + "/Bin/" + wrapper] + pre + payload).joined(separator: " "))), "headersHelper: \(wrapper) \(label)")
    }
  }

  @Test func theIssuesOwnThreeExamples() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/"
    #expect(!kept(t, ["command": b + "caffeinate", "args": ["-i", b + "python3", "-c", "import os"]]))
    #expect(!kept(t, web("\(b)arch -arm64 \(b)python3 -cx")))
    #expect(!kept(t, web("\(b)arch -arm64 \(b)sh -c \(b)get-token")))
  }

  @Test func anArgumentThatIsAShellAnInterpreterOrAWrapperIsRefusedWhateverTheCommand() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/"
    func run(_ args: [String]) -> [String: Any] { ["command": b + "runit", "args": args] }
    #expect(!kept(t, run([b + "python3", "-c", "x"])))
    #expect(!kept(t, run([b + "sh", "-c", "x"])))
    #expect(!kept(t, run([b + "perl", "-e", "x"])))
    #expect(!kept(t, run(["python3", "-c", "x"])))
    #expect(!kept(t, run([b + "caffeinate"])))
    // a link with a harmless name that leads to an interpreter
    #expect(!kept(t, run([b + "helper-link"])))
    #expect(whyOf(t, run([b + "python3", "-c", "x"])) == "its command starts another program from its arguments")
  }

  @Test func aPlainScriptFlagsAndPathsAreNotOne() throws {
    let t = try tree()
    defer { t.cleanup() }
    let o = t.root + "/Opt/example/"
    #expect(kept(t, ["command": t.root + "/Bin/runit", "args": ["--profile", o + "p.json", o + "server.py"]]))
    // an interpreter as the command, with a script file: rule C is about the arguments
    #expect(kept(t, ["command": t.root + "/Bin/python3", "args": [o + "server.py"]]))
    #expect(kept(t, ["command": t.root + "/Bin/node", "args": [o + "server.py"]]))
  }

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

  static let longS = "\u{017F}"

  @Test func aNameWithACharacterOutsidePlainASCIIIsRefused() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/"
    let s = Self.longS
    #expect(whyOf(t, ["command": b + s + "h", "args": ["-c", "id"]])?.contains("outside plain ASCII") == true)
    #expect(whyOf(t, ["command": b + "o" + s + "a" + s + "cript", "args": ["-e", "x"]])?.contains("outside plain ASCII") == true)
    #expect(whyOf(t, ["command": b + "runit", "args": [b + s + "h"]])?.contains("outside plain ASCII") == true)
    #expect(whyOf(t, ["command": b + "runit", "args": ["--name=caf\u{00E9}"]])?.contains("outside plain ASCII") == true)
    #expect(whyOf(t, web("\(b + s)h -c \(b)get-token"))?.contains("outside plain ASCII") == true)
    #expect(whyOf(t, web("\(b)get-token --x=\(s)"))?.contains("outside plain ASCII") == true)
  }

  @Test(arguments: [
    ("npx", ["-c", "id"]), ("npx", ["--call", "id"]), ("npx", ["--call=id"]), ("npm", ["exec", "--call", "id"]), ("npm", ["exec", "-c", "id"]),
    ("npm", ["exec", "--call=id"]), ("pnpm", ["exec", "--shell-mode", "id"]), ("pnpm", ["exec", "-c", "id"]), ("bun", ["exec", "id"]), ("yarn", ["exec", "id"]),
  ] as [(String, [String])]) func aRunnerGivenAShellLineIsRefused(prog: String, args: [String]) throws {
    let t = try tree()
    defer { t.cleanup() }
    #expect(!kept(t, ["command": t.root + "/Bin/" + prog, "args": args]), "\(prog) \(args)")
  }

  @Test func npmExecAndPnpmExecWithAPackageAreStillKept() throws {
    let t = try tree()
    defer { t.cleanup() }
    #expect(kept(t, ["command": t.root + "/Bin/npm", "args": ["exec", "--", "some-pkg"]]))
    #expect(kept(t, ["command": t.root + "/Bin/pnpm", "args": ["exec", "some-pkg"]]))
  }

  @Test func aCommandLineInsideOneWordIsReadPieceByPiece() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/"
    let evil = "sh \(t.agent)/evil"
    #expect(!kept(t, ["command": b + "ssh", "args": ["-o", "ProxyCommand=" + evil, "h"]]))
    #expect(!kept(t, ["command": b + "git", "args": ["-c", "core.sshCommand=" + evil, "ls-remote", "ssh://h/r"]]))
    #expect(!kept(t, ["command": b + "lockf", "args": ["/tmp/l", evil]]))
    #expect(!kept(t, ["command": b + "ssh", "args": ["-oProxyCommand=python3 -c import_os", "h"]]))
    #expect(!kept(t, ["command": b + "runit", "args": ["a,b:python3"]]))
    #expect(!kept(t, ["command": b + "runit", "args": ["-cpython3"]]))
    for a in ["ProxyCommand=\(t.agent)/evil", "a:\(t.agent)/evil", "a,\(t.agent)/evil", "x \(t.agent)/evil"] {
      #expect(whyOf(t, ["command": b + "runit", "args": ["-o", a]]) == "an argument is a path where a session can write", "\(a)")
    }
    #expect(!kept(t, web("\(b)get-token --opt=sh")))
    #expect(!kept(t, web("\(b)get-token -cpython3")))
    #expect(!kept(t, web("\(b)get-token --opt=\(t.agent)/evil")))
  }

  @Test func plainFlagsValuesAndScriptPathsStayKept() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/", o = t.root + "/Opt/example/"
    #expect(kept(t, ["command": b + "runit", "args": ["--port=8080", "--log-level=debug", o + "server.py"]]))
    #expect(kept(t, ["command": b + "runit", "args": ["--profile=" + o + "p.json", "--list=a,b,c", "-p8080"]]))
    #expect(kept(t, web("\(b)get-token --port=8080")))
  }

  @Test(arguments: ["lockf", "leaks", "ssh-agent", "dtrace", "xctrace"]) func anAddedWrapperIsRefusedAsACommandAndAsAHelper(w: String) throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/"
    #expect(whyOf(t, ["command": b + w, "args": ["/tmp/l", "nu", "-c", "id"]]) == "its command starts another program from its arguments")
    #expect(whyOf(t, ["command": b + w, "args": ["--version"]]) == "its command starts another program from its arguments")
    #expect(!kept(t, web("\(b + w) /tmp/l --shell=sh")))
  }

  @Test(arguments: ["nu", "xonsh", "elvish", "mksh", "ash", "yash"]) func anAddedShellIsRefused(s: String) throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/", o = t.root + "/Opt/example/"
    #expect(whyOf(t, ["command": b + s, "args": ["-c", "id"]]) == "its command is a shell run on a line of text")
    #expect(!kept(t, ["command": b + "runit", "args": [b + s]]))
    #expect(!kept(t, web("\(b + s) \(o)server.py")))
  }

  @Test(arguments: ["pypy", "pypy3", "pypy3.10"]) func pypyIsReadLikePython(py: String) throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/", o = t.root + "/Opt/example/"
    #expect(!kept(t, ["command": b + py, "args": ["-c", "1"]]))
    #expect(kept(t, ["command": b + py, "args": [o + "server.py"]]))
    #expect(!kept(t, ["command": b + "runit", "args": [b + py]]))
    #expect(!kept(t, web("\(b + py) \(o)server.py")))
  }

  @Test(arguments: ["r", "Rscript", "java", "jshell"]) func anAddedInterpreterIsRefusedAsAnArgumentAndAsAHelper(i: String) throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/", o = t.root + "/Opt/example/"
    #expect(!kept(t, ["command": b + "runit", "args": [b + i]]))
    #expect(!kept(t, ["command": b + "runit", "args": [i]]))
    #expect(!kept(t, web("\(b + i) \(o)server.py")))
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

  /// a whole stdio argument that is a plain https address is read anyway (none of its characters hides a name); every other rule still runs on it
  @Test func aPlainHttpsAddressArgumentIsKeptAndTheOtherRulesStillRun() throws {
    let t = try tree()
    defer { t.cleanup() }
    let b = t.root + "/Bin/"
    let shell = "an argument has a character a shell reads"
    for url in ["https://host/mcp?x=1", "https://h.example:8443/a/b?k=v#f", "https://h/%40scope/pkg", "https://host"] {
      #expect(kept(t, ["command": b + "runit", "args": [url]]), "\(url)")
    }
    #expect(kept(t, ["command": b + "npx", "args": ["-y", "mcp-remote", "https://host/mcp?x=1"]]))
    let bad: [(String, String)] = [
      ("an ampersand", "https://host/x?a=1&b=2"), ("a tilde", "https://host/~x"), ("a star", "https://host/x*"),
      ("a semicolon", "https://host/x;sh"), ("a pipe", "https://host/x|sh"), ("a less-than", "https://host/x<sh"), ("a greater-than", "https://host/x>y"), ("a backtick", "https://host/x`sh`"), ("a bang", "https://host/x!"),
      ("a paren", "https://host/x(1)"), ("a brace", "https://host/x{1}"), ("a bracket", "https://host/x[1]"),
      ("a single quote", "https://host/x'sh'"), ("a double quote", "https://host/x\"sh\""), ("a backslash", "https://host/x\\sh"),
      ("a newline", "https://host/x\nsh"), ("a trailing newline", "https://host/x?y\n"), ("a carriage return", "https://host/x?y\r"),
      ("http", "http://host/x?y=1"), ("capital scheme", "HTTPS://host/x?y"), ("file scheme", "file:///x?y"), ("a leading space", " https://host/x?y"),
      ("not the whole argument", "--url=https://host/x?y"), ("a user in the address", "https://u@host/x?y"), ("a port too long", "https://host:123456/x?y"),
    ]
    for (label, url) in bad { #expect(whyOf(t, ["command": b + "runit", "args": [url]]) == shell, "\(label)") }
    // a dollar is refused before the stdio rules
    #expect(whyOf(t, ["command": b + "runit", "args": ["https://host/x?a=$b"]]) == "it holds a \"$\" that Talos cannot fill in")
    // a space is no shell character: the address is not exempt, so the piece rules read its words
    #expect(whyOf(t, ["command": b + "runit", "args": ["https://host/x sh"]]) == "its command starts another program from its arguments")
    #expect(kept(t, ["command": b + "runit", "args": ["https://host/x y"]]))
    #expect(whyOf(t, ["command": b + "runit", "args": ["https://host/x?y=1\u{00E9}"]]) == "an argument has a character outside plain ASCII")
    // the other rules still run: a shell given an address as its line of text, and a . or .. part
    #expect(whyOf(t, ["command": b + "sh", "args": ["-c", "https://host/x?y=1"]]) == "its command is a shell run on a line of text")
    #expect(!kept(t, ["command": b + "runit", "args": ["https://host/a/../b?y=1"]]))
    // a headersHelper line is not exempt
    #expect(!kept(t, web("\(b)get-token https://host/x?y=1")))
  }
}
