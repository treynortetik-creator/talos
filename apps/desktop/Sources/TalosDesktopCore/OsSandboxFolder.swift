import CryptoKit
import Foundation

/// The OS sandbox and the session's own folder (OsSandbox.swift; the twin of os-sandbox-folder.ts). The folder is the session's cwd, so it is
/// writable, and Claude Code RUNS OUTSIDE the sandbox what the settings and `.mcp.json` name: hook commands, the status line, helper programs
/// and stdio MCP servers. A session that could change one (or what it loads) would run its own code unsandboxed at the next tool call. So:
///  (1) the fixed protected paths are unwritable (`denyWrite`): the folder's `.claude`, `.mcp.json`, the kit's links and the instruction files,
///      the owner's `~/Library/LaunchAgents` and the kit release, each by real path (a symlink in the folder by its own name);
///  (2) a command from the PROJECT or LOCAL settings (the folder's and its git root's) or from `.mcp.json` is allowed only when it is the kit
///      release's own (reached through the folder's `hooks`/`scripts`/`kit` link, or the release itself): anything else refuses the start and
///      says to move it to the owner's user settings; a remote (http/sse) MCP server runs nothing here and is fine;
///  (3) a command from the owner's USER settings is allowed only as an absolute path to a file outside the session folder and every folder a
///      session can write (the temp roots), with nothing that depends on the working folder (npx, uvx, bunx, `bun x`, `-m`, a relative script);
///  (4) a start is refused when the kit's link is gone, when a settings file carries a `sandbox` key outside the short allow-list, a
///      `permissions.additionalDirectories`, or an Edit/Write allow rule with a path.
///  (5) the one server Talos itself writes into `.mcp.json`, `talos-app`, is allowed only as exactly `<bun> --no-env-file --config=<bridge bunfig>
///      <bridge server.ts>`, with the bun and the bridge Talos recorded in a place the sandbox cannot write (`TrustedBridge`), and an env of
///      only the keys Talos writes: bun reads `bunfig.toml` (a preload that runs code) and `.env*` from its working folder, which is the
///      writable session folder, unless it is told not to (measured, docs/SECURITY.md).
/// A file or command that is refused is never "protected instead": there is no folder-of-the-script deny any more.
enum OsSandboxFolder {
  private typealias P = OsSandboxPaths
  /// Names in a session's folder that are protected when they exist (the kit's links, the settings, the instruction files, a lead's marker).
  static let folderNames = ["hooks", "scripts", "kit", ".mcp.json", "CLAUDE.md", "AGENTS.md", ".talos-lead"]
  /// Protected even when absent: a session that created either would have settings or servers run outside the sandbox.
  static let alwaysNames = [".claude", ".mcp.json"]
  /// The kit folders the settings' hooks run scripts from.
  static let kitLinks = ["hooks", "scripts"]
  /// The names the kit install links into the release (`kit` too where present).
  static let kitNames = ["hooks", "scripts", "kit"]

  /// The kit's vendor folder (releases, `current`, the lock): the same place kit/scripts/plugin-release.py puts it (kitVendorDir in talos.ts).
  /// `env` is the session's own login environment (where `claudeDir` comes from), never the app's: a GUI process has none of the owner's variables.
  static func defaultKitDir(userHome: String, env: [String: String] = [:]) -> String {
    let base = env["TALOS_VENDOR_DIR"] ?? ((env["XDG_DATA_HOME"] ?? userHome + "/.local/share") + "/talos")
    return env["TALOS_KIT_HOME"] ?? base + "/kit"
  }

  private static func readJSON(_ path: String) -> [String: Any]? {
    guard let d = FileManager.default.contents(atPath: path) else { return nil }
    return SettingsJSON.object(d)
  }

  /// The settings files a session loads from `dir` that it could write: project and local.
  private static func projectSettings(_ dir: String) -> [(name: String, file: String)] {
    ["settings.json", "settings.local.json"].map { ($0, dir + "/.claude/" + $0) }
  }

  /// Every command string of a settings object: hooks (by event name, so the order is the same every run), the status line, and the helpers
  /// Claude Code runs. Each comes with `name`, how a refusal says which one it is (the hook's event and number, or the setting's key): a refusal
  /// never prints the command, which can hold a secret. A hook's number counts every entry of the event's `hooks` lists (a prompt, agent or http
  /// hook too, which is not returned), flat across the matcher groups, from 1, per event.
  private static func settingsCommands(_ s: [String: Any]) -> [(name: String, cmd: String)] {
    var out: [(name: String, cmd: String)] = []
    let hooks = s["hooks"] as? [String: Any] ?? [:]
    for event in hooks.keys.sorted() {
      var n = 0
      for g in (hooks[event] as? [Any] ?? []) {
        for h in ((g as? [String: Any])?["hooks"] as? [Any] ?? []) {
          n += 1
          if let c = (h as? [String: Any])?["command"] as? String { out.append(("the \(event) hook (number \(n))", c)) }
        }
      }
    }
    if let line = (s["statusLine"] as? [String: Any])?["command"] as? String { out.append(("statusLine", line)) }
    for k in ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "otelHeadersHelper"] {
      if let v = s[k] as? String { out.append((k, v)) }
    }
    return out
  }

  private static let wordBreaks = CharacterSet(charactersIn: "\"'`;|&()<>=").union(.whitespacesAndNewlines)
  private static let projectDir = #"\$(?:\{CLAUDE_PROJECT_DIR\}|CLAUDE_PROJECT_DIR)"#

  /// The one form of a hook line in which the shell certainly keeps the folder's path as ONE word, and so does this check: an optional plain
  /// interpreter (no flag), then the folder variable inside double quotes, then a path of plain characters (`"$CLAUDE_PROJECT_DIR"/hooks/x.sh`,
  /// `python3 "$CLAUDE_PROJECT_DIR/hooks/x.py"`). That is what the kit writes, and the only whole hook line credited as the kit's own (no `bun`: it reads `bunfig.toml` and `.env` from the
  /// working folder; no relative path). Anything else with a space in the folder's path is cut like the shell would.
  private static let simpleHook = try? NSRegularExpression(
    pattern: #"^(?:(bash|sh|zsh|python3?|node) )?(?:"\#(projectDir)"/([A-Za-z0-9._@+/-]*)|"\#(projectDir)/([A-Za-z0-9._@+/-]*)")\z"#)

  /// The words of a shell command line that may name a file: quotes, `;`, `|`, `&`, `(`, `)`, `<`, `>`, `=` taken apart. The project folder
  /// variable (and its braced form, with a quote that closes right after it) becomes the folder BEFORE the cut, as the shell cuts what it expands,
  /// so a folder path with a space in it is cut there too (and refused), except in the simple hook form (`simpleHook`) whose folder path stays one word.
  private static func words(_ cmd: String, _ folder: String) -> [String] { tokens(cmd, folder, bare: true).filter { $0.utf16.count > 1 } }

  /// All the words, one-letter ones too (`bun x`). A command with a NUL in it has none (nothing real carries one).
  private static func tokens(_ cmd: String, _ folder: String, bare: Bool = false) -> [String] {
    if cmd.unicodeScalars.contains("\u{0}") { return [] }
    let ns = cmd as NSString
    if let m = simpleHook?.firstMatch(in: cmd, range: NSRange(location: 0, length: ns.length)) {
      var out: [String] = []
      if m.range(at: 1).location != NSNotFound { out.append(ns.substring(with: m.range(at: 1))) }
      let rel = m.range(at: 2).location != NSNotFound ? m.range(at: 2) : m.range(at: 3)
      out.append(folder + "/" + ns.substring(with: rel))
      return out
    }
    let replaced = cmd.replacingOccurrences(
      of: #"\$\{CLAUDE_PROJECT_DIR\}["']?|\$CLAUDE_PROJECT_DIR(?![A-Za-z0-9_])["']?"#, with: NSRegularExpression.escapedTemplate(for: folder), options: .regularExpression)
    let cut = replaced.components(separatedBy: wordBreaks).filter { !$0.isEmpty }
    guard bare else { return cut }
    // the bare word each command of the line runs as a file of the working folder (`bash evil`, `. evil`): named as `./word`, after the words
    let scripts = replaced.components(separatedBy: segmentBreaks).compactMap { seg in
      bareScript(seg.components(separatedBy: shellSpace).filter { !$0.isEmpty })
    }
    return cut + scripts
  }

  /// JavaScript's `\s`: what a regular expression there counts as white space (not Foundation's set, which lacks U+FEFF and has U+0085).
  private static let jsSpace = CharacterSet(charactersIn: "\t\n\u{0B}\u{0C}\r \u{A0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}")
  private static let shellSpace = jsSpace.union(CharacterSet(charactersIn: "\"'`<>"))
  private static let segmentBreaks = CharacterSet(charactersIn: ";|&()\n")

  /// Programs that run the script named by their first non-flag argument (a bare word there is read from the working folder).
  private static let scriptRunners = try? NSRegularExpression(
    pattern: #"^(?:python[0-9.]*|node|deno|bun|tsx|bash|sh|zsh|dash|ksh|csh|tcsh|fish|ruby|perl|php|lua)\z"#)
  /// Prefixes that run the next word as the program.
  private static let programPrefixes = try? NSRegularExpression(pattern: #"^(?:env|exec|nohup|time|command|sudo)\z"#)
  private static let assignment = try? NSRegularExpression(pattern: #"^[A-Za-z_][A-Za-z0-9_]*="#)

  /// The bare word a command (its words, program first) runs as a file of the working folder, as `./word`, or nil: the word after `.` or
  /// `source`, or the first word that is no flag after an interpreter (`bash evil`, `node evil`, `bun run evil`, `python3 -m evil`). A word with
  /// a slash is named already; a bare word is not, and the shell reads it from the folder it runs in, which the session can write.
  static func bareScript(_ tokens: [String]) -> String? {
    var t = tokens[...]
    while true {
      while let f = t.first, !f.isEmpty, matches(assignment, f) { t = t.dropFirst() }
      if let f = t.first, matches(programPrefixes, (f as NSString).lastPathComponent) { t = t.dropFirst() } else { break }
    }
    let prog = t.first ?? ""
    let at = { (i: Int) -> String? in t.count > i ? t[t.startIndex + i] : nil }
    var word: String?
    if prog == "." || prog == "source" {
      word = at(1)
    } else if matches(scriptRunners, (prog as NSString).lastPathComponent) {
      var i = 1
      while i < t.count {
        let x = t[t.startIndex + i]
        if x == "-m" { word = at(i + 1); break }
        if x.hasPrefix("-") || (i == 1 && x == "run") { i += 1; continue }
        word = x
        break
      }
    }
    guard let w = word, !w.isEmpty, !w.contains("/"), !w.hasPrefix("-") else { return nil }
    return "./" + w
  }

  /// A flag that makes a program read an argument as code or a command line (`-c`, `-e`, `-p`, `-m`, `--eval`): its other arguments are then not plain file names.
  private static let runsItsArgument = try? NSRegularExpression(pattern: #"^(?:-[A-Za-z]*[cepm][A-Za-z]*|--eval|--print|--command)$"#)
  /// The programs that take a file argument as one file, with no flag that says otherwise: not env, xargs, ssh, su, watch, script (they cut an argument again).
  private static let fileTakers = try? NSRegularExpression(pattern: #"^(?:node|bun|python[\d.]*|bash|sh|zsh)$"#)
  private static func matches(_ re: NSRegularExpression?, _ s: String) -> Bool { re?.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil }

  /// The words of a stdio MCP server's command and arguments. They are no shell line: the program gets each one as it is. For a program that
  /// takes a file argument as one file (`fileTakers`), with no flag that makes it run an argument as code, an absolute path with a space in it that
  /// exists as written is that one file (a kit release in a folder with a space). Any other argument is cut as a shell line is, which only ever finds more.
  private static func argvWords(_ argv: [String], _ folder: String) -> [String] {
    let whole = matches(fileTakers, ((argv.first ?? "") as NSString).lastPathComponent) && !argv.contains { matches(runsItsArgument, $0) }
    let others = wordBreaks.subtracting(CharacterSet(charactersIn: " "))
    let ws = argv.flatMap { a -> [String] in
      let plain = whole && a.hasPrefix("/") && a.contains(" ") && a.rangeOfCharacter(from: others) == nil && P.lstatOk(a)
      return plain ? [a] : words(a, folder)
    }
    return bareScript(argv).map { ws + [$0] } ?? ws
  }

  /// The only argv forms of a stdio server credited as the kit's own: `[<absolute file>, ...args]`, or `[bash|sh|zsh|node|python3, <absolute file>,
  /// ...args]` with nothing between the interpreter and the file (a shell may take `-x` or `-e` first). Any wrapper (env, nice, timeout, busybox,
  /// npx, ...) or flag that takes a value is not the kit's. Which file it is, and that it is the kit's, is checked after.
  static func argvForm(_ argv: [String]) -> Bool {
    guard let first = argv.first else { return false }
    if first.hasPrefix("/") { return true }
    guard ["bash", "sh", "zsh", "node", "python3"].contains(first) else { return false }
    var i = 1
    if ["bash", "sh", "zsh"].contains(first) { while i < argv.count, argv[i] == "-x" || argv[i] == "-e" { i += 1 } }
    return i < argv.count && argv[i].hasPrefix("/")
  }

  private static let scriptExt = try? NSRegularExpression(pattern: #"\.(?:py|sh|js|mjs|cjs|ts|rb|pl)$"#)
  private static func isScriptName(_ w: String) -> Bool { scriptExt?.firstMatch(in: w, range: NSRange(w.startIndex..., in: w)) != nil }

  /// The words of a command that name a file or folder: a path (a slash in it, `~`, a `$`) or a script by its extension; flags are not.
  private static func pathWords(_ cmd: String, _ folder: String) -> [String] { naming(words(cmd, folder)) }
  private static func naming(_ ws: [String]) -> [String] {
    ws.filter { !$0.hasPrefix("-") && ($0.contains("/") || $0.hasPrefix("~") || $0.contains("$") || isScriptName($0)) }
  }

  /// A command on one plain line for a refusal: control characters and runs of blanks become one space, and a long one is cut.
  /// The hook and server lines (`limit`) are not cut short at 160: the TypeScript side prints the whole command, so a long folder path reads the same on both.
  private static func shown(_ cmd: String, limit: Int = 160) -> String {
    let one = cmd.unicodeScalars.map { CharacterSet.controlCharacters.contains($0) ? " " : String($0) }.joined()
      .split(separator: " ", omittingEmptySubsequences: true).joined(separator: " ")
    return one.count > limit ? String(one.prefix(limit)) + "..." : one
  }

  /// The folders every program can write to, by real path, in the order the TypeScript side lists them: the process's TMPDIR, the app's temp
  /// folder, /tmp, /private/tmp, /var/folders, /private/var/folders.
  static func tempRoots() -> [String] {
    var roots: [String] = []
    let listed = [ProcessInfo.processInfo.environment["TMPDIR"], NSTemporaryDirectory(), "/tmp", "/private/tmp", "/var/folders", "/private/var/folders"]
    for t in listed.compactMap({ $0 }) where !t.isEmpty {
      if let r = try? P.real(t), r != "/", !roots.contains(r) { roots.append(r) }
    }
    return roots
  }

  /// A path by its real spelling, its own name kept: the folders on its way are resolved (the file need not exist).
  static func realName(_ p: String) -> String {
    var rest: [String] = []
    var d = (p as NSString).deletingLastPathComponent
    while true {
      if let r = try? P.real(d) { return P.join(r, (rest.reversed() + [(p as NSString).lastPathComponent]).joined(separator: "/")) }
      let up = (d as NSString).deletingLastPathComponent
      if up == d || up.isEmpty { return p }
      rest.append((d as NSString).lastPathComponent)
      d = up
    }
  }

  /// What the sandbox never lets a session write: the fixed protected names of the folder (the kit's links by their own name), the files bun
  /// would load from its working folder (`bunfig.toml`, `.env`, and `.env.*` as a pattern: Claude Code's sandbox takes patterns), the owner's
  /// `~/Library/LaunchAgents` (a session could otherwise plant a login job that runs outside the sandbox), the kit release and the clone Talos's
  /// bridge runs from, each by real path. The session's own scripts are not here: a command that would need them locked is refused instead.
  static func denyWrite(_ folder: String, userHome: String? = nil, kitDir: String? = nil, trusted: Trusted? = nil) -> [String] {
    var out: [String] = []
    func add(_ p: String) { if !out.contains(p) { out.append(p) } }
    func real(_ p: String) -> String { (try? P.real(p)) ?? realName(p) }  // a link is followed (the kernel compares real paths); a missing folder is where it would be
    for n in alwaysNames { add(folder + "/" + n) }
    for n in folderNames where P.lstatOk(folder + "/" + n) { add(folder + "/" + n) }
    for n in bunFiles { add(folder + "/" + n) }
    if let h = userHome { add(real(h + "/Library/LaunchAgents")) }
    if let k = kitDir { add(real(k)) }
    // the recorded clone, its bridge folder and the bun(s), whatever the session's folder: a folder that holds or sits inside them is refused at launch
    if let t = trusted { for p in t.recordedPaths.denyOrder { add(p) } }
    return out
  }

  /// What bun loads from its working folder, which for an MCP server Claude Code starts is the writable session folder.
  static let bunFiles = ["bunfig.toml", ".env", ".env.*"]

  /// What Talos recorded in a place the sandbox cannot write: the bun it runs (by real path) and the bridge folder it runs from
  /// (`<clone>/apps/bridge`, by real path).
  struct Trusted {
    var bun: String
    var bridgeDir: String
    var extraBuns: [String] = []
    var bunInTemp = false
    /// The clone the bridge runs from: two folders above `apps/bridge`; the bridge folder itself when it is not laid out so.
    var clone: String {
      let up = ((bridgeDir as NSString).deletingLastPathComponent as NSString)
      return bridgeDir.hasSuffix("/apps/bridge") ? up.deletingLastPathComponent : bridgeDir
    }
  }

  // MARK: the kit's own, and what a user setting may run

  private static func leadsInto(_ p: String, _ dir: String) -> Bool {
    guard let target = try? P.real(p), let root = try? P.real(dir) else { return false }
    return target == root || target.hasPrefix(root + "/")
  }

  static func under(_ p: String, _ d: String) -> Bool { p == d || p.hasPrefix(d + "/") }

  /// A file's real path: links followed when it exists, else its folders resolved.
  static func realOf(_ p: String) -> String { (try? P.real(p)) ?? realName(p) }

  /// Is `p` (by real path; a missing tail as typed) inside one of the folders a session can write? A name not on the disk yet is compared with case and
  /// Unicode form ignored (`foldName`), as the Mac's disk will once a session makes it. It can only count more paths as writable than a plain `under`,
  /// never fewer (TypeScript `inWritable`).
  static func inWritable(_ p: String, _ writable: [String]) -> Bool {
    let f = foldName(realOf(p))
    return writable.contains { fenceUnder(f, foldName($0)) }
  }

  /// A path with a link on it that leads nowhere (yet), at the end or anywhere above: whoever makes the target later (in a temp folder, say)
  /// decides what runs. A path whose only problem is that its last name is missing, in a folder that resolves, is not one.
  private static func hasDanglingLink(_ p: String) -> Bool {
    if (try? P.real(p)) != nil { return false }
    if (try? P.real((p as NSString).deletingLastPathComponent)) == nil { return true }
    return P.lstatOk(p)
  }

  /// The path segments as the kernel cuts them: at every `/` byte (a `/` with a combining mark after it is still one `/` there).
  private static func hasDotSegment(_ w: String) -> Bool {
    w.utf8.split(separator: 0x2F, omittingEmptySubsequences: false).contains { $0.elementsEqual([0x2E]) || $0.elementsEqual([0x2E, 0x2E]) }
  }

  /// The files a command line names, by the path as written (made absolute against the folder, links not followed): a word that is an absolute or
  /// folder-relative path, whether or not the file exists yet, or a script by name. A word that still has a `$` in it is whatever the environment
  /// says, a `~` word is someone's home folder, and a path with a `.` or `..` segment goes where the links on its way say: each is named as it
  /// stands, so it is never the kit's own.
  private static func namedFiles(_ ws: [String], _ folder: String) -> [String] {
    var out: [String] = []
    for w in ws {
      if w.contains("$") { out.append(w); continue }
      if w.utf8.contains(0x2F), hasDotSegment(w) { out.append("$" + w); continue }
      var abs: String?
      if w.hasPrefix("/") { abs = w }
      else if w.hasPrefix("./") || (w.contains("/") && !w.hasPrefix("-")) { abs = P.resolve(folder, w) }
      else if isScriptName(w) { abs = P.resolve(folder, w) }
      else if w.hasPrefix("~") { out.append(w); continue }
      // the folder itself is named too (it is writable), never skipped
      if let a = abs { out.append(a) }
    }
    return out
  }

  /// Is every file this command names the kit release's own, credited by the path as written? A hook line only whole (`simpleHook`), a server
  /// only in the forms `argvForm` allows; each file through the folder's own `hooks`/`scripts`/`kit` link into the release, a lead's hook, or by
  /// path inside the release; never when the kit sits where a session can write (`blockedByWritable` then says so), or on a dangling link.
  private static func kitOwn(
    _ cmd: String, _ folder: String, _ kitDir: String, templates: String?, argv: [String]?, writableRoots: [String]?
  ) -> (ok: Bool, blockedByWritable: Bool) {
    // credited only whole, in the form the kit writes: the shell and the programs read anything else (a bare word run from the folder, a
    // variable, a nested shell, a wrapper) in ways this check cannot follow
    if let argv { if !argvForm(argv) { return (false, false) } } else if !matches(simpleHook, cmd) { return (false, false) }
    let kit = realOf(kitDir)
    let roots = [folder] + (writableRoots ?? tempRoots())
    let kitWritable = roots.contains { under(kit, $0) || under($0, kit) || under(kitDir, $0) }
    var blocked = false
    func kitFile(_ path: String) -> Bool {
      let f = path.replacingOccurrences(of: "/{2,}", with: "/", options: .regularExpression)  // a doubled slash is the same path
      if f.contains("$") || f.hasPrefix("~") || f == folder { return false }
      let own: Bool
      if under(f, folder) {
        if isLeadHook(f, folder, templates) { return true }
        let first = String(f.dropFirst(folder.count + 1).split(separator: "/").first ?? "")
        let link = folder + "/" + first
        own = kitNames.contains(first) && P.isLink(link) && leadsInto(link, kit) && under(realOf(f), kit)
      } else {
        own = (under(f, kit) || under(f, kitDir)) && under(realOf(f), kit)
      }
      if own && hasDanglingLink(f) { return false }
      if own && kitWritable { blocked = true; return false }
      return own
    }
    let files = namedFiles(argv.map { argvWords($0, folder) } ?? words(cmd, folder), folder)
    let ok = !files.isEmpty && files.allSatisfy(kitFile)
    return (ok, blocked)
  }

  /// A lead's hook: `<folder>/.claude/hooks/<name>`, directly there, a regular file (never a link) whose bytes are exactly those of `<name>` in the lead
  /// templates of the clone Talos recorded (`kit/templates/lead`, what `lead init` copies). The folder's `.claude` is unwritable from a session, but a
  /// file put there before the switch went on is only as good as its content, so the content is what is compared, never the place.
  private static func isLeadHook(_ abs: String, _ folder: String, _ templates: String?) -> Bool {
    guard let templates, (abs as NSString).deletingLastPathComponent == folder + "/.claude/hooks", !P.isLink(folder + "/.claude/hooks") else { return false }
    let name = (abs as NSString).lastPathComponent
    var st = stat()
    guard lstat(abs, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, let have = FileManager.default.contents(atPath: abs),
      let want = FileManager.default.contents(atPath: templates + "/" + name)
    else { return false }
    return SHA256.hash(data: have) == SHA256.hash(data: want)
  }

  /// `env`'s own flags that run, cut again or move to another folder (`-S`, `-C`, `-P`, and the long forms): a command that has one is never credited
  /// (TypeScript `ENV_RUNS_OR_MOVES`).
  private static let envRunsOrMoves = try? NSRegularExpression(
    pattern: #"^(?:-[A-Za-z]*[SCP][A-Za-z]*|--(?:split-string|chdir|default-signal|block-signal|ignore-signal)(?:=.*)?)\z"#)
  /// The `env` flags that only change its environment (TypeScript's inline check in `unwrapped`).
  private static let envPlainFlags = try? NSRegularExpression(pattern: #"^(?:-[iv0]+|--ignore-environment|--unset=.*|--null|--debug|-)\z"#)
  private static let pythons = try? NSRegularExpression(pattern: #"^python[0-9.]*\z"#)
  /// Interpreters that run a script named by their first path argument (TypeScript `INTERPRETERS`).
  private static let interpreters = try? NSRegularExpression(pattern: #"^(?:python[0-9.]*|node|deno|bun|tsx|bash|sh|zsh|dash|ruby|perl|php)\z"#)

  /// The words of one command with the wrappers that run the next word as the program taken off (`env` with its flags and NAME=value words, `exec`, `nohup`,
  /// `time`, `command`, `sudo`, as the shell would), or nil when `env` carries a flag this check cannot follow. A wrapper with nothing after it is the
  /// program itself (TypeScript `unwrapped`).
  private static func unwrapped(_ words: [String]) -> [String]? {
    var t = words
    while true {
      while let f = t.first, !f.isEmpty, matches(assignment, f) { t.removeFirst() }
      guard let wrapper = t.first, !wrapper.isEmpty, matches(programPrefixes, (wrapper as NSString).lastPathComponent), t.count > 1 else { return t }
      t.removeFirst()
      if (wrapper as NSString).lastPathComponent != "env" { continue }
      while let f = t.first, f.hasPrefix("-") || matches(assignment, f) {
        t.removeFirst()
        if matches(envRunsOrMoves, f) { return nil }
        if f == "-u" || f == "--unset" { if !t.isEmpty { t.removeFirst() } } else if f.hasPrefix("-") && !matches(envPlainFlags, f) { return nil }
      }
      if t.isEmpty { return [wrapper] }
    }
  }

  /// Shell builtins (and `tee`) that run no file of their own: a command that is one of them, by its bare name, needs no absolute program. Its words
  /// are still checked (TypeScript `NO_PROGRAM`).
  private static let noProgram = try? NSRegularExpression(pattern: #"^(?:true|false|:|exit|echo|printf|test|\[|\]|tee)\z"#)
  /// A redirect word: `>f`, `2>&1`, `&>f`, `>>f`, `<f`, `>&2`; with the target in the same word, or (just the operator) in the next one (TypeScript `REDIRECT`).
  private static let redirect = try? NSRegularExpression(pattern: #"^(?:[0-9]*|&)(?:>>?|<<<?|>&|<&)(.*)\z"#)
  /// `wordBreaks` with JavaScript's white space, as the TypeScript `WORD_BREAK` cuts a word.
  private static let jsWordBreaks = CharacterSet(charactersIn: "\"'`;|&()<>=").union(jsSpace)

  /// A command line as the shell reads it, cut into commands, each a list of words: quotes and escapes taken off, nothing cut inside quotes, a `#`
  /// comment dropped, redirects (and their targets) left out. A command is cut at `;`, `|`, `&`, a new line, a parenthesis and a backtick, except a `&`
  /// that belongs to a redirect (`2>&1`, `>&2`, `&>f`). nil when a double-quoted string runs a command (`$(` or a backtick in it)
  /// (TypeScript `commandParts`).
  private static func commandParts(_ cmd: String) -> [[String]]? {
    let c = Array(cmd.unicodeScalars)
    func at(_ i: Int) -> Unicode.Scalar? { i >= 0 && i < c.count ? c[i] : nil }
    var parts: [[String]] = []
    var cur: [String] = []
    var word = String.UnicodeScalarView()
    var has = false
    var q: Unicode.Scalar?
    func endWord() {
      if has { cur.append(String(word)) }
      word = String.UnicodeScalarView()
      has = false
    }
    func endPart() {
      endWord()
      if !cur.isEmpty { parts.append(cur) }
      cur = []
    }
    var i = 0
    while i < c.count {
      let ch = c[i]
      if q == "'" {
        if ch == "'" { q = nil } else { word.append(ch) }
      } else if q == "\"" {
        if ch == "\"" { q = nil } else if ch == "`" || (ch == "$" && at(i + 1) == "(") { return nil }
        else if ch == "\\", i + 1 < c.count { i += 1; word.append(c[i]) }
        else { word.append(ch) }
      } else if ch == "'" || ch == "\"" {
        q = ch
        has = true
      } else if ch == "\\", i + 1 < c.count {
        i += 1
        word.append(c[i])
        has = true
      } else if ch == "\n" {
        endPart()
      } else if jsSpace.contains(ch) {
        endWord()
      } else if ch == "#" && !has {
        while i + 1 < c.count, c[i + 1] != "\n" { i += 1 }
      } else if ch == "&" && (at(i - 1) == ">" || at(i - 1) == "<" || at(i + 1) == ">") {
        word.append(ch)
        has = true
      } else if ";|&()`".unicodeScalars.contains(ch) {
        endPart()
      } else {
        word.append(ch)
        has = true
      }
      i += 1
    }
    endPart()
    return parts.map(withoutRedirects).filter { !$0.isEmpty }
  }

  private static func withoutRedirects(_ words: [String]) -> [String] {
    var out: [String] = []
    var i = 0
    while i < words.count {
      let w = words[i]
      if let m = redirect?.firstMatch(in: w, range: NSRange(w.startIndex..., in: w)) {
        if m.range(at: 1).length == 0 { i += 1 }
      } else {
        out.append(w)
      }
      i += 1
    }
    return out
  }

  /// May the owner's user settings run this command: an absolute path to a file outside the session folder and every temp root (the folders a
  /// session can write), with nothing that depends on the working folder: no npx, uvx, bunx, `bun x`, python `-m`, no relative script. Each command of
  /// the line (see `commandParts`) must pass on its own, with `env` and the other wrappers taken off to the real program, which is an absolute path
  /// outside (or a shell builtin or `tee`, as long as one command is a file); and every word that names a file or a script must be an absolute path
  /// outside. A word with a `$` and no slash (`"$HOME"`) names nothing (TypeScript `userCommandOk`).
  /// `sessionWritable` replaces the temp roots (tests only: a tree made in a temp folder cannot place a hook outside them).
  static func userCommandOK(_ cmd: String, _ folder: String, sessionWritable: [String]? = nil) -> Bool {
    if cmd.unicodeScalars.contains("\u{0}") { return false }  // nothing real carries one: this side's own rule
    let realFolder = (try? P.real(folder)) ?? folder
    let roots = [realFolder] + (sessionWritable ?? tempRoots())
    func outside(_ f: String) -> Bool {
      guard f.hasPrefix("/"), !f.contains("$") else { return false }
      return !inWritable(f, roots)  // a link at the last name is followed, as the kernel does
    }
    guard let parts = commandParts(cmd), !parts.isEmpty else { return false }
    var file = false
    for part in parts {
      guard let t = unwrapped(part) else { return false }
      let prog = t.first ?? ""
      let base = (prog as NSString).lastPathComponent
      if ["npx", "uvx", "bunx", "pnpx"].contains(base) || (base == "bun" && t.count > 1 && t[1] == "x")
        || (matches(pythons, base) && t.contains("-m"))
      { return false }
      // bun loads `bunfig.toml` (a preload that runs code) and `.env*` from its working folder unless told not to: both flags, the config a file nobody can write
      if base == "bun" {
        guard let conf = t.first(where: { $0.hasPrefix("--config=") }).map({ String($0.dropFirst("--config=".count)) }), !conf.isEmpty,
          t.contains("--no-env-file"), outside(conf)
        else { return false }
      }
      // a script by a bare word (`bash evil`, `. evil`, `python3 -m evil`) is read from the folder the hook starts in
      if bareScript(t) != nil { return false }
      var target = prog
      if matches(interpreters, base) { target = t.dropFirst().first { !$0.hasPrefix("-") && $0 != "run" } ?? "" }
      if matches(noProgram, prog) {
        // no file runs here; its words are checked below
      } else if !outside(target) {
        return false
      } else {
        file = true
      }
      for w in t {
        let text = w.replacingOccurrences(
          of: #"\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR(?![A-Za-z0-9_])"#, with: NSRegularExpression.escapedTemplate(for: folder), options: .regularExpression)
        if text.contains("$") && !text.contains("/") { continue }
        let named = namedFiles(text.components(separatedBy: jsWordBreaks).filter { $0.utf16.count > 1 }, folder)
        if !named.allSatisfy(outside) { return false }
      }
    }
    return file
  }

  /// The env keys Talos writes into its server's entry (mcpEntry in mcp-config.ts): nothing else may be set (NODE_OPTIONS, BUN_*, DYLD_*, PATH, ...).
  static let talosEnvKeys = ["TALOS_APP_HOME", "TALOS_AGENT_DIR", bunCacheKey]

  /// Why the folder's `talos-app` entry is not Talos's own, or nil when it is: `<bun> --no-env-file --config=<bridge>/bunfig.toml
  /// <bridge>/src/server.ts` by real paths equal to the recorded ones, an env of Talos's keys only. `old` is the form earlier installs wrote
  /// (`bun run --cwd <bridge> --silent src/server.ts`), which is refused with its own line.
  enum TalosEntry: Equatable { case ok, old, noRecord, why(String) }

  static func talosEntry(_ entry: [String: Any], folder: String, talosHome: String, trusted: Trusted?) -> TalosEntry {
    let allowed: Set<String> = ["command", "args", "env", "type"]
    if let k = entry.keys.sorted().first(where: { !allowed.contains($0) }) { return .why("it sets \(k)") }
    if let t = entry["type"] as? String, t.lowercased() != "stdio" { return .why("its type is \(t)") }
    guard let trusted else { return .noRecord }
    let realFolder = (try? P.real(folder)) ?? folder
    guard let bridge = try? P.real(trusted.bridgeDir) else { return .why("the bridge Talos recorded is not there") }
    if bridge == realFolder || bridge.hasPrefix(realFolder + "/") { return .why("the bridge Talos recorded is inside the session folder") }
    if trusted.bunInTemp { return .why("its bun is in a shared temp folder") }
    guard let command = entry["command"] as? String, command.hasPrefix("/"), let bun = try? P.real(command), bun == ((try? P.real(trusted.bun)) ?? trusted.bun)
    else { return .why("its command is not the bun Talos uses") }
    let args = (entry["args"] as? [Any])?.compactMap { $0 as? String } ?? []
    if let env = entry["env"] {
      guard let e = env as? [String: Any] else { return .why("its env is not a list of settings") }
      if let k = e.keys.sorted().first(where: { !talosEnvKeys.contains($0) }) { return .why("its env sets \(k)") }
      if let v = e[bunCacheKey], (v as? String) != "0" { return .why("its env sets \(bunCacheKey) to something else") }
      if let h = e["TALOS_APP_HOME"] as? String, (try? P.real(h)) != (try? P.real(talosHome)) { return .why("its TALOS_APP_HOME is not this Talos home") }
      if e.values.contains(where: { !($0 is String) }) { return .why("an env value is not a string") }
    }
    let server = bridge + "/src/server.ts", config = bridge + "/bunfig.toml"
    func same(_ a: String, _ b: String) -> Bool { (try? P.real(a)) == (try? P.real(b)) && (try? P.real(a)) != nil }
    if args.count == 3, args[0] == "--no-env-file", args[1].hasPrefix("--config="), same(String(args[1].dropFirst("--config=".count)), config) {
      return same(args[2], server) ? .ok : .why("its script is not Talos's bridge")
    }
    if args.count == 5, args[0] == "run", args[1] == "--cwd", args[3] == "--silent", args[4] == "src/server.ts", same(args[2], bridge) { return .old }
    return .why("it is not `--no-env-file --config=<bridge>/bunfig.toml <bridge>/src/server.ts`")
  }

  /// The `talos-app` entry of `file`, judged as the file Talos itself wrote: one plain line naming the file and how to fix it, or nil when it is Talos's own.
  static func talosEntryLine(file: String, entry: [String: Any], folder: String, talosHome: String, trusted: Trusted?) -> String? {
    switch talosEntry(entry, folder: folder, talosHome: talosHome, trusted: trusted) {
    case .ok: return nil
    case .noRecord:
      return "\(file) has a talos-app server, and Talos can't confirm which bridge this folder runs (the guards aren't installed); install them from Settings, then start again"
    case .old:
      return "\(file) has a talos-app server in the old form; run talos-app doctor to rewrite it, then start again"
    case .why(let why):
      return "\(file) has a talos-app server that is not Talos's own (\(why)); run talos-app adopt for this folder, then start again"
    }
  }

  /// Every command that runs outside the sandbox, and where it comes from, in a fixed order: the folder's project and local settings, then its
  /// git root's, then `.mcp.json`, then the owner's user settings. One plain line for the first one that may not run, or nil.
  static func commandProblem(
    _ folder: String, claudeDir: String, loadsProject: Bool, kitDir: String, talosHome: String = "", trusted: Trusted? = nil,
    writableRoots: [String]? = nil, userHome: String? = nil
  ) -> String? {
    let templates = trusted.map { $0.clone + "/kit/templates/lead" }
    func moved(_ where_: String, _ what: String, blocked: Bool = false) -> String {
      blocked
        ? "\(where_) runs \(what), which would be the kit's own, but the kit release (\(realOf(kitDir))) sits where a session can write (the session folder or a shared temp folder); move the kit out of there, then start again"
        : "\(where_) runs \(what), which is not the kit's own; move it to your user settings (~/.claude/settings.json), then start again"
    }
    if loadsProject {
      // the settings commands of every folder Claude Code loads from (a `.git` file's main checkout too); the `.mcp.json` check below keeps to the folder and its git root
      let loaded = loadedRoots(folder, userHome: userHome)
      if let problem = loaded.problem { return problem }
      for d in loaded.dirs {
        for (_, file) in projectSettings(d) {
          for (name, c) in settingsCommands(readJSON(file) ?? [:]) {
            let r = kitOwn(c, folder, kitDir, templates: templates, argv: nil, writableRoots: writableRoots)
            if !r.ok {
              let why = moved(file, name, blocked: r.blockedByWritable)
              // a kit in a writable place is a problem with the kit's location, not with the setting: its own words stay
              return r.blockedByWritable ? why : linkedWording(why, folder: folder, linked: loaded.linked)
            }
          }
        }
      }
      var own: [String] = []
      for d in [folder, gitRoot(folder)] where !own.contains(d) { own.append(d) }
      for d in own {
        // the servers of `.mcp.json` are not loaded by a locked session (it runs `--strict-mcp-config` with Talos's own file), so only the
        // `talos-app` entry is still judged here, as the file Talos itself wrote (the others are checked, and left out, by OsSandboxMcpHarden)
        let talos = ((readJSON(d + "/.mcp.json")?["mcpServers"] as? [String: Any])?["talos-app"] as? [String: Any]) ?? [:]
        let type = (talos["type"] as? String)?.lowercased()
        if talos["command"] is String, type != "http", type != "sse",
          let bad = talosEntryLine(file: d + "/.mcp.json", entry: talos, folder: folder, talosHome: talosHome, trusted: trusted) {
          return bad
        }
      }
    }
    for (name, c) in settingsCommands(readJSON(claudeDir + "/settings.json") ?? [:]) where !userCommandOK(c, folder) {
      return "\(claudeDir)/settings.json runs \(name), which the extra lock cannot allow (it must be an absolute path to a file outside the session folder and every folder a session can write, with no npx, uvx, bunx, bun x, -m or relative script); change it, then start again"
    }
    return nil
  }

  /// The folder's `hooks` or `scripts` link is gone while the settings still run scripts from it: the hooks would silently not run. Only a command
  /// that names a file directly in the folder's `hooks` or `scripts` counts: a lead's `.claude/hooks/...` is a different folder.
  static func kitProblem(_ folder: String) -> String? {
    let commands = projectSettings(folder).flatMap { settingsCommands(readJSON($0.file) ?? [:]).map { $0.cmd } }
    for n in kitLinks where !P.lstatOk(folder + "/" + n) {
      for c in commands where pathWords(c, folder).contains(where: { $0.hasPrefix(folder + "/" + n + "/") }) {
        return "\(n) is missing from \(folder) (its link into the kit release is gone) while .claude/settings.json runs scripts from it, so the guards would silently not run; run the kit's install again, then start again"
      }
    }
    return nil
  }

  /// The folder above `folder` that holds a `.git`, or `folder` itself when none does.
  private static func gitRoot(_ folder: String) -> String {
    var d = folder
    while true {
      if P.lstatOk(d + "/.git") { return d }
      let up = (d as NSString).deletingLastPathComponent
      if up == d || up.isEmpty { return folder }
      d = up
    }
  }

  // MARK: settings keys

  /// The `sandbox` keys a settings file may carry, and the value each may have: `enabled` and `failIfUnavailable` true and
  /// `autoAllowBashIfSandboxed` and `allowUnsandboxedCommands` false (what the lock itself says; a lead's own settings carry the last), and `ignoreViolations` (silences a log). Everything else, a key of a Claude
  /// Code newer than this list included, refuses: `ripgrep` is a program path run outside the sandbox (Claude Code 2.1.330 holds it to managed
  /// settings itself).
  static func foreignSandboxKey(_ s: [String: Any]) -> String? {
    guard let raw = s["sandbox"] else { return nil }
    guard let sb = raw as? [String: Any] else { return "sandbox" }
    func isBool(_ v: Any?, _ want: Bool) -> Bool {
      guard let n = v as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID() else { return false }
      return n.boolValue == want
    }
    for k in sb.keys.sorted() {
      switch k {
      case "ignoreViolations": continue
      case "enabled", "failIfUnavailable": if isBool(sb[k], true) { continue }
      case "autoAllowBashIfSandboxed", "allowUnsandboxedCommands": if isBool(sb[k], false) { continue }
      default: break
      }
      return k
    }
    return nil
  }

  /// The env keys a project or local settings file may carry: the package-cache folders `lead init` writes and the connector switch.
  private static let settingsEnvOK: Set<String> = Set(OsSandbox.cacheEnv.map { $0.0 } + ["ENABLE_CLAUDEAI_MCP_SERVERS"])

  static let writeRule = try? NSRegularExpression(pattern: #"^(?:Edit|Write|MultiEdit|NotebookEdit)\(.+\)$"#)

  /// Settings that could take a command out of the sandbox or let a session write outside its folder, in any settings file the session loads
  /// (the folder's and its git root's project and local settings for Main and a thread in the agent folder; the owner's user settings for every
  /// session): a `sandbox` key outside the allow-list, `permissions.additionalDirectories`, or an Edit/Write allow rule with a path. A Bash
  /// allow rule is none of these. One plain line naming the file and the key, or nil.
  static func settingsProblem(_ folder: String, claudeDir: String, loadsProject: Bool, userHome: String? = nil) -> String? {
    var files: [String] = []
    var linked: [String] = []
    if loadsProject {
      let loaded = loadedRoots(folder, userHome: userHome)
      if let problem = loaded.problem { return problem }
      linked = loaded.linked
      files = loaded.dirs.flatMap { d in projectSettings(d).map { $0.file } }
    }
    let userFile = claudeDir + "/settings.json"
    files.append(userFile)
    for f in files {
      guard let s = readJSON(f) else { continue }
      if let key = foreignSandboxKey(s) {
        return linkedWording(
          "\(f) sets sandbox.\(key), which the extra lock does not allow (it could take a command out of the sandbox); remove it, then start again",
          folder: folder, linked: linked)
      }
      let perms = s["permissions"] as? [String: Any] ?? [:]
      if let extra = perms["additionalDirectories"] as? [Any], !extra.isEmpty {
        return linkedWording(
          "\(f) sets permissions.additionalDirectories, which lets a session write outside its folder; remove it, then start again",
          folder: folder, linked: linked)
      }
      for rule in (perms["allow"] as? [Any] ?? []).compactMap({ $0 as? String })
      where writeRule?.firstMatch(in: rule, range: NSRange(rule.startIndex..., in: rule)) != nil {
        return linkedWording(
          "\(f) allows \"\(shown(rule))\", a write to a path the sandbox does not decide; remove it, then start again", folder: folder, linked: linked)
      }
      if f == userFile {
        // the owner's env reaches every hook, the kit's too: a loader variable may name only an absolute path no session can write
        if let why = userEnvProblem(f, s, writable: [folder, realOf(folder)] + tempRoots()) { return why }
      } else if let env = s["env"] as? [String: Any],
        // the env of a project or local settings file goes into the whole session: only the keys `lead init` writes
        let key = env.keys.sorted(by: { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }).first(where: { !settingsEnvOK.contains($0) }) {
        return linkedWording(
          "This folder's settings set \(key), which can change what runs outside the sandbox. Remove it from .claude/\((f as NSString).lastPathComponent) to start this thread sandboxed.",
          folder: folder, linked: linked)
      }
    }
    return nil
  }

  /// Variables that make a program load code or a script from a path: each one is read by a language runtime or a shell a hook starts.
  private static let loaderEnv = [
    "NODE_OPTIONS", "PYTHONPATH", "PYTHONSTARTUP", "BASH_ENV", "ENV", "PERL5LIB", "RUBYOPT", "RUBYLIB", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES",
  ]

  /// The words of `value` that name a path for loader variable `key`: every entry of a path list; after -r, -I, --require, --import, --loader or
  /// --experimental-loader for an option list (the TypeScript `envPaths`).
  static func envPaths(_ key: String, _ value: String) -> [String] {
    let ws = CharacterSet.whitespacesAndNewlines
    if value.trimmingCharacters(in: ws).isEmpty { return [] }
    if key == "NODE_OPTIONS" || key == "RUBYOPT" {
      var out: [String] = []
      let t = value.trimmingCharacters(in: ws).components(separatedBy: ws).filter { !$0.isEmpty }
      let long = ["--require", "--import", "--loader", "--experimental-loader"]
      var n = 0
      while n < t.count {
        let w = t[n]
        if long.contains(w) || w == "-r" || w == "-I" {
          if n + 1 < t.count {
            n += 1
            out.append(t[n])
          }
        } else if let f = long.first(where: { w.hasPrefix($0 + "=") }) {
          out.append(String(w.dropFirst(f.count + 1)))
        } else if (w.hasPrefix("-r") || w.hasPrefix("-I")) && !w.hasPrefix("--") {
          out.append(String(w.dropFirst(2)))
        }
        n += 1
      }
      return out
    }
    if key == "LD_PRELOAD" || key == "DYLD_INSERT_LIBRARIES" {
      let one = value.replacingOccurrences(of: "[:\\s]+", with: "\u{1}", options: .regularExpression)
      return one.components(separatedBy: "\u{1}")
    }
    return value.components(separatedBy: ":")
  }

  /// The first loader variable in the owner's user settings `env` whose value names a relative path (or an empty entry) or a path a session can
  /// write, as the plain line, or nil. A value that is not text, or a blank one, is not judged.
  private static func userEnvProblem(_ file: String, _ s: [String: Any], writable: [String]) -> String? {
    let env = s["env"] as? [String: Any] ?? [:]
    for key in loaderEnv {
      guard let v = env[key] as? String else { continue }
      if envPaths(key, v).contains(where: { !$0.hasPrefix("/") || inWritable($0, writable) }) {
        return "\(file) sets env \(key) to a path the extra lock cannot allow (it must be an absolute path outside the session folder and every folder a session can write); change it, then start again"
      }
    }
    return nil
  }

  /// Every folder whose project or local settings a session in `folder` loads: the folder, its git root and, when `.git` is a file pointing at
  /// another checkout, the checkout Claude Code then loads from (`linked`). The owner's home is never one (a bare repo kept there leads to it; its
  /// `.claude/settings.json` is user settings, checked on its own). A `.git` that cannot be followed is a `problem`, in words that never tell the
  /// owner to remove the file.
  static func loadedRoots(_ folder: String, userHome: String?) -> (dirs: [String], linked: [String], problem: String?) {
    let g = OsSandboxMcp.gitRoots(folder)
    if let p = g.problem {
      let tail = ": " + OsSandboxMcp.fix
      let why = p.hasSuffix(tail) ? String(p.dropLast(tail.count)) : p
      return ([], [], "\(folder) is a linked checkout Talos can't follow (\(why)); use a normal checkout or turn the extra lock off.")
    }
    let given = userHome ?? NSHomeDirectory()
    var own: [String] = []
    for d in [folder, gitRoot(folder)] where !own.contains(d) { own.append(d) }
    let ownReal = own.map { realOf($0) }
    var linked: [String] = []
    for r in g.roots where !own.contains(r) && !ownReal.contains(realOf(r)) && r != given && realOf(r) != realOf(given) && !linked.contains(r) {
      linked.append(r)
    }
    return (own + linked, linked, nil)
  }

  /// The refusal for a file reached through a `.git` file: it names the linked checkout and the ways out, never "remove the .git file".
  static func linkedWording(_ why: String, folder: String, linked: [String]) -> String {
    guard linked.contains(where: { why.hasPrefix($0 + "/") }) else { return why }
    let head = why.replacingOccurrences(
      of: #"[;.]?\s*(?:remove it|move it[^,]*|change it),? then start again\.?$"#, with: "", options: .regularExpression)
    return "\(head). \(folder) is a linked checkout, and the setting is in its main checkout; change it there, use a normal checkout, or turn the extra lock off."
  }

  /// Said once per run when stored Always allow rules are left out because the extra lock is on.
  static let pathEditOffLine =
    "While the extra lock is on, Always allow rules that name a file path for Edit, Write, MultiEdit or NotebookEdit are off (each of them would open that path to the sandbox); the session asks instead."

  /// The stored rules a session gets: with the lock on, the edit rules that name a path are left out; with it off, all of them.
  static func lockedAlwaysRules(_ rules: [String], lockOn: Bool) -> [String] {
    guard lockOn else { return rules }
    return rules.filter { writeRule?.firstMatch(in: $0, range: NSRange($0.startIndex..., in: $0)) == nil }
  }

  /// Main's launch arguments with `--add-dir` (before any `--`): the same as `additionalDirectories`, on the command line.
  static func launchArgsProblem(_ args: [String]) -> String? {
    for a in args.prefix(while: { $0 != "--" }) where a == "--add-dir" || a.hasPrefix("--add-dir=") {
      return "Main's launch arguments include --add-dir, which lets a session write outside its folder; remove it, then start again"
    }
    return nil
  }

  /// Everything about the folder that refuses a start while the switch is on, or nil.
  static func launchProblem(
    _ folder: String, claudeDir: String, loadsProject: Bool, kitDir: String, userHome: String? = nil, talosHome: String = "", trusted: Trusted? = nil,
    writableRoots: [String]? = nil
  ) -> String? {
    (loadsProject ? kitProblem(folder) : nil) ?? settingsProblem(folder, claudeDir: claudeDir, loadsProject: loadsProject, userHome: userHome)
      ?? linkProblem(folder, kitDir: kitDir, userHome: userHome)
      ?? commandProblem(folder, claudeDir: claudeDir, loadsProject: loadsProject, kitDir: kitDir, talosHome: talosHome, trusted: trusted, writableRoots: writableRoots, userHome: userHome)
      ?? cloneFenceProblem(folder, trusted)
  }

  /// A file the session could write through another name: every existing fixed protected path in the folder (the files inside, for a folder)
  /// must be a regular file with link count 1. A hard link made earlier outside the sandbox would let a sandboxed session write a protected
  /// file. The kit's own links (`hooks`, `scripts`, `kit`) are links on purpose and point outside the folder: not walked, but they must lead
  /// into the kit release. One plain line naming the file relative to the folder, or nil.
  static func linkProblem(_ folder: String, kitDir: String, userHome: String? = nil) -> String? {
    var budget = OsSandbox.walkCap
    for p in denyWrite(folder, userHome: userHome, kitDir: kitDir) {
      // outside the session folder (LaunchAgents, the kit release) nothing is writable from the sandbox: not walked
      guard p.hasPrefix(folder + "/") else { continue }
      let rel = String(p.dropFirst(folder.count + 1))
      if kitNames.contains(rel), P.isLink(p) {
        if !leadsInto(p, kitDir) {
          return "\(rel) is a symbolic link that does not lead into the kit release (\(kitDir)); put the kit's link back (run the kit's install again), then start again"
        }
        continue
      }
      if let why = OsSandbox.entryProblem(p, rel, &budget) { return why }
    }
    return nil
  }
}
