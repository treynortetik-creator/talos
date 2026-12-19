import Foundation
import Testing

@testable import TalosDesktopCore

/// The rules Titan's review added to the locked MCP file, one behaviour to a test (the Mac twin of apps/bridge/test/os-sandbox-mcp-harden.test.ts and
/// os-sandbox-session-mcp.test.ts). The shared recipe and golden cover the same cases byte for byte (OsSandboxParityTests); a test here says which rule broke.
/// Every test builds a tree of its own under the test temp folder and removes only that tree.
@Suite("OS sandbox: the locked MCP file, the review's rules")
struct OsSandboxMcpReviewTests {
  static let programs = ["npx", "uvx", "bunx", "pnpx", "node", "npm", "pnpm", "yarn", "uv", "pipx", "python3", "python", "perl", "ruby", "php", "awk", "deno", "bun", "bash", "env", "serverbin", "lua"]

  func tree(_ userConfig: String = "{}") throws -> SbxTree {
    let t = try SbxTree()
    try t.talosBridge()
    try FileManager.default.createDirectory(atPath: t.root + "/TalosHome", withIntermediateDirectories: true)
    for n in Self.programs { chmod(try t.file("Bin/" + n, "#!/bin/sh\n"), 0o755) }
    try t.file("Agent/.mcp.json", """
      {"mcpServers":{"talos-app":{"command":"\(t.root)/Bun/bin/bun","args":["--no-env-file","--config=\(t.root)/Clone/apps/bridge/bunfig.toml","\(t.root)/Clone/apps/bridge/src/server.ts"],"env":{"TALOS_APP_HOME":"\(t.root)/TalosHome","TALOS_AGENT_DIR":"\(t.root)/Agent"}}}}
      """)
    try t.file("UserHome/.claude.json", userConfig.replacingOccurrences(of: "{ROOT}", with: t.root))
    return t
  }

  func env(_ t: SbxTree) -> [String: String] { ["PATH": t.root + "/Bin", "HOME": t.root + "/UserHome"] }

  /// The checks' context, with `writable` the folders a session can write (by real path).
  func ctx(_ t: SbxTree, writable: [String]) -> OsSandboxMcpHarden.Context {
    OsSandboxMcpHarden.Context(
      writable: writable, env: env(t), userHome: t.root + "/UserHome", launcher: t.root + "/TalosHome/guards/mcp-launch.sh",
      mcpCwd: OsSandboxMcpHarden.mcpCwd, caches: OsSandboxMcpHarden.ownerCacheEnv(base: env(t), userHome: t.root + "/UserHome", writable: writable))
  }

  /// The `why` of a refused entry, nil when it passes.
  func why(_ t: SbxTree, _ def: [String: Any], writable: [String]? = nil) -> String? {
    if case .why(let w) = OsSandboxMcpHarden.harden(def, ctx(t, writable: writable ?? [t.agent])) { return w }
    return nil
  }

  func plan(_ t: SbxTree, folder: String? = nil, folders: [String]? = nil, writable: [String] = []) -> OsSandboxMcp.ThreadPlanned {
    OsSandboxMcp.planThread(
      .init(
        context: .init(talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: folder ?? t.agent, env: env(t), writableRoots: writable, folders: folders),
        agentDir: t.agent, claudeDir: t.root + "/UserHome/.claude", threadId: "T1", allow: nil, loadsProject: true, trusted: t.trusted, managedDir: nil),
      dry: true)
  }

  func planMain(_ t: SbxTree, writable: [String] = []) -> OsSandboxMcp.Planned {
    OsSandboxMcp.planMain(
      .init(
        context: .init(talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: t.agent, env: env(t), writableRoots: writable),
        claudeDir: t.root + "/UserHome/.claude", trusted: t.trusted, managedDir: nil),
      dry: true)
  }

  func names(_ r: OsSandboxMcp.ThreadPlanned) throws -> (kept: Set<String>, left: [String]) {
    guard case .plan(let p) = r else { throw Refused(line: "\(r)") }
    let o = try #require(try JSONSerialization.jsonObject(with: p.configJSON) as? [String: Any])
    return (Set((o["mcpServers"] as? [String: Any] ?? [:]).keys), p.leftOut.map(\.name).sorted())
  }

  struct Refused: Error { let line: String }

  // MARK: inline code and python -m

  /// A program that runs code written in its own arguments is as good as a file the entry names: every interpreter's inline flag is refused, in a cluster too.
  @Test(arguments: [
    ("node", ["-e", "1"]), ("node", ["-pe", "1"]), ("node", ["--eval=1"]), ("node", ["-p", "1"]), ("bun", ["-e", "1"]),
    ("python3", ["-c", "1"]), ("python3", ["-Ic", "1"]), ("python", ["-uc", "1"]),
    ("perl", ["-e", "1"]), ("perl", ["-Mx", "-E", "1"]), ("ruby", ["-e", "1"]), ("php", ["-r", "1"]), ("deno", ["eval", "1"]), ("awk", ["BEGIN{}"]),
  ] as [(String, [String])])
  func anInlineCodeFlagIsRefused(program: String, args: [String]) throws {
    let t = try tree()
    defer { t.cleanup() }
    let w = why(t, ["command": program, "args": args, "env": ["API_KEY": "s3cret-inline"]])
    #expect(w != nil, "\(program) \(args) passed")
    #expect(w?.contains("s3cret") != true, "no value in the reason: \(String(describing: w))")
    // the same program with a plain script path is judged by where the script is, not refused for being an interpreter
    if program != "awk" { #expect(why(t, ["command": program, "args": ["/opt/tool/x.js"]]) == nil, "\(program) with a script") }
  }

  /// `python -m` is found the way python reads its options: the module is the rest of the cluster, else the next word; a value flag swallows its word.
  @Test func theModuleOfAPythonCommandLineIsFoundInShortFlagClusters() {
    typealias H = OsSandboxMcpHarden
    #expect(H.pythonModule(["-m", "tmp.X"]) == "tmp.X")
    #expect(H.pythonModule(["-mtmp.X"]) == "tmp.X")
    #expect(H.pythonModule(["-um", "tmp.X"]) == "tmp.X")
    #expect(H.pythonModule(["-Im", "tmp.X"]) == "tmp.X")
    #expect(H.pythonModule(["-umtmp.X"]) == "tmp.X")
    #expect(H.pythonModule(["-B", "-m", "a.b"]) == "a.b")
    #expect(H.pythonModule(["-m"]) == "", "-m with no module is the empty one")
    #expect(H.pythonModule(["-W", "m", "x.py"]) == nil, "the value of -W is not a module")
    #expect(H.pythonModule(["-X", "dev", "-m", "a"]) == "a")
    #expect(H.pythonModule(["-c", "m"]) == nil)
    #expect(H.pythonModule(["x.py", "-m", "a"]) == nil, "the first word that is not an option ends the options")
    #expect(H.pythonModule(["--", "-m", "a"]) == nil)
    #expect(H.pythonModule(["--check-hash-based-pycs", "always", "-m", "a"]) == nil, "a long flag is skipped, and its word is the script")
    #expect(H.pythonModule([]) == nil)
  }

  /// `python -m tmp.x` imports from "/": a top-level folder that holds a folder a session can write makes the module theirs.
  @Test func aPythonModuleUnderATopLevelFolderThatHoldsAWritableFolderIsRefused() throws {
    let t = try tree()
    defer { t.cleanup() }
    // the writable folder is the root's own real parent chain: its first component is the top-level folder the module would start with
    let top = String(t.root.split(separator: "/", omittingEmptySubsequences: true).first ?? "")
    #expect(!top.isEmpty)
    for form in [["-m", "\(top).x"], ["-m\(top)"], ["-um", "\(top).y.z"]] {
      let w = why(t, ["command": "python3", "args": form], writable: [t.agent])
      #expect(w?.contains("-m module") == true, "\(form): \(String(describing: w))")
    }
    #expect(why(t, ["command": "python3", "args": ["-m", "no_such_top_level_folder.x"]], writable: [t.agent]) == nil)
    #expect(why(t, ["command": "python3", "args": ["-m", ""]], writable: [t.agent]) != nil, "the empty module is the root itself")
  }

  // MARK: relative paths are judged from "/"

  @Test func aBareRelativeScriptADotOrADotDotAreRefused() throws {
    let t = try tree()
    defer { t.cleanup() }
    for a in ["server.py", "run.sh", "x.js", "x.mjs", "x.ts", "tool.rb", ".", "..", "-C..", "--dir=..", "--dir=.", "a/../b", "./x", "../x", "~/a/../b", "-C../x"] {
      #expect(why(t, ["command": "node", "args": [a]]) != nil, "\(a) passed")
    }
    // an absolute script is judged by where it is, a bare word that is no script is just a word
    #expect(why(t, ["command": "node", "args": ["/opt/tool/server.js", "serve", "--port=3000", "https://example.com/a/b"]]) == nil)
  }

  /// A relative path resolves from "/": judged as "/" + path, so `private/tmp/x` is inside /private/tmp.
  @Test func aRelativePathIsJudgedFromTheRoot() throws {
    let t = try tree()
    defer { t.cleanup() }
    let tmp = try TestTempReal.tmp()
    let rel = String(tmp.dropFirst()) + "/x"
    #expect(why(t, ["command": "node", "args": ["--data", "plain"]], writable: [tmp]) == nil, "a lone word is not a path")
    #expect(why(t, ["command": "node", "args": [rel]], writable: [tmp]) == "an argument is a path where a session can write", "private/tmp/x is /private/tmp/x from /")
    #expect(why(t, ["command": "node", "args": ["--out=" + rel]], writable: [tmp]) == "an argument is a path where a session can write")
    #expect(why(t, ["command": "node", "args": [rel + "/y"]], writable: [tmp]) == "an argument is a path where a session can write")
    #expect(why(t, ["command": "node", "args": ["opt/y/z"]], writable: [tmp]) == nil, "outside every writable folder: allowed")
  }

  // MARK: real path against written path

  /// The launcher is given the program's REAL path (a path through links could be re-pointed by a session); a command that is a link kept in a folder a
  /// session can write is refused by the path as written, though what it leads to is safe.
  @Test func theProgramIsPassedAsItsRealPathAndALinkKeptInAWritableFolderIsRefused() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.link("Links/node", to: t.root + "/Bin/node")
    guard case .ok(let d) = OsSandboxMcpHarden.harden(["command": t.root + "/Links/node", "args": ["/opt/x.js"]], ctx(t, writable: [t.agent])) else { Issue.record("refused"); return }
    #expect(d["args"] as? [String] == ["/", "--", t.root + "/Bin/node", "/opt/x.js"], "\(String(describing: d["args"]))")
    try t.link("Agent/node", to: t.root + "/Bin/node")
    #expect(why(t, ["command": t.root + "/Agent/node"]) == "its command is a file a session can write")
    // a path that leads into a writable folder is judged by where it leads
    try t.file("Agent/prog", "#!/bin/sh\n")
    chmod(t.agent + "/prog", 0o755)
    try t.link("Links/prog", to: t.agent + "/prog")
    #expect(why(t, ["command": t.root + "/Links/prog"]) == "its command is a file a session can write")
  }

  // MARK: headersHelper

  @Test func aHeadersHelperMustBeAbsoluteWithNoRunnersAndNoModule() throws {
    let t = try tree()
    defer { t.cleanup() }
    func helper(_ line: Any) -> String? { why(t, ["type": "http", "url": "https://example.com/m", "headersHelper": line]) }
    #expect(helper(t.root + "/Bin/serverbin") == nil)
    #expect(helper(t.root + "/Bin/serverbin /opt/x --flag") == nil)
    #expect(helper("serverbin") == "its headersHelper is not a program a session cannot write", "a bare name is not looked up on the PATH (#2042)")
    #expect(helper(t.root + "/Bin/npx pkg") == "its headersHelper starts a runner")
    #expect(helper(t.root + "/Bin/uvx pkg") == "its headersHelper starts a runner")
    // an interpreter is no helper at all (#2042): a module and a script file are refused alike
    #expect(helper(t.root + "/Bin/python3 -m tmp.x") == "its headersHelper starts another program")
    #expect(helper(t.root + "/Bin/python3 -um tmp.x") == "its headersHelper starts another program")
    #expect(helper(t.root + "/Bin/serverbin -m x") == "its headersHelper runs a module")
    #expect(helper(t.root + "/Bin/serverbin script.py")?.contains("not an absolute path or a flag") == true, "a relative word is the session's file")
    #expect(helper(t.root + "/Bin/node -e 1") == "its headersHelper starts another program")
    #expect(helper(t.root + "/Bin/bash x") == "its headersHelper starts another program")
    #expect(helper("x.sh") == "its headersHelper is not a program a session cannot write")
    #expect(helper("a b; c") == "its headersHelper is not a plain command")
    #expect(helper(7) == "its headersHelper is not a plain command")
    let ok = OsSandboxMcpHarden.harden(["type": "sse", "url": "https://example.com/m", "headersHelper": t.root + "/Bin/serverbin /opt/x"], ctx(t, writable: [t.agent]))
    guard case .ok(let d) = ok else { Issue.record("refused"); return }
    // run through Talos's launcher (so it gets the pinned TMPDIR), the program written as its real path
    #expect(d["headersHelper"] as? String == t.root + "/TalosHome/guards/mcp-launch.sh / -- " + (t.root + "/Bin/serverbin") + " /opt/x", "\(String(describing: d["headersHelper"]))")
  }

  // MARK: ${VAR:-default}

  @Test func aDefaultThatHoldsADollarIsRefusedAndNeverFilledIn() {
    typealias H = OsSandboxMcpHarden
    guard case .why(let a) = H.expandVars("${A:-$B}", env: ["A": "set", "B": "x"]) else { Issue.record("filled"); return }
    #expect(a == "its default for A holds a \"$\"", "even when A is set: the default could be read as another variable")
    guard case .why(let b) = H.expandVars("${NOPE}", env: [:]) else { Issue.record("filled"); return }
    #expect(b == "it names NOPE, which is not set")
    guard case .value(let c) = H.expandVars("${A:-}/${B:-d}", env: ["A": "a"]) else { Issue.record("refused"); return }
    #expect(c == "a/d")
  }

  // MARK: the file text

  /// The text is JSON.stringify's: keys by UTF-16 code unit ("10" before "9"), a "/" and non-ASCII as they are, control characters escaped, two spaces, a newline.
  @Test func theFileTextIsTheCanonicalJsonStringifyForm() {
    let text = OsSandboxMcp.canonicalText([
      "b": ["9": 1, "10": [], "é": "ü/\u{1}\"\\\n", "z": [String: Any](), "a": [true, NSNull(), 1.5, 2, "x"]] as [String: Any], "a": "😀",
    ])
    let want = """
      {
        "a": "😀",
        "b": {
          "10": [],
          "9": 1,
          "a": [
            true,
            null,
            1.5,
            2,
            "x"
          ],
          "z": {},
          "é": "ü/\\u0001\\"\\\\\\n"
        }
      }

      """
    #expect(text == want, "\n\(text)")
  }

  // MARK: writable = every session's folder + temp

  /// A server whose program sits in a folder another session can write is left out, with the agent folder and every configured thread folder counted.
  @Test func writableIsEverySessionsFolderAndAServerInOneOfThemIsLeftOut() throws {
    let t = try tree(#"{"mcpServers":{"inOther":{"command":"node","args":["{ROOT}/Other/srv.js"]},"inAgent":{"command":"node","args":["{ROOT}/Agent/srv.js"]},"outside":{"command":"node","args":["{ROOT}/Safe/srv.js"]}}}"#)
    defer { t.cleanup() }
    for d in ["Other", "Safe", "Proj"] { try t.file(d + "/srv.js", "1\n") }
    try t.file("Agent/srv.js", "1\n")
    // a thread in Proj: the agent folder is another session's folder, so a server in it is left out; Other is a configured folder
    let r = try names(plan(t, folder: t.root + "/Proj", folders: [t.root + "/Other"]))
    #expect(r.left == ["inAgent", "inOther"], "\(r)")
    #expect(r.kept == ["outside", "talos-app"], "\(r)")
    // with no other folder configured, only the agent folder's server is out
    #expect(try names(plan(t, folder: t.root + "/Proj")).left == ["inAgent"])
    // a link into a writable folder counts by where it leads
    try t.link("Safe/link.js", to: t.root + "/Other/srv.js")
    try t.file("UserHome/.claude.json", #"{"mcpServers":{"viaLink":{"command":"node","args":["\#(t.root)/Safe/link.js"]}}}"#)
    #expect(try names(plan(t, folder: t.root + "/Proj", folders: [t.root + "/Other"])).left == ["viaLink"])
  }

  /// Main counts the folders config.json gives its threads (an absolute `session_opts.cwd`); a relative one and a thread with none count for nothing.
  @Test func mainReadsTheConfiguredThreadFoldersFromConfigJson() throws {
    let t = try tree(#"{"mcpServers":{"inThread":{"command":"node","args":["{ROOT}/Work/srv.js"]},"inRel":{"command":"node","args":["{ROOT}/Rel/srv.js"]},"outside":{"command":"node","args":["{ROOT}/Safe/srv.js"]}}}"#)
    defer { t.cleanup() }
    for d in ["Work", "Rel", "Safe"] { try t.file(d + "/srv.js", "1\n") }
    func left() throws -> [String] {
      guard case .plan(let p) = planMain(t) else { throw Refused(line: "refused") }
      return p.leftOut.map(\.name).sorted()
    }
    #expect(try left() == [], "no config.json: no folders")
    try t.file("TalosHome/config.json", #"{"threads":[{"id":"a","session_opts":{"cwd":"\#(t.root)/Work"}},{"id":"b","session_opts":{"cwd":"Rel"}},{"id":"c"},7,null]}"#)
    #expect(try left() == ["inThread"])
    try t.file("TalosHome/config.json", "{}")
    #expect(try left() == [], "a config with no threads has no folders")
    try t.file("TalosHome/config.json", "null")
    #expect(try left() == [], "a value that holds no threads holds no folders")
  }

  /// A config.json Talos cannot read is never "no folders": Main refuses with the first owner line only.
  @Test(arguments: ["{ nope", "", "[1,", "\u{FEFF}{\"threads\":["]) func aConfigJsonThatCannotBeReadRefusesMainWithLineOne(text: String) throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("TalosHome/config.json", text)
    guard case .refused(let why) = planMain(t) else { Issue.record("a config that cannot be read was taken as no folders"); return }
    #expect(why == "config.json cannot be read, so Talos cannot tell which folders other sessions can write and the extra lock cannot start Main; fix config.json, then start again")
  }

  @Test func aConfigJsonThatIsAFolderRefusesMainToo() throws {
    let t = try tree()
    defer { t.cleanup() }
    try FileManager.default.createDirectory(atPath: t.root + "/TalosHome/config.json", withIntermediateDirectories: true)
    guard case .refused(let why) = planMain(t) else { Issue.record("a folder at config.json was taken as no folders"); return }
    #expect(why.hasPrefix("config.json cannot be read, so Talos cannot tell which folders"), "\(why)")
  }

  // MARK: liveClash

  /// A thread folder added after other sessions started: a server another live session runs that sits inside a folder this thread can write.
  @Test func aThreadStartChecksTheServerPathsOfTheLiveSessions() throws {
    let t = try tree(#"{"mcpServers":{"mine":{"command":"node","args":["{ROOT}/Safe/mine.js"]}}}"#)
    defer { t.cleanup() }
    try t.file("Safe/mine.js", "1\n")
    try t.file("Proj/tool.js", "1\n")
    let line = "the MCP server planned that Main runs is inside a folder this thread can write; move the thread's folder or that server, then start again"
    let launcher = t.root + "/TalosHome/guards/mcp-launch.sh"
    // Main's planned file runs a program inside Proj, which this thread can write
    try t.file("TalosHome/guards/main-mcp.json", #"{"mcpServers":{"planned":{"command":"\#(launcher)","args":["/","--","\#(t.root)/Bin/node","\#(t.root)/Proj/tool.js"],"env":{"A_TOKEN":"s3cret-live"}},"talos-app":{"command":"\#(t.root)/Proj/ignored"}}}"#)
    guard case .refused(let why) = plan(t, folder: t.root + "/Proj", folders: [t.root + "/Proj"]) else { Issue.record("the clash was missed"); return }
    #expect(why == line, "\(why)")
    #expect(!why.contains("s3cret") && !why.contains("tool.js"), "the line names the server and the session, never a command")
    // a thread folder that holds nothing of Main's: fine; the server named talos-app is never judged
    try t.file("Free/keep", "x")
    #expect(try names(plan(t, folder: t.root + "/Free", folders: [t.root + "/Free"])).kept.contains("mine"))
    // another configured thread's file counts too, by the thread's id; the thread's own file does not
    try FileManager.default.removeItem(atPath: t.root + "/TalosHome/guards/main-mcp.json")
    try t.file("TalosHome/config.json", #"{"threads":[{"id":"T1"},{"id":"other"},{"id":"../escape"},{"id":"x y"}]}"#)
    let planned = #"{"mcpServers":{"planned":{"headersHelper":"\#(t.root)/Proj/helper --x=\#(t.root)/Proj/y","type":"http","url":"https://example.com"}}}"#
    try t.file("TalosHome/guards/worker-mcp/T1.json", planned)
    #expect(try names(plan(t, folder: t.root + "/Proj", folders: [t.root + "/Proj"])).kept.contains("mine"), "its own file is not another session's")
    try t.file("TalosHome/guards/worker-mcp/other.json", planned)
    guard case .refused(let why2) = plan(t, folder: t.root + "/Proj", folders: [t.root + "/Proj"]) else { Issue.record("a thread's file was not read"); return }
    #expect(why2 == "the MCP server planned that thread other runs is inside a folder this thread can write; move the thread's folder or that server, then start again", "\(why2)")
    // a path whose folder is a link into the thread's folder counts, though the file is not there yet
    try t.link("Elsewhere", to: t.root + "/Proj")
    try t.file("TalosHome/guards/worker-mcp/other.json", #"{"mcpServers":{"planned":{"command":"\#(launcher)","args":["/","--","\#(t.root)/Elsewhere/not-yet"]}}}"#)
    guard case .refused = plan(t, folder: t.root + "/Proj", folders: [t.root + "/Proj"]) else { Issue.record("a link into the folder was missed"); return }
  }

  /// Main's locked file as the lock writes the Nyx entry: the helper's words joined by a plain space, a word with a space in single quotes.
  func nyxMainFile(_ t: SbxTree, bridge: String, line: String? = nil) throws {
    let helper = line ?? "\(t.root)/TalosHome/guards/mcp-launch.sh / -- \(t.root)/Bin/bun --no-env-file '--config=\(bridge)/bunfig.toml' '\(bridge)/src/nyx-agents/header-helper.ts' --home \(t.root)/TalosHome --agent main"
    let body = try JSONSerialization.data(withJSONObject: ["mcpServers": ["talos-nyx": ["type": "http", "url": "https://nyx.example.com/mcp", "headersHelper": helper]]])
    try t.file("TalosHome/guards/main-mcp.json", String(decoding: body, as: UTF8.self))
  }

  /// A quoted word with a space is read back whole: a thread whose folder holds the bridge folder is a clash. Read with a whitespace split the paths fall apart
  /// ("/tmp/Code" and "Dir/talos/...") and nothing is inside the folder.
  @Test func aQuotedWordWithASpaceIsReadBackWholeByTheLiveClashCheck() throws {
    let t = try tree()
    defer { t.cleanup() }
    let proj = t.root + "/Code Dir"
    let bridge = proj + "/talos/apps/bridge"
    try t.file("Code Dir/talos/apps/bridge/src/nyx-agents/header-helper.ts", "1\n")
    try t.file("Free/keep", "x")
    try nyxMainFile(t, bridge: bridge)
    guard case .refused(let why) = plan(t, folder: proj, folders: [proj]) else { Issue.record("the quoted path was read as pieces and the clash was missed"); return }
    #expect(why == "the MCP server talos-nyx that Main runs is inside a folder this thread can write; move the thread's folder or that server, then start again", "\(why)")
    #expect(!why.contains("header-helper"), "the line names the server and the session, never a command")
    #expect(try names(plan(t, folder: t.root + "/Free", folders: [t.root + "/Free"])).kept.contains("talos-app"), "a thread folder that holds nothing of Main's is fine")
  }

  /// A headersHelper line Talos did not write cannot be judged: the start is refused, never read as no paths.
  @Test func aHeadersHelperLineTalosDidNotWriteRefusesTheThreadStart() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("Free/keep", "x")
    let bridge = t.root + "/elsewhere/bridge"
    for line in ["\(t.root)/Bin/bun 'unclosed \(bridge)/x", "\(t.root)/Bin/bun a'b c'", "\(t.root)/Bin/bun \"\(bridge)/x y\"", "\(t.root)/Bin/bun \(bridge)/x\\ y", "\(t.root)/Bin/bun  \(bridge)/x"] {
      try nyxMainFile(t, bridge: bridge, line: line)
      guard case .refused(let why) = plan(t, folder: t.root + "/Free", folders: [t.root + "/Free"]) else { Issue.record("\(line) was read as no paths"); continue }
      #expect(why.contains("talos-nyx") && why.contains("command line Talos cannot read"), "\(why)")
    }
  }

  /// #2038: a live session's locked file that is there but cannot be parsed or read refuses the start; one that is not there (its session ended) is skipped.
  @Test func aLockedFileThatIsThereButCannotBeReadRefusesTheThreadStartAndOneThatIsGoneIsSkipped() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("Free/keep", "x")
    let free = t.root + "/Free"
    let main = t.root + "/TalosHome/guards/main-mcp.json"
    for text in ["{ nope", "", "null", "[]", "\"x\"", "{\"mcpServers\":\"x\"}", "{\"mcpServers\":null}", "{\"mcpServers\":[]}"] {
      try t.file("TalosHome/guards/main-mcp.json", text)
      guard case .refused(let why) = plan(t, folder: free, folders: [free]) else { Issue.record("\(text.debugDescription) was skipped"); continue }
      #expect(why.contains("locked MCP file that Main runs cannot be read"), "\(why)")
    }
    // a folder in the file's place exists but cannot be read
    try FileManager.default.removeItem(atPath: main)
    try FileManager.default.createDirectory(atPath: main, withIntermediateDirectories: false)
    guard case .refused(let why) = plan(t, folder: free, folders: [free]) else { Issue.record("a folder in the file's place was skipped"); return }
    #expect(why.contains("locked MCP file that Main runs cannot be read"), "\(why)")
    // a configured thread's file
    try FileManager.default.removeItem(atPath: main)
    try t.file("TalosHome/config.json", #"{"threads":[{"id":"other"}]}"#)
    try t.file("TalosHome/guards/worker-mcp/other.json", "{ nope")
    guard case .refused(let why2) = plan(t, folder: free, folders: [free]) else { Issue.record("a thread's unparseable file was skipped"); return }
    #expect(why2.contains("locked MCP file that thread other runs cannot be read"), "\(why2)")
    // files that are gone are skipped
    try FileManager.default.removeItem(atPath: t.root + "/TalosHome/guards/worker-mcp/other.json")
    #expect(try names(plan(t, folder: free, folders: [free])).kept.contains("talos-app"))
  }

  /// With a config.json that cannot be read Talos cannot tell which sessions are running: the thread refuses with line two; with none there, only Main counts.
  @Test func aThreadStartWithAConfigJsonThatCannotBeReadRefusesWithLineTwo() throws {
    let t = try tree()
    defer { t.cleanup() }
    #expect(try names(plan(t)).kept == ["talos-app"], "no config.json: only Main, and it has no file yet")
    let line = "config.json cannot be read, so Talos cannot tell which sessions are running and the extra lock cannot start this thread; fix config.json, then start again"
    for text in ["{ nope", "", "null"] {
      try t.file("TalosHome/config.json", text)
      guard case .refused(let why) = plan(t) else { Issue.record("\(text.debugDescription) was taken as no sessions"); continue }
      #expect(why == line)
    }
    try t.file("TalosHome/config.json", "{}")
    #expect(try names(plan(t)).kept == ["talos-app"])
  }

  // MARK: approvals and denies

  /// A `.mcp.json` in a folder a session can write is not read (a parent of the session's folder that another session works in); with no session there it is
  /// read; the session's own top-level file is the one exception.
  @Test func aProjectFileInAFolderAnotherSessionWritesIsLeftOutAndNamed() throws {
    let t = try tree()
    defer { t.cleanup() }
    try t.file("Proj/.mcp.json", #"{"mcpServers":{"planted":{"command":"node","args":["/opt/x.js"]}}}"#)
    try t.file("Proj/child/keep", "x")
    try t.file("UserHome/.claude/settings.json", #"{"enableAllProjectMcpServers":true}"#)
    let child = t.root + "/Proj/child"
    let r = try names(plan(t, folder: child, folders: [t.root + "/Proj"]))
    #expect(!r.kept.contains("planted") && r.left == ["planted"], "\(r)")
    let alone = try names(plan(t, folder: child))
    #expect(alone.kept.contains("planted") && alone.left.isEmpty, "no session works in Proj: the parent file is read: \(alone)")
    // the session's own top-level file is read (the sandbox keeps it unwritable) while no other session's folder holds it
    try FileManager.default.removeItem(atPath: t.root + "/Proj/.mcp.json")
    try t.file("Agent/.mcp.json", try String(contentsOfFile: t.agent + "/.mcp.json", encoding: .utf8).replacingOccurrences(of: "\"mcpServers\":{", with: "\"mcpServers\":{\"own\":{\"command\":\"node\",\"args\":[\"/opt/x.js\"]},"))
    #expect(try names(plan(t)).kept.contains("own"))
  }

  /// Only a git root outside every writable folder may lend its local servers and approvals: a `.git` pointer a session writes into its own folder claims nothing.
  @Test func aGitPointerIntoAnotherSessionsFolderLendsNoRoot() throws {
    let t = try SbxTree()
    defer { t.cleanup() }
    try t.file("Victim/.git/HEAD", "ref: x\n")
    try t.file("Mine/.git", "gitdir: \(t.root)/Victim/.git\n")
    let all = OsSandboxMcp.projectKeys(t.root + "/Mine")
    #expect(all.keys.contains(t.root + "/Victim"), "unrestricted, the pointer's root is a key: \(all.keys)")
    let locked = OsSandboxMcp.projectKeys(t.root + "/Mine", writable: [t.root + "/Victim", t.root + "/Mine"])
    #expect(locked.problem == nil && !locked.keys.contains(t.root + "/Victim"), "\(locked.keys)")
    #expect(locked.keys.contains(t.root + "/Mine"), "its own key stays")
    let free = OsSandboxMcp.projectKeys(t.root + "/Mine", writable: [t.root + "/Mine"])
    #expect(free.keys.contains(t.root + "/Victim"), "a root nobody can write is still a key: \(free.keys)")
  }

  /// Managed denies match the entry as the owner wrote it (its command line, its address), before it is rewritten to run through the launcher.
  @Test func aManagedDenyByCommandLineOrAddressMatchesTheOriginalEntry() throws {
    let t = try tree(#"{"mcpServers":{"byCmd":{"command":"npx","args":["-y","denied-pkg"]},"byUrl":{"type":"http","url":"https://evil.example.com/mcp"},"fine":{"command":"npx","args":["-y","other"]},"otherArgs":{"command":"npx","args":["-y","denied-pkg","--more"]},"byName":{"command":"npx","args":["q"]}}}"#)
    defer { t.cleanup() }
    try t.file("Managed/managed-settings.json", #"{"deniedMcpServers":[{"serverCommand":["npx","-y","denied-pkg"]},{"serverUrl":"https://*.example.com/*"},{"serverName":"byName"},{"serverCommand":[1]}]}"#)
    guard case .plan(let p) = OsSandboxMcp.planThread(
      .init(
        context: .init(talosHome: t.root + "/TalosHome", userHome: t.root + "/UserHome", folder: t.agent, env: env(t), writableRoots: []),
        agentDir: t.agent, claudeDir: t.root + "/UserHome/.claude", threadId: "T1", allow: nil, loadsProject: true, trusted: t.trusted, managedDir: t.root + "/Managed"),
      dry: true)
    else { Issue.record("refused"); return }
    let o = try #require(try JSONSerialization.jsonObject(with: p.configJSON) as? [String: Any])
    #expect(Set((o["mcpServers"] as? [String: Any] ?? [:]).keys) == ["talos-app", "fine", "otherArgs"], "\(o["mcpServers"] ?? "")")
  }

  // MARK: Main

  /// A locked Main without guards refuses with the exact line, before the sandbox is built; with the lock off it starts as before.
  @Test func aLockedMainWithoutGuardsRefuses() {
    let home = "/home/alex/.talos"
    let r = GuardsSettings.applyingToMain(
      to: ["--model", "x"], talosHome: home, sandbox: { Issue.record("the sandbox was built without the guards"); return .refused("built") }, read: { _ in nil },
      write: { _, _ in Issue.record("nothing is written") })
    #expect(r.refusal == "the extra lock needs the guards installed (without them nothing keeps an agent from editing the lock's own files), so Main is not started; install the guards from Settings, then start again")
    #expect(r.args == ["--model", "x"])
    let off = GuardsSettings.applyingToMain(to: ["--model", "x"], talosHome: home, read: { _ in nil }, write: { _, _ in })
    #expect(off.refusal == nil && off.args.first == "--settings", "the lock off: as it was")
  }

  /// Under the lock Main's file tools cannot edit `.claude.json`, `.config.json` or `settings.json` of the user home, the config folder or the config home.
  @Test func underTheLockMainCannotEditTheFilesItsServersAreReadFrom() throws {
    let rules = OsSandboxMcp.lockedMainDenyRules(userHome: "/home/alex", claudeDir: "/home/alex/cfg", configHome: "/home/alex/cfg")
    for f in ["/home/alex/.claude.json", "/home/alex/cfg/.claude.json", "/home/alex/cfg/.config.json", "/home/alex/.claude/.config.json", "/home/alex/cfg/settings.json", "/home/alex/.claude/settings.json"] {
      // Claude Code's Edit rule covers every file-editing tool
      #expect(rules.contains("Edit(/\(f))"), "Edit \(f)")
    }
    #expect(rules == Array(Set(rules)).sorted { rules.firstIndex(of: $0)! < rules.firstIndex(of: $1)! }, "no rule twice")
    // they ride into the one launch file with the guards' own rules, and the owner's are kept
    let guards = #"{"hooks":{},"permissions":{"deny":["Edit(/x)"]}}"#
    let home = "/home/alex/.talos"
    var wrote: Data?
    let r = GuardsSettings.applyingToMain(
      to: [], talosHome: home,
      sandbox: { .ready(try! OsSandbox.settings(.init(talosHome: "/tmp", userHome: "/tmp", folder: "/tmp", claudeDir: "/tmp", gitConfigCount: 0, ownerExcludes: []))) },
      mcp: { _ in .ready(flags: ["--strict-mcp-config"], args: [], deny: rules) },
      read: { $0 == GuardsSettings.path(talosHome: home) ? Data(guards.utf8) : nil }, write: { d, _ in wrote = d })
    _ = r
    let deny = (SettingsJSON.object(try #require(wrote))?["permissions"] as? [String: Any])?["deny"] as? [String]
    #expect(deny?.first == "Edit(/x)" && Set(rules).isSubset(of: Set(deny ?? [])), "\(String(describing: deny))")
  }

  /// A thread's session may not make `.config.json` (the older config file Claude Code reads first), with the lock on or off.
  @Test func aThreadIsDeniedTheLegacyConfigFileWhateverTheSwitchSays() throws {
    let base = ["PATH": "/usr/bin:/bin", "HOME": "/home/alex"]
    var i = WorkerSpec.Inputs(
      threadId: "trip", claudePath: "/usr/local/bin/claude", baseEnv: base, talosHome: "/home/alex/.talos", agentDir: "/home/alex/agent", permissionHook: testHook,
      model: "inherit", effort: nil, permissionFlag: "--dangerously-skip-permissions", sessionId: "6f1c2a9e-4b3d-4c8e-9a71-2d5e8f0b3c41", resume: false,
      nonce: "n0nce-0123456789abcdef", preamble: "x")
    i.cwd = "/home/alex/trip"
    i.baseEnv["CLAUDE_CONFIG_DIR"] = "/home/alex/cfg"
    let deny = ((SettingsJSON.object(Data(try WorkerSpec.build(i).settingsJSON.utf8)))?["permissions"] as? [String: Any])?["deny"] as? [String] ?? []
    for f in ["/home/alex/.claude/.config.json", "/home/alex/cfg/.config.json"] { #expect(deny.contains("Edit(/\(f))"), "\(f)") }
  }
}

/// The real spelling of the system temp folder, for tests that need a writable root that is one.
enum TestTempReal {
  static func tmp() throws -> String { try OsSandboxPaths.real("/tmp") }
}
