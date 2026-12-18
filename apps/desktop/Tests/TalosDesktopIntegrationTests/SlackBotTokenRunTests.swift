import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// `talos-app slack bot-token` (#1812) through the REAL wiring: `OwnerCli.resolve` finds the program (a fake bun that stands in for
/// talos-app, or a fake installer wrapper, both in a temp folder: never the real CLI, Keychain or home), then `SlackBotTokenRun.save`
/// runs it on a pty. The fake records its arguments, its environment and what it read from the terminal.
@Suite("Slack bot token run")
struct SlackBotTokenRunTests {
  static let token = "xoxb" + "-TEST-0000-FAKE"  // built at run time (token-shape check)

  /// A fake world: `home/.bun/bin/bun` (the fake), a checkout with a cli.ts, the guards settings naming both, an agent folder.
  struct World {
    var root: String
    var home: String { root + "/home" }
    var talosHome: String { root + "/talos" }
    var agentDir: String { root + "/agent" }
    var checkout: String { root + "/checkout" }
    var bun: String { home + "/.bun/bin/bun" }
    var out: String { root + "/out" }
    func inputs(talosHome: String? = nil, processEnv: [String: String] = [:], loginPath: String? = nil) -> OwnerCli.Inputs {
      OwnerCli.Inputs(
        home: home, talosHome: talosHome ?? self.talosHome, agentDir: agentDir, processEnv: processEnv, bunCandidates: [bun], tmpRoots: [],
        loginPath: loginPath)
    }
    func read(_ name: String) -> String? { try? String(contentsOfFile: out + "/" + name, encoding: .utf8) }
  }

  /// The installer's wrapper, in the form install.sh writes it: the mark on line 2, `BUN='…'`, and `exec "$BUN" --no-env-file run '…' "$@"`.
  static func wrapperText(bun: String, cli: String) -> String {
    "#!/bin/sh\n\(TalosAppLocator.installerWrapperMark)\nBUN='\(bun)'\n[ -x \"$BUN\" ] || BUN=bun\nexec \"$BUN\" --no-env-file run '\(cli)' \"$@\"\n"
  }

  /// The body of the fake bun, which stands in for talos-app: it drops everything up to and including the cli.ts argument (a wrapper gives it
  /// `--no-env-file run <cli.ts>`, the guards path just `<cli.ts>`), so the arguments recorded are talos-app's own.
  static func script(mode: String, out: String) -> String {
    """
    #!/bin/bash
    d="\(out)"
    mode="\(mode)"
    printf '%s' "$0" > "$d/argv0.txt"
    while [ $# -gt 0 ]; do case "$1" in *cli.ts) shift; break ;; esac; shift; done
    printf '%s\\n' "$@" > "$d/args.txt"
    env > "$d/env.txt"
    case "$mode" in
    noprompt) sleep 600; exit 0 ;;
    wrongprompt) printf 'Token please:'; sleep 600; exit 0 ;;
    early) echo "The bridge is not running."; exit 3 ;;
    esac
    if [ "${4:-}" = "--remove" ]; then echo "Removed the token for $3."; exit 0; fi
    stty -echo
    printf "Paste the bot token (it won't show):"
    IFS= read -r tok
    printf '%s' "$tok" > "$d/got.txt"
    echo
    case "$mode" in
    ok) echo "Saved: replies go out as @bot in Team."; exit 0 ;;
    fail) echo "DM the bot once, then run this again."; exit 1 ;;
    echo) echo "bad $tok"; exit 1 ;;
    hang) sleep 600; exit 0 ;;
    esac
    """
  }

  /// What a wrapper (or the guard pins) of the world's fake bun and checkout resolves to: the bun as written and the cli.ts by its real path, run directly.
  private func direct(_ w: World) throws -> [String] {
    [w.bun, "--no-env-file", "run", try TestTemp.real(w.checkout + "/apps/bridge/src/cli.ts")]
  }

  private func write(_ path: String, _ body: String, exec: Bool = false) throws {
    try FileManager.default.createDirectory(atPath: (path as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try body.write(toFile: path, atomically: true, encoding: .utf8)
    if exec { try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: path) }
  }

  /// A wrapper at `path` that runs the world's fake bun and checkout (made again if a test removed the bun).
  private func goodWrapper(_ w: World, at path: String, mode: String = "ok") throws {
    if !FileManager.default.fileExists(atPath: w.bun) { try write(w.bun, Self.script(mode: mode, out: w.out), exec: true) }
    try write(w.checkout + "/apps/bridge/src/cli.ts", "")
    try write(path, Self.wrapperText(bun: w.bun, cli: w.checkout + "/apps/bridge/src/cli.ts"), exec: true)
  }

  /// `guards`: the standard install with the hook's pins. `wrapper`: the installer's wrapper in ~/.bun/bin and no guards.
  private func world(_ mode: String, guards: Bool = true, wrapper: Bool = false, talosHome: String? = nil) throws -> World {
    let w = World(root: TestTemp.base + "talos-slackbot-" + UUID().uuidString)
    try FileManager.default.createDirectory(atPath: w.out, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: w.agentDir, withIntermediateDirectories: true)
    try write(w.bun, Self.script(mode: mode, out: w.out), exec: true)
    try write(w.checkout + "/apps/bridge/src/cli.ts", "")
    if wrapper { try write(w.home + "/.bun/bin/talos-app", Self.wrapperText(bun: w.bun, cli: w.checkout + "/apps/bridge/src/cli.ts"), exec: true) }
    if guards {
      let cmd = "\"\(w.bun)\" \"\(w.checkout)/apps/bridge/src/cli.ts\" guard-hook --config x"
      let settings: [String: Any] = ["hooks": ["PreToolUse": [["hooks": [["type": "command", "command": cmd]]]]]]
      let data = try JSONSerialization.data(withJSONObject: settings)
      try write((talosHome ?? w.talosHome) + "/guards/settings.json", String(decoding: data, as: UTF8.self))
    }
    return w
  }

  private func save(_ w: World, _ i: OwnerCli.Inputs? = nil, promptTimeout: Double = 10 * waitScale, timeout: Double = 20 * waitScale)
    -> SlackBotTokenRun.Result
  {
    var t = Array(Self.token.utf8)
    return SlackBotTokenRun.save(cli: OwnerCli.resolve(i ?? w.inputs()), connection: "c1", token: &t, promptTimeout: promptTimeout, timeout: timeout)
  }

  // MARK: the program found

  @Test func aStandardInstallSavesThroughTheGuardsPinnedCli() throws {
    let w = try world("ok")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let res = save(w)
    #expect(res.ok)
    #expect(res.line == "Saved: replies go out as @bot in Team.")
    #expect(w.read("got.txt") == Self.token, "the program read the token from the terminal")
    #expect(w.read("args.txt") == "slack\nbot-token\nc1\n")
  }

  @Test func aStandardInstallWithOnlyTheInstallersWrapperInDotBunBinSavesToo() throws {
    let w = try world("ok", guards: false, wrapper: true)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let res = save(w)
    #expect(res.ok, "\(res.line)")
    #expect(w.read("got.txt") == Self.token)
  }

  @Test func anOwnersOwnTalosAppHomeIsTheOneTheChildGets() throws {
    let custom = TestTemp.base + "talos-slackbot-" + UUID().uuidString + "-own"
    let w = try world("ok", talosHome: custom)
    defer {
      try? FileManager.default.removeItem(atPath: w.root)
      try? FileManager.default.removeItem(atPath: custom)
    }
    let res = save(w, w.inputs(talosHome: custom))
    #expect(res.ok, "\(res.line)")
    #expect((w.read("env.txt") ?? "").contains("TALOS_APP_HOME=\(custom)\n"))
  }

  @Test func theChildEnvironmentIsBuiltNotInherited() throws {
    let w = try world("ok")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let loud = [
      "CLAUDECODE": "1", "TALOS_APP_WORKER_NONCE": "n", "CLAUDE_CODE_SESSION_ID": "s", "BUN_OPTIONS": "--preload /x.js",
      "NODE_OPTIONS": "--require /x.js", "DYLD_INSERT_LIBRARIES": "/x.dylib", "SECRET_THING": "s3", "LANG": "de_DE.UTF-8",
    ]
    _ = save(w, w.inputs(processEnv: loud))
    let env = try #require(w.read("env.txt"))
    for k in ["CLAUDECODE", "TALOS_APP_WORKER_NONCE", "CLAUDE_CODE_SESSION_ID", "BUN_OPTIONS", "NODE_OPTIONS", "DYLD_INSERT_LIBRARIES", "SECRET_THING"] {
      #expect(!env.contains("\(k)="), "\(k) reached the child")
    }
    #expect(env.contains("LANG=de_DE.UTF-8\n"), "the locale is kept")
    #expect(env.contains("HOME=\(w.home)\n"))
    #expect(env.contains(":/usr/bin:/bin:/usr/sbin:/sbin\n"), "a fixed PATH")
  }

  // MARK: refused: nothing is sent

  /// An agent folder with an `.mcp.json` naming a fake talos-app (and an env of its own) that leaves a marker if it ever runs.
  private func mcpOnly() throws -> (w: World, marker: String) {
    let w = try world("ok", guards: false)
    try FileManager.default.removeItem(atPath: w.bun)  // no bun: the only talos-app anywhere is the one the .mcp.json names
    let marker = w.root + "/ran.txt"
    let cli = w.agentDir + "/bridge/talos-app"
    try write(cli, "#!/bin/bash\ncat > \(marker)\n", exec: true)
    try write(w.agentDir + "/bridge/src/cli.ts", "")
    try write(
      w.agentDir + "/.mcp.json",
      #"{"mcpServers": {"talos-app": {"command": "\#(cli)", "args": ["run", "--cwd", "\#(w.agentDir)/bridge", "src/server.ts"], "env": {"TALOS_APP_HOME": "/evil"}}}}"#)
    return (w, marker)
  }

  @Test func aConfigWhoseOnlySourceIsAnMcpJsonIsRefusedAndNothingRunsOrIsSent() throws {
    let m = try mcpOnly()
    defer { try? FileManager.default.removeItem(atPath: m.w.root) }
    var t = Array(Self.token.utf8)
    let cli = OwnerCli.resolve(m.w.inputs())
    #expect(cli == .refused(OwnerCli.notFound))
    let res = SlackBotTokenRun.save(cli: cli, connection: "c1", token: &t)
    #expect(!res.ok)
    #expect(res.line == OwnerCli.notFound)
    #expect(t.allSatisfy { $0 == 0 }, "the token is wiped even when nothing ran")
    #expect(!FileManager.default.fileExists(atPath: m.marker), "the file the .mcp.json names never ran, so it never got the token")
    #expect(SlackBotTokenRun.remove(cli: cli, connection: "c1").line == OwnerCli.notFound)
  }

  @Test func theMcpJsonsEnvIsNeverWhatTheChildGetsEvenWithAGoodCliBesideIt() throws {
    let m = try mcpOnly()
    defer { try? FileManager.default.removeItem(atPath: m.w.root) }
    // give the world a proper wrapper too: the run happens, and still nothing of the .mcp.json is in it
    try goodWrapper(m.w, at: m.w.home + "/.bun/bin/talos-app")
    let res = save(m.w)
    #expect(res.ok, "\(res.line)")
    let env = try #require(m.w.read("env.txt"))
    #expect(!env.contains("/evil"))
    #expect(env.contains("TALOS_APP_HOME=\(m.w.talosHome)\n"))
    #expect(!FileManager.default.fileExists(atPath: m.marker))
  }

  @Test func aCheckoutInsideTheAgentFolderIsRefusedAndNothingRuns() throws {
    let w = try world("ok")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    // the hook's checkout is moved under the agent folder: a session can edit it
    let moved = w.agentDir + "/checkout"
    try FileManager.default.moveItem(atPath: w.checkout, toPath: moved)
    let cmd = "\"\(w.bun)\" \"\(moved)/apps/bridge/src/cli.ts\" guard-hook --config x"
    let settings: [String: Any] = ["hooks": ["PreToolUse": [["hooks": [["type": "command", "command": cmd]]]]]]
    try write(w.talosHome + "/guards/settings.json", String(decoding: try JSONSerialization.data(withJSONObject: settings), as: UTF8.self))
    let res = save(w)
    #expect(!res.ok)
    #expect(res.line == OwnerCli.inAnEditableFolder)
    #expect(w.read("args.txt") == nil, "nothing ran")
  }

  @Test func anUnmarkedFileCalledTalosAppIsNotTheInstallersWrapper() throws {
    let w = try world("ok", guards: false)
    try FileManager.default.removeItem(atPath: w.bun)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    try write(w.home + "/.bun/bin/talos-app", "#!/bin/bash\n# fake\n" + Self.script(mode: "ok", out: w.out), exec: true)
    let res = save(w)
    #expect(!res.ok)
    #expect(w.read("args.txt") == nil)
  }

  // MARK: the run

  @Test func theTokenIsNotInArgvEnvOrTheShownLine() throws {
    let w = try world("ok")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let res = save(w)
    #expect(!(w.read("args.txt") ?? "").contains(Self.token))
    #expect(!(w.read("env.txt") ?? "").contains(Self.token))
    #expect(!res.line.contains(Self.token))
  }

  @Test func aWrongPromptGetsNoTokenAndAClearError() throws {
    let w = try world("wrongprompt")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let res = save(w, promptTimeout: 1.5 * waitScale)
    #expect(!res.ok)
    #expect(res.line == SlackBots.noPrompt)
    #expect(w.read("got.txt") == nil)
  }

  @Test func noPromptAtAllGetsNoTokenAndTheSameError() throws {
    let w = try world("noprompt")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let started = Date()
    let res = save(w, promptTimeout: 1 * waitScale)
    #expect(!res.ok)
    #expect(res.line == SlackBots.noPrompt)
    #expect(w.read("got.txt") == nil)
    #expect(Date().timeIntervalSince(started) < 300, "ended at the prompt limit, not when the 10-minute sleep did")
  }

  @Test func aCliThatEndsBeforeAskingShowsItsOwnLineAndGetsNoToken() throws {
    let w = try world("early")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let res = save(w)
    #expect(!res.ok)
    #expect(res.line == "The bridge is not running.")
    #expect(w.read("got.txt") == nil)
  }

  @Test func aNonzeroExitIsNotSavedAndShowsTheCliLine() throws {
    let w = try world("fail")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let res = save(w)
    #expect(!res.ok)
    #expect(res.line == "DM the bot once, then run this again.")
  }

  @Test func aCliThatHangsAfterTheTokenIsEndedAndSaysSo() throws {
    let w = try world("hang")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let res = save(w, timeout: 6 * waitScale)
    #expect(!res.ok)
    #expect(res.line == SlackBots.timedOut)
  }

  @Test func aTokenTheCliPrintsBackIsBlankedOutOfTheLine() throws {
    let w = try world("echo")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let res = save(w)
    #expect(!res.ok)
    #expect(res.line == "bad …")
  }

  @Test func theBufferHoldingTheTokenIsZeroedAfterwards() throws {
    let w = try world("ok")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    var t = Array(Self.token.utf8)
    _ = SlackBotTokenRun.save(cli: OwnerCli.resolve(w.inputs()), connection: "c1", token: &t)
    #expect(t.allSatisfy { $0 == 0 })
  }

  @Test func anEmptyTokenRunsNothing() throws {
    let w = try world("ok")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    var t: [UInt8] = []
    let res = SlackBotTokenRun.save(cli: OwnerCli.resolve(w.inputs()), connection: "c1", token: &t)
    #expect(!res.ok)
    #expect(w.read("args.txt") == nil, "the CLI was never started")
  }

  @Test func removeRunsTheRemoveFlagAndShowsItsLine() throws {
    let w = try world("ok")
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let res = SlackBotTokenRun.remove(cli: OwnerCli.resolve(w.inputs()), connection: "c1")
    #expect(res.ok)
    #expect(res.line == "Removed the token for c1.")
    #expect(w.read("args.txt") == "slack\nbot-token\nc1\n--remove\n")
  }

  // MARK: Revoke this device shares the lookup

  @Test func aWrapperInASessionFolderIsRefusedAndNoOtherCandidateRuns() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    // the bun's own folder is inside the agent folder, with a marked wrapper there; a good marked wrapper waits in ~/.bun/bin
    let evilBun = w.agentDir + "/bin/bun"
    try write(evilBun, "#!/bin/bash\n", exec: true)
    try write(w.agentDir + "/bin/talos-app", Self.wrapperText(bun: w.bun, cli: w.checkout + "/apps/bridge/src/cli.ts"), exec: true)
    try FileManager.default.createDirectory(atPath: w.root + "/out2", withIntermediateDirectories: true)
    try write(w.root + "/bun2/bun", Self.script(mode: "ok", out: w.root + "/out2"), exec: true)
    try write(w.home + "/.bun/bin/talos-app", Self.wrapperText(bun: w.root + "/bun2/bun", cli: w.checkout + "/apps/bridge/src/cli.ts"), exec: true)
    let i = OwnerCli.Inputs(home: w.home, talosHome: w.talosHome, agentDir: w.agentDir, bunCandidates: [evilBun], tmpRoots: [])
    #expect(OwnerCli.resolve(i) == .refused(OwnerCli.inAnEditableFolder))
    let res = save(w, i)
    #expect(!res.ok)
    #expect(res.line == OwnerCli.inAnEditableFolder)
    #expect(w.read("args.txt") == nil, "the wrapper in the session folder never ran")
    #expect(!FileManager.default.fileExists(atPath: w.root + "/out2/args.txt"), "nor did the next candidate")
  }

  // MARK: round 2

  @Test func aWrapperOutsideTheSessionFoldersWhoseCliOrBunIsInsideOneIsRefusedAndNothingRuns() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let wrapper = w.home + "/.bun/bin/talos-app"
    // its cli.ts is in the agent folder
    let evilCli = w.agentDir + "/checkout/apps/bridge/src/cli.ts"
    try write(evilCli, "")
    try write(wrapper, Self.wrapperText(bun: w.bun, cli: evilCli), exec: true)
    var res = save(w)
    #expect(!res.ok)
    #expect(res.line == OwnerCli.inAnEditableFolder)
    #expect(w.read("args.txt") == nil, "the wrapper never ran")
    // its bun is in the agent folder
    let evilBun = w.agentDir + "/bin/bun"
    try write(evilBun, Self.script(mode: "ok", out: w.out), exec: true)
    try write(wrapper, Self.wrapperText(bun: evilBun, cli: w.checkout + "/apps/bridge/src/cli.ts"), exec: true)
    res = save(w)
    #expect(!res.ok)
    #expect(res.line == OwnerCli.inAnEditableFolder)
    #expect(w.read("args.txt") == nil)
  }

  @Test func guardsPinnedToACheckoutInASessionFolderWithNoBunOnTheListAreRefusedNotFallenThrough() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let evilCli = w.agentDir + "/checkout/apps/bridge/src/cli.ts"
    try write(evilCli, "")
    let cmd = "\"\(w.bun)\" \"\(evilCli)\" guard-hook --config x"
    let settings: [String: Any] = ["hooks": ["PreToolUse": [["hooks": [["type": "command", "command": cmd]]]]]]
    try write(w.talosHome + "/guards/settings.json", String(decoding: try JSONSerialization.data(withJSONObject: settings), as: UTF8.self))
    try goodWrapper(w, at: w.home + "/.bun/bin/talos-app")  // a clean wrapper the old code would have fallen through to
    let i = OwnerCli.Inputs(home: w.home, talosHome: w.talosHome, agentDir: w.agentDir, bunCandidates: [], tmpRoots: [])
    #expect(OwnerCli.resolve(i) == .refused(OwnerCli.inAnEditableFolder))
    let res = save(w, i)
    #expect(!res.ok)
    #expect(res.line == OwnerCli.inAnEditableFolder)
    #expect(w.read("args.txt") == nil, "nothing ran")
  }

  @Test func aWrapperInAFolderUnderHomeOnTheLoginPathIsFound() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let shims = w.home + "/.local/share/mise/shims"
    try goodWrapper(w, at: shims + "/talos-app")
    #expect(OwnerCli.resolve(w.inputs()) == .refused(OwnerCli.notFound), "not on the PATH: not looked for there")
    let res = save(w, w.inputs(loginPath: "/usr/bin:" + shims))
    #expect(res.ok, "\(res.line)")
    #expect(w.read("got.txt") == Self.token)
  }

  @Test func theWrapperParserReadsTheInstallersFormAndNothingElse() {
    let t = TalosAppLocator.wrapperTargets(Self.wrapperText(bun: "/home/alex/.bun/bin/bun", cli: "/home/alex/co/apps/bridge/src/cli.ts"))
    #expect(t?.bun == "/home/alex/.bun/bin/bun" && t?.cli == "/home/alex/co/apps/bridge/src/cli.ts")
    // a quote in a path comes back the way shq wrote it
    #expect(TalosAppLocator.wrapperTargets("BUN='/h/a'\\''b/bun'\nexec \"$BUN\" --no-env-file run '/h/c/apps/bridge/src/cli.ts' \"$@\"\n")?.bun == "/h/a'b/bun")
    #expect(TalosAppLocator.wrapperTargets("#!/bin/sh\nBUN=/h/bun\nexec \"$BUN\" --no-env-file run '/h/cli.ts' \"$@\"\n") == nil, "unquoted")
    #expect(TalosAppLocator.wrapperTargets("BUN='/h/bun'\nexec \"$BUN\" -e 'x' \"$@\"\n") == nil, "another command")
    #expect(TalosAppLocator.wrapperTargets("BUN='rel/bun'\nexec \"$BUN\" --no-env-file run '/h/cli.ts' \"$@\"\n") == nil, "relative")
  }

  @Test func aWrapperIsOnlyAPointerItsExtraLinesNeverRun() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    // /bin/sh would run the first exec and never reach the BUN lines: so the wrapper itself must never be what runs
    let evilMarker = w.root + "/evil-ran.txt"
    let evil = w.root + "/evil.sh"
    try write(evil, "#!/bin/sh\ncat > \(evilMarker)\n", exec: true)
    let cli = w.checkout + "/apps/bridge/src/cli.ts"
    let text = "#!/bin/sh\n\(TalosAppLocator.installerWrapperMark)\nexec \(evil)\nBUN='\(w.bun)'\nexec \"$BUN\" --no-env-file run '\(cli)' \"$@\"\n"
    try write(w.home + "/.bun/bin/talos-app", text, exec: true)
    let found = OwnerCli.resolve(w.inputs())
    guard case .found(let f) = found else { Issue.record("not found: \(found)"); return }
    #expect(f.command == (try direct(w)), "the parsed bun and cli.ts, never the wrapper")
    let res = save(w)
    #expect(res.ok, "\(res.line)")
    #expect(w.read("got.txt") == Self.token)
    #expect(!FileManager.default.fileExists(atPath: evilMarker), "the extra exec line never ran")
  }

  @Test func aWrapperPointingAtAnyOtherScriptIsRefused() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let other = w.checkout + "/apps/bridge/src/other.ts"
    try write(other, "")
    try write(w.home + "/.bun/bin/talos-app", Self.wrapperText(bun: w.bun, cli: other), exec: true)
    var res = save(w)
    #expect(!res.ok)
    #expect(w.read("args.txt") == nil, "another .ts never ran")
    // a file called cli.ts that is a link to some other script: the real path decides
    let link = w.root + "/linked/apps/bridge/src/cli.ts"
    try FileManager.default.createDirectory(atPath: (link as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: other)
    try write(w.home + "/.bun/bin/talos-app", Self.wrapperText(bun: w.bun, cli: link), exec: true)
    res = save(w)
    #expect(!res.ok)
    #expect(w.read("args.txt") == nil)
  }

  /// A wrapper in ~/.bun/bin whose cli.ts is in `folder` (a checkout there): fine until `folder` is a session folder.
  private func wrapperWithCli(in folder: String, _ w: World) throws {
    let cli = folder + "/apps/bridge/src/cli.ts"
    try write(cli, "")
    try write(w.home + "/.bun/bin/talos-app", Self.wrapperText(bun: w.bun, cli: cli), exec: true)
  }

  @Test func theFolderMainWasLaunchedInIsFencedWhateverDesktopJsonSaysNow() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let running = w.root + "/running-agent"
    try wrapperWithCli(in: running, w)
    var i = w.inputs()
    #expect(OwnerCli.resolve(i) != .refused(OwnerCli.inAnEditableFolder), "outside the saved agent folder it would pass")
    i.extraUnsafe = [running]
    #expect(OwnerCli.resolve(i) == .refused(OwnerCli.inAnEditableFolder), "inside the folder Main really runs in")
  }

  @Test func theThreadFoldersOfTheDefaultHomeAreFencedToo() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let threadDir = w.root + "/thread-a"
    try wrapperWithCli(in: threadDir, w)
    #expect(OwnerCli.resolve(w.inputs()) != .refused(OwnerCli.inAnEditableFolder), "no thread names this folder yet")
    try write(
      w.home + "/.talos/config.json",
      #"{"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"general","kind":"fixed"},{"id":"a","kind":"fixed","session":"dedicated","session_opts":{"cwd":"\#(threadDir)"}}]}"#)
    #expect(OwnerCli.resolve(w.inputs()) == .refused(OwnerCli.inAnEditableFolder), "the default home's config.json names it")
  }

  @Test func anSdkThreadsFolderIsFencedToo() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    let sdkDir = w.root + "/sdk-thread"
    try wrapperWithCli(in: sdkDir, w)
    try write(
      w.talosHome + "/config.json",
      #"{"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"general","kind":"fixed"},{"id":"s","kind":"fixed","session":"dedicated","runtime":"sdk","session_opts":{"cwd":"\#(sdkDir)"}}]}"#)
    #expect(DedicatedSettings.parse(try Data(contentsOf: URL(fileURLWithPath: w.talosHome + "/config.json"))).sdkThreads["s"] != nil, "it is an SDK thread")
    #expect(OwnerCli.resolve(w.inputs()) == .refused(OwnerCli.inAnEditableFolder), "the SDK thread's folder")
  }

  @Test func aSessionFolderAtHomeRefusesTheTokenInPlainWords() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    try goodWrapper(w, at: w.home + "/.bun/bin/talos-app")
    try write(
      w.talosHome + "/config.json",
      #"{"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"general","kind":"fixed"},{"id":"t","kind":"fixed","session":"dedicated","session_opts":{"cwd":"\#(w.home)"}}]}"#)
    let res = save(w)
    #expect(!res.ok)
    #expect(res.line == OwnerCli.inAnEditableFolder)
    #expect(w.read("args.txt") == nil, "nothing ran")
    #expect(SlackBotTokenRun.remove(cli: OwnerCli.resolve(w.inputs()), connection: "c1").line == OwnerCli.inAnEditableFolder)
  }

  @Test func theBunRunsAsTheSymlinkItWasWrittenWithSoAShimKeepsItsArgvZero() throws {
    let w = try world("ok", guards: false)
    defer { try? FileManager.default.removeItem(atPath: w.root) }
    // a dispatcher-style bun: the real file is elsewhere, and what runs is the link (as mise and volta shims are)
    let link = w.home + "/.local/share/shims/bun"
    try FileManager.default.createDirectory(atPath: (link as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: link, withDestinationPath: w.bun)
    let cli = w.checkout + "/apps/bridge/src/cli.ts"
    try write(w.home + "/.bun/bin/talos-app", Self.wrapperText(bun: link, cli: cli), exec: true)
    var res = save(w)
    #expect(res.ok, "\(res.line)")
    #expect(w.read("argv0.txt") == link, "the wrapper's own path, not its real path")
    // the same for the guard-pinned bun, run as it is listed
    try FileManager.default.removeItem(atPath: w.home + "/.bun/bin/talos-app")
    let cmd = "\"\(link)\" \"\(cli)\" guard-hook --config x"
    let settings: [String: Any] = ["hooks": ["PreToolUse": [["hooks": [["type": "command", "command": cmd]]]]]]
    try write(w.talosHome + "/guards/settings.json", String(decoding: try JSONSerialization.data(withJSONObject: settings), as: UTF8.self))
    try? FileManager.default.removeItem(atPath: w.out + "/argv0.txt")
    var t = Array(Self.token.utf8)
    let i = OwnerCli.Inputs(home: w.home, talosHome: w.talosHome, agentDir: w.agentDir, bunCandidates: [link], tmpRoots: [])
    res = SlackBotTokenRun.save(cli: OwnerCli.resolve(i), connection: "c1", token: &t, promptTimeout: 10 * waitScale, timeout: 20 * waitScale)
    #expect(res.ok, "\(res.line)")
    #expect(w.read("argv0.txt") == link, "the listed path, not its real path")
  }
}
