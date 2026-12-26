import Foundation

/// The MCP servers a locked session may run (the OS sandbox, OsSandbox.swift; the twin of apps/bridge/src/guards/os-sandbox-mcp-harden.ts).
/// Claude Code starts MCP servers OUTSIDE the sandbox, so with the lock on Talos writes each session's MCP file itself (OsSandboxMcp.swift) and a
/// server goes in only after the checks here. A server that fails is left out and named, never started (a warning, not a refusal). Pure: nothing
/// here writes.
///
/// What the checks guard against: a server's command, arguments and environment are what runs unsandboxed, so none of them may point at a file a
/// session can write (its own folder, the shared temp folders), load code from one, or steer the program through its environment (NODE_OPTIONS,
/// PATH, LD_PRELOAD and the like). Each stdio server is run through Talos's launcher (`launcherText`): a fixed file that moves to `/` and starts the
/// real program, with no shell, because Claude Code ignores a server's `cwd`.
///
/// A reason (`why`) names a part of the entry in words ("its command", "an argument") and never holds a value from it.
public enum OsSandboxMcpHarden {
  private typealias P = OsSandboxPaths
  private typealias N = OsSandboxMcpNames

  public enum Outcome {
    case ok([String: Any])
    case why(String)
  }

  /// How the locked MCP file's text is written, in the words the shared parity golden has (names.mcpJson).
  public static let jsonFormat =
    "sorted keys (UTF-16 code unit order, so \"10\" comes before \"9\"), 2-space indent, trailing newline, strings escaped as JSON.stringify does (a \"/\" and non-ASCII are written as they are)"

  /// The folder every locked stdio server starts in: `/`. Claude Code ignores a server's `cwd`, and a shared working folder would let one server plant
  /// code (a `python -m` import) for another; `/` is root-owned and nobody here can write it.
  public static let mcpCwd = "/"

  /// The launcher every locked stdio server starts through: `<launcher> <folder> -- <program> <args...>`. No shell reads the program or its arguments.
  public static let launcherText = [
    "#!/bin/sh",
    "# Talos's MCP launcher (the extra lock): moves to the folder it is given (`/`) and starts the program after `--`.",
    "# The program and its arguments are never read by a shell. TMPDIR is the private folder beside this file, and DEVELOPER_DIR and SDKROOT are unset.",
    "unset DEVELOPER_DIR SDKROOT",
    // no program looked up on PATH: a headersHelper inherits it as it is
    "TMPDIR=${0%/*}/mcp-tmp",
    "export TMPDIR",
    "dir=$1",
    "[ \"$2\" = \"--\" ] || exit 2",
    "shift 2",
    "cd -- \"$dir\" || exit 126",
    "exec \"$@\"",
    "",
  ].joined(separator: "\n")

  // MARK: ${VAR}

  /// Claude Code's `${VAR}` and `${VAR:-default}`, filled in from the login environment (it does the same for a --mcp-config file, so the value is
  /// the one it would have used). A `$` left afterwards, or a name that is not set and has no default, is a `why`.
  public static func expandVars(_ text: String, env: [String: String]) -> Expanded {
    guard let re = try? NSRegularExpression(pattern: #"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}"#) else { return .why("it holds a \"$\" that Talos cannot fill in") }
    let ns = text as NSString
    var out = ""
    var last = 0
    var missing: String?
    var nested: String?
    for m in re.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
      out += ns.substring(with: NSRange(location: last, length: m.range.location - last))
      let name = ns.substring(with: m.range(at: 1))
      let dflt = m.range(at: 2).location != NSNotFound ? ns.substring(with: m.range(at: 2)) : nil
      if let dflt, dflt.contains("$") {
        if nested == nil { nested = name }
      } else if let v = env[name] {
        out += v
      } else if let dflt {
        out += dflt
      } else if missing == nil {
        missing = name
      }
      last = m.range.location + m.range.length
    }
    out += ns.substring(from: last)
    if let nested { return .why("its default for \(safeName(nested, "a variable")) holds a \"$\"") }
    if let missing { return .why("it names \(safeName(missing, "a variable")), which is not set") }
    if out.contains("$") { return .why("it holds a \"$\" that Talos cannot fill in") }
    return .value(out)
  }

  public enum Expanded {
    case value(String)
    case why(String)
  }

  // MARK: the owner's caches

  /// The cache variables a runner (npx, uvx, ...) reads: the sandbox's own list, and the ones a locked server would otherwise lose.
  public static let ownerCacheKeys: [String] = OsSandbox.cacheEnv.map { $0.0 } + ["UV_CACHE_DIR", "UV_TOOL_DIR", "DENO_DIR", "PIPX_HOME"]

  private static func defaults(_ home: String, mac: Bool) -> [String: String] {
    func j(_ parts: String...) -> String { ([home] + parts).joined(separator: "/") }
    return [
      "npm_config_cache": j(".npm"),
      "npm_config_store_dir": mac ? j("Library", "pnpm", "store") : j(".local", "share", "pnpm", "store"),
      "BUN_INSTALL_CACHE_DIR": j(".bun", "install", "cache"),
      "XDG_CACHE_HOME": j(".cache"),
      "XDG_STATE_HOME": j(".local", "state"),
      "PNPM_HOME": mac ? j("Library", "pnpm") : j(".local", "share", "pnpm"),
      "npm_config_devdir": mac ? j("Library", "Caches", "node-gyp") : j(".cache", "node-gyp"),
      "PLAYWRIGHT_BROWSERS_PATH": mac ? j("Library", "Caches", "ms-playwright") : j(".cache", "ms-playwright"),
      "UV_CACHE_DIR": mac ? j("Library", "Caches", "uv") : j(".cache", "uv"),
      "UV_TOOL_DIR": j(".local", "share", "uv", "tools"),
      "DENO_DIR": mac ? j("Library", "Caches", "deno") : j(".cache", "deno"),
      "PIPX_HOME": mac ? j("Library", "Application Support", "pipx") : j(".local", "share", "pipx"),
    ]
  }

  static func realOf(_ p: String) -> String { OsSandboxFolder.realOf(p) }
  static func outside(_ p: String, _ writable: [String]) -> Bool {
    !OsSandboxFolder.inWritable(p, writable)
  }

  /// The PATH entries of `env` that are absolute and where a session cannot write (a program found there cannot be one a session made).
  public static func cleanPath(_ env: [String: String], _ writable: [String]) -> [String] {
    var out: [String] = []
    for d in (env["PATH"] ?? "").split(separator: ":", omittingEmptySubsequences: true).map(String.init)
    where d.hasPrefix("/") && outside(d, writable) && !out.contains(d) { out.append(d) }
    return out
  }

  public enum Caches {
    case env([String: String])
    case why(String)
  }

  /// What a locked stdio server's environment says about caches and PATH: each cache variable is the login environment's own when it is an absolute
  /// path where a session cannot write, else the platform's default under the owner's home (~/.npm, ~/.cache, ...); and a PATH of the clean entries
  /// only; and TMPDIR, when given, as it is (Talos's own folder: the Mac's /usr/bin shims keep their choice of developer tools under $TMPDIR).
  /// DEVELOPER_DIR and SDKROOT are never in it. `why` when a default, or `tmp`, lands where a session can write (the session folder is the home): no
  /// runner can then use the owner's caches.
  public static func ownerCacheEnv(base: [String: String], userHome: String, mac: Bool = true, writable: [String], tmp: String? = nil) -> Caches {
    let dflt = defaults(userHome, mac: mac)
    var env: [String: String] = [:]
    for k in ownerCacheKeys {
      let d = dflt[k] ?? ""
      if let v = base[k], v.hasPrefix("/"), outside(v, writable) {
        env[k] = v
      } else if outside(d, writable) {
        env[k] = d
      } else {
        return .why("the owner’s package caches are inside a folder a session can write")
      }
    }
    let dirs = cleanPath(base, writable)
    env["PATH"] = (dirs.isEmpty ? ["/usr/bin", "/bin"] : dirs).joined(separator: ":")
    if let tmp {
      if !outside(tmp, writable) { return .why("Talos’s MCP temp folder is inside a folder a session can write") }
      env["TMPDIR"] = tmp
    }
    return .env(env)
  }

  // MARK: one entry

  public struct Context {
    /// The folders a session can write, by real path (its own, and the shared temp folders).
    public var writable: [String]
    /// The login environment: where `${VAR}` and PATH come from.
    public var env: [String: String]
    /// The owner's home folder (a `~/` argument is read against it).
    public var userHome: String
    /// Talos's launcher file and the empty folder it moves to.
    public var launcher: String
    public var mcpCwd: String
    public var caches: Caches
    public init(writable: [String], env: [String: String], userHome: String, launcher: String, mcpCwd: String, caches: Caches) {
      self.writable = writable
      self.env = env
      self.userHome = userHome
      self.launcher = launcher
      self.mcpCwd = mcpCwd
      self.caches = caches
    }
  }

  /// Flags that load a file or code the program was not named with.
  private static let loaders = ["-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "--env-file-if-exists", "--preload"]
  /// Environment a server entry may carry: names of this shape, and no loader family.
  private static let envShape = try? NSRegularExpression(
    pattern: #"^(?:[A-Z][A-Z0-9_]*_(?:TOKEN|API_KEY|KEY|SECRET|PAT|PASSWORD|URL|HOST|PORT|REGION|ORG|PROJECT|WORKSPACE|ID)|DEBUG|LOG_LEVEL|CLAUDE_PLUGIN_ROOT)\z"#)
  /// Variables the lock sets itself or leaves unset: an entry's own are dropped, never copied (the Mac's /usr/bin shims run what these name).
  private static let envDropped: Set<String> = ["DEVELOPER_DIR", "SDKROOT"]
  private static let envFamilies = try? NSRegularExpression(
    pattern: #"^(?:NODE_|PYTHON|LD_|DYLD_|BASH_ENV\z|ENV\z|PATH\z|HOME\z|XDG_|npm_config_|UV_|PIP_|BUN_|DENO_|GIT_|PERL5LIB\z|RUBY|JAVA_TOOL_OPTIONS\z)"#, options: [.caseInsensitive])
  private static let pythonName = try? NSRegularExpression(pattern: #"^python[0-9.]*\z"#)
  private static let shellDashC = try? NSRegularExpression(pattern: #"^-[A-Za-z]*c"#)
  private static let awkName = try? NSRegularExpression(pattern: #"^(?:awk|gawk|mawk|nawk)\z"#)
  /// A word that names a script file: by a relative path it is whatever the folder holds, so it is refused (an absolute one is judged by where it is).
  private static let scriptFile = try? NSRegularExpression(pattern: #"\.(?:py|sh|js|mjs|cjs|ts|mts|rb|pl|php|lua)\z"#)
  private static let shortFlagWithValue = try? NSRegularExpression(pattern: #"^-[A-Za-z]."#)
  /// Programs that run a program given in their own arguments (`python -c`, `node -e`, `perl -e`, ...): the code is as good as a file the entry names.
  private static let inlineCode: [(who: NSRegularExpression?, flag: NSRegularExpression?)] = [
    (try? NSRegularExpression(pattern: #"^(?:node|nodejs|bun)\z"#), try? NSRegularExpression(pattern: #"^(?:-[A-Za-z]*[ep][A-Za-z]*|--eval(?:=.*)?|--print(?:=.*)?)\z"#)),
    (try? NSRegularExpression(pattern: #"^(?:python|pypy)[0-9.]*\z"#), try? NSRegularExpression(pattern: #"^-[A-Za-z]*c[A-Za-z]*\z"#)),
    (try? NSRegularExpression(pattern: #"^java\z"#), try? NSRegularExpression(pattern: #"^--source(?:=.*)?\z"#)),
    (try? NSRegularExpression(pattern: #"^(?:perl|ruby|lua)\z"#), try? NSRegularExpression(pattern: #"^-[A-Za-z]*[eE][A-Za-z]*\z"#)),
    (try? NSRegularExpression(pattern: #"^php\z"#), try? NSRegularExpression(pattern: #"^-[A-Za-z]*r[A-Za-z]*\z"#)),
  ]

  /// Is this program name python (`python`, `python3`, `python3.12`)?
  public static func isPythonName(_ n: String) -> Bool { test(pythonName, n) }

  private static func test(_ re: NSRegularExpression?, _ s: String) -> Bool {
    re?.firstMatch(in: s, range: NSRange(s.startIndex..., in: s)) != nil
  }

  private static func base(_ p: String) -> String { (p as NSString).lastPathComponent }

  /// JavaScript's `startsWith`: by code unit, so a combining mark after the prefix does not hide it.
  private static func starts(_ s: String, _ prefix: String) -> Bool { s.utf8.starts(with: prefix.utf8) }

  /// Python's short flags that take a value (the rest of the argument, else the next one): `-c`, `-W`, `-X`, `-Q`.
  private static let pyValueFlags: Set<Character> = ["c", "W", "X", "Q"]

  /// The module a python command line runs (`-m`), found the way python parses its options: each argument that starts with a single `-` is a cluster of
  /// letters; at an `m` the module is the rest of that argument, else the next argument; a flag that takes a value takes the rest of its argument (else
  /// the next one), so that value is not mistaken for a module. The first word that is not an option (a script, `-`, `--`) ends the options. nil: none.
  public static func pythonModule(_ args: [String]) -> String? {
    var i = 0
    while i < args.count {
      let a = Array(args[i].utf16)
      defer { i += 1 }
      if a.first != 0x2D || a == [0x2D] || a == [0x2D, 0x2D] { return nil }
      if a.count > 1, a[1] == 0x2D { continue }
      var k = 1
      while k < a.count {
        let letter = Character(UnicodeScalar(a[k]) ?? "\u{FFFD}")
        if letter == "m" { return a.count > k + 1 ? String(decoding: a[(k + 1)...], as: UTF16.self) : (i + 1 < args.count ? args[i + 1] : "") }
        if pyValueFlags.contains(letter) {
          if a.count == k + 1 { i += 1 }
          break
        }
        k += 1
      }
    }
    return nil
  }

  /// The reason a program given with these arguments runs code written into the entry, or nil.
  private static func inlineProblem(_ names: [String], _ args: [String]) -> String? {
    if names.contains(where: { test(awkName, $0) }) { return "its command is awk, which runs a program written in its arguments" }
    if names.contains("deno"), args.first == "eval" { return "its arguments run code written into them (deno eval)" }
    for (who, flag) in inlineCode where names.contains(where: { test(who, $0) }) && args.contains(where: { test(flag, $0) }) {
      return "its arguments run code written into them (an inline-code flag)"
    }
    return nil
  }

  /// `program` as an absolute path: a bare name found on the clean PATH, a path as it is when absolute; `real` is where it leads, `written` the path as
  /// found. nil when none is found.
  static func resolveProgram(_ program: String, _ ctx: Context) -> (real: String, written: String)? {
    let slash = program.utf8.contains(0x2F)
    if slash && !starts(program, "/") { return nil }
    let dirs = slash ? [""] : cleanPath(ctx.env, ctx.writable)
    for d in dirs {
      let p = d.isEmpty ? program : P.join(d, program)
      var st = stat()
      guard stat(p, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, access(p, X_OK) == 0, let r = try? P.real(p) else { continue }
      return (r, p)
    }
    return nil
  }

  private static func hasDotPart(_ path: String) -> Bool {
    path.utf8.split(separator: 0x2F, omittingEmptySubsequences: false).contains { $0.elementsEqual([0x2E]) || $0.elementsEqual([0x2E, 0x2E]) }
  }

  /// A web address (`https://host/path`) at the start of a word: scheme letters, then `://`.
  private static let urlWord = try? NSRegularExpression(pattern: #"^[A-Za-z][A-Za-z0-9+.-]*://"#)
  private static let fileWord = try? NSRegularExpression(pattern: #"^file:"#, options: [.caseInsensitive])

  /// The path a word names, read as the path rule reads it: the word itself, or the value of a flag (`--flag=value`, or a short flag with its value
  /// attached, `-C..`), with `~` filled in. A web address (`https://host/path`) names none, so nil; so does a bare flag. A `file:` address (in any
  /// case, with or without a host) is the path it holds. A word that only has `://` somewhere inside it (`/tmp/x://y`) is a path like any other.
  public static func wordPath(_ a: String, userHome: String) -> String? {
    var path = a
    if starts(a, "-") {
      if let eq = a.unicodeScalars.firstIndex(of: "=") {
        path = String(String.UnicodeScalarView(a.unicodeScalars[a.unicodeScalars.index(after: eq)...]))
      } else if test(shortFlagWithValue, a) {
        path = String(String.UnicodeScalarView(a.unicodeScalars.dropFirst(2)))
      } else {
        return nil
      }
    }
    if test(urlWord, path) {
      if !test(fileWord, path) { return nil }
      // `file://` is seven characters; what follows is the host (if any) and then the path
      path = String(decoding: Array(path.utf16).dropFirst(7), as: UTF16.self)
      if !starts(path, "/") {
        if let slash = path.utf8.firstIndex(of: 0x2F) { path = String(path[slash...]) } else { path = "/" }
      }
    }
    if path == "~" || starts(path, "~/") { path = P.resolve(userHome, String(path.dropFirst(2))) }
    return path
  }

  /// The reason an argument cannot be allowed, or nil: a path where a session can write, a `.` or `..` segment, a flag that loads code.
  static func argProblem(_ a: String, python: Bool, _ ctx: Context) -> String? {
    if a.unicodeScalars.contains(where: { $0.value < 0x20 || $0.value == 0x7F }) { return "an argument has a control character" }
    // a `file://` address that names a host is read only where the word, or a flag's value, starts
    let ns = a as NSString
    let eq = ns.range(of: "=").location
    let value = a.range(of: "^-(?:[A-Za-z]|.*=)", options: .regularExpression) == nil ? 0 : eq == NSNotFound ? 2 : eq + 1
    let hosted = try? NSRegularExpression(pattern: "(?<![A-Za-z])file://(?=[^/])", options: [.caseInsensitive])
    if hosted?.matches(in: a, range: NSRange(location: 0, length: ns.length)).contains(where: { $0.range.location != 0 && $0.range.location != value }) == true {
      return "an argument holds a file: address that cannot be checked"
    }
    if loaders.contains(where: { a == $0 || a.hasPrefix($0 + "=") }) {
      return "an argument (\(a.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? a)) loads a file or code"
    }
    // a `%` stands for another character there, so the folder it names cannot be read
    if a.utf8.contains(0x25), a.range(of: "(^|[^A-Za-z])file:", options: [.caseInsensitive, .regularExpression]) != nil { return "an argument is a file: address with a % in it" }
    if python && starts(a, "-X") { return "an argument (-X) changes how python runs" }
    if a.utf8.contains(0x2F), hasDotPart(a) { return "an argument is a path with a . or .. part" }
    guard let path = wordPath(a, userHome: ctx.userHome) else { return nil }
    if path == "." || path == ".." { return "an argument is . or .., which is the folder it starts in" }
    if !starts(a, "-"), !starts(a, "/"), test(scriptFile, a) { return "an argument is a script by a relative path" }
    guard path.utf8.contains(0x2F) else { return nil }
    if hasDotPart(path) { return "an argument is a path with a . or .. part" }
    // a relative path resolves from "/" (where the launcher starts the program): judged as "/" + path
    if !starts(path, "/"), !outside("/" + path, ctx.writable) { return "an argument is a path where a session can write" }
    if starts(path, "/"), !outside(path, ctx.writable) { return "an argument is a path where a session can write" }
    return nil
  }

  /// The reason a stretch of a word (between spaces, `=`, `:`, `,` and the characters a shell reads: `pathStretches`) cannot be allowed, or nil: an absolute path, or one under `~`, where a
  /// session can write; a relative one that holds a `/` is judged as "/" + piece (the program starts from "/"), the way argProblem judges a whole relative word.
  static func pieceProblem(_ word: String, _ ctx: Context) -> String? {
    guard let stretches = N.pathStretches(word) else { return "an argument holds more paths than can be checked" }
    for p in stretches {
      let path = p == "~" || starts(p, "~/") ? P.resolve(ctx.userHome, String(p.dropFirst(2))) : p
      if starts(path, "/"), !outside(path, ctx.writable) { return "an argument is a path where a session can write" }
      if !starts(path, "/"), path.utf8.contains(0x2F) {
        if hasDotPart(path) { return "an argument is a path with a . or .. part" }
        if !outside("/" + path, ctx.writable) { return "an argument is a path where a session can write" }
      }
    }
    // a folder whose own path holds such a character is also looked for by itself (also as written without the Mac's `/private`)
    let text = OsSandboxFolder.foldName(word)
    func named(_ d: String) -> Bool { N.namesFolder(text, OsSandboxFolder.foldName(d)) }
    if ctx.writable.contains(where: { named($0) || (starts($0, "/private/") && named(String($0.dropFirst(8)))) }) { return "an argument is a path where a session can write" }
    return nil
  }

  /// One stdio server (its `$` already filled in).
  private static func stdio(_ def: [String: Any], _ ctx: Context) -> Outcome {
    if def.keys.contains("cwd") { return .why("it sets its own cwd") }
    guard let command = def["command"] as? String, !command.isEmpty else { return .why("it has no command") }
    var args: [String] = []
    if let raw = def["args"] {
      guard let list = raw as? [Any], list.allSatisfy({ $0 is String }) else { return .why("its arguments are not a list of words") }
      args = list.compactMap { $0 as? String }
    }
    // the disk folds some characters onto ASCII letters (a long s is an s), so a name is read only when it is plain ASCII
    if N.hasNonAscii(command) { return .why("its command has a character outside plain ASCII") }
    if args.contains(where: N.hasNonAscii) { return .why("an argument has a character outside plain ASCII") }
    // a quote, a backslash, `;`, `<` and the like hide a name from the piece rules (`'sh'` is sh to a shell), so an argument holding one is not read at all;
    // a whole plain https address is read anyway, because none of its characters hides a name
    if args.contains(where: { $0.unicodeScalars.contains(where: N.shellMeta.contains) && !N.isPlainHttpsURL($0) }) { return .why("an argument has a character a shell reads") }
    if N.tooManyPaths(args) { return .why("its arguments hold more paths than can be checked") }
    guard let found = resolveProgram(command, ctx) else { return .why("its command is not an absolute path or a program on a safe PATH") }
    let real = found.real
    if !outside(real, ctx.writable) || ctx.writable.contains(where: { OsSandboxFolder.fenceUnder(OsSandboxFolder.foldName(found.written), OsSandboxFolder.foldName($0)) }) {
      return .why("its command is a file a session can write")
    }
    let names = [N.lc(base(command)), N.lc(base(real))]
    if names.contains(where: N.shells.contains), args.contains(where: { test(shellDashC, $0) }) { return .why("its command is a shell run on a line of text") }
    if names.contains(where: N.wrappers.contains) || N.startsFromArguments(args, execOk: names.contains { $0 == "npm" || $0 == "pnpm" }) {
      return .why("its command starts another program from its arguments")
    }
    // the word `exec` is a runner's own subcommand for npm and pnpm only (bun exec and yarn exec run what follows)
    if names.contains(where: N.isRunner), args.contains(where: N.runnerLineOption) { return .why("its command is a runner given an option that runs a command line") }
    let python = names.contains(where: N.isPythonLike)
    if let inline = inlineProblem(names, args) { return .why(inline) }
    if let download = OsSandboxMcpDownload.problem(names, args) { return .why(download) }
    for a in args { if let bad = argProblem(a, python: python, ctx) ?? pieceProblem(a, ctx) { return .why(bad) } }
    // `python -m tmp.x` resolves from "/": a top-level folder that holds a folder a session can write is theirs
    if python, let module = pythonModule(args) {
      let top = "/" + (module.components(separatedBy: ".").first ?? "")
      if ctx.writable.contains(where: { under(realOf($0), top) }) { return .why("its -m module starts with a top-level folder that holds a folder a session can write") }
    }
    var env: [String: Any] = [:]
    if let raw = def["env"] {
      guard let e = raw as? [String: Any] else { return .why("its env is not a table") }
      env = e
    }
    for k in env.keys.sorted(by: { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }) where !envDropped.contains(k) {
      let label = safeName(k, "an env name")
      guard env[k] is String else { return .why(label == k ? "its env \(k) is not text" : "an env value is not text") }
      if test(envFamilies, k) { return .why("its env sets \(label), which changes what runs") }
      if !test(envShape, k) { return .why("its env sets \(label), which is not a name Talos lets through") }
    }
    guard case .env(let caches) = ctx.caches else {
      if case .why(let w) = ctx.caches { return .why(w) }
      return .why("the owner’s package caches are not known")
    }
    var out = def
    out["command"] = ctx.launcher
    // the real path, as checked: a path through links could be re-pointed by a session (a venv's python runs as its base interpreter)
    out["args"] = [ctx.mcpCwd, "--", real] + args
    var merged = env.filter { !envDropped.contains($0.key) }
    for (k, v) in caches { merged[k] = v }
    out["env"] = merged
    return .ok(out)
  }

  /// A name from the owner's own file (an env key, a `${VAR}`) as it may appear in a line the owner is told: only a plain identifier (`^[A-Za-z_][A-Za-z0-9_]{0,63}$`),
  /// else `fallback`. The text is the owner's, so it may be a token, a path or a line break.
  static func safeName(_ s: String, _ fallback: String) -> String {
    let u = Array(s.utf8)
    func letter(_ c: UInt8) -> Bool { (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A) || c == 0x5F }
    guard let f = u.first, u.count <= 64, letter(f), u.allSatisfy({ letter($0) || ($0 >= 0x30 && $0 <= 0x39) }) else { return fallback }
    return s
  }

  private static func under(_ p: String, _ d: String) -> Bool { d == "/" || OsSandboxFolder.under(p, d) }

  /// An absolute path in single quotes as the first word of a line, and a whole word.
  private static let quotedProgram = try? NSRegularExpression(pattern: #"^'(/[^']*)'(?=\s|\z)"#)

  /// An http or sse server: copied as it is; a `headersHelper` (a program Claude Code runs) must pass the same command rule.
  private static func remote(_ def: [String: Any], _ ctx: Context) -> Outcome {
    guard let raw = def["headersHelper"] else { return .ok(def) }
    guard let line = raw as? String else { return .why("its headersHelper is not a plain command") }
    // the program's path alone may be in single quotes (a folder with a space), as the shell reads it: it is read without them
    var first: [String] = []
    var tail = line
    if let m = quotedProgram?.firstMatch(in: line, range: NSRange(line.startIndex..., in: line)) {
      first = [(line as NSString).substring(with: m.range(at: 1))]
      tail = (line as NSString).substring(from: m.range.length)
    }
    if (first + [tail]).contains(where: { $0.unicodeScalars.contains(where: N.shellMeta.contains) }) { return .why("its headersHelper is not a plain command") }
    if N.hasNonAscii(line) { return .why("its headersHelper has a character outside plain ASCII") }
    let words = first + tail.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }
    if N.tooManyPaths(Array(words.dropFirst())) { return .why("its headersHelper holds more paths than can be checked") }
    // one program by an absolute path (no lookup on the PATH), outside every folder a session can write by the name written and by where it leads
    let found = words.first.flatMap { starts($0, "/") ? resolveProgram($0, ctx) : nil }
    guard let found, outside(found.real, ctx.writable),
      !ctx.writable.contains(where: { OsSandboxFolder.fenceUnder(OsSandboxFolder.foldName(found.written), OsSandboxFolder.foldName($0)) })
    else { return .why("its headersHelper is not a program a session cannot write") }
    let real = found.real
    let rest = Array(words.dropFirst())
    let names = [N.lc(base(words[0])), N.lc(base(real))]
    if names.contains(where: N.isRunner) { return .why("its headersHelper starts a runner") }
    if names.contains(where: N.startsProgram) || N.startsFromArguments(rest, execOk: false) { return .why("its headersHelper starts another program") }
    if let download = OsSandboxMcpDownload.problem(names, rest) { return .why(download.replacingOccurrences(of: "its command", with: "its headersHelper")) }
    // it runs in the session's folder: no relative argument (a file there is the session's), no -m
    for a in rest {
      if a == "-m" { return .why("its headersHelper runs a module") }
      if !starts(a, "-"), !starts(a, "/") { return .why("its headersHelper has an argument that is not an absolute path or a flag") }
      if let bad = argProblem(a, python: false, ctx) ?? pieceProblem(a, ctx) { return .why(bad) }
    }
    // run through Talos's launcher, so the helper gets the same TMPDIR and no DEVELOPER_DIR or SDKROOT (Claude Code gives a helper its own environment);
    // Claude Code reads the line with a shell, so each word is written as ShellLine does (a plain space in a path: one single-quoted word); a shell mark is a reason
    if ShellLine.quote(ctx.launcher) == nil || ShellLine.quote(ctx.mcpCwd) == nil { return .why("the Talos folder’s path has a character Talos can’t run safely") }
    let quoted = ([ctx.launcher, ctx.mcpCwd, "--", real] + rest).compactMap(ShellLine.quote)
    if quoted.count != rest.count + 4 { return .why("its headersHelper uses a shell character Talos can’t run safely") }
    var out = def
    out["headersHelper"] = quoted.joined(separator: " ")
    return .ok(out)
  }

  /// `${VAR}` filled in all through a value (strings, lists, tables); anything else as it is.
  private static func fill(_ v: Any, _ env: [String: String]) -> (value: Any?, why: String?) {
    if let s = v as? String {
      switch expandVars(s, env: env) {
      case .value(let t): return (t, nil)
      case .why(let w): return (nil, w)
      }
    }
    if let a = v as? [Any] {
      var out: [Any] = []
      for x in a {
        let r = fill(x, env)
        if let w = r.why { return (nil, w) }
        out.append(r.value as Any)
      }
      return (out, nil)
    }
    if let d = v as? [String: Any] {
      var out: [String: Any] = [:]
      for k in d.keys.sorted(by: { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }) {
        let r = fill(d[k] as Any, env)
        if let w = r.why { return (nil, w) }
        out[k] = r.value
      }
      return (out, nil)
    }
    return (v, nil)
  }

  /// One server definition, checked for a locked session: `.ok` is what goes into the file (a stdio server rewritten to run through the launcher, with
  /// its program as an absolute path and the owner's caches), `.why` leaves it out. `${VAR}` is filled in here, before any other check, so a path is
  /// judged as the real path it will be. The entry of `talos-app` is not for this function: it is checked whole and refuses the start.
  public static func harden(_ def: [String: Any], _ ctx: Context) -> Outcome {
    let kind = def["type"]
    if let k = kind as? String, k == "http" || k == "sse" { return remote(def, ctx) }
    if let kind, (kind as? String) != "stdio" { return .why("it is not a kind of server Talos can check") }
    var filled = def
    for key in ["command", "args", "env"] {
      guard let v = def[key] else { continue }
      let r = fill(v, ctx.env)
      if let w = r.why { return .why(w) }
      filled[key] = r.value
    }
    return stdio(filled, ctx)
  }
}
