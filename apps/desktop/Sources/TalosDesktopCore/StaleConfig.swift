import Foundation

/// A `desktop.json` that can no longer run the agent (#1362). The file alone does not make the app set up: a deleted agent folder, a
/// `claude_path` that is gone, a `TALOS_APP_HOME` that was moved or a mangled `setup_by` stamp leaves a config that starts a dead chat. At
/// launch such a file is moved aside to `desktop-old-<date>.json` and the app starts as it does with no file, so setup is shown.
///
/// What is left alone: an empty `agent_dir`, a folder macOS will not let us open, a file this build cannot read (it has its own handling,
/// `ConfigFile.Read.unreadable`), a bare `claude_path` such as `claude` (a Finder launch has a bare PATH, so it cannot be looked up here),
/// and a file with NO `setup_by` stamp: nothing before this build wrote one, so every working 0.1.x file lacks it and treating that as
/// stale would send every upgrading owner back to setup. Only a stamp that is there and wrong counts (`SetupStamp`).
public enum StaleConfig {
  /// Why a file is stale.
  public enum Reason: Equatable, Sendable {
    case agentFolder, claudePath, talosHome, stamp
  }

  /// `desktop-old-<date>.json`, then `desktop-old-<date>-2.json`, `-3` … the first that is free, so an earlier backup is never replaced.
  static func backupPath(
    beside path: String, now: Date, exists: (String) -> Bool = { FileManager.default.fileExists(atPath: $0) }
  ) -> String {
    let dir = (path as NSString).deletingLastPathComponent
    let base = (path as NSString).lastPathComponent
    let stem = (base as NSString).deletingPathExtension
    let ext = (base as NSString).pathExtension
    let day = dayFormatter.string(from: now)
    func name(_ n: Int) -> String { dir + "/" + stem + "-old-" + day + (n > 1 ? "-\(n)" : "") + (ext.isEmpty ? "" : "." + ext) }
    var n = 1
    while exists(name(n)) || (try? FileManager.default.destinationOfSymbolicLink(atPath: name(n))) != nil { n += 1 }
    return name(n)
  }

  private static var dayFormatter: DateFormatter {
    let f = DateFormatter()
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = TimeZone(identifier: "UTC")
    f.dateFormat = "yyyy-MM-dd"
    return f
  }

  /// What a look at a folder says. `unknown`: it could not be judged (permission denied, a volume that is not mounted): never a reason.
  enum Look { case folder, notAFolder, gone, unknown }

  static func look(_ path: String) -> Look {
    // a path on an external volume that is not plugged in says nothing about the folder
    let parts = path.split(separator: "/", omittingEmptySubsequences: true)
    if path.hasPrefix("/Volumes/"), parts.count >= 2, !FileManager.default.fileExists(atPath: "/Volumes/" + parts[1]) { return .unknown }
    var st = stat()
    if stat(path, &st) == 0 { return (st.st_mode & S_IFMT) == S_IFDIR ? .folder : .notAFolder }
    return errno == ENOENT || errno == ENOTDIR ? .gone : .unknown
  }

  /// Whether the loaded config (and the bytes it was read from) is stale, and the first reason. `isExecutable` is for tests.
  static func reason(
    _ cfg: DesktopConfig, raw: Data?, home: String,
    isExecutable: (String) -> Bool = { FileManager.default.isExecutableFile(atPath: $0) }
  ) -> Reason? {
    let agent = PathUtil.expandTilde(cfg.agentDir, home: home)
    if !(agent.hasPrefix("/Volumes/") && look(agent) == .unknown) {  // a volume that is not plugged in is not a gone folder
      switch AgentFolderCheck.check(cfg.agentDir, home: home) {
      case .missing, .notAFolder: return .agentFolder
      default: break
      }
    }
    // only a path that names a place: "auto", "" and a bare name are looked up later, on the login shell's PATH
    let claude = cfg.claudePath.trimmingCharacters(in: .whitespaces)
    if claude.contains("/"), !isExecutable(PathUtil.expandTilde(claude, home: home)) { return .claudePath }
    // the same leniency as the agent folder: only a home that is gone, or is a file, counts; one that cannot be judged is left alone
    if let h = cfg.env["TALOS_APP_HOME"], !h.isEmpty {
      switch look(PathUtil.expandTilde(h, home: home)) {
      case .gone, .notAFolder: return .talosHome
      default: break
      }
    }
    if case .malformed = SetupStamp.read(raw) { return .stamp }
    return nil
  }

  /// Moves the config at `path` aside when it loads and is stale. Returns where it went, or nil when nothing was done
  /// (or the move failed: the file then stays, as today).
  @discardableResult
  public static func setAside(configPath path: String, home: String, now: Date = Date()) -> String? {
    guard case .loaded(let cfg) = ConfigFile.read(path), reason(cfg, raw: FileManager.default.contents(atPath: path), home: home) != nil
    else { return nil }
    let to = backupPath(beside: path, now: now)
    do { try FileManager.default.moveItem(atPath: path, toPath: to) } catch { return nil }  // moveItem never overwrites
    return to
  }

  /// The config the app starts with, after a stale file is set aside. `hasFile` is what `configured` is.
  public static func startup(
    path: String, home: String, store: SettingsStore, now: Date = Date()
  ) -> (config: DesktopConfig, hasFile: Bool, unreadable: Bool) {
    setAside(configPath: path, home: home, now: now)
    switch ConfigFile.read(path) {
    case .loaded(let c): return (c, true, false)
    case .unreadable: return (.defaults, true, true)
    case .missing: return (PreSetup.startupConfig(file: nil, store: store), false, false)
    }
  }
}
