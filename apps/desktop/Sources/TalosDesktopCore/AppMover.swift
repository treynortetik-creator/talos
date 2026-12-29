import Foundation

/// The words of the "Move to Applications folder" question and what follows it.
public enum AppMoveCopy {
  public static let title = "Move Talos to Applications?"
  public static let bodyElsewhere =
    "Applications is where your Mac keeps its apps, and Talos works best from there. It closes, then opens again by itself."
  public static let bodyTemporary =
    "Applications is where your Mac keeps its apps. Talos can't update itself from where it is now. It closes, then opens again by itself."
  public static func body(_ r: AppLocation.Reason) -> String {
    switch r {
    case .temporary: return bodyTemporary
    case .systemApplications: return bodyElsewhere  // never shown: a copy in /Applications moves without a question
    case .elsewhere: return bodyElsewhere
    }
  }
  public static let move = "Move to Applications folder"
  public static let doNotMove = "Do not move"
  public static let failedTitle = "Talos couldn't move itself"
  public static func failed(_ why: String) -> String {
    "\(why) You can drag Talos into your Applications folder yourself, then open it from there."
  }
  /// The folder refused: dragging Talos there by hand would be refused too, so this names what works.
  public static func noWrite(_ dir: String, other: String?) -> String {
    let way = other.map { "Drag Talos into \($0) instead, then open it from there." }
    return "Talos may not write to \(dir). " + (way ?? "Ask someone who is an administrator of this Mac to put Talos there, then open it from there.")
  }
  public static let copiedNotOpened = "Talos is in your Applications folder now, but it didn't open by itself. Open it there."
  /// Talos moves itself out of its disk image on a first install: what stands on the screen meanwhile.
  public static let moving = "Talos is going into your Applications folder\u{2026}"
  public static let movingNext = "It opens by itself in a moment."
  /// A whole sentence with its own way out: dragging Talos over by hand would need the same room.
  public static let full = "There isn't enough free space on this Mac for Talos. Make some room, then open Talos again."
  /// The same failure for a copy that was already in /Applications: the owner did drag it there, so that advice would send them in a circle.
  public static func failedFromSystemFolder(_ why: String) -> String {
    "\(why) Talos keeps running from /Applications, where it can't update itself. Talos won't say this again."
  }
  public static let keptTitle = "Talos is already in your Applications folder"
  public static let keptTalos = "There's already a Talos in your Applications folder. Talos will keep using that one."
  public static let keptOther = "There's already an app called Talos in your Applications folder that isn't this one, so Talos did not move. It keeps running from here."
  public static let keptOlder = "An older Talos is still in your Applications folder, and Talos left it alone. It keeps running from here."
  public static let replaceTitle = "An older Talos is in the way"
  public static let replaceBody = "Replace it? The older Talos goes to the Trash and this one takes its place."
  public static let replace = "Replace"
  public static let keepOlder = "Keep the older one"
  public static func wontQuit(_ dir: String) -> String {
    "An older Talos is running from \(dir) and wouldn't quit, so Talos didn't replace it. Quit it yourself, then open this Talos again."
  }
  public static let all = [
    title, bodyElsewhere, bodyTemporary, failedFromSystemFolder("x"), move, doNotMove, failedTitle, keptTitle, keptTalos, keptOther, keptOlder,
    replaceTitle, replaceBody, replace, keepOlder, wontQuit("x"), moving, movingNext, full, copiedNotOpened,
    noWrite("x", other: nil), noWrite("x", other: "y"),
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

  /// The very same version: short version and build. One that is missing or not a number: we cannot tell, so false.
  public static func isSame(_ a: BundleFacts, _ b: BundleFacts) -> Bool {
    compare(a.shortVersion, b.shortVersion) == 0 && compare(a.buildVersion, b.buildVersion) == 0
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
    /// Whether the current user owns the bundle at a path (its owner is this user's uid).
    public var ownedByMe: (String) -> Bool
    /// Asks once whether an older Talos that is not the same signer's may be replaced. false: leave it.
    public var confirmReplace: () -> Bool
    /// Half copies in a folder whose Talos is gone (it was ended while it copied).
    public var leftovers: (_ dir: String) -> [String] = { _ in [] }

    public init(
      isWritableDir: @escaping (String) -> Bool, exists: @escaping (String) -> Bool, makeDir: @escaping (String) -> Bool,
      copy: @escaping (String, String) throws -> Void, stripQuarantine: @escaping (String) -> Bool, trash: @escaping (String) -> String?,
      restore: @escaping (String, String) -> Bool, rename: @escaping (String, String) throws -> Void, remove: @escaping (String) -> Void,
      facts: @escaping (String) -> BundleFacts?, terminate: @escaping (String) -> Bool = { _ in false },
      confirmReplace: @escaping () -> Bool = { false }, ownedByMe: @escaping (String) -> Bool = { _ in false }
    ) {
      self.ownedByMe = ownedByMe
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
    /// The destination folder may not be written to. `other`: the other Applications folder, when that one can be.
    case noWrite(dir: String, other: String?)
    /// This copy already is the one at the destination (the same folder through a link): nothing was changed and nothing should open.
    case alreadyInstalled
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

  static let tempPrefix = ".Talos-moving-"
  /// The hidden copy's name says which process makes it, so a half one can be told from one still being made.
  public static func freshTag() -> String { "\(ProcessInfo.processInfo.processIdentifier)-" + UUID().uuidString.prefix(8).lowercased() }

  /// The process that makes a hidden copy, from the copy's name; nil for a name without one.
  static func maker(of name: String) -> Int32? {
    guard name.hasPrefix(tempPrefix) else { return nil }
    return name.dropFirst(tempPrefix.count).split(separator: "-").first.flatMap { Int32($0) }
  }

  static func isOutOfSpace(_ e: Error) -> Bool {
    let n = e as NSError
    if n.domain == NSCocoaErrorDomain, n.code == NSFileWriteOutOfSpaceError { return true }
    if n.domain == NSPOSIXErrorDomain, n.code == Int(ENOSPC) || n.code == Int(EDQUOT) { return true }
    return (n.userInfo[NSUnderlyingErrorKey] as? Error).map(isOutOfSpace) ?? false
  }

  public static func move(from source: String, home: String, seam: Seam, tag: String = freshTag()) -> Outcome {
    let name = (source as NSString).lastPathComponent
    let dest = destination(home: home, name: name)
    let dir = (dest as NSString).deletingLastPathComponent
    func resolved(_ p: String) -> String { URL(fileURLWithPath: p).resolvingSymlinksInPath().path }
    // the same app through a link (~/Applications pointing at /Applications) is already installed: never copy it onto itself or reopen it
    if (source as NSString).standardizingPath == dest || resolved(source) == resolved(dest)
      || (resolved((source as NSString).deletingLastPathComponent) == resolved(dir) && (source as NSString).lastPathComponent == name)
    {
      return .alreadyInstalled
    }
    guard seam.exists(dir) || seam.makeDir(dir), seam.isWritableDir(dir) else {
      let other = ["/Applications", AppLocation.destinationFolder(home: home)].first { resolved($0) != resolved(dir) && seam.isWritableDir($0) }
      return .noWrite(dir: dir, other: other)
    }

    // what is already at the destination decides everything before a byte is copied
    var oldTrashed: String?
    let wasThere = seam.exists(dest)
    if wasThere {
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
    for half in seam.leftovers(dir) { seam.remove(half) }
    let temp = dir + "/" + tempPrefix + tag + ".app"
    // a second Talos started meanwhile was quicker: its copy stays, and this one's goes
    func otherWasFirst() -> Outcome? {
      guard !wasThere, seam.exists(dest) else { return nil }
      seam.remove(temp)
      return .kept(at: dest, isTalos: seam.facts(dest)?.bundleID == bundleID)
    }
    do { try seam.copy(source, temp) } catch {
      seam.remove(temp)
      if isOutOfSpace(error) { return .failed(AppMoveCopy.full) }
      return .failed("Copying Talos into \(dir) didn't work.")
    }
    guard seam.stripQuarantine(temp) else {
      // a copy that still carries the download flag would be moved to a temporary place again at the next open
      seam.remove(temp)
      return .failed("Talos copied itself but couldn't clear the download flag on the copy, so it didn't use it.")
    }
    if let kept = otherWasFirst() { return kept }
    if seam.exists(dest) {
      guard let t = seam.trash(dest) else {
        seam.remove(temp)
        return .failed("An older Talos is in \(dir) and Talos couldn't put it in the Trash.")
      }
      oldTrashed = t
    }
    do { try seam.rename(temp, dest) } catch {
      if let kept = otherWasFirst() { return kept }
      seam.remove(temp)
      if let t = oldTrashed {
        if seam.restore(t, dest) { return .failed("Talos couldn't finish putting itself in \(dir), and put the older Talos back.") }
        return .failed("Talos couldn't finish putting itself in \(dir), and the older Talos is in your Trash.")
      }
      return .failed("Talos couldn't finish putting itself in \(dir).")
    }
    // A copy run from ~/Downloads stays there: the Trash step would need that folder, and macOS asks the owner about it. A copy in
    // /Applications goes to the Trash only when its folder is writable (a standard user can't) and this user owns the bundle (on a shared
    // Mac, another admin's copy must not land in this user's Trash); otherwise it stays, and nothing offers it again (#1422). A disk image
    // can't be written to: the copy in it stays too.
    let trashable = !AutoUpdate.isTranslocated(source) && !isInDownloads(source, home: home)
      && seam.isWritableDir((source as NSString).deletingLastPathComponent)
      && (!AppLocation.isSystemApplications(source) || seam.ownedByMe(source))
    let original = trashable && seam.trash(source) != nil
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
    var seam = Seam(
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
      terminate: terminate, confirmReplace: confirmReplace,
      ownedByMe: { p in
        var st = stat()
        return stat(p, &st) == 0 && st.st_uid == getuid()
      })
    seam.leftovers = { dir in
      ((try? fm.contentsOfDirectory(atPath: dir)) ?? []).filter { maker(of: $0).map { !AppQuitWait.pidAlive($0) } ?? false }.map { dir + "/" + $0 }
    }
    return seam
  }
}

/// The disk image a new Mac opens: `make-dmg.sh` names it "Talos <version> Installer", and it is always read-only.
public enum TalosDiskImage {
  struct Mount: Equatable {
    var from: String
    var on: String
    var readOnly: Bool
  }

  static func mount(of path: String) -> Mount? {
    var s = statfs()
    guard statfs(path, &s) == 0 else { return nil }
    func text<T>(_ field: T) -> String {
      withUnsafeBytes(of: field) { String(decoding: $0.prefix { $0 != 0 }, as: UTF8.self) }
    }
    return Mount(from: text(s.f_mntfromname), on: text(s.f_mntonname), readOnly: s.f_flags & UInt32(MNT_RDONLY) != 0)
  }

  /// Where the app really stands: macOS may run it from a temporary copy, a mount that names the real place. nil: it can't be told.
  static func realPath(of bundlePath: String, mount: (String) -> Mount?) -> String? {
    guard AutoUpdate.isTranslocated(bundlePath) else { return bundlePath }
    return mount(bundlePath).flatMap { $0.from.hasPrefix("/") ? $0.from : nil }
  }
  public static func realPath(of bundlePath: String) -> String? { realPath(of: bundlePath, mount: mount) }

  /// Where the image is mounted that this app was started from; nil: it was started from somewhere else.
  static func volume(of bundlePath: String, mount: (String) -> Mount?) -> String? {
    guard let m = realPath(of: bundlePath, mount: mount).flatMap(mount) else { return nil }
    let name = (m.on as NSString).lastPathComponent
    guard m.readOnly, m.on == "/Volumes/" + name, name.hasPrefix("Talos "), name.contains(" Installer") else { return nil }
    return m.on
  }
  public static func volume(of bundlePath: String) -> String? { volume(of: bundlePath, mount: mount) }
}

/// Opens the moved app once this one has quit. A plain open (no rescue flag): the new copy starts as a normal launch. The disk image it came
/// from is ejected after that, never by force: one that is still in use (a second copy runs from it) stays.
public enum AppRelaunch {
  /// The copied bundle keeps its file number when opened. A different copy can't acknowledge this launch.
  private static func markerName(_ app: String) -> String? {
    var st = stat()
    guard lstat(app, &st) == 0, st.st_mode & S_IFMT == S_IFDIR else { return nil }
    return ".first-start-\(st.st_dev)-\(st.st_ino)"
  }

  public static func prepare(app: String, support: String) -> String? {
    guard let name = markerName(app) else { return nil }
    let parent = open((support as NSString).deletingLastPathComponent, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
    guard parent >= 0 else { return nil }
    defer { close(parent) }
    let folder = (support as NSString).lastPathComponent
    guard mkdirat(parent, folder, 0o700) == 0 || errno == EEXIST else { return nil }
    let dir = openat(parent, folder, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)
    guard dir >= 0 else { return nil }
    defer { close(dir) }
    var st = stat()
    guard fstat(dir, &st) == 0, st.st_uid == getuid(), st.st_mode & 0o022 == 0 else { return nil }
    let fd = openat(dir, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return nil }
    close(fd)
    return support + "/" + name
  }

  public static func launched(app: String, support: String) {
    guard let name = markerName(app) else { return }
    let dir = open(support, O_RDONLY | O_DIRECTORY | O_NOFOLLOW_ANY | O_CLOEXEC)
    guard dir >= 0 else { return }
    defer { close(dir) }
    unlinkat(dir, name, 0)
  }

  public static let script = """
    pid="$1"; app="$2"; opener="$3"; settle="$4"; image="$5"; ejector="$6"; tries=0; SECONDS=0
    marker="$7"; ps="$8"; dialog="$9"; poll="${10}"; grace="${11}"; limit="${12}"; retry="${13}"
    while kill -0 "$pid" 2>/dev/null && [ "$tries" -lt 300 ]; do sleep 0.2; tries=$((tries+1)); done
    sleep "$settle"
    if [ -z "$marker" ]; then
      [ -n "$image" ] || exec "$opener" "$app"
      "$opener" "$app" || exit 1
    else
      pending() { [ ! -L "${marker%/*}" ] && [ ! -L "$marker" ] && [ -f "$marker" ]; }
      running() {
        paths=$(LC_ALL=en_US.UTF-8 "$ps" -axww -o comm=) || return 0
        printf '%s\\n' "$paths" | /usr/bin/grep -Fxq -- "$app/Contents/MacOS/Talos"
      }
      # A process held for inspection can outlast the wait for a process to appear.
      attempts=0; elapsed=0
      waiting() { pending && [ "$elapsed" -lt "$limit" ] && [ "$SECONDS" -lt "$limit" ]; }
      while waiting; do
        seen=0; waited=0
        if ! running && pending; then
          attempts=$((attempts+1))
          "$opener" "$app" & opening=$!
        else
          seen=1
        fi
        while waiting; do
          if running; then seen=1
          elif [ "$seen" = 1 ] || { [ "$waited" -ge "$grace" ] && ! kill -0 "$opening" 2>/dev/null; }; then break
          fi
          sleep "$poll"; waited=$((waited+1)); elapsed=$((elapsed+1))
        done
        waiting || break
        if [ "$attempts" -eq 3 ]; then
          "$dialog" -e "display alert \\"Talos is in your Applications folder. macOS didn't let it start. Open it there once more.\\"" &
          break
        fi
        sleep "$retry"
      done
    fi
    [ -n "$image" ] || exit 0
    cd /; tries=0
    until "$ejector" detach "$image" -quiet >/dev/null 2>&1 || [ "$tries" -ge 10 ]; do sleep "$settle"; tries=$((tries+1)); done
    """
  public static func arguments(
    pid: Int32, app: String, opener: String = "/usr/bin/open", settle: String = "1", image: String? = nil, ejector: String = "/usr/bin/hdiutil",
    marker: String? = nil, ps: String = "/bin/ps", dialog: String = "/usr/bin/osascript",
    poll: String = "1", grace: Int = 15, limit: Int = 180, retry: String = "2"
  ) -> [String] {
    ["-c", script, "talos-move-relaunch", String(pid), app, opener, settle, image ?? "", ejector,
      marker ?? "", ps, dialog, poll, String(grace), String(limit), retry]
  }
}

/// The question at launch: ask once when the app runs from a place that breaks updates and start-at-login, move on a yes, say so on any
/// failure. The window, the relaunch and the "asked before" memory are handed in. `stop` runs after a failure was said: Talos quits there
/// when it runs from its disk image, since a setup from the image would break as soon as the image is ejected.
public enum AppMoveOffer {
  public enum Result: Equatable, Sendable {
    case notNeeded
    /// Another Talos is already running: it was brought forward and this one quits without asking.
    case otherRunning
    /// The owner said Do not move (or had before).
    case declined
    case moved(String)
    /// A Talos (or another app) already sits at the destination and was left alone.
    case kept(String)
    case failed(String)
  }

  /// Nothing of Talos is on this Mac yet: no settings, and no app of this name in either Applications folder.
  public static func isFirstInstall(home: String, name: String, configPath: String, exists: (String) -> Bool) -> Bool {
    ![configPath, AppMover.destination(home: home, name: name), "/Applications/" + name].contains(where: exists)
  }

  /// On a first install, Talos started from its disk image goes into Applications without a question: there is one sensible answer. A
  /// "Do not move" from before still stands.
  public static func movesByItself(image: String?, firstInstall: Bool, declinedBefore: Bool) -> Bool {
    image != nil && firstInstall && !declinedBefore
  }

  static func sameApp(_ a: String, _ b: String) -> Bool {
    URL(fileURLWithPath: a).resolvingSymlinksInPath().path == URL(fileURLWithPath: b).resolvingSymlinksInPath().path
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

  /// What a silent move from /Applications can end in that is worth one alert: each is said once and then left alone, since the owner
  /// was never asked and has no way to stop an alert on every launch.
  public enum AlertKind: String, Sendable, CaseIterable { case keptOther, keptOlder, failed }

  public static func run(
    bundlePath: String, home: String, isRelease: Bool, declinedBefore: Bool, otherInstanceRunning: Bool,
    ask: (_ reason: AppLocation.Reason) -> Bool, move: (String) -> AppMover.Outcome, relaunch: (_ path: String, _ moved: Bool) -> Void, activateOther: () -> Void,
    rememberDecline: () -> Void, report: (_ title: String, _ message: String) -> Void, otherPath: String? = nil,
    facts: (String) -> BundleFacts? = { _ in nil }, alertedBefore: (AlertKind) -> Bool = { _ in false },
    rememberAlerted: (AlertKind) -> Void = { _ in }, forgetAlerted: () -> Void = {}, byItself: Bool = false,
    startedFrom: String? = nil, stop: () -> Void = {}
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
    // this very version is in Applications already, and nothing runs: there is nothing to move and nothing to ask, that one opens. Never
    // the copy this one is itself: macOS may run it from a temporary place, and it would open again and again
    let name = (bundlePath as NSString).lastPathComponent
    if !otherInstanceRunning, let from = startedFrom ?? (reason == .temporary ? nil : bundlePath), let mine = facts(bundlePath), mine.bundleID == AppMover.bundleID,
      let same = [AppMover.destination(home: home, name: name), "/Applications/" + name].first(where: { at in
        !sameApp(at, from) && facts(at).map { $0.bundleID == AppMover.bundleID && AppVersion.isSame($0, mine) } ?? false
      })
    {
      relaunch(same, false)
      return .kept(same)
    }
    // a copy that is not temporary, already declined: not asked again. A temporary copy is asked every time: it cannot update.
    // A copy the owner dragged into /Applications is not asked: they just did the move, and it only needs the other folder (#1422). An
    // earlier Do not move (the key is global, and was answered about another copy) does not apply to it.
    let silent = reason == .systemApplications
    if reason != .temporary, !silent, declinedBefore { return result(.declined) }
    // said "keep the older one" once: asking Replace again at every launch would be the question this path no longer has. Only while
    // a copy is still at the destination: once it is gone, the move goes ahead (a kept answer never switches the move off for good)
    let destination = AppMover.destination(home: home, name: (bundlePath as NSString).lastPathComponent)
    if silent, alertedBefore(.keptOlder), facts(destination) != nil { return result(.declined) }
    // an alert for a silent move is said once per kind
    func say(_ kind: AlertKind, _ title: String, _ message: String) {
      if silent {
        if alertedBefore(kind) { return }
        rememberAlerted(kind)
      }
      report(title, message)
    }
    if !silent, !byItself {
      guard ask(reason) else {
        if reason != .temporary { rememberDecline() }
        return result(.declined)
      }
    }
    switch move(bundlePath) {
    case .moved(let to, _):
      // a move that worked starts the once-alerts afresh: a later, different failure is said again
      forgetAlerted()
      relaunch(to, true)
      return .moved(to)
    case .kept(let at, let isTalos):
      // this very app, reached through a link: nothing to say and nothing to open
      if sameApp(at, bundlePath) { return result(.kept(at)) }
      // the copy left in /Applications that is opened again: the one in ~/Applications is the one that runs, with no word about it
      if !((silent || byItself) && isTalos) { say(.keptOther, AppMoveCopy.keptTitle, isTalos ? AppMoveCopy.keptTalos : AppMoveCopy.keptOther) }
      if isTalos, !replacing, !sameApp(at, bundlePath) { relaunch(at, false) }
      return result(.kept(at))
    case .keptOlder(let at):
      say(.keptOlder, AppMoveCopy.keptTitle, AppMoveCopy.keptOlder)
      return result(.kept(at))
    case .wontQuit(let dir):
      // said in its own words: the "drag Talos in yourself" advice does not fit a copy that is merely still running
      let why = AppMoveCopy.wontQuit(dir)
      report(AppMoveCopy.failedTitle, why)
      let r = result(.failed(why))
      stop()
      return r
    case .noWrite(let dir, let other):
      let why = AppMoveCopy.noWrite(dir, other: other)
      say(.failed, AppMoveCopy.failedTitle, silent ? AppMoveCopy.failedFromSystemFolder("Talos may not write to \(dir).") : why)
      let r = result(.failed(why))
      stop()
      return r
    case .failed(let why):
      say(.failed, AppMoveCopy.failedTitle, silent ? AppMoveCopy.failedFromSystemFolder(why) : why == AppMoveCopy.full ? why : AppMoveCopy.failed(why))
      let r = result(.failed(why))
      stop()
      return r
    case .alreadyInstalled:
      return result(.notNeeded)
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
