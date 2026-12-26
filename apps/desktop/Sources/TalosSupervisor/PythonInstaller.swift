import CryptoKit
import Foundation
import TalosDesktopCore

/// Copies the python that ships inside the app (`BundledPython`) to `<Talos home>/python` and checks that it runs, so that everything the
/// app launches can use it instead of Apple's /usr/bin/python3 stub (which opens "install the command line developer tools" on a Mac
/// without them). Blocking; the app runs it once, off the main thread (`PythonProvision`).
///
/// Rules it keeps: the Talos home and every folder above it must be owned by the user or root with no group/world write bit
/// (`BundledPython.parentProblem`) BEFORE anything is copied; one run at a time on a Mac (a `flock` on `<home>/.python.lock`: an old and a
/// new app, or a copy in Downloads, may open together); the copy is made beside the target and renamed into place, so a failure leaves the
/// old copy or nothing; the copy must be EXACTLY the bundled tree (`identity`: every file's hash, so another version, a changed file or an
/// extra `.pth`, `sitecustomize.py` or `.pyc` all mean a new copy; the tree's own `.pyc` files were made at build time and are part
/// of it); every folder ends 0700 and no file keeps a group or world bit; the copy has no
/// pip or ensurepip and carries the EXTERNALLY-MANAGED marker, else it is refused; it must start (`python3 -I -c 'import sys'`) before it
/// is renamed in, and the answer is the REAL interpreter file (not the `python3` link), never a script.
///
/// The download mark: a downloaded app carries `com.apple.quarantine`, a copy keeps it, and macOS holds a marked program that was never
/// opened behind a question while it simply does not answer. So the mark comes off OUR copy (never off the app), and only after the app
/// passed its own signature check; the copy is compared with the bundled tree again after that. The copy in the Talos home is the only
/// python this ever starts, never the one inside the app, and each start has a time limit that ends its whole process group.
public struct PythonInstaller: Sendable {
  public enum Outcome: Equatable, Sendable {
    /// The app carries no python (a development build): nothing was done.
    case notBundled
    /// `python`: the real interpreter file.
    case ready(python: String)
    case failed(String)
  }

  /// The tree inside the app (`Contents/Resources/python`), nil when this process is not an app that has one.
  public var bundledTree: String?
  /// The Talos home (`TALOS_APP_HOME`).
  public var appHome: String
  public var uid: UInt32 = getuid()
  public var entry: @Sendable (String) -> BundledPython.Entry? = BundledPython.lstatEntry
  /// How long the first start may take before it is ended.
  public static let startLimit: Double = 60
  /// Runs the interpreter once to see that it starts.
  public var run: @Sendable ([String]) -> RunResult = { PythonInstaller.limitedRun($0, limit: PythonInstaller.startLimit) }
  /// Why the app holding the bundled tree fails its signature check, or nil. Asked before anything is copied out of it.
  public var verifyApp: @Sendable (String) -> String? = { WorkerHook.sealProblem(bundlePath: $0, isThisProcess: true) }
  /// Take the Mac-wide lock (off only in a test of what happens without it).
  public var useLock = true
  /// How long to wait for another copy of Talos that is making the python.
  public var lockWait: Double = 120
  /// Called after the copy is made and checked, just before it is put in place (a test holds two installers here).
  public var beforeSwap: @Sendable () -> Void = {}

  public init(bundledTree: String?, appHome: String) {
    self.bundledTree = bundledTree
    self.appHome = appHome
  }

  /// The tree this process should use: the app's `Contents/Resources/python`, only on a Mac without Apple's developer tools. With the
  /// tools their python3 works, so nil: nothing is copied and no environment changes.
  public static func appTree(bundlePath: String = Bundle.main.bundlePath, toolsInstalled: () -> Bool) -> String? {
    let t = BundledPython.bundledTree(bundlePath: bundlePath)
    var isDir: ObjCBool = false
    return FileManager.default.fileExists(atPath: t, isDirectory: &isDir) && isDir.boolValue && !toolsInstalled() ? t : nil
  }

  func stamp(_ folder: String) -> String? {
    BundledPython.version(fromStamp: try? String(contentsOfFile: folder + "/" + BundledPython.stampName, encoding: .utf8))
  }

  /// `argv` in a process group of its own, which the limit ends with everything it started.
  public static func limitedRun(_ argv: [String], limit: Double) -> RunResult {
    ProcessRunner.run(argv, env: ["PATH": "/usr/bin:/bin", "LC_ALL": "C"], timeout: limit, killGroup: true)
  }

  enum Start { case ran, failed, silent }

  func start(_ folder: String) -> Start {
    guard let py = BundledPython.interpreter(inFolder: folder) else { return .failed }
    let r = run([py, "-I", "-B", "-c", "import sys"])
    return r.timedOut ? .silent : r.ok ? .ran : .failed
  }

  func starts(_ folder: String) -> Bool { start(folder) == .ran }

  /// Whether `root` or anything in it carries the download mark (links themselves, not what they point at).
  public static func isQuarantined(_ root: String) -> Bool {
    let marked = { (p: String) in getxattr(p, "com.apple.quarantine", nil, 0, 0, XATTR_NOFOLLOW) >= 0 }
    if marked(root) { return true }
    guard let walker = FileManager.default.enumerator(atPath: root) else { return false }
    while let rel = walker.nextObject() as? String { if marked(root + "/" + rel) { return true } }
    return false
  }

  /// The app holding `tree`: `<app>/Contents/Resources/python`.
  static func appHolding(_ tree: String) -> String {
    var p = tree as NSString
    for _ in 0..<3 { p = p.deletingLastPathComponent as NSString }
    return p as String
  }

  /// A digest of the whole tree: every folder, every link and its target, every file's executable bit and sha256, sorted by path. nil when
  /// it holds something else (a socket, a device) or cannot be read.
  public static func identity(of root: String) -> String? {
    let fm = FileManager.default
    guard let walker = fm.enumerator(atPath: root) else { return nil }
    var rels: [String] = []
    while let rel = walker.nextObject() as? String { rels.append(rel) }
    var lines: [String] = []
    for rel in rels.sorted() {
      let p = root + "/" + rel
      var st = stat()
      guard lstat(p, &st) == 0 else { return nil }
      switch st.st_mode & S_IFMT {
      case S_IFDIR: lines.append("d\t\(rel)")
      case S_IFLNK:
        guard let t = try? fm.destinationOfSymbolicLink(atPath: p) else { return nil }
        lines.append("l\t\(rel)\t\(t)")
      case S_IFREG:
        guard let h = FileHandle(forReadingAtPath: p) else { return nil }
        defer { try? h.close() }
        var sha = SHA256()
        while let chunk = try? h.read(upToCount: 1 << 20), !chunk.isEmpty { sha.update(data: chunk) }
        lines.append("f\t\(rel)\t\(st.st_mode & 0o100 != 0 ? 1 : 0)\t" + sha.finalize().map { String(format: "%02x", $0) }.joined())
      default: return nil
      }
    }
    return SHA256.hash(data: Data(lines.joined(separator: "\n").utf8)).map { String(format: "%02x", $0) }.joined()
  }

  /// The one folder of the Talos home where a copy is built and where the one it replaces waits. Its name is fixed because the guards
  /// and the OS sandbox protect it by that name, as they do the lock file.
  static let stagingName = ".python-staging"

  /// What a killed run left there. Only called holding the lock, so none of it is another run's. A link goes as a link.
  func sweep(_ home: String) {
    let p = home + "/" + Self.stagingName
    var st = stat()
    guard lstat(p, &st) == 0, st.st_uid == uid else { return }
    try? FileManager.default.removeItem(atPath: p)
  }

  /// The staging folder, made if need be: a real folder of the owner's, closed to others. nil: it could not be had.
  func stagingFolder(_ home: String) -> String? {
    let p = home + "/" + Self.stagingName
    var st = stat()
    guard mkdir(p, 0o700) == 0 || errno == EEXIST, lstat(p, &st) == 0, st.st_mode & S_IFMT == S_IFDIR, st.st_uid == uid,
      st.st_mode & 0o077 == 0
    else { return nil }
    return p
  }

  /// Takes `<home>/.python.lock`, waiting up to `lockWait`. nil: not taken.
  func takeLock(_ home: String) -> Int32? {
    let fd = open(home + "/.python.lock", O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC, 0o600)
    guard fd >= 0 else { return nil }
    let until = Date().addingTimeInterval(lockWait)
    while flock(fd, LOCK_EX | LOCK_NB) != 0 {
      if Date() >= until {
        close(fd)
        return nil
      }
      usleep(50_000)
    }
    return fd
  }

  public func ensure() -> Outcome {
    guard let bundledTree else { return .notBundled }
    let fm = FileManager.default
    guard stamp(bundledTree) != nil else { return .failed("The python inside this Talos has no version stamp, so Talos did not use it.") }
    // the Talos home: made owner-only if it is not there, then looked at, itself and every parent
    do { try fm.createDirectory(atPath: appHome, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700]) } catch {
      return .failed("Talos couldn't make its folder \(appHome): \(error.localizedDescription)")
    }
    guard let real = realpath(appHome, nil) else { return .failed("Talos couldn't find its folder \(appHome).") }
    let home = String(cString: real)
    free(real)
    if let why = BundledPython.parentProblem(of: home, uid: uid, entry: entry) {
      return .failed("Talos did not put its python in \(home): \(why).")
    }
    var lockFd: Int32?
    if useLock {
      guard let fd = takeLock(home) else {
        // another Talos has held the lock for the whole wait. A copy that is already there and is exactly the bundled tree, and starts, is
        // used as it is (nothing is written without the lock); anything else waits for the other one.
        if let id = Self.identity(of: bundledTree) {
          let dest = BundledPython.installFolder(appHome: home)
          if (try? fm.destinationOfSymbolicLink(atPath: dest)) == nil, fm.fileExists(atPath: dest) {
            if Self.identity(of: dest) == id, !Self.isQuarantined(dest), starts(dest), let py = BundledPython.interpreter(inFolder: dest),
              BundledPython.parentProblem(of: dest, uid: uid, entry: entry) == nil
            { return .ready(python: py) }
          }
        }
        return .failed("Another copy of Talos is setting up its python, or \(home)/.python.lock could not be used. Try again in a moment.")
      }
      lockFd = fd
    }
    defer {
      if let lockFd {
        flock(lockFd, LOCK_UN)
        close(lockFd)
      }
    }
    sweep(home)
    guard let bundledId = Self.identity(of: bundledTree) else { return .failed("The python inside this Talos could not be read, so Talos did not use it.") }
    let dest = BundledPython.installFolder(appHome: home)
    if let e = entry(dest), e.isLink { return .failed("\(dest) is a link, so Talos did not use it.") }
    func usable() -> String? {
      guard let py = BundledPython.interpreter(inFolder: dest), BundledPython.parentProblem(of: dest, uid: uid, entry: entry) == nil else { return nil }
      return py
    }
    let plan = BundledPython.plan(
      bundledIdentity: bundledId,
      // a copy that carries the download mark is made again, not started
      installedIdentity: fm.fileExists(atPath: dest) && !Self.isQuarantined(dest) ? Self.identity(of: dest) : nil,
      installedRuns: { starts(dest) })
    if plan == .keep, let py = usable() { return .ready(python: py) }

    if let why = verifyApp(Self.appHolding(bundledTree)) {
      return .failed("This copy of Talos does not pass its own signature check, so Talos did not use the python inside it. Reinstall Talos. (\(why))")
    }
    // what the copy is held to is the tree as the signature check saw it: the reading above only decided whether to copy at all
    guard let checkedId = Self.identity(of: bundledTree) else { return .failed("The python inside this Talos could not be read, so Talos did not use it.") }
    guard let work = stagingFolder(home) else {
      return .failed("Talos couldn't make its folder for the copy of python, \(home)/\(Self.stagingName).")
    }
    defer { rmdir(work) }  // only when empty
    let staging = work + "/new-" + UUID().uuidString
    defer { try? fm.removeItem(atPath: staging) }
    do { try fm.copyItem(atPath: bundledTree, toPath: staging) } catch {
      let full = (error as? CocoaError)?.code == .fileWriteOutOfSpace
      return .failed("\(full ? BundledPython.noSpace : "Talos couldn't copy its python"): \(error.localizedDescription)")
    }
    if let why = lockDown(staging) { return .failed(why) }
    // looked at again, after the mark came off and before anything in it is run
    guard !Self.isQuarantined(staging) else { return .failed("Talos couldn't take the download mark off its copy of python, so it did not start it.") }
    guard Self.identity(of: staging) == checkedId else {
      return .failed("The copy of Talos's python is not the one inside the app, so Talos did not use it.")
    }
    if let why = noPip(staging) { return .failed(why) }
    switch start(staging) {
    case .ran: break
    case .failed: return .failed("The python inside this Talos did not start, so Talos did not use it. Reinstall Talos.")
    case .silent:
      return .failed(
        "Talos's python did not answer within \(Int(Self.startLimit)) seconds, so Talos stopped it and did not use it. macOS may be asking "
          + "a question about it: answer it, then press Retry. Opening Talos again from the Applications folder can help too.")
    }
    beforeSwap()
    var old: String?
    if fm.fileExists(atPath: dest) || entry(dest) != nil {
      let moved = work + "/old-" + UUID().uuidString
      if rename(dest, moved) != 0 { return .failed("Talos couldn't replace its python at \(dest) (error \(errno)).") }
      old = moved
    }
    if rename(staging, dest) != 0 {
      let code = errno
      // another copy of Talos (an older one, which takes no lock) put a tree there first: it is used when it is exactly the right one
      if code == ENOTEMPTY || code == EEXIST, Self.identity(of: dest) == checkedId, starts(dest), let py = usable() {
        if let old { try? fm.removeItem(atPath: old) }
        return .ready(python: py)
      }
      if let old { _ = rename(old, dest) }  // put the old one back
      return .failed("Talos couldn't put its python in place at \(dest) (error \(code)).")
    }
    if let old { try? fm.removeItem(atPath: old) }
    guard let py = usable() else { return .failed("Talos's python at \(dest) is not usable.") }
    return .ready(python: py)
  }

  /// Every folder 0700, every file with no group or world bit, the quarantine mark of a downloaded app gone. nil: done.
  func lockDown(_ root: String) -> String? {
    let fm = FileManager.default
    guard let walker = fm.enumerator(atPath: root) else { return "Talos couldn't read its python." }
    var paths = [root]
    while let rel = walker.nextObject() as? String { paths.append(root + "/" + rel) }
    for p in paths {
      var st = stat()
      guard lstat(p, &st) == 0 else { return "Talos couldn't look at \(p)." }
      let kind = st.st_mode & S_IFMT
      if kind == S_IFLNK {
        removexattr(p, "com.apple.quarantine", XATTR_NOFOLLOW)
        continue
      }
      guard kind == S_IFDIR || kind == S_IFREG else { return "Talos's python holds something that is not a file or folder (\(p))." }
      let mode: mode_t = kind == S_IFDIR ? 0o700 : (st.st_mode & 0o700)
      if chmod(p, mode) != 0 { return "Talos couldn't lock down \(p) (error \(errno))." }
      removexattr(p, "com.apple.quarantine", 0)
    }
    return nil
  }

  /// pip, setuptools and ensurepip stay out; `EXTERNALLY-MANAGED` (PEP 668) stays in. nil: as it should be.
  func noPip(_ root: String) -> String? {
    let fm = FileManager.default
    let lib = root + "/lib"
    for dir in ((try? fm.contentsOfDirectory(atPath: lib)) ?? []) where dir.hasPrefix("python3.") {
      let base = lib + "/" + dir
      if fm.fileExists(atPath: base + "/ensurepip") { return "The python inside this Talos holds ensurepip, so Talos did not use it. Reinstall Talos." }
      for name in (try? fm.contentsOfDirectory(atPath: base + "/site-packages")) ?? [] where name == "pip" || name.hasPrefix("pip-") || name.hasPrefix("setuptools") {
        return "The python inside this Talos holds pip, so Talos did not use it. Reinstall Talos."
      }
      if fm.fileExists(atPath: base + "/EXTERNALLY-MANAGED") { return nil }
    }
    return "The python inside this Talos has no EXTERNALLY-MANAGED marker, so Talos did not use it. Reinstall Talos."
  }
}


/// The app's one run of `PythonInstaller`, started at launch off the main thread, and run again on `retry`. `path` never waits on the main
/// thread (the answer so far, nil while it is still being made) and waits at most `waitLimit` anywhere else; nil also when there is no
/// python or the copy failed. A failure is logged and shown (`status`).
public final class PythonProvision: @unchecked Sendable {
  private let installer: PythonInstaller
  private let log: @Sendable (String) -> Void
  private let waitLimit: Double
  private let cond = NSCondition()
  private var outcome: PythonInstaller.Outcome?
  private var running = false

  public init(_ installer: PythonInstaller, waitLimit: Double = 60, log: @escaping @Sendable (String) -> Void = { _ in }) {
    self.installer = installer
    self.waitLimit = waitLimit
    self.log = log
  }

  /// Starts the copy in the background unless one is running or it has been made.
  public func start() {
    cond.lock()
    guard !running, outcome == nil else {
      cond.unlock()
      return
    }
    begin()
  }

  /// Runs the copy again after a failure (never over a run in progress or a good copy).
  public func retry() {
    cond.lock()
    guard !running, case .failed? = outcome else {
      cond.unlock()
      return
    }
    outcome = nil
    begin()
  }

  /// Called with the lock held; releases it.
  private func begin() {
    running = true
    cond.unlock()
    Thread.detachNewThread { [self] in
      let r = installer.ensure()
      if case .failed(let why) = r { log("python_unavailable \(why)") }
      cond.lock()
      outcome = r
      running = false
      cond.broadcast()
      cond.unlock()
    }
  }

  /// The answer so far, never waiting.
  public var status: BundledPython.Status {
    cond.lock()
    defer { cond.unlock() }
    switch outcome {
    case .ready(let p)?: return .ready(python: p)
    case .failed(let why)?: return .failed(why)
    case .notBundled?: return .failed("this Talos carries no python")
    case nil: return .working
    }
  }

  /// The real interpreter file when it is ready now, nil otherwise. Never waits.
  public func peek() -> String? {
    if case .ready(let p) = status { return p }
    return nil
  }

  /// The real interpreter file or nil. On the main thread this is `peek`; elsewhere it waits for a run in progress, `waitLimit` at most.
  public var path: String? {
    start()
    if Thread.isMainThread { return peek() }
    let until = Date().addingTimeInterval(waitLimit)
    cond.lock()
    while outcome == nil, cond.wait(until: until) {}
    cond.unlock()
    return peek()
  }

  /// `BundledPython.holdReason` for a start whose environment is `env`: asked after the environment was built (so after any wait), of the
  /// python that environment names. A copy that failed is also started again, so the next start finds it made.
  public func hold(env: [String: String], cltInstalled: @Sendable () -> Bool) -> String? {
    let s = status
    let why = BundledPython.holdReason(status: s, envPython: env[BundledPython.envKey], cltInstalled: cltInstalled())
    if why != nil, case .failed = s { retry() }
    return why
  }

  /// What the app wires into `BundledPython.live`.
  public func live(cltInstalled: @escaping @Sendable () -> Bool) -> BundledPython.Live {
    BundledPython.Live(
      path: { [self] in path }, status: { [self] in status }, retry: { [self] in retry() }, hold: { [self] env in hold(env: env, cltInstalled: cltInstalled) })
  }
}
