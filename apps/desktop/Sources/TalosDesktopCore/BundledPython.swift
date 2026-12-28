import Foundation

/// The python3 that ships inside the app (`Contents/Resources/python`, a python-build-standalone tree with no pip, made by
/// `bundle-tools.sh`) and what the app does with it. A Mac with no developer tools has only Apple's /usr/bin/python3, which is a stub
/// that opens "install the command line developer tools"; the kit's scripts, the hooks and every `python3 scripts/...` the agent runs
/// would open that dialog. So, on such a Mac only, on first run and whenever the bundled version changes, the app copies the tree to
/// `<Talos home>/python` (a folder only the owner can write, in a path nobody else can write), checks that it runs, and tells everything it
/// launches where it is:
///  - `TALOS_PYTHON`: the real interpreter file (not a link, not a script) in that copy;
///  - the copy's `agent-bin`, then its `bin`, first on `PATH` (`LoginShellEnv.build`). A plain `python3` is then the small script in
///    `agent-bin` (`Resources/python-agent`): it runs scripts on this python and refuses venv, ensurepip and pip with the uv line to use
///    instead. The worker hook's own lookup passes over a script and takes the real one in `bin`. A plain `git` is the script beside it:
///    a real git gets the call, Apple's stub never does (it opens the same window). `make`, `cc` and Apple's other tools are links to it;
///  - `CLAUDE_ENV_FILE`: the copy's `agent-bin/env.sh`, which Claude Code runs before every Bash command. It puts `agent-bin` first again
///    where the command's shell is a login shell, which puts /usr/bin in front (every project thread: its lock keeps the shell snapshot out).
/// Pure decisions are here; the copy and the run are `PythonInstaller` (TalosSupervisor).
public enum BundledPython {
  public static let envKey = "TALOS_PYTHON"
  /// A file in the tree holding its python version (`3.12.16` and a newline), written by `bundle-tools.sh`.
  public static let stampName = ".talos-python-version"

  /// The tree inside the app.
  public static func bundledTree(bundlePath: String) -> String { bundlePath + "/Contents/Resources/python" }
  /// The copy in the Talos home.
  public static func installFolder(appHome: String) -> String { appHome + "/python" }

  /// The version a stamp file holds: `3.12.16`, whitespace trimmed; nil for anything else (a missing file, a stray line).
  public static func version(fromStamp text: String?) -> String? {
    guard let t = text?.trimmingCharacters(in: .whitespacesAndNewlines),
      t.range(of: #"^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,4}$"#, options: .regularExpression) != nil
    else { return nil }
    return t
  }

  // MARK: copy or keep

  public enum Plan: Equatable, Sendable {
    /// The app carries no python (a development build, a test runner): nothing is set and nothing is copied.
    case notBundled
    /// The copy is exactly the bundled tree and it ran: use it as it is.
    case keep
    case copy(Why)
    public enum Why: Equatable, Sendable { case missing, changed, broken }
  }

  /// `bundledIdentity` / `installedIdentity`: a digest of the whole tree (`PythonInstaller.identity`: version stamp, release, and the
  /// sorted manifest of every file with its hash), so ANY difference is a different identity: another version, a file changed, a file
  /// added (a `.pth` or `sitecustomize.py` among them), a file missing. nil installed: no copy. `installedRuns`: the copy's interpreter
  /// started; only asked of a copy that is exactly the bundled one.
  public static func plan(bundledIdentity: String?, installedIdentity: String?, installedRuns: () -> Bool) -> Plan {
    guard let bundledIdentity else { return .notBundled }
    guard let installedIdentity else { return .copy(.missing) }
    if installedIdentity != bundledIdentity { return .copy(.changed) }
    return installedRuns() ? .keep : .copy(.broken)
  }

  // MARK: where it may live

  /// One folder as the walk sees it.
  public struct Entry: Equatable, Sendable {
    public var uid: UInt32
    /// The permission bits (`st_mode & 0o7777`).
    public var mode: UInt16
    public var isLink: Bool
    public init(uid: UInt32, mode: UInt16, isLink: Bool = false) {
      self.uid = uid
      self.mode = mode
      self.isLink = isLink
    }
  }

  /// Why `folder` (a real path) and every folder above it, up to `/`, may not hold a program the app runs for everything it starts, or
  /// nil. Each must be owned by the user or by root, be no link, and carry no group or world write bit (a sticky world-writable folder
  /// such as /tmp counts as writable). Whoever can write a folder on the way can swap the interpreter for their own.
  public static func parentProblem(of folder: String, uid: UInt32, entry: (String) -> Entry?) -> String? {
    guard folder.hasPrefix("/") else { return "\(folder) is not an absolute path" }
    var current = folder
    while true {
      guard let e = entry(current) else { return "\(current) could not be looked at" }
      if e.isLink { return "\(current) is a link" }
      if e.uid != uid && e.uid != 0 { return "\(current) belongs to another account" }
      if e.mode & 0o022 != 0 { return "\(current) can be written by others (group or everyone)" }
      if current == "/" { return nil }
      let parent = (current as NSString).deletingLastPathComponent
      current = parent.isEmpty ? "/" : parent
    }
  }

  /// `entry` for a real folder, from `lstat`.
  public static func lstatEntry(_ path: String) -> Entry? {
    var st = stat()
    guard lstat(path, &st) == 0 else { return nil }
    return Entry(uid: st.st_uid, mode: st.st_mode & 0o7777, isLink: st.st_mode & S_IFMT == S_IFLNK)
  }

  /// The interpreter a copy at `folder` names: the real file behind `bin/python3`, only when it is a plain executable file inside
  /// `folder`, named `python3` or `python3.<n>` (the worker hook's own rule: `WorkerHook.isPython3Name`) and not a `#!` script.
  public static func interpreter(inFolder folder: String) -> String? {
    guard let real = realpath(folder, nil) else { return nil }
    defer { free(real) }
    let root = String(cString: real)
    guard let bin = realpath(root + "/bin/python3", nil) else { return nil }
    defer { free(bin) }
    let path = String(cString: bin)
    var st = stat()
    guard path.hasPrefix(root + "/"), lstat(path, &st) == 0, st.st_mode & S_IFMT == S_IFREG, access(path, X_OK) == 0,
      WorkerHook.isPython3Name((path as NSString).lastPathComponent), !WorkerHook.isScript(path)
    else { return nil }
    return path
  }

  // MARK: what a launch gets

  /// uv's own switch for which interpreters it may take.
  public static let uvPreferenceKey = "UV_PYTHON_PREFERENCE"

  /// Claude Code's own name for a script it runs before each Bash command.
  public static let envFileKey = "CLAUDE_ENV_FILE"

  /// The wrapper's folder beside `python`'s own: `<tree>/agent-bin` for `<tree>/bin/python3.12`.
  public static func agentBin(python: String) -> String {
    ((python as NSString).deletingLastPathComponent as NSString).deletingLastPathComponent + "/agent-bin"
  }

  /// `env` with `TALOS_PYTHON` set to `python`, and `agentBin` then its folder first on `PATH` (once each; an old entry moves up). nil
  /// `python`: `env` as it is. Applied last by `LoginShellEnv.build`, after `desktop.json` `env`: neither a login profile nor a pinned
  /// `PATH` takes the app's python out from in front, and neither can name another one.
  /// `CLAUDE_ENV_FILE` only where the copy has the file (a copy an older app made has none) and nobody named another.
  public static func apply(to env: [String: String], python: String?) -> [String: String] {
    guard let python, python.hasPrefix("/") else { return env }
    var e = env
    e[envKey] = python
    // A venv made from this python cannot load compiled packages (the hardened runtime takes libraries from our own team only), so uv is
    // told to bring its own python. That also keeps it from asking Apple's stub what version it is. A choice already made stays.
    if (e[uvPreferenceKey] ?? "").isEmpty { e[uvPreferenceKey] = "only-managed" }
    let dir = (python as NSString).deletingLastPathComponent
    let envFile = agentBin(python: python) + "/env.sh"
    if (e[envFileKey] ?? "").isEmpty, access(envFile, R_OK) == 0 { e[envFileKey] = envFile }
    let rest = (e["PATH"] ?? "").split(separator: ":", omittingEmptySubsequences: true).map(String.init)
    let front = [agentBin(python: python), dir]
    let others = rest.filter { !front.contains($0) }
    e["PATH"] = (front + (others.isEmpty ? ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] : others)).joined(separator: ":")
    return e
  }

  /// `python`'s folder is the app's own: the tree under `appHome`. Used by the worker-hook rule that allows this one python inside the
  /// owner's home.
  public static func isAppPython(_ realPath: String, appHome: String?) -> Bool {
    guard let appHome, !appHome.isEmpty, let real = realpath(appHome, nil) else { return false }
    defer { free(real) }
    return realPath.hasPrefix(String(cString: real) + "/python/")
  }

  // MARK: the one the app is using

  public enum Status: Equatable, Sendable {
    /// The copy is being made or checked.
    case working
    case ready(python: String)
    /// Why there is none, in plain words.
    case failed(String)
  }

  /// What the app wires at launch when it carries a python: its answers, all non-blocking except `path`.
  public struct Live: Sendable {
    /// The real interpreter file, or nil. May wait (off the main thread, with a time limit) for the first copy; on the main thread it
    /// never waits.
    public var path: @Sendable () -> String?
    public var status: @Sendable () -> Status
    /// Runs the copy again (the checklist's Retry; a refused start).
    public var retry: @Sendable () -> Void
    /// Why a start whose environment is `env` must not go ahead, or nil (`holdReason`). Asked AFTER the environment was built, of that very
    /// environment.
    public var hold: @Sendable ([String: String]) -> String?
    public init(
      path: @escaping @Sendable () -> String?, status: @escaping @Sendable () -> Status, retry: @escaping @Sendable () -> Void,
      hold: @escaping @Sendable ([String: String]) -> String?
    ) {
      self.path = path
      self.status = status
      self.retry = retry
      self.hold = hold
    }
  }

  private static let lock = NSLock()
  nonisolated(unsafe) private static var _live: Live?

  /// nil: none (tests, a development build).
  public static var live: Live? {
    get { lock.withLock { _live } }
    set { lock.withLock { _live = newValue } }
  }

  /// The app's python as launches see it now: the interpreter's real path, or nil when there is none.
  public static var current: String? { live?.path() }
  /// Whether this app carries a python at all.
  public static var isBundled: Bool { live != nil }

  /// How a `holdReason` begins. The reason is for the log; on screen and in a thread it is said in setup's words (`SetupFailure.python`).
  public static let heldPrefix = "Talos could not set up its own python"

  /// How the installer's reason begins when the disk is full.
  public static let noSpace = "There is not enough space on the disk for Talos's python"

  /// On a Mac where Apple's developer tools are missing, a start whose environment does not name the app's python leaves nothing for `python3`
  /// to be but Apple's stub, which opens the install dialog and makes every kit hook line exit 0 (the guards silently skipped). So it is
  /// held, with this reason. Decided on the environment the start would really get (`envPython`: its TALOS_PYTHON), after any wait for the
  /// copy ended: only a python that is ready AND named in that environment lets a start go. A copy still being made, one that failed, one
  /// that a wait gave up on all hold. With the tools there, Apple's python works, so nothing is held (the failure is still shown).
  public static func holdReason(status: Status, envPython: String?, cltInstalled: Bool) -> String? {
    if case .ready(let p) = status, envPython == p { return nil }
    if cltInstalled { return nil }
    let detail: String
    switch status {
    case .failed(let why): detail = why
    case .working: detail = "it was still being set up when Talos stopped waiting for it"
    case .ready: detail = "it was not ready when this start looked"
    }
    return "\(heldPrefix) (\(detail)), and this Mac has no Apple developer tools to use instead, so nothing was started. Talos tries again each time you start."
  }
}

extension BundledPython.Live {
  /// Why setup must not go on, or nil. Setup asks from the main thread, where `path` only peeks, so the wait for a copy still being
  /// made or looked at happens on another one and the window stays alive.
  @MainActor public func holdAfterWaiting(cltInstalled: Bool) async -> String? {
    let wait = path
    let python = await Task.detached { wait() }.value
    return BundledPython.holdReason(status: status(), envPython: python, cltInstalled: cltInstalled)
  }
}
