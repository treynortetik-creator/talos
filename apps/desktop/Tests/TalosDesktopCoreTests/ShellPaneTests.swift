import Foundation
import Testing
@testable import TalosDesktopCore

/// The owner's shell in the Terminal pane: what the page's two messages may carry, and what the shell is started with.
@Suite("Shell pane")
struct ShellPaneTests {
  let rect: [String: Any] = ["x": 760, "y": 420, "width": 520, "height": 360]
  var pane: [String: Any] { ["type": "shell_pane", "thread_id": "trip", "rect": rect] }

  // MARK: the messages

  @Test func theSlotDecodesAndANullRectIsAHiddenSlot() {
    #expect(WebToNative.decode(pane) == .shellPane(threadId: "trip", rect: TerminalViewRect(x: 760, y: 420, width: 520, height: 360)))
    var hidden = pane
    hidden["rect"] = NSNull()
    #expect(WebToNative.decode(hidden) == .shellPane(threadId: "trip", rect: nil))
    #expect(WebToNative.decode(["type": "shell_pane_close", "thread_id": "trip"]) == .shellPaneClose(threadId: "trip"))
  }

  @Test func thePagesFolderIsReadForShapeAndThenDropped() {
    var with = pane
    with["cwd"] = "/home/alex/elsewhere"
    #expect(WebToNative.decode(with) == WebToNative.decode(pane), "nothing of `cwd` survives decoding")
    for bad in ["elsewhere", "", "/a\u{0}b"] as [Any] + [7, NSNull(), ["/x"]] {
      with["cwd"] = bad
      #expect(WebToNative.decode(with) == nil, "cwd \(bad) must refuse the message")
    }
  }

  @Test func aSlotMessageWithAnyOtherFieldIsRefusedWhole() {
    for (k, v) in [
      ("input", "ls\n"), ("text", "ls"), ("command", "/bin/sh"), ("args", ["-c", "id"]), ("env", ["PATH": "/tmp"]), ("tab", 2),
      ("focus", true), ("session", "main"), ("shell", "/bin/sh"), ("keys", "\u{3}"),
    ] as [(String, Any)] {
      var m = pane
      m[k] = v
      #expect(WebToNative.decode(m) == nil, "shell_pane with `\(k)` must be refused")
      #expect(WebToNative.decode(["type": "shell_pane_close", "thread_id": "trip", k: v]) == nil, "shell_pane_close with `\(k)`")
    }
  }

  @Test func theThreadMustBeAThreadIdAndTheRectAWholeRectInsideTheLimit() {
    for id in ["all", "../x", "t-trip", "=agent", "", "Trip", "main session"] as [Any] + [7, NSNull()] {
      var m = pane
      m["thread_id"] = id
      #expect(WebToNative.decode(m) == nil, "thread \(id)")
      #expect(WebToNative.decode(["type": "shell_pane_close", "thread_id": id]) == nil, "close thread \(id)")
    }
    #expect(WebToNative.decode(["type": "shell_pane", "rect": NSNull()]) == nil, "no thread")
    #expect(WebToNative.decode(["type": "shell_pane", "thread_id": "trip"]) == nil, "no rect")
    for bad in [
      ["x": -1, "y": 0, "width": 1, "height": 1], ["x": 0, "y": 0, "width": TerminalViewRect.max + 1, "height": 1],
      ["x": 0.5, "y": 0, "width": 1, "height": 1], ["x": 0, "y": 0, "width": 1], ["x": 0, "y": 0, "width": 1, "height": 1, "z": 1],
      ["x": true, "y": 0, "width": 1, "height": 1],
    ] as [[String: Any]] {
      var m = pane
      m["rect"] = bad
      #expect(WebToNative.decode(m) == nil, "rect \(bad)")
    }
  }

  @Test func oneRefusedSlotMessageDoesNotChangeHowTheOthersDecode() {
    // an older or newer page: its other messages still decode beside a shell_pane this app refuses
    #expect(WebToNative.decode(["type": "shell_pane", "thread_id": "trip", "rect": rect, "v": 2]) == nil)
    #expect(WebToNative.decode(["type": "badge", "count": 3]) == .badge(3))
    #expect(WebToNative.decode(["type": "terminal_view", "rect": rect]) != nil, "the agent terminal's message is untouched")
  }

  @Test func theAppTellsThePageItHasTheShellPane() {
    #expect(WebPolicy.shellFeatures.contains("shell-pane"))
    #expect(WebPolicy.userAgentApplicationName(version: "1.2.3").contains("TalosFeatures/pick-folder,shell-pane,new-pair-code,modal-view,modal-composer"))
  }

  // MARK: what the shell starts with

  @Test func theShellInheritsNoClaudeOrTalosSessionMarkerAndNoOtherTerminal() {
    let env = ShellPane.environment(from: [
      "PATH": "/usr/bin:/bin", "HOME": "/home/alex", "EDITOR": "vi", "CLAUDECODE": "1", "CLAUDE_CODE_SESSION_ID": "s1",
      "CLAUDE_CODE_CHILD_SESSION": "1", "CLAUDE_CODE_MESSAGING_SOCKET": "/tmp/sock", "CLAUDE_CODE_MESSAGING_TOKEN": "t",
      "CLAUDE_CODE_SSE_PORT": "1", "CLAUDE_CODE_SOMETHING_NEW": "1", "CLAUDE_PID": "9", "TMUX": "/tmp/tmux-1/talos,1,0",
      "TMUX_PANE": "%1", "TALOS_APP_WORKER_THREAD": "trip", "TALOS_SESSION_ROLE": "worker", "TALOS_APP_WORKER_NONCE": "n",
      "ENABLE_CLAUDEAI_MCP_SERVERS": "0", "TERM_PROGRAM": "Apple_Terminal", "TERM_SESSION_ID": "x", "SHLVL": "3", "PWD": "/x",
      "OLDPWD": "/y", "TALOS_APP_BRIDGE": "/tmp/b.sock", "TALOS_APP_HOME": "/home/alex/.config/talos/app", "TALOS_APP_RELAY_URL": "https://relay.example.com",
      "MCP_PROTOCOL_NEGOTIATION": "1",
    ])
    #expect(env["PATH"] == "/usr/bin:/bin" && env["HOME"] == "/home/alex" && env["EDITOR"] == "vi", "the owner's own stays")
    #expect(env["TERM"] == "xterm-256color" && env["LANG"] == "en_US.UTF-8")
    let gone = Set(env.keys).intersection([
      "CLAUDECODE", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_MESSAGING_SOCKET",
      "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_SOMETHING_NEW", "CLAUDE_PID", "TMUX", "TMUX_PANE",
      "TALOS_APP_WORKER_THREAD", "TALOS_SESSION_ROLE", "TALOS_APP_WORKER_NONCE", "ENABLE_CLAUDEAI_MCP_SERVERS", "TERM_PROGRAM",
      "TERM_SESSION_ID", "SHLVL", "PWD", "OLDPWD", "TALOS_APP_BRIDGE", "TALOS_APP_HOME", "TALOS_APP_RELAY_URL", "MCP_PROTOCOL_NEGOTIATION",
    ])
    #expect(gone.isEmpty, "\(gone.sorted()) reached the owner's shell")
    #expect(ShellPane.environment(from: ["LC_ALL": "C"])["LANG"] == nil, "a locale the owner set is not overridden")
  }

  @Test func theLoginShellIsTheAccountsThenShellThenZshAndIsToldItIsALoginShell() {
    let exists: (String) -> Bool = { ["/bin/zsh", "/opt/bin/fish", "/bin/bash"].contains($0) }
    #expect(ShellPane.loginShell(account: "/opt/bin/fish", env: "/bin/bash", isExecutable: exists) == .init(executable: "/opt/bin/fish", execName: "-fish"))
    #expect(ShellPane.loginShell(account: "/gone/sh", env: "/bin/bash", isExecutable: exists).executable == "/bin/bash")
    #expect(ShellPane.loginShell(account: nil, env: "bash", isExecutable: { _ in true }).executable == "/bin/zsh", "a bare name is not looked up")
    #expect(ShellPane.loginShell(account: nil, env: nil, isExecutable: exists) == .init(executable: "/bin/zsh", execName: "-zsh"))
  }

  // MARK: the folder

  func config(_ threads: [[String: Any]]) -> Data { try! JSONSerialization.data(withJSONObject: ["threads": threads]) }
  let folders: Set<String> = ["/home/alex", "/home/alex/agent", "/home/alex/trip", "/home/alex/trip/sub"]
  func folder(_ id: String, _ threads: [[String: Any]]?, agentDir: String = "~/agent") -> String {
    ShellPane.folder(
      threadId: id, config: threads.map(config), agentDir: agentDir, home: "/home/alex", isFolder: { self.folders.contains($0) })
  }

  @Test func aThreadWithItsOwnSessionStartsInItsOwnFolderAndEveryOtherInTheAgentFolder() {
    let threads: [[String: Any]] = [
      ["id": "general", "kind": "fixed"],
      ["id": "trip", "kind": "agent", "session": "dedicated", "session_opts": ["cwd": "/home/alex/trip"]],
      ["id": "leg", "kind": "agent", "session": "dedicated", "parent_id": "trip"],
      ["id": "side", "kind": "agent", "session": "dedicated", "parent_id": "trip", "session_opts": ["cwd": "/home/alex/trip/sub"]],
    ]
    #expect(folder("trip", threads) == "/home/alex/trip")
    #expect(folder("general", threads) == "/home/alex/agent", "Main's thread has no folder of its own")
    #expect(folder("leg", threads) == "/home/alex/trip", "a sub-thread that sets none takes its parent's")
    #expect(folder("side", threads) == "/home/alex/trip/sub")
    #expect(folder("nosuch", threads) == "/home/alex/agent", "a thread this Mac does not know")
  }

  @Test func aFolderOnAThreadWithoutItsOwnSessionWasNeverCheckedAndIsNotUsed() {
    // the bridge checks a folder (refused roots, on disk) only for a thread that has its own session
    #expect(folder("trip", [["id": "trip", "kind": "agent", "session_opts": ["cwd": "/home/alex/trip"]]]) == "/home/alex/agent")
    #expect(folder("trip", [["id": "trip", "kind": "agent", "session": "shared", "session_opts": ["cwd": "/home/alex/trip"]]]) == "/home/alex/agent")
    let parentNot: [[String: Any]] = [
      ["id": "trip", "kind": "agent", "session_opts": ["cwd": "/home/alex/trip"]],
      ["id": "leg", "kind": "agent", "session": "dedicated", "parent_id": "trip"],
    ]
    #expect(folder("leg", parentNot) == "/home/alex/agent", "nor a parent's that was never checked")
  }

  @Test func aFolderThatIsMissingOrUnreadableFallsBackAndNeverFails() {
    func one(_ extra: [String: Any]) -> [[String: Any]] { [["id": "trip", "kind": "agent", "session": "dedicated"].merging(extra) { $1 }] }
    #expect(folder("trip", one(["session_opts": ["cwd": "/home/alex/trip"]])) == "/home/alex/trip", "the control: this shape is read")
    #expect(folder("trip", one(["session_opts": ["cwd": "/home/alex/gone"]])) == "/home/alex/agent")
    #expect(folder("trip", one(["session_opts": ["cwd": "trip"]])) == "/home/alex/agent", "relative")
    #expect(folder("trip", one(["session_opts": ["cwd": 7]])) == "/home/alex/agent", "not text")
    #expect(folder("trip", one(["session_opts": "x"])) == "/home/alex/agent")
    #expect(folder("trip", one(["archived": true, "session_opts": ["cwd": "/home/alex/trip"]])) == "/home/alex/agent")
    #expect(folder("trip", nil) == "/home/alex/agent", "no config.json")
    #expect(
      ShellPane.folder(threadId: "trip", config: Data("{not json".utf8), agentDir: "~/agent", home: "/home/alex", isFolder: { self.folders.contains($0) })
        == "/home/alex/agent")
    #expect(folder("trip", nil, agentDir: "/home/alex/nowhere") == "/home/alex", "no agent folder either: home")
    #expect(folder("trip", nil, agentDir: "") == "/home/alex")
  }

  @Test func thePagesOwnStartsAreHeldToAFewAMinute() {
    let t0 = Date(timeIntervalSince1970: 1_800_000_000)
    let full = (0..<ShellPane.maxPageStarts).map { t0.addingTimeInterval(Double($0)) }
    #expect(ShellPane.pageMayStart(now: t0, earlier: []))
    #expect(ShellPane.pageMayStart(now: t0.addingTimeInterval(20), earlier: Array(full.dropLast())))
    #expect(!ShellPane.pageMayStart(now: t0.addingTimeInterval(20), earlier: full))
    #expect(!ShellPane.pageMayStart(now: t0.addingTimeInterval(59.9), earlier: full), "the first is still inside the minute")
    #expect(ShellPane.pageMayStart(now: t0.addingTimeInterval(60), earlier: full), "the first has left the minute")
    #expect(!ShellPane.pageMayStart(now: t0.addingTimeInterval(-3600), earlier: full), "a clock that jumped back does not open the gate")
  }

  @Test func aTabIsNamedForItsFolderWithoutControlCharacters() {
    #expect(ShellPane.tabTitle(folder: "/home/alex/trip", number: 1) == "trip")
    #expect(ShellPane.tabTitle(folder: "/home/alex/trip", number: 3) == "trip 3")
    #expect(ShellPane.tabTitle(folder: "/", number: 1) == "/")
    #expect(ShellPane.tabTitle(folder: "/home/alex/a\u{1b}[31mb\u{7}", number: 1) == "a[31mb")
    #expect(ShellPane.tabTitle(folder: "/x/" + String(repeating: "n", count: 90), number: 1).count == 24)
  }
}

/// "No remote path to the shell": the page, the relay, the bridge and the agent have no way to put a byte into the owner's
/// shell or read one out of it. The decoder tests above hold the message shape; these hold the code around the pane.
@Suite("Shell pane reach")
struct ShellPaneReachTests {
  static let repo: URL = {
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { url.deleteLastPathComponent() }
    return url
  }()

  static func read(_ rel: String) throws -> String { try String(contentsOf: repo.appending(path: rel), encoding: .utf8) }

  /// Swift source without its `//` comments (a comment may say "tmux" or "send"; code may not).
  static func code(_ rel: String) throws -> String {
    try read(rel).split(separator: "\n", omittingEmptySubsequences: false).map { line -> Substring in
      guard let r = line.range(of: "//") else { return line }
      return line[..<r.lowerBound]
    }.joined(separator: "\n")
  }

  /// TypeScript/JavaScript source without its comments, string-aware: a `//` inside '...', "..." or `...` is text, not a comment
  /// (a URL in a string must not hide the code after it), and `/* */` spans go too. Template `${}` bodies stay as plain text.
  static func tsCode(_ rel: String) throws -> String {
    let c = Array(try read(rel))
    var out = "", i = 0
    var quote: Character? = nil
    while i < c.count {
      let ch = c[i], next: Character? = i + 1 < c.count ? c[i + 1] : nil
      if let q = quote {
        out.append(ch)
        if ch == "\\", let n = next { out.append(n); i += 2; continue }
        if ch == q || (ch == "\n" && q != "`") { quote = nil }
        i += 1
      } else if ch == "/" && next == "/" {
        while i < c.count && c[i] != "\n" { i += 1 }
      } else if ch == "/" && next == "*" {
        i += 2
        while i < c.count && !(c[i] == "*" && i + 1 < c.count && c[i + 1] == "/") { if c[i] == "\n" { out.append("\n") }; i += 1 }
        i += 2
      } else {
        if ch == "'" || ch == "\"" || ch == "`" { quote = ch }
        out.append(ch)
        i += 1
      }
    }
    return out
  }

  /// Every way a bridge source file can open a listener: Bun.serve / Bun.listen (generic or not), `.listen(`, `createServer(`, and a bare
  /// `serve(` imported from 'bun'. `new Server(` is not one (the MCP server in hub/server.ts is a protocol object, not a socket).
  static func opensListener(_ src: String) -> Bool {
    let pats = [#"\bBun\.(serve|listen)\s*[<(]"#, #"\.listen\s*\("#, #"\bcreateServer\s*\("#]
    if pats.contains(where: { src.range(of: $0, options: .regularExpression) != nil }) { return true }
    let importsServe = src.range(of: #"import\s*(type\s*)?\{[^}]*\b(serve|listen)\b[^}]*\}\s*from\s*['"](bun|node:net|node:http)['"]"#, options: .regularExpression) != nil
    return importsServe && src.range(of: #"(?<![.\w])(serve|listen)\s*[<(]"#, options: .regularExpression) != nil
  }

  static func files(under rel: String, ext: Set<String>) -> [String] {
    let root = repo.appending(path: rel)
    guard let e = FileManager.default.enumerator(at: root, includingPropertiesForKeys: nil) else { return [] }
    var out: [String] = []
    for case let u as URL in e {
      if u.pathComponents.contains("node_modules") || u.pathComponents.contains(".build") || u.pathComponents.contains("dist") { continue }
      if ext.contains(u.pathExtension) { out.append(String(u.path.dropFirst(repo.path.count + 1))) }
    }
    return out
  }

  static let paneFiles = ["apps/desktop/Sources/TalosDesktop/OwnerShellPane.swift", "apps/desktop/Sources/TalosDesktop/WebWindowShellPane.swift"]

  @Test func thePaneNeverWritesToAShellExceptThroughTheOneRunEntryAndNeverHandsItsScreenToAnyone() throws {
    // writing to the pty, reading the screen back, talking to the page, the network, tmux, or another process
    let banned = [
      "sendInput", ".feed(", "deliver(", "evaluateJavaScript", "callAsyncJavaScript", "NativeToWeb", "URLSession", "URLRequest",
      "getTerminal", "getText", "getLine", "getSelection", "selectedText", "NSPasteboard", "tmux", " Process(", "posix_spawn", "socket(",
      "FileHandle", "NotificationCenter", "DistributedNotification", "NSXPC", "write(",
    ]
    for f in Self.paneFiles {
      let src = try Self.code(f)
      #expect(src.count > 500, "\(f) was read")
      for b in banned { #expect(!src.contains(b), "\(f) uses \(b)") }
    }
  }

  /// "One path to the shell": the pty is written from exactly one line of the app, inside `runScript`, which takes a `Ticket`
  /// that only `ShellRunChannel.swift` can make (a `fileprivate` initializer), after the owner's own click vouched for the Run.
  @Test func onlyTheRunChannelCanWriteToTheShellAndTheCompilerHoldsItThere() throws {
    let pane = try Self.code(Self.paneFiles[0])
    #expect(pane.components(separatedBy: ".send(").count == 2, "one write to a shell in OwnerShellPane.swift")
    let fn = try #require(pane.range(of: "func runScript(_ ticket: ShellRunChannel.Ticket, deadline: Double, now: @escaping () -> Double) async -> ShellRunChannel.Step"))
    let end = try #require(pane.range(of: "private func started(_ tab: Tab)", range: fn.upperBound..<pane.endIndex))
    // the one write is a private helper, and the helper is called only from runScript: the Ctrl+C that clears the line and the paste
    let put = try #require(pane.range(of: "private func put(_ bytes: [UInt8], in v: SafeTerminalView) { v.send(data: bytes[...]); noteWrite(bytes) }"))
    #expect(put.lowerBound > end.lowerBound, "the helper sits after runScript")
    let calls = pane.components(separatedBy: "put(").count - 1
    let callsInRun = pane[fn.upperBound..<end.lowerBound].components(separatedBy: "put(").count - 1
    #expect(calls == callsInRun + 1 && callsInRun == 2, "put( is called twice, both in runScript (found \(callsInRun) of \(calls - 1))")
    #expect(pane[fn.upperBound..<end.lowerBound].contains("put([0x03], in: v)") && pane[fn.upperBound..<end.lowerBound].contains("put(PaneRun.bytes(script: ticket.script), in: v)"), "Ctrl+C, then the paste")
    // the paste is never sent without the line editor being checked, and the line being cleared first
    let body = String(pane[fn.upperBound..<end.lowerBound])
    #expect(body.range(of: "atLineEditor(tab)")!.lowerBound < body.range(of: "put([0x03]")!.lowerBound)
    #expect(body.range(of: "put([0x03]")!.lowerBound < body.range(of: "put(PaneRun.bytes")!.lowerBound)
    let chan = try Self.code("apps/desktop/Sources/TalosDesktop/ShellRunChannel.swift")
    #expect(chan.contains("fileprivate init(thread: String, script: String)"), "a ticket is made in ShellRunChannel.swift only")
    #expect(chan.components(separatedBy: "Ticket(thread:").count == 2, "and it is made once, after the witness is spent")
    let witnessSpent = try #require(chan.range(of: "book.consume("))
    let made = try #require(chan.range(of: "Ticket(thread: r.threadId"))
    #expect(witnessSpent.lowerBound < made.lowerBound, "the ticket comes after the witness check")
    for f in Self.files(under: "apps/desktop/Sources", ext: ["swift"]) {
      let src = try Self.code(f)
      let isChan = f.hasSuffix("/ShellRunChannel.swift"), isPane = f.hasSuffix("/OwnerShellPane.swift")
      if !isChan { #expect(!src.contains("Ticket("), "\(f) makes a ticket") }
      if !isChan && !isPane { #expect(!src.contains("runScript("), "\(f) reaches the shell's input") }
      if !isChan { #expect(!src.contains("PaneRunService") || f.hasSuffix("/ScreenServer.swift") || f.contains("ScreenHelperHost"), "\(f) serves the run socket op") }
      // the stamp of the owner's click: set in the window's sendEvent, read by the channel, nowhere else
      if !f.hasSuffix("/SyntheticInputGuard.swift") {
        for w in ["activation.record", "activationClock", "noteHumanActivation"] { #expect(!src.contains(w), "\(f) touches the click stamp (\(w))") }
      }
      if !isChan && !f.hasSuffix("/SyntheticInputGuard.swift") { #expect(!src.contains("takeHumanActivation"), "\(f) reads the click stamp") }
      // witnesses are kept and spent by the channel only
      if !isChan && !f.hasSuffix("/PaneRun.swift") { #expect(!src.contains("RunWitnessBook"), "\(f) keeps witnesses") }
      // the socket op lives in one place
      if !f.hasSuffix("/ScreenServer.swift") { #expect(!src.contains("\"pane_run\""), "\(f) answers pane_run") }
    }
    let guardSrc = try Self.code("apps/desktop/Sources/TalosDesktop/SyntheticInputGuard.swift")
    #expect(guardSrc.contains("private var activation = HumanActivation()"), "the stamp is private to the window")
    #expect(guardSrc.contains("private var activationClock"))
    // what a test may move, and the way to it, is not in the app that ships
    for (f, hook) in [("SyntheticInputGuard.swift", "func setActivationClockForTest"), ("ShellRunChannel.swift", "func setClockForTest"), ("ShellRunChannel.swift", "func setKeyCheckForTest")] {
      let src = try Self.code("apps/desktop/Sources/TalosDesktop/" + f)
      let dbg = try #require(src.range(of: "#if DEBUG", range: src.startIndex..<(src.range(of: hook)?.lowerBound ?? src.startIndex)), "\(hook) is under #if DEBUG")
      #expect(dbg.lowerBound < (src.range(of: hook)?.lowerBound ?? src.startIndex))
    }
  }

  /// The page and the bridge meet only at the relay: nothing the page can reach in the app, and nothing in the web app, is a road to
  /// the bridge's socket or to the Mac's, so a pane Run reaches the app only through the signed frame, the bridge and the local socket.
  @Test func thePageReachesTheBridgeOnlyThroughTheRelay() throws {
    // 1. the web app never names a local socket or the op
    for f in Self.files(under: "apps/web/src", ext: ["ts", "tsx"]) {
      let s = try Self.read(f)
      for w in ["screen.sock", "hub.sock", "shell.sock", "pane_run", "pane_status"] { #expect(!s.contains(w), "\(f) names \(w)") }
    }
    // 2. the bridge opens no listener the page could dial: its Unix hub socket (workers) and the loopback OAuth catcher are all there is
    var listeners: Set<String> = []
    for f in Self.files(under: "apps/bridge/src", ext: ["ts", "mts", "cts", "js", "mjs"]) {
      if Self.opensListener(try Self.tsCode(f)) { listeners.insert(String(f.dropFirst("apps/bridge/src/".count))) }
    }
    // local-chat.ts (#1254) is the no-relay chat's Unix socket, for the app's own native window (signed frames, a 0600 token): a file
    // path the page cannot dial, never a port. The bridge relies on the 0700 run dir, the 0600 socket and the bearer token; the peer's
    // uid is checked by the app, which verifies the server's uid before it sends anything (LocalChat.swift), not by the bridge.
    // hub/socket-bind.ts (#594) is the hub's own Unix socket bind, moved out of hub/server.ts: the same listener, on a file path
    // (listened under its own name, made 0600, then renamed onto the hub path), never a port.
    #expect(listeners == ["hub/server.ts", "hub/socket-bind.ts", "apps/direct-oauth.ts", "local-chat.ts"], "a new listener in the bridge: \(listeners)")
    let bind = try Self.tsCode("apps/bridge/src/hub/socket-bind.ts")
    func bindHits(_ p: String) -> Int { bind.ranges(of: try! Regex(p)).count }
    #expect(bindHits(#"\.listen\s*\("#) == 1, "the hub socket bind listens exactly once")
    #expect(bindHits(#"\bBun\.(serve|listen)\s*[<(]"#) == 0 && bindHits(#"\bcreateServer\s*\("#) == 0, "the hub socket bind opens no other server")
    #expect(bindHits(#"\b(port|host|hostname)\b\s*[:,}=]"#) == 0 && bindHits(#"\.(port|host|hostname)\b"#) == 0 && bindHits(#"\[\s*['"](port|host|hostname)['"]"#) == 0, "the hub socket bind names no port or host")
    #expect(bindHits(#"chmodSync\s*\(\s*own\s*,\s*0o600\s*\)"#) == 1, "the hub socket is made 0600 before it takes the shared path")
    let local = try Self.tsCode("apps/bridge/src/local-chat.ts")
    func hits(_ p: String) -> Int { local.ranges(of: try! Regex(p)).count }
    #expect(hits(#"\bBun\.serve\s*[<(]"#) == 1, "local chat opens exactly one Bun.serve")
    #expect(hits(#"\.listen\s*\("#) == 0 && hits(#"\bcreateServer\s*\("#) == 0 && hits(#"\bBun\.listen\s*[<(]"#) == 0, "local chat opens no other listener")
    #expect(hits(#"\bunix\s*:"#) == 1, "local chat serves on a unix: path")
    #expect(hits(#"\b(port|host|hostname)\b\s*[:,}=]"#) == 0 && hits(#"\.(port|host|hostname)\b"#) == 0 && hits(#"\[\s*['"](port|host|hostname)['"]"#) == 0, "local chat names no port or host")
    // the owner-only modes and the constant-time token check stay in the code (spacing-tolerant)
    #expect(hits(#"mkdirSync\s*\([^)]*mode\s*:\s*0o700"#) == 1, "the run dir is made 0700")
    #expect(hits(#"chmodSync\s*\(\s*socket\s*,\s*0o600\s*\)"#) == 1, "the socket is chmod 0600")
    #expect(hits(#"writeFileAtomic\s*\(\s*join\([^)]*chat-token[^)]*\)\s*,[^)]*,\s*0o600\s*\)"#) == 1, "the chat-token file is written 0600")
    #expect(hits(#"\btimingSafeEqual\s*\("#) == 1 && hits(#"\.length\s*!==\s*expected\.length"#) == 1, "the bearer token is compared in constant time, length checked first")
    let oauth = try Self.code("apps/bridge/src/apps/direct-oauth.ts")
    #expect(!oauth.contains("pane") && !oauth.contains("run_witness"), "the OAuth catcher has no road to a Run")
    // 3. the app: the page's messages reach the channel's witness and nothing else of it; the socket module is not in the page's path
    for f in ["NativeBridge.swift", "WebWindow.swift", "WebWindowShellPane.swift"] {
      let s = try Self.code("apps/desktop/Sources/TalosDesktop/" + f)
      for w in ["ScreenSocket", "screen.sock", "hub.sock", "shell.sock", "RemoteShell", "PaneRunService", "PaneRunRequest", "RunWitnessBook"] { #expect(!s.contains(w), "\(f) names \(w)") }
    }
    let wc = try Self.code("apps/desktop/Sources/TalosDesktop/WebWindow.swift")
    let calls = wc.components(separatedBy: "runChannel.").dropFirst().map { String($0.prefix { $0 != "(" }) }
    #expect(Set(calls).isSubset(of: ["witness", "clear"]) && calls.contains("witness"), "the window calls only witness (and clear): \(calls)")
    // 4. the page's one message into it carries no script, and the bridge is told nothing by it
    let ts = try Self.read("packages/protocol/src/native.ts")
    #expect(!ts.contains("run_witness") || !ts.contains("script:"), "run_witness has no script field")
  }

  /// The remote shell is its own host with its own pty (docs/SECURITY.md, remote terminal): the Terminal pane's shell holds no road to the
  /// remote path, and nothing outside the `RemoteShell*` files names the socket, the host, the seen-list or the keyframe.
  @Test func onlyTheRemoteShellFilesHoldARemotePathAndThePaneHoldsNone() throws {
    let words = ["shell.sock", "shell-seen", "RemoteShellHost", "RemoteShellPty", "RemoteShellProof", "RemoteShellWire", "RemoteShellKeyframe", "RemoteShellController", "RemoteShellIndicator", "RemoteShellPanel"]
    var holders: Set<String> = []
    for f in Self.files(under: "apps/desktop/Sources", ext: ["swift"]) {
      let src = try Self.code(f)
      let name = (f as NSString).lastPathComponent
      if name.hasPrefix("RemoteShell") { holders.insert(name); continue }
      // the other names: the guard that drops a synthetic event aimed at the indicator's window, the app's controller that starts the host,
      // and the OS sandbox, which lists the socket and the seen-list as files a session may not read or write
      let sandboxFile = name == "OsSandbox.swift"
      for w in words where !(w == "RemoteShellPanel" && name == "SyntheticInputGuard.swift") && !(w == "RemoteShellController" && name == "SupervisorController.swift")
        && !(sandboxFile && (w == "shell.sock" || w == "shell-seen")) { #expect(!src.contains(w), "\(f) names \(w)") }
    }
    #expect(holders == ["RemoteShellController.swift", "RemoteShellHost.swift", "RemoteShellIndicator.swift", "RemoteShellKeyframe.swift", "RemoteShellProof.swift", "RemoteShellProcs.swift", "RemoteShellPty.swift", "RemoteShellWire.swift"], "the remote shell files: \(holders)")
    for f in Self.paneFiles {
      let src = try Self.code(f)
      #expect(!src.contains("RemoteShell") && !src.contains("shell.sock"), "\(f) holds a remote path")
    }
    // the host is made in one place, the app's controller, and the controller is started from one place
    for f in Self.files(under: "apps/desktop/Sources", ext: ["swift"]) where !f.hasSuffix("/RemoteShellController.swift") {
      let src = try Self.code(f)
      #expect(!src.contains("RemoteShellHost("), "\(f) makes a host")
      if !f.hasSuffix("/SupervisorController.swift") { #expect(!src.contains("RemoteShellController"), "\(f) reaches the controller") }
    }
  }

  @Test func onlyTheWindowHoldsThePaneAndItOnlyPlacesHidesAndClosesIt() throws {
    let allowed: Set<String> = [
      "shellPane.hide()", "shellPane.closeAll()", "shellPane.close(thread: thread)", "shellPane.show(thread: slot.thread, in: wv, frame: frame)",
    ]
    // the name on its own (handed on, or given another name) would step around the list of calls below; `shellPane(` is the message's enum case
    let bare = try NSRegularExpression(pattern: #"\bshellPane\b(?![.(])"#)
    var seen: Set<String> = []
    for f in Self.files(under: "apps/desktop/Sources", ext: ["swift"]) where f != Self.paneFiles[0] && !f.hasSuffix("/ShellClipboardGuard.swift") {
      let src = try Self.code(f)
      if src.contains("OwnerShellPane") {
        #expect(f.hasSuffix("/WebWindow.swift") || f.hasSuffix("/WebWindowShellPane.swift") || f.hasSuffix("/ShellRunChannel.swift"), "\(f) reaches for the pane")
      }
      for hook in ["tabsForTest", "viewsForTest", "ShellClipboardGuard", "pressPlusForTest", "pressTabForTest", "pressCloseForTest"] {
        #expect(!src.contains(hook), "\(f) uses \(hook)")
      }
      for line in src.split(separator: "\n") {
        let text = String(line)
        if bare.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil {
          let t = text.trimmingCharacters(in: .whitespaces)
          // the run channel is made with the pane once, in the window controller: it is the one other holder
          #expect(t == "let shellPane = OwnerShellPane()" || t.hasPrefix("pane: shellPane, window: { [weak self] in self?.window as? WebNSWindow }"), "\(f): `\(text)` hands the pane on")
        }
        var rest = line[...]
        while let r = rest.range(of: "shellPane.") {
          let call = String(rest[r.lowerBound...].prefix { $0 != "/" }).trimmingCharacters(in: .whitespaces)
          let known = allowed.first { call.hasPrefix($0) }
          #expect(known != nil, "\(f): `\(call)` is not placing, hiding or closing the pane")
          if let known { seen.insert(known) }
          rest = rest[r.upperBound...]
        }
      }
    }
    #expect(seen == allowed, "the window's calls changed: \(allowed.subtracting(seen))")
  }

  @Test func everyShellViewHasTheClipboardGuardAndTheWayToAViewIsNotInTheAppThatShips() throws {
    let src = try Self.code(Self.paneFiles[0])
    // one place makes a tab, and it puts the guard on the tab's view
    #expect(src.components(separatedBy: "Tab(id:").count == 2, "tabs are made in one place")
    #expect(src.contains("clipboardGuard = ShellClipboardGuard(guarding: view)"))
    // the test hooks that hand out a view sit inside `#if DEBUG`
    let debug = try #require(src.range(of: "#if DEBUG"))
    for hook in ["func tabsForTest", "func viewsForTest", "func pressPlusForTest"] {
      let at = try #require(src.range(of: hook), "\(hook)")
      #expect(at.lowerBound > debug.lowerBound, "\(hook) is compiled into the release app")
    }
    #expect(src.contains("fileprivate let view: SafeTerminalView"), "a tab's view is not reachable from another file")
    // the guard itself: the clipboard answers nothing, and its only write to a shell is passing on what the view was given
    let g = try Self.code("apps/desktop/Sources/TalosDesktop/ShellClipboardGuard.swift")
    #expect(g.contains("func clipboardCopy(source: TerminalView, content: Data) {}"))
    #expect(g.contains("func clipboardRead(source: TerminalView) -> Data? { nil }"))
    #expect(g.components(separatedBy: ".send(").count == 2 && g.contains("{ inner.send(source: source, data: data) }"))
    for b in ["NSPasteboard", "evaluateJavaScript", "URLSession", "NativeToWeb", "deliver(", ".feed(", "getText", "FileHandle"] {
      #expect(!g.contains(b), "the guard uses \(b)")
    }
  }

  @Test func nothingAboutTheShellIsEverSentToThePage() throws {
    let src = try Self.code("apps/desktop/Sources/TalosDesktopCore/NativeMessages.swift")
    let toWeb = try #require(src.range(of: "public enum NativeToWeb"))
    let end = try #require(src.range(of: "public enum NotifyPermission"))
    let body = src[toWeb.lowerBound..<end.lowerBound].lowercased()
    #expect(body.count > 2000)
    #expect(!body.contains("shell_pane") && !body.contains("shellpane"))
    let ts = try Self.read("packages/protocol/src/native.ts")
    let table = try #require(ts.range(of: "export const NATIVE_TO_WEB = {"))
    #expect(!ts[table.lowerBound...].contains("shell_pane"), "no native -> web message for the shell")
  }

  @Test func theRelayTheBridgeTheAgentsPluginAndTheWireProtocolDoNotKnowThePaneExists() throws {
    var checked = 0
    for dir in ["apps/relay", "apps/bridge", "plugins", "kit", "packages/integrations", "packages/testkit", "apps/desktop/Sources/TalosSupervisor"] {
      for f in Self.files(under: dir, ext: ["ts", "tsx", "js", "mjs", "swift", "sh", "json", "sql", "py"]) {
        let s = try Self.read(f).lowercased()
        checked += 1
        for word in ["shell_pane", "shell-pane", "shellpane", "ownershell"] { #expect(!s.contains(word), "\(f) mentions \(word)") }
      }
    }
    #expect(checked > 200, "the scan read the relay and bridge sources (\(checked) files)")
    // in the shared protocol, only the web <-> shell file (and what is generated from it): not a frame, not a route
    for f in Self.files(under: "packages/protocol/src", ext: ["ts"]) where !f.hasSuffix("/native.ts") {
      #expect(!(try Self.read(f)).contains("shell_pane"), "\(f) mentions shell_pane")
    }
  }
}
