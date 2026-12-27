import CryptoKit
import Foundation

/// The facts the bridge's SDK host reads from the Mac app (`SdkHostPort` in packages/protocol/src/sdk-host.ts): the login
/// environment, the OS sandbox's block for each folder an SDK thread works in, and the seal flag (with `why` beside it). The app is the only writer; the bridge only reads. Files in `<talos home>/sdk-host/`;
/// the exact contract is ~/Talos-shared/handoffs/delphi-to-lemnos-w3a-host-facts.md. Nothing here goes in argv or an environment variable.
public enum SdkHostFacts {
  public static let dirName = "sdk-host"
  public static let loginEnvName = "login-env.json"
  /// `sdk-host/sandbox/<hash>.json`, one per folder an SDK thread works in (Main's agent folder too): `{"folder":<real path>,"sandbox":<block>}`.
  public static let sandboxDirName = "sandbox"
  /// The earlier contract's single file; removed wherever it is found.
  static let legacyProfileName = "sandbox-profile.json"
  /// `<talos home>/sdk-host-requests/<hash>.json`: the bridge asks for the profile of a folder (`{"folder":<real path>}`). A sibling of `sdk-host`,
  /// not under it: the bridge writes it, and `sdk-host` is the app's alone.
  public static let requestsDirName = "sdk-host-requests"
  public static let sealName = "seal-ok"
  /// `sdk-host/why/<h>`: one plain line for a folder the lock refused (no profile for it), and `sdk-host/why/_seal` for a withheld seal. Each is removed
  /// when its cause clears. A person or the bridge's doctor reads them; no secret goes in.
  public static let whyDirName = "why"
  public static let whySealKey = "_seal"

  public static func dir(talosHome: String) -> String { talosHome + "/" + dirName }
  public static func loginEnvPath(talosHome: String) -> String { dir(talosHome: talosHome) + "/" + loginEnvName }
  public static func sandboxDir(talosHome: String) -> String { dir(talosHome: talosHome) + "/" + sandboxDirName }
  public static func requestsDir(talosHome: String) -> String { talosHome + "/" + requestsDirName }
  /// The first 16 hex digits of the SHA-256 of the folder's real path (as its UTF-8 bytes).
  public static func folderHash(_ realFolder: String) -> String {
    SHA256.hash(data: Data(realFolder.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
  }
  public static func profilePath(talosHome: String, folder: String) -> String {
    sandboxDir(talosHome: talosHome) + "/" + folderHash(folder) + ".json"
  }
  public static func sealPath(talosHome: String) -> String { dir(talosHome: talosHome) + "/" + sealName }
  public static func whyDir(talosHome: String) -> String { dir(talosHome: talosHome) + "/" + whyDirName }
  /// `key`: `folderHash(folder)` or `whySealKey`.
  public static func whyPath(talosHome: String, key: String) -> String { whyDir(talosHome: talosHome) + "/" + key }
  public static func whyPath(talosHome: String, folder: String) -> String { whyPath(talosHome: talosHome, key: folderHash(folder)) }
  public static func sealWhyPath(talosHome: String) -> String { whyPath(talosHome: talosHome, key: whySealKey) }

  public struct Failure: Error, Equatable, CustomStringConvertible {
    public let message: String
    public var description: String { message }
  }

  /// A link planted at the folder or the file would send the app's write elsewhere (and a login environment holds secrets).
  private static func refuseLinks(_ talosHome: String, _ file: String) throws {
    let parent = (file as NSString).deletingLastPathComponent
    for p in [dir(talosHome: talosHome)] + (parent == dir(talosHome: talosHome) ? [] : [parent]) + [file] where OsSandboxPaths.isLink(p) {
      throw Failure(message: "\(p) is a symbolic link; remove it, then start again")
    }
  }

  /// The login environment as one JSON object (keys sorted), 0600: it can hold the owner's tokens.
  public static func writeLoginEnv(_ env: [String: String], talosHome: String, write: (Data, String, mode_t) throws -> Void = { try AtomicFile.keep($0, at: $1, mode: $2) }) throws {
    let path = loginEnvPath(talosHome: talosHome)
    try refuseLinks(talosHome, path)
    try write(Data(OsSandbox.canonical(env).utf8), path, 0o600)
  }

  /// What the OS sandbox switch and its prepare said for one folder at this check.
  public enum Sandbox {
    /// The switch is off (the default): the file says so, never absent.
    case off
    /// The switch is on and prepare worked: the whole block.
    case on(OsSandbox.Pieces)
    /// The switch is on and prepare refused the folder (its one plain line): no file for it.
    case refused(String)
  }
  public static let offBlock = #"{"enabled":false}"#

  /// One folder an SDK thread works in. `isMain`: the agent folder, where Main runs; its refusal withholds the seal, another folder's only leaves it
  /// without a file.
  public struct Folder: Equatable, Sendable {
    public var path: String
    public var isMain: Bool
    public init(path: String, isMain: Bool = false) {
      self.path = path
      self.isMain = isMain
    }
  }

  /// `{"folder":<real path>,"sandbox":<the block Claude Code makes its Seatbelt from, or {"enabled":false} when the switch is off>,"env":<Pieces.env: the cache
  /// dirs and the git excludes entries, `{}` when off>}`, no file for a refusal.
  public static func writeProfile(_ s: Sandbox, folder: String, talosHome: String, write: (Data, String, mode_t) throws -> Void = { try AtomicFile.keep($0, at: $1, mode: $2) }) throws {
    let path = profilePath(talosHome: talosHome, folder: folder)
    let block: Any
    var env: [String: String] = [:]
    switch s {
    case .refused:
      if !OsSandboxPaths.isLink(sandboxDir(talosHome: talosHome)) { remove(path) }
      return
    case .off: block = ["enabled": false] as [String: Any]
    case .on(let pieces):
      block = pieces.sandbox
      env = pieces.env
    }
    try refuseLinks(talosHome, path)
    try write(Data(OsSandbox.canonical(["folder": folder, "sandbox": block, "env": env] as [String: Any]).utf8), path, 0o644)
  }

  /// The files in `sandbox/` that no listed folder owns (a folder that is gone, or never listed again), and the earlier single file: removed.
  static func removeStale(keeping folders: [String], talosHome: String) {
    remove(dir(talosHome: talosHome) + "/" + legacyProfileName)
    let dir = sandboxDir(talosHome: talosHome)
    guard !OsSandboxPaths.isLink(dir), let names = try? FileManager.default.contentsOfDirectory(atPath: dir) else { return }
    let keep = Set(folders.map { folderHash($0) + ".json" })
    for n in names where isProfileName(n) && !keep.contains(n) { remove(dir + "/" + n) }
  }

  static func isProfileName(_ n: String) -> Bool { n.count == 21 && n.hasSuffix(".json") && isHash(String(n.dropLast(5))) }
  static func isHash(_ n: String) -> Bool { n.count == 16 && n.allSatisfy { $0.isHexDigit && !$0.isUppercase } }

  /// The seal flag: written (`ok <unix seconds>`) when the check passes, removed when it fails. A file that cannot be removed is a failure,
  /// because a stale flag would say ok for a seal that is not.
  public static func setSeal(ok: Bool, talosHome: String, now: Date = Date(), write: (Data, String, mode_t) throws -> Void = { try AtomicFile.write($0, to: $1, mode: $2) }) throws {
    let path = sealPath(talosHome: talosHome)
    guard ok else {
      remove(path)
      if lexists(path) { throw Failure(message: "\(path) could not be removed") }
      return
    }
    try refuseLinks(talosHome, path)
    try write(Data("ok \(Int(now.timeIntervalSince1970))\n".utf8), path, 0o644)
  }

  /// How the seal write and a quit's withdraw exclude each other. `exclusive` runs its body holding the lock the withdraw takes, handing it whether the
  /// seal has been withdrawn. `beforeSeal` is a seam for a test: it runs after the check's other work, just before the flag is written.
  public struct SealGate {
    public var exclusive: ((Bool) -> Void) -> Void
    public var beforeSeal: () -> Void
    public init(exclusive: @escaping ((Bool) -> Void) -> Void, beforeSeal: @escaping () -> Void = {}) {
      self.exclusive = exclusive
      self.beforeSeal = beforeSeal
    }
    nonisolated(unsafe) public static let open = SealGate(exclusive: { $0(false) })
  }

  /// What one check did: the writes that failed, why the seal is withheld (nil when it is there), and the folders left without a profile (refused).
  public struct Outcome: Equatable, Sendable {
    public var problems: [String]
    public var withheld: String?
    public var notes: [String]
    public init(problems: [String] = [], withheld: String? = nil, notes: [String] = []) {
      self.problems = problems
      self.withheld = withheld
      self.notes = notes
    }
  }

  /// The reason as one plain line for the `why` file: line breaks and runs of space folded, 300 characters at most.
  static func oneLine(_ text: String) -> String {
    let folded = text.split(whereSeparator: { $0.isNewline || $0 == "\t" }).joined(separator: " ").split(separator: " ").joined(separator: " ")
    return folded.count > 300 ? String(folded.prefix(299)) + "…" : folded
  }

  /// One `why` file: the reason, or gone when there is none. A write that fails is a problem; the seal is not held for it.
  static func setWhy(_ reason: String?, key: String, talosHome: String, write: (Data, String, mode_t) throws -> Void = { try AtomicFile.write($0, to: $1, mode: $2) }) throws {
    let path = whyPath(talosHome: talosHome, key: key)
    guard let reason else {
      if !OsSandboxPaths.isLink(whyDir(talosHome: talosHome)) { remove(path) }
      return
    }
    try refuseLinks(talosHome, path)
    try write(Data((oneLine(reason) + "\n").utf8), path, 0o644)
  }

  /// The files in `why/` that nothing explains now: removed (only names that look like a key are touched).
  static func removeStaleWhy(keeping keys: Set<String>, talosHome: String) {
    let dir = whyDir(talosHome: talosHome)
    guard !OsSandboxPaths.isLink(dir), let names = try? FileManager.default.contentsOfDirectory(atPath: dir) else { return }
    for n in names where (n == whySealKey || isHash(n)) && !keys.contains(n) { remove(dir + "/" + n) }
  }

  /// All of it in one call, at every seal check (the seal's timestamp is fresh each time; a fact that is on disk as it should be is not written again). `folders`: each with its state, Main's among them. `hookProblem`:
  /// why the app's own seal (the permission hook's signature) does not hold, nil when it does. A refusal of Main's folder, a hook problem or a failed
  /// write removes the flag; another folder's refusal only leaves that folder with no file (`notes`). The outcome says why the flag is not there
  /// (`why/_seal` holds the same line), and each refused folder has its own `why/<h>`.
  public static func publish(
    talosHome: String, loginEnv: [String: String]?, folders: [(folder: Folder, state: Sandbox)], hookProblem: String?,
    unresolved: [(folder: String, why: String)] = [], now: Date = Date(), seal gate: SealGate = .open
  ) -> Outcome {
    var problems: [String] = []
    var notes: [String] = []
    var refused: [(key: String, line: String)] = []
    for u in unresolved {
      notes.append("no sandbox profile for \(u.folder): \(u.why)")
      refused.append((folderHash(u.folder), u.why))
    }
    var refusal: String?
    if let loginEnv { do { try writeLoginEnv(loginEnv, talosHome: talosHome) } catch { problems.append("login-env: \(error)") } }
    for (f, state) in folders {
      do { try writeProfile(state, folder: f.path, talosHome: talosHome) } catch {
        problems.append("sandbox profile for \(f.path): \(error)")
        remove(profilePath(talosHome: talosHome, folder: f.path))
      }
      if case .refused(let why) = state {
        refused.append((folderHash(f.path), why))
        if f.isMain { refusal = "the extra lock refused Main's folder: \(why)" } else { notes.append("no sandbox profile for \(f.path): \(why)") }
      }
    }
    removeStale(keeping: folders.map(\.folder.path), talosHome: talosHome)
    var withheld = hookProblem ?? refusal ?? problems.first.map { "a fact could not be written: \($0)" }
    gate.beforeSeal()
    // the flag is written under the gate's lock, and not at all once a quit has withdrawn it: a withdraw that lands between this check's start and
    // here must not be undone by it
    gate.exclusive { withdrawn in
      if withdrawn { remove(sealPath(talosHome: talosHome)); return }
      do { try setSeal(ok: withheld == nil, talosHome: talosHome, now: now) } catch {
        problems.append("seal: \(error)")
        remove(sealPath(talosHome: talosHome))
        withheld = withheld ?? "the seal flag could not be written: \(error)"
      }
    }
    var keys: Set<String> = []
    for r in refused {
      keys.insert(r.key)
      do { try setWhy(r.line, key: r.key, talosHome: talosHome) } catch { problems.append("why/\(r.key): \(error)") }
    }
    if withheld != nil { keys.insert(whySealKey) }
    do { try setWhy(withheld, key: whySealKey, talosHome: talosHome) } catch { problems.append("why/\(whySealKey): \(error)") }
    removeStaleWhy(keeping: keys, talosHome: talosHome)
    return Outcome(problems: problems, withheld: withheld, notes: notes)
  }

  /// One seal check, the same one every time: the switch (`lockOn`), what `prepare` says for each folder with it on (a dry run: nothing written but
  /// these files), and `hookProblem` (why the app's permission hook does not verify, nil when it does). The profiles follow the switch; the flag is
  /// there only when Main's folder is not refused and the hook holds.
  public static func refresh(
    talosHome: String, loginEnv: [String: String]?, lockOn: Bool, folders: [Folder], prepare: (Folder) -> OsSandbox.Prepared, hookProblem: String?,
    unresolved: [(folder: String, why: String)] = [], now: Date = Date(), seal gate: SealGate = .open,
    excludes: ((OsSandbox.Pieces) throws -> Void)? = nil
  ) -> Outcome {
    let states: [(folder: Folder, state: Sandbox)] = folders.map { f in
      guard lockOn else { return (f, .off) }
      switch prepare(f) {
      case .ready(let p):
        // the excludes file a CLI start writes before it starts (prepare is a dry run here): git in the session reads it through the env's
        // GIT_CONFIG_VALUE_n. A folder whose file cannot be written is refused, as that start is.
        do { try (excludes ?? { try OsSandbox.writeExcludes($0, write: { try AtomicFile.keep($0, at: $1, mode: 0o644) }) })(p) } catch {
          return (f, .refused("the git excludes file cannot be written: \(error)"))
        }
        return (f, .on(p))
      case .refused(let why): return (f, .refused(why))
      }
    }
    return publish(talosHome: talosHome, loginEnv: loginEnv, folders: states, hookProblem: hookProblem, unresolved: unresolved, now: now, seal: gate)
  }

  // MARK: requests

  /// The folders the bridge asked for since the last look, and the files taken in. A request can only ask for a build: nothing in it is ever
  /// used but its folder, which must be a real path whose hash is the file's name. Anything else (malformed, too big, a link, a wrong name or
  /// hash, a folder that is not a folder) is deleted and ignored. A name starting with `.` (a write in progress) is left alone. At most `limit`
  /// files are taken in one call.
  public static func takeRequests(talosHome: String, limit: Int = 8) -> [String] {
    let dir = requestsDir(talosHome: talosHome)
    var st = stat()
    guard lstat(dir, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR, let names = try? FileManager.default.contentsOfDirectory(atPath: dir) else { return [] }
    var out: [String] = []
    for n in names.sorted().prefix(limit) where !n.hasPrefix(".") {
      let path = dir + "/" + n
      defer { unlink(path) }
      var f = stat()
      guard lstat(path, &f) == 0, (f.st_mode & S_IFMT) == S_IFREG, f.st_size <= 4096, isProfileName(n),
        let data = FileManager.default.contents(atPath: path),
        let o = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let folder = o["folder"] as? String,
        folder.hasPrefix("/"), n == folderHash(folder) + ".json", isRealFolder(folder)
      else { continue }
      if !out.contains(folder) { out.append(folder) }
    }
    return out
  }

  /// An existing folder named by its own real path (no link anywhere in it, no `..`).
  static func isRealFolder(_ p: String) -> Bool {
    var isDir: ObjCBool = false
    guard FileManager.default.fileExists(atPath: p, isDirectory: &isDir), isDir.boolValue, let r = realpath(p, nil) else { return false }
    defer { free(r) }
    return String(cString: r) == p
  }

  /// What was last told, so a reason that stays the same is told once and not at every check (every 10 s).
  public struct Reported: Equatable, Sendable {
    var withheld: String?
    var problems: [String] = []
    var notes: [String] = []
    public init() {}
    /// The audit rows this outcome adds: one when the reason the seal is withheld changes (or ends), one for each write failure that is new.
    public mutating func lines(_ o: Outcome) -> [(event: String, why: String)] {
      var out: [(event: String, why: String)] = []
      if o.withheld != withheld {
        out.append(o.withheld.map { ("sdk_host_seal_withheld", $0) } ?? ("sdk_host_seal_restored", ""))
        withheld = o.withheld
      }
      for p in o.problems where !problems.contains(p) { out.append(("sdk_host_facts_failed", p)) }
      problems = o.problems
      for n in o.notes where !notes.contains(n) { out.append(("sdk_host_folder_refused", n)) }
      notes = o.notes
      return out
    }
  }

  private static func lexists(_ p: String) -> Bool { var st = stat(); return lstat(p, &st) == 0 }
  static func remove(_ p: String) { unlink(p) }
}
