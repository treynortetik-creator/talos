import Foundation

/// The words of the "Move to Applications folder" question and what follows it.
public enum AppMoveCopy {
  public static let title = "Move Talos to your Applications folder?"
  public static let bodyElsewhere =
    "Talos works best from the Applications folder in your home folder: that is where it can update itself and start when you log in. It will copy itself there and open again."
  public static let bodyTemporary =
    "macOS is running Talos from a temporary copy, so it can't update itself or start when you log in. Move it to your Applications folder? It copies itself there and opens again."
  public static let bodySystemFolder =
    "Talos can only update itself from the Applications folder in your home folder, not the one for everyone on this Mac. Move it there so Talos can update itself? It copies itself there and opens again."
  public static func body(_ r: AppLocation.Reason) -> String {
    switch r {
    case .temporary: return bodyTemporary
    case .systemApplications: return bodySystemFolder
    case .elsewhere: return bodyElsewhere
    }
  }
  public static let move = "Move to Applications folder"
  public static let doNotMove = "Do Not Move"
  public static let failedTitle = "Talos couldn't move itself"
  public static func failed(_ why: String) -> String {
    "\(why) You can drag Talos into your Applications folder yourself, then open it from there."
  }
  public static let keptTitle = "Talos is already in your Applications folder"
  public static let keptTalos = "There's already a Talos in your Applications folder. Talos will keep using that one."
  public static let keptOther = "There's already an app called Talos in your Applications folder that isn't this one, so Talos did not move. It keeps running from here."
  public static let keptOlder = "An older Talos is still in your Applications folder, and Talos left it alone. It keeps running from here."
  public static let replaceTitle = "An older Talos is in the way"
  public static let replaceBody = "Replace it? The older Talos goes to the Trash and this one takes its place."
  public static let replace = "Replace"
  public static let keepOlder = "Keep the Older One"
  public static func wontQuit(_ dir: String) -> String {
    "An older Talos is running from \(dir) and wouldn't quit, so Talos didn't replace it. Quit it yourself, then open this Talos again."
  }
  public static let all = [
    title, bodyElsewhere, bodyTemporary, bodySystemFolder, move, doNotMove, failedTitle, keptTitle, keptTalos, keptOther, keptOlder,
    replaceTitle, replaceBody, replace, keepOlder, wontQuit("x"),
  ]
}

/// What the mover needs to know about an app bundle to decide whether it may be replaced.
public struct BundleFacts: Equatable, Sendable {
  public var bundleID: String?
  public var shortVersion: String?
  public var buildVersion: String?
  /// Built from a source checkout (`TalosCheckout` in its Info.plist): the owner's own copy, made by install.sh.
  public var hasCheckoutStamp: Bool
  /// The Team ID it is signed with, nil when unsigned or unknown.
  public var team: String?
  public var running: Bool

  public init(bundleID: String?, shortVersion: String?, buildVersion: String?, hasCheckoutStamp: Bool, team: String?, running: Bool) {
    self.bundleID = bundleID
    self.shortVersion = shortVersion
    self.buildVersion = buildVersion
    self.hasCheckoutStamp = hasCheckoutStamp
    self.team = team
    self.running = running
  }

  /// Reads Contents/Info.plist (nothing else); nil when there is none.
  public static func read(path: String, team: String?, running: Bool) -> BundleFacts? {
    guard let data = FileManager.default.contents(atPath: path + "/Contents/Info.plist"),
      let d = (try? PropertyListSerialization.propertyList(from: data, options: [], format: nil)) as? [String: Any]
    else { return nil }
    return BundleFacts(
      bundleID: d["CFBundleIdentifier"] as? String, shortVersion: d["CFBundleShortVersionString"] as? String,
      buildVersion: d["CFBundleVersion"] as? String, hasCheckoutStamp: d["TalosCheckout"] != nil, team: team, running: running)
  }
}

public enum AppVersion {
  /// Dotted numbers compared part by part (a missing part is 0). nil when either has a part that is not a number.
  public static func compare(_ a: String?, _ b: String?) -> Int? {
    func parts(_ s: String?) -> [Int]? {
      guard let s, !s.isEmpty else { return nil }
      let p = s.split(separator: ".", omittingEmptySubsequences: false).map { Int($0) }
      return p.contains { $0 == nil } ? nil : p.map { $0! }
    }
    guard var x = parts(a), var y = parts(b) else { return nil }
    while x.count < y.count { x.append(0) }
    while y.count < x.count { y.append(0) }
    for (m, n) in zip(x, y) where m != n { return m < n ? -1 : 1 }
    return 0
  }

  /// `existing` is OLDER than `mine`: the short version decides; the build number only breaks a tie between equal short versions
  /// (builds are not comparable across releases: 0.1.11 shipped build 5217.88, 0.1.18 shipped 412). A short version or a tie-break
  /// build that is missing or not a number means we cannot tell, so the answer is false (never replace).
  public static func isOlder(_ existing: BundleFacts, than mine: BundleFacts) -> Bool {
    guard let s = compare(existing.shortVersion, mine.shortVersion) else { return false }
    if s != 0 { return s < 0 }
    return compare(existing.buildVersion, mine.buildVersion) == -1
  }
}

/// Copies the running app into ~/Applications and says where it went. Every file step is a closure so a test can refuse what the real
/// disk refuses; nothing here opens a window or quits anything.
public enum AppMover {
  public static let bundleID = "app.talos.desktop"

  public struct Seam: @unchecked Sendable {
    public var isWritableDir: (String) -> Bool
    public var exists: (String) -> Bool
    public var makeDir: (String) -> Bool
    public var copy: (String, String) throws -> Void
    /// Removes the download flag from the copy (and everything in it). false: it could not be done.
    public var stripQuarantine: (String) -> Bool
    /// Puts a folder in the Trash and says where it went; nil: it stayed where it was.
    public var trash: (String) -> String?
    /// Puts a trashed folder back at a path.
    public var restore: (_ trashed: String, _ to: String) -> Bool
    public var rename: (String, String) throws -> Void
    public var remove: (String) -> Void
    /// What is known about a bundle at a path (nil: it can't be read). `running` is whether it is running now.
    public var facts: (String) -> BundleFacts?
    /// Quits the app at a path and waits a bounded time for it to be gone; false: it is still running.
    public var terminate: (String) -> Bool
    /// Asks once whether an older Talos that is not the same signer's may be replaced. false: leave it.
    public var confirmReplace: () -> Bool

    public init(
      isWritableDir: @escaping (String) -> Bool, exists: @escaping (String) -> Bool, makeDir: @escaping (String) -> Bool,
      copy: @escaping (String, String) throws -> Void, stripQuarantine: @escaping (String) -> Bool, trash: @escaping (String) -> String?,
      restore: @escaping (String, String) -> Bool, rename: @escaping (String, String) throws -> Void, remove: @escaping (String) -> Void,
      facts: @escaping (String) -> BundleFacts?, terminate: @escaping (String) -> Bool = { _ in false },
      confirmReplace: @escaping () -> Bool = { false }
    ) {
      self.isWritableDir = isWritableDir
      self.exists = exists
      self.makeDir = makeDir
      self.copy = copy
      self.stripQuarantine = stripQuarantine
      self.trash = trash
      self.restore = restore
      self.rename = rename
      self.remove = remove
      self.facts = facts
      self.terminate = terminate
      self.confirmReplace = confirmReplace
    }
  }

  public enum Outcome: Equatable, Sendable {
    /// `originalTrashed`: the copy the owner ran was put in the Trash too (not a temporary copy, and not one inside ~/Downloads).
    case moved(to: String, originalTrashed: Bool)
    /// Something is at the destination that must not be replaced; nothing was changed. `isTalos`: it is a Talos (so it can be used).
    case kept(at: String, isTalos: Bool)
    /// An older Talos sits at the destination and was left alone (not the same signer and the owner said no, or a source build). It is
    /// never opened: this copy keeps running.
    case keptOlder(at: String)
    /// The older Talos at the destination is running and did not quit in time; nothing was changed. Carries the folder.
    case wontQuit(dir: String)
    case failed(String)
  }

  public static func destination(home: String, name: String) -> String { AppLocation.destinationFolder(home: home) + "/" + name }

  /// What to do with a Talos at the destination.
  enum Verdict: Equatable { case leave, replace, askFirst }

  /// Only an older copy of this app (same bundle id, a known older version) is ever replaced. A source or development build (the owner's
  /// own install.sh copy) is never touched. The same signer's copy is replaced; any other signer, or none, is asked about first.
  static func verdict(existing: BundleFacts, mine: BundleFacts) -> Verdict {
    guard existing.bundleID == bundleID, mine.bundleID == bundleID else { return .leave }
    guard AppVersion.isOlder(existing, than: mine), !existing.hasCheckoutStamp else { return .leave }
    if let a = existing.team, let b = mine.team, !a.isEmpty, a == b { return .replace }
    return .askFirst
  }

  /// Whether a path is the owner's Downloads folder or inside it (a folder that only starts with the same letters is not).
  static func isInDownloads(_ path: String, home: String) -> Bool {
    let downloads = ((home as NSString).standardizingPath as NSString).appendingPathComponent("Downloads")
    let p = (path as NSString).standardizingPath
    return p == downloads || p.hasPrefix(downloads + "/")
  }

  public static func move(from source: String, home: String, seam: Seam, tag: String = UUID().uuidString.prefix(8).lowercased()) -> Outcome {
    let name = (source as NSString).lastPathComponent
    let dest = destination(home: home, name: name)
    let dir = (dest as NSString).deletingLastPathComponent
    if (source as NSString).standardizingPath == dest { return .failed("Talos is already in \(dir).") }
    if !seam.exists(dir), !seam.makeDir(dir) { return .failed("Talos couldn't make the folder \(dir).") }
    guard seam.isWritableDir(dir) else { return .failed("Talos may not write to \(dir).") }

    // what is already at the destination decides everything before a byte is copied
    var oldTrashed: String?
    if seam.exists(dest) {
      let there = seam.facts(dest)
      guard let there, let mine = seam.facts(source) else { return .kept(at: dest, isTalos: there?.bundleID == bundleID) }
      switch verdict(existing: there, mine: mine) {
      case .leave:
        // an older Talos is never the one that opens; a newer or same one, or one we can't date, is
        let older = there.bundleID == bundleID && mine.bundleID == bundleID && AppVersion.isOlder(there, than: mine)
        return older ? .keptOlder(at: dest) : .kept(at: dest, isTalos: there.bundleID == bundleID)
      case .askFirst:
        guard seam.confirmReplace() else { return .keptOlder(at: dest) }
      case .replace: break
      }
      // the older copy must not be running when it is trashed
      if there.running, !seam.terminate(dest) { return .wontQuit(dir: dir) }
    }

    // copy beside the final place under a hidden name, so the Applications folder never holds a half copy under Talos's own name
    let temp = dir + "/.Talos-moving-\(tag).app"
    do { try seam.copy(source, temp) } catch {
      seam.remove(temp)
      return .failed("Copying Talos into \(dir) didn't work.")
    }
    guard seam.stripQuarantine(temp) else {
      // a copy that still carries the download flag would be moved to a temporary place again at the next open
      seam.remove(temp)
      return .failed("Talos copied itself but couldn't clear the download flag on the copy, so it didn't use it.")
    }
    if seam.exists(dest) {
      guard let t = seam.trash(dest) else {
        seam.remove(temp)
        return .failed("An older Talos is in \(dir) and Talos couldn't put it in the Trash.")
      }
      oldTrashed = t
    }
    do { try seam.rename(temp, dest) } catch {
      seam.remove(temp)
      if let t = oldTrashed {
        if seam.restore(t, dest) { return .failed("Talos couldn't finish putting itself in \(dir), and put the older Talos back.") }
        return .failed("Talos couldn't finish putting itself in \(dir), and the older Talos is in your Trash.")
      }
      return .failed("Talos couldn't finish putting itself in \(dir).")
    }
    // A copy run from ~/Downloads stays there: the Trash step would need that folder, and macOS asks the owner about it.
    let original = !AutoUpdate.isTranslocated(source) && !isInDownloads(source, home: home) && seam.trash(source) != nil
    return .moved(to: dest, originalTrashed: original)
  }

  /// Gives the owner write on every non-link file and folder under `root` (and `root`) that lacks it; returns what it changed with the
  /// mode each had, so the caller can put it back. Only ever called on the copy.
  static func withheldOwnerWrite(under root: String) -> [(String, mode_t)] {
    let fm = FileManager.default
    var changed: [(String, mode_t)] = []
    func visit(_ p: String) {
      var st = stat()
      guard lstat(p, &st) == 0, st.st_mode & S_IFMT != S_IFLNK else { return }
      if st.st_mode & S_IWUSR == 0, chmod(p, st.st_mode & 0o7777 | S_IWUSR) == 0 { changed.append((p, st.st_mode & 0o7777)) }
      if st.st_mode & S_IFMT == S_IFDIR, let kids = try? fm.contentsOfDirectory(atPath: p) { for k in kids { visit(p + "/" + k) } }
    }
    visit(root)
    return changed.reversed()  // children before their folders, so a folder is closed last
  }

  /// The real disk. `trash` and `running`/`team` are given so a test can keep the real Trash out of it.
  public static func liveSeam(
    runTool: @escaping (_ args: [String]) -> Bool, team: @escaping (String) -> String?, isRunning: @escaping (String) -> Bool,
    trash: ((String) -> String?)? = nil, terminate: @escaping (String) -> Bool = { _ in false }, confirmReplace: @escaping () -> Bool = { false }
  ) -> Seam {
    let fm = FileManager.default
    return Seam(
      isWritableDir: { fm.isWritableFile(atPath: $0) },
      exists: { fm.fileExists(atPath: $0) },
      makeDir: { (try? fm.createDirectory(atPath: $0, withIntermediateDirectories: true)) != nil },
      copy: { try fm.copyItem(atPath: $0, toPath: $1) },
      stripQuarantine: { copy in
        // The app ships a few files read-only (0444: the guard hooks and the installer), and macOS refuses to clear a flag on a file its
        // owner can't write. So, on this COPY only, the owner gets write for the duration of the clear and every mode is put back after:
        // the app itself refuses a hook that can be written, and the mode is not part of the code signature.
        let saved = withheldOwnerWrite(under: copy)
        let cleared = runTool(["/usr/bin/xattr", "-dr", "com.apple.quarantine", copy])
        // a mode that can't be put back is a failure (the move then deletes the copy): the app refuses a hook left writable
        var restored = true
        for (path, mode) in saved where chmod(path, mode) != 0 { restored = false }
        return cleared && restored
      },
      trash: trash ?? { p in
        var out: NSURL?
        guard (try? fm.trashItem(at: URL(fileURLWithPath: p), resultingItemURL: &out)) != nil else { return nil }
        return (out as URL?)?.path
      },
      restore: { (try? fm.moveItem(atPath: $0, toPath: $1)) != nil },
      rename: { try fm.moveItem(atPath: $0, toPath: $1) },
      remove: { try? fm.removeItem(atPath: $0) },
      facts: { BundleFacts.read(path: $0, team: team($0), running: isRunning($0)) },
      terminate: terminate, confirmReplace: confirmReplace)
  }
}

/// Opens the moved app once this one has quit. A plain open (no rescue flag): the new copy starts as a normal launch.
public enum AppRelaunch {
  public static let script = """
    pid="$1"; app="$2"; opener="$3"; settle="$4"; tries=0
    while kill -0 "$pid" 2>/dev/null && [ "$tries" -lt 300 ]; do sleep 0.2; tries=$((tries+1)); done
    sleep "$settle"
    exec "$opener" "$app"
    """
  public static func arguments(pid: Int32, app: String, opener: String = "/usr/bin/open", settle: String = "1") -> [String] {
    ["-c", script, "talos-move-relaunch", String(pid), app, opener, settle]
  }
}

/// The question at launch: ask once when the app runs from a place that breaks updates and start-at-login, move on a yes, say so on any
/// failure. The window, the relaunch and the "asked before" memory are handed in.
public enum AppMoveOffer {
  public enum Result: Equatable, Sendable {
    case notNeeded
    /// Another Talos is already running: it was brought forward and this one quits without asking.
    case otherRunning
    /// The owner said Do Not Move (or had before).
    case declined
    case moved(String)
    /// A Talos (or another app) already sits at the destination and was left alone.
    case kept(String)
    case failed(String)
  }

  /// The other running Talos is the copy at the destination, and the move would replace it (the same rule `AppMover.move` uses: an
  /// older copy of this app, not a source build; an unknown version never).
  static func moveReplacesCopyAtDestination(_ otherPath: String?, bundlePath: String, home: String, facts: (String) -> BundleFacts?) -> Bool {
    guard let otherPath else { return false }
    func resolved(_ p: String) -> String { URL(fileURLWithPath: p).resolvingSymlinksInPath().path }
    let dest = AppMover.destination(home: home, name: (bundlePath as NSString).lastPathComponent)
    guard resolved(otherPath) == resolved(dest), let there = facts(otherPath), let mine = facts(bundlePath) else { return false }
    return AppMover.verdict(existing: there, mine: mine) != .leave
  }

  public static func run(
    bundlePath: String, home: String, isRelease: Bool, declinedBefore: Bool, otherInstanceRunning: Bool,
    ask: (_ reason: AppLocation.Reason) -> Bool, move: (String) -> AppMover.Outcome, relaunch: (String) -> Void, activateOther: () -> Void,
    rememberDecline: () -> Void, report: (_ title: String, _ message: String) -> Void, otherPath: String? = nil,
    facts: (String) -> BundleFacts? = { _ in nil }
  ) -> Result {
    guard let reason = AppLocation.moveReason(bundlePath: bundlePath, home: home, isRelease: isRelease) else { return .notNeeded }
    // a second copy is never started beside the first, and never asks a question the running one already settled; except a copy sitting
    // at the place this one is moving to that the move would replace: the move quits it and replaces it
    let replacing = otherInstanceRunning && moveReplacesCopyAtDestination(otherPath, bundlePath: bundlePath, home: home, facts: facts)
    if otherInstanceRunning, !replacing {
      activateOther()
      return .otherRunning
    }
    // when nothing gets replaced, the other copy is still running: bring it forward and quit this one, so two never run side by side
    func result(_ r: Result) -> Result {
      if replacing { activateOther() }
      return r
    }
    // a copy that is not temporary, already declined: not asked again. A temporary copy is asked every time: it cannot update.
    if reason != .temporary, declinedBefore { return result(.declined) }
    guard ask(reason) else {
      if reason != .temporary { rememberDecline() }
      return result(.declined)
    }
    switch move(bundlePath) {
    case .moved(let to, _):
      relaunch(to)
      return .moved(to)
    case .kept(let at, let isTalos):
      report(AppMoveCopy.keptTitle, isTalos ? AppMoveCopy.keptTalos : AppMoveCopy.keptOther)
      if isTalos, !replacing { relaunch(at) }
      return result(.kept(at))
    case .keptOlder(let at):
      report(AppMoveCopy.keptTitle, AppMoveCopy.keptOlder)
      return result(.kept(at))
    case .wontQuit(let dir):
      // said in its own words: the "drag Talos in yourself" advice does not fit a copy that is merely still running
      let why = AppMoveCopy.wontQuit(dir)
      report(AppMoveCopy.failedTitle, why)
      return result(.failed(why))
    case .failed(let why):
      report(AppMoveCopy.failedTitle, AppMoveCopy.failed(why))
      return result(.failed(why))
    }
  }
}

/// Waits, a bounded time, for processes to be gone. The check and the pause are handed in so a test needs no clock and no process.
public enum AppQuitWait {
  /// How long the older copy gets to quit: its own held quit (`QuitPlan.stopLimit`) plus a margin.
  public static let limit: Double = QuitPlan.stopLimit + 5
  public static let interval: Double = 0.2

  /// true once none of `pids` is alive; false when `limit` seconds of polling pass first.
  public static func untilGone(
    _ pids: [Int32], limit: Double = AppQuitWait.limit, interval: Double = AppQuitWait.interval, alive: (Int32) -> Bool,
    pause: (Double) -> Void
  ) -> Bool {
    let polls = Int((limit / interval).rounded(.up))
    for _ in 0..<polls {
      if !pids.contains(where: alive) { return true }
      pause(interval)
    }
    return !pids.contains(where: alive)
  }

  /// A process is alive unless the system says there is no such process (a process we may not signal still counts as alive).
  public static func pidAlive(_ pid: Int32) -> Bool { kill(pid, 0) == 0 || errno != ESRCH }
}
