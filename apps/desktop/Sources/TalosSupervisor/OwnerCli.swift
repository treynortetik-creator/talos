import Foundation
import TalosDesktopCore

/// Which `talos-app` the app hands a secret (the Slack bot token). It reuses the guards refresh's rule (`GuardsRefresh.resolveCommand`): a bun
/// from a fixed list and the cli.ts of the checkout the installed guard hook names, and nothing under the Talos home, the agent folder, a
/// thread's folder or a temp folder. When the guards are not installed, the installer's own wrapper (marked on its second line) is used as a
/// POINTER to its bun and cli.ts, which are fenced the same way and run directly. The wrapper is looked for in the folder of the bun from that
/// list, `~/.bun/bin`, `~/.local/bin` and the login-PATH folders under the home folder (where install.sh puts it); never a PATH search for a
/// program to run, never the agent folder's `.mcp.json`, never `talos_app_command`. The bun is fenced by its real path but run as the path it
/// was written with, so a shim keeps its argv[0]. The environment is BUILT here, not inherited: a fixed PATH (the bun's folder first), HOME,
/// TALOS_APP_HOME and the locale. A preload variable (BUN_OPTIONS, NODE_OPTIONS) is never in it.
public enum OwnerCli {
  public struct Inputs: Sendable {
    public var home: String
    /// The owner's Talos home as the app resolves it (desktop.json `env` TALOS_APP_HOME, else the process's, else `~/.config/talos/app`).
    public var talosHome: String
    public var agentDir: String
    /// The app's own environment: only LANG and the LC_* variables are taken from it.
    public var processEnv: [String: String]
    public var bunCandidates: [String]?
    public var tmpRoots: [String]
    /// More folders no program may be in (the supervisor's own agent folder).
    public var extraUnsafe: [String]
    /// The owner's login PATH (the app's own PATH when nil): the folders of it under the home folder are searched for the installer's wrapper.
    public var loginPath: String?
    public init(
      home: String, talosHome: String, agentDir: String, processEnv: [String: String] = [:], bunCandidates: [String]? = nil,
      tmpRoots: [String] = GuardsRefresh.tmpRoots, extraUnsafe: [String] = [], loginPath: String? = nil
    ) {
      self.extraUnsafe = extraUnsafe
      self.loginPath = loginPath
      self.home = home
      self.talosHome = talosHome
      self.agentDir = agentDir
      self.processEnv = processEnv
      self.bunCandidates = bunCandidates
      self.tmpRoots = tmpRoots
    }
  }

  public struct Found: Equatable, Sendable {
    public var command: [String]
    public var env: [String: String]
    public init(command: [String], env: [String: String]) {
      self.command = command
      self.env = env
    }
  }

  public enum Result: Equatable, Sendable {
    case found(Found)
    /// Plain words for the owner, no terminal step.
    case refused(String)
  }

  public static let notFound =
    "Talos couldn't find its own talos-app on this Mac. Finish setting up your agent from the menu bar item, then try again. Nothing was sent."
  public static let inAnEditableFolder =
    "Talos found talos-app in a folder your agent can change, so it won't use it for this. Reinstall Talos from its own folder, then try again. Nothing was sent."

  public static func resolve(_ i: Inputs) -> Result {
    // TODO(#2042, Cyclops): with the extra lock on, also check the program found below with the "a locked session can't write it" test
    // (`OsSandboxMcpHelper.placedOutside`) and refuse when it fails. That helper is not handed over yet, so this is not done here.
    let fm = FileManager.default
    let real: (String) -> String? = { Supervisor.realPath($0) }
    let unsafe = unsafeFolders(i)
    let bunList = i.bunCandidates ?? GuardsRefresh.bunCandidates(home: i.home)
    let resolved = GuardsRefresh.resolveCommand(
      settings: fm.contents(atPath: GuardsSettings.path(talosHome: i.talosHome)), bunCandidates: bunList, unsafeRoots: unsafe,
      isExecutable: { fm.isExecutableFile(atPath: $0) }, realPath: real, fileExists: { fm.fileExists(atPath: $0) })
    if case .command(let c) = resolved {
      guard c[1].hasSuffix(cliSuffix) else { return .refused(notFound) }  // a pin whose link leads to some other script
      // the fence judged the bun's real path; it is RUN as the path it is listed by, so a shim keeps its argv[0]
      let bun = bunList.first { real($0) == c[0] } ?? c[0]
      return .found(Found(command: [bun, "--no-env-file", "run", c[1]], env: env(i, programDir: (bun as NSString).deletingLastPathComponent)))
    }
    // a pinned program in a folder a session can edit is a refusal, not a reason to look further
    if case .failed(let why) = resolved, why.hasSuffix("session folder") { return .refused(inAnEditableFolder) }
    // no pinned checkout: the installer's wrapper (in the bun's own folder, ~/.bun/bin or ~/.local/bin)
    var dirs: [String] = []
    if let bun = GuardsRefresh.chooseBun(bunList, isExecutable: { fm.isExecutableFile(atPath: $0) }, realPath: real) {
      dirs.append((bun as NSString).deletingLastPathComponent)
    }
    dirs += [i.home + "/.bun/bin", i.home + "/.local/bin"]
    // where install.sh also puts it: the folder of the bun on the owner's PATH when that is under the home folder (e.g. mise's shims)
    dirs += (i.loginPath ?? i.processEnv["PATH"] ?? "").split(separator: ":").map(String.init).filter { $0.hasPrefix(i.home + "/") }
    var seen = Set<String>()
    for d in dirs where seen.insert(d).inserted {
      guard let w = wrapper(in: d, realPath: real, isExecutable: { fm.isExecutableFile(atPath: $0) }, read: { fm.contents(atPath: $0) }) else { continue }
      if GuardsRefresh.isUnder(w, unsafe) { return .refused(inAnEditableFolder) }  // stop here: no other candidate is tried
      // what the wrapper RUNS is fenced as the wrapper is: its bun and its cli.ts
      switch checkWrapper(w, unsafe: unsafe) {
      case .unusable: continue
      case .unsafe: return .refused(inAnEditableFolder)
      case .ok(let command): return .found(Found(command: command, env: env(i, programDir: (command[0] as NSString).deletingLastPathComponent)))
      }
    }
    return .refused(notFound)
  }

  /// Folders no program or script may be in: the Talos home as resolved, the default `~/.talos`, the agent folder, the default agent folder, the
  /// supervisor's own agent folder (`extraUnsafe`), each thread's folder and the temp folders.
  static func unsafeFolders(_ i: Inputs) -> [String] {
    let real: (String) -> String? = { Supervisor.realPath($0) }
    let always = [i.home + "/.talos", DesktopConfig.defaults.expandedAgentDir(home: i.home)] + i.extraUnsafe
    // thread folders of the home desktop.json names AND of the default home, each as written and by real path
    let threadFolders = [i.talosHome, i.home + "/.talos"].flatMap { h -> [String] in
      guard let d = FileManager.default.contents(atPath: h + "/config.json") else { return [] }
      return DedicatedSettings.parse(d).folders.flatMap { [real($0) ?? ($0 as NSString).standardizingPath, ($0 as NSString).standardizingPath] }
    }
    return threadFolders + GuardsRefresh.sessionFolders(
      talosHome: i.talosHome, agentDir: i.agentDir, configJSON: FileManager.default.contents(atPath: i.talosHome + "/config.json"),
      tmpRoots: i.tmpRoots, realPath: real) + (always + [i.talosHome, i.agentDir]).flatMap { [real($0) ?? ($0 as NSString).standardizingPath, ($0 as NSString).standardizingPath] }
  }

  /// What the bridge's CLI is called inside a checkout: the real path of a cli.ts must end in it, whatever the file was linked or named.
  static let cliSuffix = "/apps/bridge/src/cli.ts"

  enum WrapperCheck: Equatable {
    /// The command to run: the wrapper's bun and cli.ts as canonical paths, `--no-env-file run` between. The wrapper is NEVER run.
    case ok([String])
    case unsafe
    case unusable
  }

  /// The installer's wrapper is only a POINTER to its bun and cli.ts: /bin/sh runs the whole file, so a line before or after the two we read
  /// could run anything. Read both from it, fence both (as the wrapper is), and run `[bun as written, --no-env-file, run, cli.ts]` directly.
  /// `unusable`: not in the installer's own form, or its bun or cli.ts is missing. `unsafe`: either one lies in a folder a session can edit.
  static func checkWrapper(_ path: String, unsafe: [String]) -> WrapperCheck {
    guard let data = FileManager.default.contents(atPath: path), let text = String(data: data.prefix(8192), encoding: .utf8),
      let t = TalosAppLocator.wrapperTargets(text), let bun = Supervisor.realPath(t.bun), FileManager.default.isExecutableFile(atPath: bun),
      Supervisor.realPath(t.cli) != nil
    else { return .unusable }
    // the bun is fenced by its real path but run as the wrapper wrote it (a mise or volta shim decides by its argv[0]); the cli.ts is run by its real path
    guard canonical(t.bun, unsafe: unsafe) != nil, let cc = canonical(t.cli, unsafe: unsafe), cc.hasSuffix(cliSuffix) else { return .unsafe }
    return .ok([t.bun, "--no-env-file", "run", cc])
  }

  /// The ONE canonical absolute path for `p` (every link resolved), or nil when it does not resolve, or when the path as written, its
  /// resolved parent or the resolved path lies in `unsafe`. What is checked is what is returned, and what the caller runs.
  static func canonical(_ p: String, unsafe: [String]) -> String? {
    guard p.hasPrefix("/"), let r = Supervisor.realPath(p) else { return nil }
    // the name as written, the folder its name sits in (links resolved), the folder the target sits in, and the target itself
    let nameParent = Supervisor.realPath((p as NSString).deletingLastPathComponent) ?? (p as NSString).deletingLastPathComponent
    let parent = (r as NSString).deletingLastPathComponent
    for x in [(p as NSString).standardizingPath, nameParent, parent, r] where GuardsRefresh.isUnder(x, unsafe) { return nil }
    return r
  }

  /// The installer's wrapper in `dir`, by its real path: executable, and its second line is the installer's mark.
  static func wrapper(in dir: String, realPath: (String) -> String?, isExecutable: (String) -> Bool, read: (String) -> Data?) -> String? {
    guard let path = realPath(dir + "/talos-app"), isExecutable(path), let data = read(path),
      let text = String(data: data.prefix(4096), encoding: .utf8)
    else { return nil }
    let lines = text.split(separator: "\n", maxSplits: 2, omittingEmptySubsequences: false)
    guard lines.count >= 2, lines[1] == TalosAppLocator.installerWrapperMark else { return nil }
    return path
  }

  /// The child's whole environment. Nothing else is inherited.
  public static func env(_ i: Inputs, programDir: String) -> [String: String] {
    var path = [programDir, "/usr/bin", "/bin", "/usr/sbin", "/sbin"]
    path = path.filter { !$0.isEmpty }
    var e = ["PATH": path.joined(separator: ":"), "HOME": i.home, "TALOS_APP_HOME": i.talosHome]
    for (k, v) in i.processEnv where k == "LANG" || k.hasPrefix("LC_") { e[k] = v }
    if e["LANG"] == nil, e["LC_ALL"] == nil, e["LC_CTYPE"] == nil { e["LANG"] = "en_US.UTF-8" }
    return e
  }
}
