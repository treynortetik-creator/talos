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

  @Test func aTreeThatDoesNotStartIsNeverPutInPlace() throws {
    let w = try World(broken: true)
    defer { w.clean() }
    guard case .failed(let why) = w.installer().ensure() else { Issue.record("expected a failure"); return }
    #expect(why.contains("did not start"), "\(why)")
    #expect(!FileManager.default.fileExists(atPath: w.dest) && w.leftovers().isEmpty)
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
