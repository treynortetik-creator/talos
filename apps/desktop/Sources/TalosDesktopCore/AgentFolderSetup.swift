import Foundation
import Security

/// The checklist's Agent folder row: Create a new agent, Adopt a Claude Code folder you already use, or Choose a Talos agent
/// folder you have. The pure pieces: what to run, what a result means, and which folders Choose refuses. The app runs the
/// processes (`AgentFolderFlow`).
public enum AgentFolderSetup {
  /// The first launch saves the owner's permission choice (when one was made; nil writes no flag) alongside the Talos mod and channel.
  public static func launchArgs(repo: String, permissionMode: PermissionMode? = nil) -> [String] {
    (permissionMode.map(PermissionModeSetting.flags(for:)) ?? []) + ["--plugin-dir", "\(repo)/plugins/talos-app-mod", "--dangerously-load-development-channels", "server:talos-app"]
  }

  /// Create runs the clone's own `install.sh`: no Mac app step (this app is already running), no question (the owner
  /// pressed Create). It never deletes, and it refuses a folder that is not empty and not a Talos agent.
  /// `restored`: the folder came back from a copy, so its entries may name the old Mac's Talos code and are pointed at this one.
  public static func installArguments(repo: String, dir: String, restored: Bool = false) -> [String] {
    ["\(repo)/install.sh", "--agent-dir", dir, "--no-app", "--yes"] + (restored ? ["--repoint"] : [])
  }

  /// Whether `dir` holds what a stopped first install left: `mark` names it, and the installer had not come to its version stamp. When nothing
  /// is in `dir` yet, writes that mark for the run that starts now.
  public static func cutShort(dir: String, mark: String) -> Bool {
    let fm = FileManager.default
    let names = ((try? fm.contentsOfDirectory(atPath: dir)) ?? []).filter { $0 != ".DS_Store" }
    var st = stat()
    guard lstat(dir, &st) == 0, !names.isEmpty else {
      try? fm.createDirectory(atPath: (mark as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
      try? dir.write(toFile: mark, atomically: true, encoding: .utf8)
      return false
    }
    return (st.st_mode & S_IFMT) == S_IFDIR && !names.contains(".talos-version") && (try? String(contentsOfFile: mark, encoding: .utf8)) == dir
  }

  /// "Update it": the same installer with its own `--apply` (it repairs, adopts and installs without a terminal; `--yes` is already in
  /// `installArguments`). Run with the app's scrubbed environment: it refuses inside an agent session.
  public static func updateArguments(repo: String, dir: String) -> [String] {
    installArguments(repo: repo, dir: dir) + ["--apply"]
  }

  /// What a finished kit 1.x update says to do next: "Next: ./install.sh …". The plain install then runs once more (`installArguments`).
  public static func updateNeedsPlainInstall(stdout: String) -> Bool { stdout.contains("Next: ./install.sh") }

  /// The repair's plan, read before the Update card is shown (no `--yes`: it changes nothing; `--json` is its one-line report).
  public static func repairPlanArguments(repo: String, dir: String) -> [String] {
    ["--no-env-file", "run", repo + "/apps/bridge/src/cli.ts", "repair-agent-folder", dir, "--json"]
  }

  /// The repair itself, for a folder the Connect card is about to connect whose plan lists stale hooks Talos wrote: `adopt --yes` never
  /// removes a hook, so the repair runs first (`--no-layout`: only the hooks and entries, never the file layout).
  public static func repairArguments(repo: String, dir: String) -> [String] {
    ["--no-env-file", "run", repo + "/apps/bridge/src/cli.ts", "repair-agent-folder", dir, "--yes", "--no-layout", "--json"]
  }

  /// Whether connecting this plan has to remove a stale hook first: the adopt dry run listed one that Talos wrote (`removable`).
  public static func connectNeedsRepair(plan: String) -> Bool {
    FolderUpdate.parse(output: plan, dir: "").staleHooks.contains { $0.removable }
  }

  /// `talos-app adopt` for the flow's three modes. The dry run passes `--exit-plan`: without it the command answers 0 for a plan, and an
  /// older folder would look fine; with it, "would change something" is exit 10 (the Update card).
  public static func adoptArguments(dir: String, dryRun: Bool, repoint: Bool) -> [String] {
    ["adopt", "--agent-dir", dir] + (dryRun ? ["--dry-run", "--exit-plan"] : ["--yes"]) + (repoint ? ["--repoint"] : [])
  }

  /// The scheduler (Chronos) is added by that same installer run, never by a second one. A scheduler that could not be added never fails
  /// the run: the installer exits 0 and leaves a marker (docs/SETUP.md, "When the scheduler could not be added"). The app only reads it.
  /// Where it is: the installer's own rule, `${XDG_CONFIG_HOME:-$HOME/.config}/talos/chronos-not-added.json`, worked out from the very
  /// environment the installer child gets (an empty XDG_CONFIG_HOME counts as unset; HOME falls back to the app's own).
  public static func chronosMarkerPath(env: [String: String], fallbackHome: String) -> String {
    if let xdg = env["XDG_CONFIG_HOME"], !xdg.isEmpty { return xdg + "/talos/chronos-not-added.json" }
    let home = env["HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? fallbackHome
    return home + "/.config/talos/chronos-not-added.json"
  }

  /// Whether anything is at the marker path: a file, an empty or damaged or unreadable one, a folder, a link, a dangling link. Asked
  /// with lstat and never by reading or parsing. Only "nothing there" (ENOENT, ENOTDIR) is absent; any other answer (a folder that
  /// cannot be searched) is not known to be absent, and the owner is told the scheduler is not confirmed rather than nothing.
  public static func chronosMarkerPresent(at path: String) -> Bool {
    var st = stat()
    if lstat(path, &st) == 0 { return true }
    return errno != ENOENT && errno != ENOTDIR
  }

  /// Whether the agent folder was a finished Talos agent before this run: `.talos-version` and `CLAUDE.md` are real files and
  /// CLAUDE.md is not still the kit's placeholder (the installer's own test for an install that did not finish). Only then may a
  /// nonzero exit be the scheduler alone.
  public static func agentExisted(dir: String, repo: String) -> Bool {
    func regular(_ p: String) -> Bool {
      var st = stat()
      return lstat(p, &st) == 0 && (st.st_mode & S_IFMT) == S_IFREG
    }
    guard regular(dir + "/.talos-version"), regular(dir + "/CLAUDE.md") else { return false }
    guard let mine = FileManager.default.contents(atPath: dir + "/CLAUDE.md") else { return false }
    return FileManager.default.contents(atPath: repo + "/kit/CLAUDE.md") != mine
  }

  /// What one installer run means for the folder and for the scheduler.
  public struct InstallResult: Equatable, Sendable {
    public var outcome: Outcome
    /// The folder is fine and the scheduler is not added: say `chronosLater`, once.
    public var schedulerLater: Bool
  }

  /// The root installer's own words when the kit's add-only run (the rerun on a finished agent) fails; pinned by a test against the
  /// repository's install.sh. A nonzero exit without them is some other failure.
  public static let kitAddFailedPhrase = "kit/install.sh --add-to-existing failed"

  /// Exit 0: the folder is made; a marker at the path says the scheduler is not added. A nonzero exit on a folder that was NOT there is
  /// the folder failing, as ever. A rerun on a finished agent whose scheduler is still broken is loud: the root installer exits 1 and
  /// says `kitAddFailedPhrase`. Only that, with ALL of these, is "the agent is fine, only the scheduler is not": status 1, the phrase,
  /// the agent was finished before the run (`agentExisted`), the marker is present, and the folder is wired to Talos (`connected`:
  /// its .mcp.json has the talos-app server; a half-made folder has none). Anything else stays the failure it is.
  public static func installResult(status: Int32?, stderr: String, agentExisted: Bool, markerPresent: Bool, connected: Bool)
    -> InstallResult
  {
    let outcome = createOutcome(status: status, stderr: stderr)
    if outcome == .done { return InstallResult(outcome: .done, schedulerLater: markerPresent) }
    if status == 1, stderr.contains(kitAddFailedPhrase), agentExisted, markerPresent, connected {
      return InstallResult(outcome: .done, schedulerLater: true)
    }
    return InstallResult(outcome: outcome, schedulerLater: false)
  }

  /// What the owner is told when the scheduler could not be added (the agent itself is fine).
  public static let chronosLater = "Talos couldn't add its scheduler this time. Your agent works without it."

  /// The kit update path for a kit 1.x folder, as a preview: it changes nothing.
  public static func upgradeArguments(repo: String, dir: String) -> [String] {
    ["\(repo)/kit/scripts/upgrade.sh", "--into", dir, "--dry-run"]
  }

  /// The version of a kit 1.x install, else nil. A stamped folder (`.talos-version`) is kit 1.x when it starts "1.". With no stamp at all it is
  /// the installer's own rule (scripts/install-old-kit.sh `is_v1_kit`): the full copy (CLAUDE.md, memory/, hooks/, scripts/) or a VERSION file
  /// and a hooks/ folder, either with one of SETUP-INTERVIEW.md, APPLE-NOTES.md or hooks/_talos_common.py (scripts/talos-jobs.py also marks a full
  /// copy). The four names alone are an owner's own project (#2210). The answer is the VERSION text ("1" when
  /// the folder has none). A VERSION file and a hooks/ folder alone are any project's.
  public static func kit1Version(in dir: String) -> String? {
    let fm = FileManager.default
    func read(_ name: String) -> String? {
      fm.contents(atPath: dir + "/" + name).map { String(decoding: $0, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines) }
    }
    func isDir(_ name: String) -> Bool {
      var d: ObjCBool = false
      return fm.fileExists(atPath: dir + "/" + name, isDirectory: &d) && d.boolValue
    }
    func isFile(_ name: String) -> Bool {
      var d: ObjCBool = false
      return fm.fileExists(atPath: dir + "/" + name, isDirectory: &d) && !d.boolValue
    }
    // any stamp that leads somewhere means the folder is installed (the installer's `[ ! -e .talos-version ]`); a link that leads nowhere is no stamp
    if fm.fileExists(atPath: dir + "/.talos-version") { return nil }
    let kitFile = isFile("SETUP-INTERVIEW.md") || isFile("APPLE-NOTES.md") || isFile("hooks/_talos_common.py")
    let full = isFile("CLAUDE.md") && isDir("memory") && isDir("hooks") && isDir("scripts") && (kitFile || isFile("scripts/talos-jobs.py"))
    let thin = isFile("VERSION") && isDir("hooks") && kitFile
    guard full || thin else { return nil }
    return read("VERSION").flatMap { $0.isEmpty ? nil : $0 } ?? "1"
  }

  /// Whether the folder's `.mcp.json` has a `talos-app` server, which is what the channel flag in `launchArgs` needs.
  public static func connectedToTalos(_ dir: String) -> Bool {
    guard let d = FileManager.default.contents(atPath: dir + "/.mcp.json"),
      let root = (try? JSONSerialization.jsonObject(with: d)) as? [String: Any],
      let servers = root["mcpServers"] as? [String: Any]
    else { return false }
    return servers["talos-app"] != nil
  }

  /// The clone recorded for a prebuilt app (which carries no `TalosCheckout`): the first line of `<dir>/checkout`. nil when there is none.
  /// Any program running as the owner can write that file, so what it names is only a candidate: `recordedCloneProblem` judges it, and
  /// the owner confirms it once (`AgentFolderFlow`) before it is used. A clone the app made itself (`CloneProvisioner`) is accepted by it.
  public static func recordedCheckout(supportDir: String) -> String? { recordedCheckout(in: [supportDir])?.clone }

  /// The first record that names a clone, and the file it was read from (judged for ownership): the new bundle-id folder first, then the
  /// old `Application Support/Talos` one that earlier installs made. An empty or missing new record falls back to the old.
  public static func recordedCheckout(in dirs: [String]) -> (clone: String, file: String)? {
    for dir in dirs {
      guard let d = FileManager.default.contents(atPath: dir + "/checkout"), let text = String(data: d, encoding: .utf8) else { continue }
      let line = text.split(separator: "\n", omittingEmptySubsequences: false).first.map(String.init) ?? ""
      if !line.isEmpty { return (line, dir + "/checkout") }
    }
    return nil
  }

  /// Why a recorded clone may not be used; nil when it may. The same rules as the guard refresh's checkout (Supervisor
  /// `sessionFolders`): never inside a folder a session works in or can write freely (`unsafe`: the Talos home, the agent folder,
  /// each thread's folder, the temp roots, and the app's own support folder), no link anywhere in its path, and the folder and the
  /// files Talos runs from it owned by this user and writable by no one else. The record file itself is held to the last rule.
  public static func recordedCloneProblem(_ repo: String, recordFile: String, unsafe folders: [String], uid: uid_t = getuid()) -> String? {
    let lead = "The clone recorded for Talos (\(repo)) can't be used:"
    let tail = "In Terminal, cd to your own clone of the Talos repo and run its apps/desktop/scripts/install.sh again."
    if let why = ownedProblem(recordFile, uid: uid) { return "The record of Talos's clone (\(recordFile)) \(why). \(tail)" }
    guard repo.hasPrefix("/") else { return "\(lead) it is not a full path. \(tail)" }
    let trimmed = repo.count > 1 && repo.hasSuffix("/") ? String(repo.dropLast()) : repo
    guard let real = Self.realPath(trimmed) else { return "\(lead) it isn't on this Mac. \(tail)" }
    guard real == trimmed else { return "\(lead) a part of its path is a link (it leads to \(real)). \(tail)" }
    var roots: [String] = []
    for u in folders where u.hasPrefix("/") {
      for v in [u, Self.realPath(u) ?? u] {
        roots.append(v)
        if v.hasPrefix("/private/") { roots.append(String(v.dropFirst("/private".count))) } else { roots.append("/private" + v) }
      }
    }
    if let hit = roots.first(where: { GuardsRefresh.isUnder(real, [$0]) || GuardsRefresh.isUnder($0, [real]) }) {
      return "\(lead) it is in or around \(hit), a folder agent sessions work in. \(tail)"
    }
    for f in [real, real + "/install.sh", real + "/plugins/talos-app-mod", real + "/apps/bridge/src/cli.ts"] {
      if let why = ownedProblem(f, uid: uid) { return "\(lead) \(f) \(why). \(tail)" }
    }
    return nil
  }

  // MARK: an old install's record, checked before it is used

  /// The commit a clone is at, read without running anything: the archive route's `.talos-commit` marker or the stamp of an unpacked
  /// release (`.talos-source.json`), else git's own HEAD (a detached commit, or a branch read from its ref file or `packed-refs`). nil
  /// when none can be read.
  public static func cloneCommit(_ clone: String) -> String? {
    func read(_ p: String) -> String? {
      (try? String(contentsOfFile: p, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    func isSha(_ t: String) -> Bool { t.range(of: "^[0-9a-f]{40}$", options: .regularExpression) != nil }
    if let m = downloadCommit(clone) { return m }
    guard let head = read(clone + "/.git/HEAD") else { return nil }
    if isSha(head) { return head }
    guard head.hasPrefix("ref: ") else { return nil }
    let ref = String(head.dropFirst(5))
    if let direct = read(clone + "/.git/" + ref), isSha(direct) { return direct }
    for line in (read(clone + "/.git/packed-refs") ?? "").split(separator: "\n") where line.hasSuffix(" " + ref) {
      let sha = String(line.prefix(40))
      if isSha(sha) { return sha }
    }
    return nil
  }

  /// The commit an unpacked download says it holds: the updater's stamp (`.talos-source.json`), else first setup's `.talos-commit`.
  /// Only regular files count (a link is never followed). nil when it has neither.
  public static func downloadCommit(_ clone: String) -> String? {
    func read(_ name: String) -> String? {
      var st = stat()
      let p = clone + "/" + name
      guard lstat(p, &st) == 0, (st.st_mode & S_IFMT) == S_IFREG, st.st_size <= 4096 else { return nil }
      return (try? String(contentsOfFile: p, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    func isSha(_ t: String) -> Bool { t.range(of: "^[0-9a-f]{40}$", options: .regularExpression) != nil }
    if let d = read(".talos-source.json")?.data(using: .utf8),
      let sha = (try? JSONSerialization.jsonObject(with: d) as? [String: Any])?["gitSha"] as? String, isSha(sha)
    {
      return sha
    }
    return read(".talos-commit").flatMap { isSha($0) ? $0 : nil }
  }

  /// Why a clone that an earlier install recorded (or this app was built from) can't be used as it is; nil when it can. It must be there,
  /// a whole Talos source tree (install.sh, the bridge, the mod), readable with the Claude Code minimum in it, and, when the app knows
  /// the commit it was released from (`expectedCommit`), at that commit. The answer is for the setup log; the owner is told nothing
  /// and a fresh copy is fetched.
  public static func recordedCloneStale(_ clone: String, expectedCommit: String?) -> String? {
    if clone.isEmpty { return "the record is empty" }
    if let why = cloneProblem(clone) { return why }
    guard FileManager.default.isReadableFile(atPath: clone + "/packages/protocol/src/session.ts"),
      ClaudeCodeUpgrade.minimum(cloneRoot: clone) != nil
    else { return "the Claude Code minimum can't be read from it" }
    if let want = expectedCommit, !want.isEmpty {
      guard let have = cloneCommit(clone) else { return "its version can't be read" }
      if have != want { return "it is at \(have.prefix(12)), but this Talos was released from \(want.prefix(12))" }
    }
    return nil
  }

  /// The app's own fixed-place copy when it sits there but is stale (whatever the record names): the fresh download would refuse to go
  /// into the same folder. nil: nothing there, or it is fine.
  public static func staleFixedCopy(home: String, expectedCommit: String?) -> String? {
    let fixed = AutoSetup.cloneFolder(home: home)
    guard moveAsideTarget(clone: fixed, home: home) != nil else { return nil }
    return recordedCloneStale(fixed, expectedCommit: expectedCommit) == nil ? nil : fixed
  }

  /// Where an unusable recorded clone may be moved to (never deleted), so a fresh copy can take its place: only the app's own
  /// fixed-place clone (`AutoSetup.cloneFolder`), only a real folder (not a link), named with the time. nil: leave it alone.
  public static func moveAsideTarget(clone: String, home: String, now: Date = Date()) -> String? {
    guard clone == AutoSetup.cloneFolder(home: home) else { return nil }
    var st = stat()
    guard lstat(clone, &st) == 0, (st.st_mode & S_IFMT) == S_IFDIR else { return nil }
    return clone + ".old-" + String(Int(now.timeIntervalSince1970))
  }

  /// The clone the updater may move and run: the one stamped in the app (a local build), else the recorded one, but only when the owner
  /// (or this app, after it made the clone itself) accepted exactly that path in the Keychain and it passes the same judgement as for
  /// Create, Adopt and Choose. A record any program could write is never trusted on its own. nil: none.
  public static func updaterCheckout(
    stamped: String?, record: (clone: String, file: String)?, accepted: String?, unsafe: [String], uid: uid_t = getuid()
  ) -> String? {
    if let stamped, !stamped.isEmpty { return stamped }
    guard let record, accepted == record.clone else { return nil }
    return recordedCloneProblem(record.clone, recordFile: record.file, unsafe: unsafe, uid: uid) == nil ? record.clone : nil
  }

  /// The recorded clone that passes every check but was never accepted (so `updaterCheckout` skipped it): what the owner should be asked
  /// about. nil when there is no record, it is accepted, or it fails the checks (that is a refusal, not a question).
  public static func unacceptedRecordedClone(
    record: (clone: String, file: String)?, accepted: String?, unsafe: [String], uid: uid_t = getuid()
  ) -> String? {
    guard let record, accepted != record.clone else { return nil }
    return recordedCloneProblem(record.clone, recordFile: record.file, unsafe: unsafe, uid: uid) == nil ? record.clone : nil
  }

  /// Whether the app may count a clone it just made itself as accepted, with no click: only the app's own fixed-place clone
  /// (`AutoSetup.cloneFolder`), named by the app's own record file (`AutoSetup.appFolder`/checkout, not the old folder's, not a
  /// hand-written one elsewhere), and passing every check a recorded clone passes. Anything else is asked about, never assumed.
  public static func ownCloneMayBeAccepted(
    clone: String, record: (clone: String, file: String)?, home: String, unsafe: [String], uid: uid_t = getuid()
  ) -> Bool {
    guard let record, record.clone == clone, clone == AutoSetup.cloneFolder(home: home),
      record.file == AutoSetup.appFolder(home: home) + "/checkout"
    else { return false }
    return recordedCloneProblem(clone, recordFile: record.file, unsafe: unsafe, uid: uid) == nil
  }

  /// The folders a recorded clone may not be in or around: the Talos home, the agent folder, each thread's own folder (from the
  /// home's config.json), the app's support folder, and the temp roots. The same set the supervisor keeps its checkout out of.
  public static func sessionFolders(talosHome: String, agentDir: String, configJSON: Data?, supportDir: String) -> [String] {
    var out = [talosHome, agentDir, supportDir]
    if let d = configJSON { out += DedicatedSettings.parse(d).folders }
    return out.filter { $0.hasPrefix("/") } + GuardsRefresh.tmpRoots
  }

  /// Why a path Talos trusts fails "a real file or folder (not a link), owned by this user, writable by no one else"; nil when it passes.
  static func ownedProblem(_ path: String, uid: uid_t) -> String? {
    var st = stat()
    guard lstat(path, &st) == 0 else { return "is missing" }
    if (st.st_mode & S_IFMT) == S_IFLNK { return "is a link" }
    if st.st_uid != uid { return "belongs to another user" }
    if st.st_mode & 0o022 != 0 { return "can be written by other users" }
    return nil
  }

  static func realPath(_ p: String) -> String? {
    guard let r = realpath(p, nil) else { return nil }
    defer { free(r) }
    return String(cString: r)
  }

  /// Why the clone this app was built from can't be used, in plain words; nil when it is whole.
  public static func cloneProblem(_ repo: String) -> String? {
    let fm = FileManager.default
    let tail = "Rebuild Talos from a whole clone (apps/desktop/scripts/build-app.sh), or run ./install.sh in Terminal."
    var isDir: ObjCBool = false
    // The path build-app.sh stamped is not on this Mac at all: most likely the app was built on another Mac (its clone path
    // travels in Info.plist). Said as that, since "find" suggests looking for something that was never here.
    if repo.hasPrefix("/"), !fm.fileExists(atPath: repo) {
      return "This Talos was built from \(repo), which isn't on this Mac. Rebuild it from your own clone: in Terminal, "
        + "cd to your clone of the Talos repo and run bash apps/desktop/scripts/build-app.sh --release, then "
        + "bash apps/desktop/scripts/install.sh (or run ./install.sh there)."
    }
    if repo.isEmpty {
      return "Talos doesn't know which clone of the Talos repo to use. In Terminal, cd to your clone and run "
        + "bash apps/desktop/scripts/install.sh again (with the same --from-release line for a prebuilt Talos): it records the clone."
    }
    guard repo.hasPrefix("/"), fm.fileExists(atPath: repo, isDirectory: &isDir), isDir.boolValue else {
      return "Talos can't find the clone it was built from\(repo.isEmpty ? "" : " (\(repo))"). \(tail)"
    }
    if (try? fm.destinationOfSymbolicLink(atPath: repo)) != nil {
      return "The clone Talos was built from (\(repo)) is a link, which Talos will not run scripts through. \(tail)"
    }
    for (path, what) in [
      ("install.sh", "install.sh"), ("apps/bridge/src/cli.ts", "the bridge (apps/bridge)"),
      ("plugins/talos-app-mod", "the Talos mod (plugins/talos-app-mod)"),
    ] where !fm.fileExists(atPath: repo + "/" + path) {
      return "The clone Talos was built from (\(repo)) is missing \(what). \(tail)"
    }
    return nil
  }

  public enum Pick: Equatable, Sendable {
    case ok(String)
    case refused(String)
  }

  /// Choose: a folder that is already a Talos agent. Refuses one that is gone, unreadable, a link, part of the agent
  /// `desktop.json` already names (`currentAgentDir`, nil before setup), or not connected to Talos yet (that is Adopt).
  public static func choose(_ path: String, home: String, currentAgentDir: String?) -> Pick {
    let full = PathUtil.expandTilde(path.trimmingCharacters(in: .whitespaces), home: home)
    let check = AgentFolderCheck.check(path, home: home)
    if check.isProblem { return .refused(check.text) }
    if (try? FileManager.default.destinationOfSymbolicLink(atPath: URL(fileURLWithPath: full).path)) != nil {
      return .refused("\(full) is a link to another folder. Choose the folder it points to.")
    }
    // Real folders, not text: a trailing slash or a link in a parent folder names the same folder.
    let real = PathUtil.canonical(full)
    if let current = currentAgentDir.map({ PathUtil.canonical(PathUtil.expandTilde($0, home: home)) }), current != real {
      if real.hasPrefix(current + "/") || current.hasPrefix(real + "/") {
        return .refused("\(full) belongs to your current agent folder, \(current). Choose that folder itself, or one outside it.")
      }
    }
    if !connectedToTalos(real) { return .refused("\(full) is not connected to Talos yet. Use Adopt to connect it.") }
    return .ok(real)
  }

  public enum Outcome: Equatable, Sendable {
    case done
    /// Adopt found a talos-app server that runs another clone. The owner decides; the text says which.
    case needsConfirm(String)
    /// The installer exited 10: the folder is from an older Talos and needs the owner's yes. Nothing was changed. Only `install.sh` says this.
    case needsUpdate(FolderUpdate)
    /// `talos-app adopt --dry-run --exit-plan` exited 10: adopting would change something (every first Adopt of a plain Claude Code folder).
    /// The text is the plan; the owner confirms it.
    case wouldChange(String)
    case failed(String)
  }

  /// The folder the installer's exit-10 line names: "Your agent folder <dir> is from an older Talos". Empty when the line is not there.
  static func updateDir(fromStderr text: String) -> String {
    for line in text.split(separator: "\n").reversed() {
      guard let a = line.range(of: "Your agent folder "), let b = line.range(of: " is from an older Talos") else { continue }
      let raw = String(line[a.upperBound..<b.lowerBound])
      return raw.replacingOccurrences(of: "\\(.)", with: "$1", options: .regularExpression)
    }
    return ""
  }

  /// What the installer's exit means. Its own words are passed on (it says what it did and what to do), with its advice to run
  /// it again turned into this app's button.
  public static func createOutcome(status: Int32?, stderr: String) -> Outcome {
    guard let status else { return .failed("Talos couldn't run the installer.") }
    if status == 0 { return .done }
    if status == 10 { return .needsUpdate(FolderUpdate(dir: updateDir(fromStderr: stderr))) }
    let lines = stderr.split(separator: "\n").map(String.init).filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
    if status == 3 {
      let missing = lines.filter { $0.hasPrefix("  - ") }.map { $0.dropFirst(4) }
      if !missing.isEmpty {
        return .failed("Something Talos needs is missing. Install it, then press Create again. Nothing was changed.\n" + missing.joined(separator: "\n"))
      }
    }
    let said = appWording(lines.suffix(6).joined(separator: "\n"))
    return .failed(said.isEmpty ? "The installer stopped (exit \(status)) without saying why." : said)
  }

  /// The installer talks to someone in Terminal. These are its sentences with the flags and commands swapped for this app's buttons.
  static func appWording(_ text: String) -> String {
    let swaps: [(String, String)] = [
      ("To point the agent at this clone, run ./install.sh --repoint; otherwise run the install.sh in the clone it points at.", "To point it at this clone, use Adopt, which asks first."),
      ("(the default ~/talos-agent), or pass --allow-synced-folder if you know why.", "(for example ~/talos-agent)."),
      ("To keep it and start a fresh agent here, run: ./install.sh --move-existing-aside (quit the Talos app and stop agent sessions first). Or pick a new folder with --agent-dir.", "Pick a new folder."),
      ("run ./install.sh again", "press Create again"),
    ]
    return swaps.reduce(text) { $0.replacingOccurrences(of: $1.0, with: $1.1) }
  }

  /// What `talos-app adopt` exit means: 0 done, 3 a talos-app server that runs another clone, anything else a refusal. The
  /// output is a terminal's, so its refusal is the line that starts "talos-app:".
  public static func adoptOutcome(status: Int32?, output: String, dir: String = "") -> Outcome {
    guard let status else { return .failed("Talos couldn't run talos-app adopt.") }
    if status == 0 { return .done }
    if status == 10 { return .wouldChange(output.trimmingCharacters(in: .whitespacesAndNewlines)) }
    let said =
      output.split(separator: "\n").map(String.init).last { $0.hasPrefix("talos-app: ") }?.dropFirst("talos-app: ".count)
      ?? Substring(output.trimmingCharacters(in: .whitespacesAndNewlines))
    if status == 3 {
      // the card that replaces the folder's server shows what that drops, before the owner says yes
      let why = said.replacingOccurrences(of: " Run again with --repoint to point it here.", with: "")
      return .needsConfirm([why, FolderUpdate.pairingSentence(in: output) == nil ? nil : FolderUpdate.pairingLine].compactMap { $0 }.joined(separator: "\n"))
    }
    return .failed(said.isEmpty ? "talos-app adopt stopped (exit \(status)) without saying why." : String(said))
  }
}

/// The recorded clone the owner said yes to, last. Create, Adopt and Choose use a recorded clone (`AgentFolderSetup.recordedCheckout`)
/// only when it is this one; another one puts a card in front of the owner first (`AgentFolderFlow`).
public protocol CloneAcceptance: Sendable {
  func accepted() -> String?
  /// Remembers `path` as accepted; false when it could not be stored (then the owner is asked again next time, never skipped).
  @discardableResult func accept(_ path: String) -> Bool
}

/// For tests: in memory. `failing` plays a store that cannot be written.
public final class MemoryCloneAcceptance: CloneAcceptance, @unchecked Sendable {
  private let lock = NSLock()
  private var value: String?
  public var failing = false
  public init(_ value: String? = nil) { self.value = value }
  public func accepted() -> String? { lock.withLock { value } }
  public func accept(_ path: String) -> Bool {
    lock.withLock {
      guard !failing else { return false }
      value = path
      return true
    }
  }
}

/// The app's: one Keychain item (this device only, no prompt ever), kept per signer when the signer changes (`SignerScopedItem`), so
/// a file a session writes can never stand in for the owner's yes. Unreadable reads as "not accepted": the owner is asked.
public struct KeychainCloneAcceptance: CloneAcceptance, @unchecked Sendable {
  public static let service = "com.talos.app.accepted-clone"
  let scoped: SignerScopedItem
  public init(service: String = KeychainCloneAcceptance.service, keychain: SecKeychain? = nil, signer: String? = SignerKey.current()) {
    scoped = SignerScopedItem(service: service, account: "v1", keychain: keychain, signer: signer)
  }
  public func accepted() -> String? {
    if case .accepted(let p) = read() { return p }
    return nil
  }
  /// What the Keychain said: a saved answer, nothing saved, or that it could not be read (locked, denied). The last one is not "not
  /// accepted": the owner is not asked a question the Keychain failed to answer, and is told it could not be read.
  public enum Read: Equatable, Sendable { case accepted(String), notFound, unreadable(OSStatus) }
  public func read() -> Read {
    let (_, d, s) = scoped.resolve()
    if s == errSecItemNotFound { return .notFound }
    guard s == errSecSuccess else { return .unreadable(s) }
    guard let d, let t = String(data: d, encoding: .utf8) else { return .notFound }
    return .accepted(t)
  }
  public func accept(_ path: String) -> Bool {
    let (item, _, s) = scoped.resolve()
    let data = Data(path.utf8)
    if s == errSecSuccess { return item.update(data) == errSecSuccess }
    guard s == errSecItemNotFound else { return false }
    return item.add(data) == errSecSuccess
  }
}

/// What the launch look, the poll and the updater make of the record and the Keychain: a clone to ask about, nothing, or a Keychain that
/// could not answer (never turned into a question).
public enum AllowUpdatesLook: Equatable, Sendable {
  case nothing
  case ask(clone: String)
  case keychainUnreadable(Int32)

  public static func make(
    record: (clone: String, file: String)?, read: KeychainCloneAcceptance.Read, unsafe: [String], uid: uid_t = getuid()
  ) -> AllowUpdatesLook {
    guard record != nil else { return .nothing }
    switch read {
    case .unreadable(let s): return .keychainUnreadable(s)
    case .accepted(let p):
      return AgentFolderSetup.unacceptedRecordedClone(record: record, accepted: p, unsafe: unsafe, uid: uid).map { .ask(clone: $0) } ?? .nothing
    case .notFound:
      return AgentFolderSetup.unacceptedRecordedClone(record: record, accepted: nil, unsafe: unsafe, uid: uid).map { .ask(clone: $0) } ?? .nothing
    }
  }
}
