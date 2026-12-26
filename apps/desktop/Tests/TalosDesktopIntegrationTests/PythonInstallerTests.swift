import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// The app copies its own python to <Talos home>/python (so a Mac with no developer tools never runs Apple's /usr/bin/python3 stub).
/// The tree here is fake (a copy of /bin/echo stands in for the interpreter file; a system program copied elsewhere does not run on this
/// Mac, so "does it start" is a fake run that answers by a `.broken` file beside the interpreter); nothing is downloaded.
@Suite("Python installer", .serialized)
struct PythonInstallerTests {
  struct World {
    let root: String
    let tree: String
    let appHome: String
    var dest: String { appHome + "/python" }

    init(version: String = "3.12.16", broken: Bool = false, pip: Bool = false, marker: Bool = true) throws {
      root = try TestTemp.real(TestTemp.base) + "/talos-pybundle-" + UUID().uuidString
      tree = root + "/Talos.app/Contents/Resources/python"
      appHome = root + "/home/.config/talos/app"
      let fm = FileManager.default
      try fm.createDirectory(atPath: tree + "/bin", withIntermediateDirectories: true)
      try fm.createDirectory(atPath: tree + "/lib/python3.12/site-packages", withIntermediateDirectories: true)
      // the shipped tree carries its modules compiled at build time
      try fm.createDirectory(atPath: tree + "/lib/python3.12/__pycache__", withIntermediateDirectories: true)
      try Data("built".utf8).write(to: URL(fileURLWithPath: tree + "/lib/python3.12/__pycache__/os.cpython-312.pyc"))
      try fm.copyItem(atPath: "/bin/echo", toPath: tree + "/bin/python3.12")
      if broken { fm.createFile(atPath: tree + "/bin/python3.12.broken", contents: Data()) }
      try fm.createSymbolicLink(atPath: tree + "/bin/python3", withDestinationPath: "python3.12")
      try Data((version + "\n").utf8).write(to: URL(fileURLWithPath: tree + "/" + BundledPython.stampName))
      if marker { try Data("[externally-managed]\n".utf8).write(to: URL(fileURLWithPath: tree + "/lib/python3.12/EXTERNALLY-MANAGED")) }
      if pip { try fm.createDirectory(atPath: tree + "/lib/python3.12/site-packages/pip", withIntermediateDirectories: true) }
      // a user-owned home tree, as a real one is (only the folders the test made; the temp parents are the machine's)
      for d in [root, root + "/home", root + "/home/.config"] { chmod(d, 0o700) }
    }
    func installer() -> PythonInstaller {
      var i = PythonInstaller(bundledTree: tree, appHome: appHome)
      i.verifyApp = { _ in nil }  // the fake app is unsigned; the real check has its own test
      i.run = { argv in
        let bad = FileManager.default.fileExists(atPath: argv[0] + ".broken") || argv.dropFirst() != ["-I", "-B", "-c", "import sys"]
        return RunResult(status: bad ? 1 : 0, stdout: Data(), stderr: Data(), timedOut: false)
      }
      return i
    }
    func clean() { try? FileManager.default.removeItem(atPath: root) }
    func mode(_ p: String) -> mode_t {
      var st = stat()
      lstat(p, &st)
      return st.st_mode & 0o7777
    }
    func leftovers() -> [String] {
      ((try? FileManager.default.contentsOfDirectory(atPath: appHome)) ?? []).filter { $0.hasPrefix(".python-") }
    }
  }

  @Test func theFirstRunCopiesTheTreeLocksItDownAndNamesTheRealInterpreter() throws {
    let w = try World()
    defer { w.clean() }
    let first = w.installer().ensure()
    #expect(first == .ready(python: w.dest + "/bin/python3.12"), "the real file, not the python3 link: \(first)")
    #expect(try FileManager.default.destinationOfSymbolicLink(atPath: w.dest + "/bin/python3") == "python3.12")
    #expect(w.mode(w.dest) == 0o700 && w.mode(w.dest + "/bin") == 0o700 && w.mode(w.appHome) == 0o700)
    #expect(w.mode(w.dest + "/bin/python3.12") & 0o077 == 0 && w.mode(w.dest + "/bin/python3.12") & 0o100 != 0, "owner-only, still runnable")
    #expect(FileManager.default.fileExists(atPath: w.dest + "/lib/python3.12/EXTERNALLY-MANAGED"))
    #expect(w.leftovers().isEmpty)
  }

  @Test func aSecondRunKeepsTheCopyAndANewVersionOrABrokenOneReplacesIt() throws {
    let w = try World()
    defer { w.clean() }
    let copies = PyCounter()  // a copy is made only when the run reaches the swap
    func installer() -> PythonInstaller {
      var i = w.installer()
      i.beforeSwap = { copies.bump() }
      return i
    }
    let first = installer().ensure()
    #expect(first == .ready(python: w.dest + "/bin/python3.12"), "\(first)")
    #expect(copies.value == 1)
    #expect(installer().ensure() == .ready(python: w.dest + "/bin/python3.12"))
    #expect(copies.value == 1, "same tree, runs: not copied again")
    // a newer bundled version
    try Data("3.12.17\n".utf8).write(to: URL(fileURLWithPath: w.tree + "/" + BundledPython.stampName))
    #expect(installer().ensure() == .ready(python: w.dest + "/bin/python3.12"))
    #expect(copies.value == 2, "the bundled tree changed: a fresh copy")
    #expect(try String(contentsOfFile: w.dest + "/" + BundledPython.stampName, encoding: .utf8) == "3.12.17\n")
    // the same tree whose interpreter no longer starts
    FileManager.default.createFile(atPath: w.dest + "/bin/python3.12.broken", contents: Data())
    #expect(installer().ensure() == .ready(python: w.dest + "/bin/python3.12"))
    #expect(copies.value == 3, "a copy that does not start is replaced")
    #expect(!FileManager.default.fileExists(atPath: w.dest + "/bin/python3.12.broken"))
    #expect(w.leftovers().isEmpty)
  }

  @Test func aTreeThatDoesNotStartIsNeverPutInPlace() throws {
    let w = try World(broken: true)
    defer { w.clean() }
    guard case .failed(let why) = w.installer().ensure() else { Issue.record("expected a failure"); return }
    #expect(why.contains("did not start"), "\(why)")
    #expect(!FileManager.default.fileExists(atPath: w.dest) && w.leftovers().isEmpty)
  }

  @Test func pipAndEnsurepipStayOutAndTheExternallyManagedMarkerStaysIn() throws {
    for (label, w) in [("pip", try World(pip: true)), ("no marker", try World(marker: false))] {
      defer { w.clean() }
      guard case .failed(let why) = w.installer().ensure() else { Issue.record("\(label): expected a failure"); continue }
      #expect(why.contains("pip") || why.contains("EXTERNALLY-MANAGED"), "\(label): \(why)")
      #expect(!FileManager.default.fileExists(atPath: w.dest), "\(label): nothing put in place")
    }
    let e = try World()
    defer { e.clean() }
    try FileManager.default.createDirectory(atPath: e.tree + "/lib/python3.12/ensurepip", withIntermediateDirectories: true)
    guard case .failed(let why) = e.installer().ensure() else { Issue.record("ensurepip: expected a failure"); return }
    #expect(why.contains("ensurepip"), "\(why)")
  }

  @Test func aTalosHomeUnderAFolderOthersCanWriteGetsNoCopyAtAll() throws {
    let w = try World()
    defer { w.clean() }
    var i = w.installer()
    let real = try TestTemp.real(w.appHome.isEmpty ? w.root : w.root)
    i.entry = { p in
      var e = BundledPython.lstatEntry(p)
      if p == real + "/home/.config" { e?.mode |= 0o020 }  // a group-writable parent
      return e
    }
    guard case .failed(let why) = i.ensure() else { Issue.record("expected a failure"); return }
    #expect(why.contains("\(real)/home/.config") && why.contains("written by others"), "\(why)")
    #expect(!FileManager.default.fileExists(atPath: w.dest) && w.leftovers().isEmpty, "nothing was copied")
  }

  @Test func aLinkWhereTheCopyBelongsIsRefusedAndNotFollowed() throws {
    let w = try World()
    defer { w.clean() }
    try FileManager.default.createDirectory(atPath: w.appHome, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try FileManager.default.createDirectory(atPath: w.root + "/elsewhere", withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: w.dest, withDestinationPath: w.root + "/elsewhere")
    guard case .failed(let why) = w.installer().ensure() else { Issue.record("expected a failure"); return }
    #expect(why.contains("is a link"), "\(why)")
    #expect(((try? FileManager.default.contentsOfDirectory(atPath: w.root + "/elsewhere")) ?? []).isEmpty, "nothing was written through it")
  }

  private func mark(_ p: String) -> Bool { setxattr(p, "com.apple.quarantine", "0083;00000000;Safari;", 21, 0, XATTR_NOFOLLOW) == 0 }
  private func marked(_ p: String) -> Bool { getxattr(p, "com.apple.quarantine", nil, 0, 0, XATTR_NOFOLLOW) >= 0 }
  private func all(_ root: String) -> [String] {
    var out = [root]
    let walker = FileManager.default.enumerator(atPath: root)
    while let rel = walker?.nextObject() as? String { out.append(root + "/" + rel) }
    return out
  }

  @Test func noFileOfTheCopyCarriesTheDownloadMarkAndTheAppKeepsIts() throws {
    let w = try World()
    defer { w.clean() }
    for p in all(w.tree) { #expect(mark(p), "could not mark \(p)") }
    var i = w.installer()
    let inner = i.run
    let dest = w.dest
    i.run = { argv in
      let p = argv[0]
      if PythonInstaller.isQuarantined((p as NSString).deletingLastPathComponent) || p.hasPrefix(w.tree) {
        return RunResult(status: 9, stdout: Data(), stderr: Data(), timedOut: false)  // a marked program, or the app's own: must not be started
      }
      return inner(argv)
    }
    guard case .ready = i.ensure() else { Issue.record("expected ready"); return }
    #expect(all(dest).filter(marked) == [], "every file of the copy")
    #expect(all(w.tree).allSatisfy(marked), "nothing was taken off the app")
    // a copy that picked the mark up later is made again, not started as it is
    #expect(mark(dest + "/bin/python3.12"))
    guard case .ready = i.ensure() else { Issue.record("expected ready again"); return }
    #expect(all(dest).filter(marked) == [])
  }

  @Test func anAppThatFailsItsSignatureCheckGivesUpNoFileAndNothingIsStarted() throws {
    let w = try World()
    defer { w.clean() }
    #expect(mark(w.tree + "/bin/python3.12"))
    var i = PythonInstaller(bundledTree: w.tree, appHome: w.appHome)  // the real check, on an unsigned app
    i.run = { _ in
      Issue.record("nothing may be started")
      return RunResult(status: 0, stdout: Data(), stderr: Data(), timedOut: false)
    }
    guard case .failed(let why) = i.ensure() else { Issue.record("expected failed"); return }
    #expect(why.contains("signature check"), "\(why)")
    #expect(!FileManager.default.fileExists(atPath: w.dest) && w.leftovers().isEmpty)
    #expect(marked(w.tree + "/bin/python3.12"))
  }

  @Test func aPythonThatNeverAnswersIsEndedWithItsWholeGroupAndSaidInPlainWords() throws {
    let w = try World()
    defer { w.clean() }
    let pidFile = w.root + "/child.pid"
    var i = w.installer()
    // a stand-in that never answers and has a child of its own, run by the real limit
    i.run = { _ in PythonInstaller.limitedRun(["/bin/sh", "-c", "/bin/sleep 300 & echo $! > \"$0\"; wait", pidFile], limit: 1) }
    let began = Date()
    guard case .failed(let why) = i.ensure() else { Issue.record("expected failed"); return }
    #expect(Date().timeIntervalSince(began) < 30)
    #expect(why.contains("did not answer") && why.contains("Retry"), "\(why)")
    #expect(!FileManager.default.fileExists(atPath: w.dest))
    let pid = try #require(Int32(try String(contentsOfFile: pidFile, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines)))
    for _ in 0..<100 where kill(pid, 0) == 0 { usleep(20_000) }
    #expect(kill(pid, 0) != 0, "the stand-in's child went with it")
  }

  @Test func aBuildWithNoPythonDoesNothingAndAFailureIsNilForTheEnvironment() throws {
    #expect(PythonInstaller(bundledTree: nil, appHome: "/nowhere").ensure() == .notBundled)
    let w = try World(broken: true)
    defer { w.clean() }
    nonisolated(unsafe) var logged: [String] = []
    let p = PythonProvision(w.installer(), log: { logged.append($0) })
    #expect(p.path == nil, "a failed copy names no python: the environment is left as the owner's")
    #expect(p.path == nil && logged.count == 1 && logged[0].hasPrefix("python_unavailable"), "logged once: \(logged)")
    let ok = try World()
    defer { ok.clean() }
    #expect(PythonProvision(ok.installer()).path == ok.dest + "/bin/python3.12")
  }

  // MARK: the copy is exactly the bundled tree

  @Test func anyChangedMissingOrExtraFileInTheCopyMakesAFreshCopy() throws {
    let w = try World()
    defer { w.clean() }
    #expect(w.installer().ensure() == .ready(python: w.dest + "/bin/python3.12"))
    let site = w.dest + "/lib/python3.12/site-packages"
    for (label, plant) in [
      ("a .pth file", { try Data("import os\n".utf8).write(to: URL(fileURLWithPath: site + "/evil.pth")) }),
      ("a sitecustomize.py", { try Data("print(1)\n".utf8).write(to: URL(fileURLWithPath: w.dest + "/lib/python3.12/sitecustomize.py")) }),
      ("a changed file", { try Data("[externally-managed]\nExtra=1\n".utf8).write(to: URL(fileURLWithPath: w.dest + "/lib/python3.12/EXTERNALLY-MANAGED")) }),
      ("a missing file", { try FileManager.default.removeItem(atPath: w.dest + "/lib/python3.12/EXTERNALLY-MANAGED") }),
    ] as [(String, () throws -> Void)] {
      try plant()
      #expect(w.installer().ensure() == .ready(python: w.dest + "/bin/python3.12"), "\(label)")
      #expect(!FileManager.default.fileExists(atPath: site + "/evil.pth"), "\(label): the planted file is gone")
      #expect(!FileManager.default.fileExists(atPath: w.dest + "/lib/python3.12/sitecustomize.py"), "\(label)")
      #expect(PythonInstaller.identity(of: w.dest) == PythonInstaller.identity(of: w.tree), "\(label): exactly the bundled tree again")
    }
  }

  @Test func theBuildsOwnBytecodeComesAlongAndAPlantedOneMakesAFreshCopy() throws {
    let w = try World()
    defer { w.clean() }
    let copies = PyCounter()
    var i = w.installer()
    i.beforeSwap = { copies.bump() }
    #expect(i.ensure() == .ready(python: w.dest + "/bin/python3.12"))
    let cache = w.dest + "/lib/python3.12/__pycache__"
    #expect(FileManager.default.fileExists(atPath: cache + "/os.cpython-312.pyc"), "compiled at build time: copied, not thrown away")
    #expect(i.ensure() == .ready(python: w.dest + "/bin/python3.12"))
    #expect(copies.value == 1, "the same tree: not copied again")
    FileManager.default.createFile(atPath: cache + "/planted.cpython-312.pyc", contents: Data("x".utf8))
    #expect(i.ensure() == .ready(python: w.dest + "/bin/python3.12"))
    #expect(copies.value == 2 && !FileManager.default.fileExists(atPath: cache + "/planted.cpython-312.pyc"), "a planted .pyc would be loaded")
  }

  @Test func theAgentsWrapperComesAlongStillExecutableAndItsOtherNamesStillLinks() throws {
    let w = try World()
    defer { w.clean() }
    let fm = FileManager.default
    try fm.createDirectory(atPath: w.tree + "/agent-bin", withIntermediateDirectories: true)
    try Data("#!/bin/sh\n".utf8).write(to: URL(fileURLWithPath: w.tree + "/agent-bin/python3"))
    chmod(w.tree + "/agent-bin/python3", 0o755)
    try fm.createSymbolicLink(atPath: w.tree + "/agent-bin/pip3", withDestinationPath: "python3")
    guard case .ready = w.installer().ensure() else { Issue.record("not ready"); return }
    #expect(fm.isExecutableFile(atPath: w.dest + "/agent-bin/python3"))
    #expect(try fm.destinationOfSymbolicLink(atPath: w.dest + "/agent-bin/pip3") == "python3")
  }

  @Test func onlyAMacWithoutApplesToolsTakesTheAppsPython() throws {
    let w = try World()
    defer { w.clean() }
    let app = w.root + "/Talos.app"
    #expect(PythonInstaller.appTree(bundlePath: app, toolsInstalled: { false }) == w.tree)
    #expect(PythonInstaller.appTree(bundlePath: app, toolsInstalled: { true }) == nil, "with the tools nothing changes")
    #expect(PythonInstaller.appTree(bundlePath: w.root, toolsInstalled: { false }) == nil, "a build with no python")
  }

  // MARK: two Talos apps at once, and leftovers

  /// Two installers meet just before the swap. With the lock the second waits, finds the first's copy exactly right and keeps it: one copy.
  @Test func twoInstallersAtOnceMakeOneCopyAndBothAnswerReady() throws {
    let w = try World()
    defer { w.clean() }
    let copies = PyCounter()
    var a = w.installer(), b = w.installer()
    a.beforeSwap = { copies.bump() }
    b.beforeSwap = { copies.bump() }
    let results = PyResults()
    let g = DispatchGroup()
    for i in [a, b] {
      g.enter()
      Thread.detachNewThread {
        results.add(i.ensure())
        g.leave()
      }
    }
    g.wait()
    #expect(results.all == [.ready(python: w.dest + "/bin/python3.12"), .ready(python: w.dest + "/bin/python3.12")], "\(results.all)")
    #expect(copies.value == 1, "the second found the first's copy: \(copies.value) copies made")
    #expect(w.leftovers().isEmpty)
  }

  @Test func leftoverStagingAndOldFoldersAreSweptAndTheLockFileIsPrivate() throws {
    let w = try World()
    defer { w.clean() }
    try FileManager.default.createDirectory(atPath: w.appHome + "/.python-staging/new-dead", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: w.appHome + "/.python-staging/old-dead/lib", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: w.appHome + "/other-folder", withIntermediateDirectories: true)
    _ = w.installer().ensure()
    #expect(w.leftovers().isEmpty, "\(w.leftovers())")
    #expect(FileManager.default.fileExists(atPath: w.appHome + "/other-folder"), "only ours by name")
    #expect(w.mode(w.appHome + "/.python.lock") == 0o600)
  }

  /// The guards and the sandbox protect one folder by its exact name, so every copy under way has to be inside it.
  @Test func aCopyUnderWayIsInsideTheOneFolderTheGuardsProtectAndALinkThereIsNotFollowed() throws {
    let w = try World()
    defer { w.clean() }
    let elsewhere = w.root + "/elsewhere"
    try FileManager.default.createDirectory(atPath: elsewhere + "/keep", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: w.appHome, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: w.appHome + "/.python-staging", withDestinationPath: elsewhere)
    let seen = PyResults(), appHome = w.appHome
    var i = w.installer()
    i.beforeSwap = {
      let top = (try? FileManager.default.contentsOfDirectory(atPath: appHome)) ?? []
      let inside = (try? FileManager.default.contentsOfDirectory(atPath: appHome + "/.python-staging")) ?? []
      var st = stat()
      let real = lstat(appHome + "/.python-staging", &st) == 0 && st.st_mode & S_IFMT == S_IFDIR && st.st_mode & 0o077 == 0
      let ok = real && inside.count == 1 && inside[0].hasPrefix("new-") && top.filter { $0.hasPrefix(".python-") } == [".python-staging"]
      seen.add(ok ? .ready(python: "") : .failed("\(top) \(inside)"))
    }
    #expect(i.ensure() == .ready(python: w.dest + "/bin/python3.12"))
    #expect(seen.all == [.ready(python: "")], "\(seen.all)")
    #expect((try? FileManager.default.contentsOfDirectory(atPath: elsewhere)) == ["keep"], "nothing written or removed through the link")
    #expect(w.leftovers().isEmpty, "\(w.leftovers())")
  }

  /// The tree that is copied is held to the fingerprint of what the signature check saw, not of what was read before it.
  @Test func theFingerprintTheCopyIsHeldToIsTakenAfterTheSignatureCheck() throws {
    let w = try World()
    defer { w.clean() }
    let extra = w.tree + "/lib/python3.12/extra.pth"
    #expect(FileManager.default.createFile(atPath: extra, contents: Data("x".utf8)))
    var i = w.installer()
    i.verifyApp = { _ in
      try? FileManager.default.removeItem(atPath: extra)
      return nil
    }
    let r = i.ensure()
    #expect(r == .ready(python: w.dest + "/bin/python3.12"), "\(r)")
  }

  /// Setup asks from the main thread, where `path` only peeks: it has to wait somewhere else and then go on.
  @MainActor @Test func setupAskedFromTheMainThreadWaitsForTheCopyAndGoesOn() async throws {
    let w = try World()
    defer { w.clean() }
    var i = w.installer()
    let base = i.run
    i.run = { argv in
      // timing-ok: the copy is slow on purpose, so that setup asks while it is being made
      Thread.sleep(forTimeInterval: 1.0)
      return base(argv)
    }
    let p = PythonProvision(i)
    p.start()
    #expect(pthread_main_np() != 0)
    let held = await p.live(cltInstalled: { false }).holdAfterWaiting(cltInstalled: false)
    #expect(held == nil, "\(held ?? "")")
  }

  @MainActor @Test func setupIsStillToldWhyWhenTheCopyReallyFails() async throws {
    let w = try World(broken: true)
    defer { w.clean() }
    let p = PythonProvision(w.installer())
    p.start()
    let held = await p.live(cltInstalled: { false }).holdAfterWaiting(cltInstalled: false)
    #expect(held?.contains("did not start") == true, "\(held ?? "nil")")
  }

  // MARK: never waiting on the main thread

  /// The slow copy (the fake run sleeps). The main thread asks for the python and is answered at once; a thread that may wait waits at most
  /// its limit; both see it once it is made.
  @MainActor @Test func theMainThreadNeverWaitsForTheCopyAndOtherThreadsWaitAtMostTheirLimit() async throws {
    let w = try World()
    defer { w.clean() }
    var i = w.installer()
    let base = i.run
    i.run = { argv in
      // timing-ok: the copy is slow on purpose, longer than the waiter's 1.0 s limit
      Thread.sleep(forTimeInterval: 2.5)
      return base(argv)
    }
    let p = PythonProvision(i, waitLimit: 1.0)
    MainActor.assertIsolated()
    let t0 = Date()
    p.start()
    #expect(p.path == nil, "answered with nothing yet, not held up")
    #expect(Date().timeIntervalSince(t0) < 0.5, "the main thread was held for \(Date().timeIntervalSince(t0)) s")
    #expect(p.status == .working)
    let (off, took) = await withCheckedContinuation { c in
      Thread.detachNewThread {
        let t = Date()
        let v = p.path
        c.resume(returning: (v, Date().timeIntervalSince(t)))
      }
    }
    #expect(off == nil && took > 0.8 && took < 2.0, "another thread waits its 1.0 s limit, not the copy's 2.5 s: \(took)")
    #expect(waitUntilReady(p), "the copy finishes in the background")
    #expect(p.path == w.dest + "/bin/python3.12", "and the main thread now gets it")
  }

  private func waitUntilReady(_ p: PythonProvision) -> Bool {
    let until = Date().addingTimeInterval(20 * waitScale)
    while Date() < until {
      if case .ready = p.status { return true }
      usleep(20_000)
    }
    return false
  }

  // MARK: shown and held

  @Test func aFailureIsShownAndRetryRunsItAgainAndAHeldStartRetriesToo() throws {
    let w = try World(broken: true)
    defer { w.clean() }
    let p = PythonProvision(w.installer(), waitLimit: 20)
    #expect(p.path == nil)
    guard case .failed(let why) = p.status else { Issue.record("expected failed, got \(p.status)"); return }
    #expect(why.contains("did not start"), "\(why)")
    // no Apple tools: held, with the reason, and the hold starts the copy again
    let held = p.hold(env: [:], cltInstalled: { false })
    #expect(held?.contains(why) == true && held?.contains("no Apple developer tools") == true, "\(String(describing: held))")
    #expect(p.hold(env: [:], cltInstalled: { true }) == nil, "with Apple's tools: shown, never held")
    // the owner fixes it (the broken marker goes), presses Try again
    try FileManager.default.removeItem(atPath: w.tree + "/bin/python3.12.broken")
    p.retry()
    #expect(p.path == w.dest + "/bin/python3.12")
    #expect(p.status == .ready(python: w.dest + "/bin/python3.12"))
    #expect(p.hold(env: ["TALOS_PYTHON": w.dest + "/bin/python3.12"], cltInstalled: { false }) == nil, "ready and named in the environment: go")
    #expect(p.hold(env: [:], cltInstalled: { false }) != nil, "ready but this environment does not name it: held")
  }

  // MARK: a lock that cannot be taken

  private func holdLock(_ home: String) throws -> Int32 {
    try FileManager.default.createDirectory(atPath: home, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    let fd = open(home + "/.python.lock", O_RDWR | O_CREAT, 0o600)
    #expect(fd >= 0 && flock(fd, LOCK_EX | LOCK_NB) == 0)
    return fd
  }

  /// Another Talos holds the lock for the whole wait. A good, exact copy that starts is used anyway; a missing or altered one is not.
  @Test func aLockThatIsNeverFreedStillAcceptsAnExactCopyThatStartsAndNothingElse() throws {
    let w = try World()
    defer { w.clean() }
    #expect(w.installer().ensure() == .ready(python: w.dest + "/bin/python3.12"))
    let fd = try holdLock(w.appHome)
    defer { close(fd) }
    var i = w.installer()
    i.lockWait = 0.2
    #expect(i.ensure() == .ready(python: w.dest + "/bin/python3.12"), "an exact copy is there: used, not an error")
    // altered: not accepted, and nothing is written without the lock
    try Data("import os\n".utf8).write(to: URL(fileURLWithPath: w.dest + "/lib/python3.12/site-packages/evil.pth"))
    guard case .failed(let why) = i.ensure() else { Issue.record("an altered copy was accepted"); return }
    #expect(why.contains("Another copy of Talos"), "\(why)")
    #expect(FileManager.default.fileExists(atPath: w.dest + "/lib/python3.12/site-packages/evil.pth"), "not touched without the lock")
    // no copy at all: a failure
    try FileManager.default.removeItem(atPath: w.dest)
    guard case .failed = i.ensure() else { Issue.record("expected a failure with no copy"); return }
  }
}

final class PyCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var n = 0
  func bump() { lock.withLock { n += 1 } }
  var value: Int { lock.withLock { n } }
}

final class PyResults: @unchecked Sendable {
  private let lock = NSLock()
  private var v: [PythonInstaller.Outcome] = []
  func add(_ o: PythonInstaller.Outcome) { lock.withLock { v.append(o) } }
  var all: [PythonInstaller.Outcome] { lock.withLock { v } }
}
