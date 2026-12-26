import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore

/// The app's own python: a Mac with no developer tools has only Apple's /usr/bin/python3 stub, which opens the install dialog. The
/// decisions here are pure (copy or keep, where the copy may live, what a launch's environment says); the fake tree stands in for
/// python-build-standalone, and nothing is downloaded.
@Suite("BundledPython")
struct BundledPythonTests {
  // MARK: copy or keep

  @Test func theStampIsAPlainVersionAndAnythingElseIsNone() {
    #expect(BundledPython.version(fromStamp: "3.12.16\n") == "3.12.16")
    #expect(BundledPython.version(fromStamp: "  3.13.1 ") == "3.13.1")
    for bad in [nil, "", "3.12", "v3.12.16", "3.12.16\n3.13.0", "3.12.16; rm -rf ~", "../3.12.16"] as [String?] {
      #expect(BundledPython.version(fromStamp: bad) == nil, "\(String(describing: bad))")
    }
  }

  @Test func theCopyIsMadeOnFirstRunAndWheneverTheTreeIsNotExactlyTheBundledOneOrIsBroken() {
    #expect(BundledPython.plan(bundledIdentity: nil, installedIdentity: "a", installedRuns: { true }) == .notBundled, "a dev build ships none")
    #expect(BundledPython.plan(bundledIdentity: "a", installedIdentity: nil, installedRuns: { true }) == .copy(.missing))
    #expect(BundledPython.plan(bundledIdentity: "b", installedIdentity: "a", installedRuns: { true }) == .copy(.changed), "any difference: a version, a changed file, an extra .pth")
    #expect(BundledPython.plan(bundledIdentity: "a", installedIdentity: "a", installedRuns: { false }) == .copy(.broken), "the same tree that does not start")
    #expect(BundledPython.plan(bundledIdentity: "a", installedIdentity: "a", installedRuns: { true }) == .keep)
  }

  @Test func theRunIsOnlyAskedOfACopyThatIsExactlyTheBundledOne() {
    nonisolated(unsafe) var asked = 0
    _ = BundledPython.plan(bundledIdentity: "a", installedIdentity: nil, installedRuns: { asked += 1; return true })
    _ = BundledPython.plan(bundledIdentity: "a", installedIdentity: "b", installedRuns: { asked += 1; return true })
    #expect(asked == 0)
  }

  // MARK: shown, and held when nothing else can answer

  @Test func aStartIsHeldWheneverItsEnvironmentHasNoReadyAppPythonWhereAppleSToolsAreMissing() throws {
    let py = "/home/alex/.config/talos/app/python/bin/python3.12"
    let failed = BundledPython.Status.failed("/home/alex/.config is writable by others")
    let why = try #require(BundledPython.holdReason(status: failed, envPython: nil, cltInstalled: false))
    #expect(why.contains("/home/alex/.config is writable by others") && why.contains("no Apple developer tools") && why.contains("tries again"), "\(why)")
    #expect(WorkerHook.missingLine(why: why) == "Talos couldn\u{2019}t finish getting ready. A part it needs (Python) couldn\u{2019}t be set up. Send a message or press Restart to try again. If it stops again, use Report a bug.")
    // still being made when the wait ended (a retry in flight, or the limit): held too, never "ready soon"
    #expect(BundledPython.holdReason(status: .working, envPython: nil, cltInstalled: false)?.contains("still being set up") == true)
    // ready, but the environment this start was built from does not name it: held
    #expect(BundledPython.holdReason(status: .ready(python: py), envPython: nil, cltInstalled: false) != nil)
    #expect(BundledPython.holdReason(status: .ready(python: py), envPython: "/shell/evil/python3", cltInstalled: false) != nil)
    // ready and named: go
    #expect(BundledPython.holdReason(status: .ready(python: py), envPython: py, cltInstalled: false) == nil)
    // with Apple's tools, Apple's python works: shown in the checklist, never held
    for st in [failed, .working, .ready(python: py)] { #expect(BundledPython.holdReason(status: st, envPython: nil, cltInstalled: true) == nil) }
  }

  @Test func theChecklistShowsTheOutcomeInPlainWordsWithATryAgain() throws {
    func row(_ p: BundledPython.Status?) -> FirstRun.Row? {
      FirstRun.rows(.init(home: "/h", python: p)).first { $0.id == "python" }
    }
    #expect(row(nil) == nil, "an app with no python has no row")
    #expect(row(.ready(python: "/p"))?.state == .ok)
    guard case .fix(let line)? = row(.failed("/home/alex/.config can be written by others"))?.state else { Issue.record("no fix row"); return }
    #expect(line.contains("/home/alex/.config can be written by others") && line.contains("Try again"), "\(line)")
    #expect(PrereqPlan.fix(for: "python", brew: nil) == .retryPython(label: "Try again"))
    #expect(PrereqPlan.argv(for: .retryPython(label: "x"), uid: 501) == .refused("not a command"), "never run as a command")
  }

  @Test func aMovedHomeWaitsForARestartWhenTheAppCarriesItsOwnPython() {
    #expect(TalosHomeChange.plan(built: "/a", wanted: "/b", workersMayRun: false) == .move, "no python: as before")
    #expect(TalosHomeChange.plan(built: "/a", wanted: "/b", workersMayRun: false, pythonBundled: true) == .restartNeeded)
    #expect(TalosHomeChange.plan(built: "/a", wanted: "/a/", workersMayRun: false, pythonBundled: true) == .same)
  }

  // MARK: where it may live

  private func walk(_ path: String, uid: UInt32 = 501, _ table: [String: BundledPython.Entry]) -> String? {
    BundledPython.parentProblem(of: path, uid: uid, entry: { table[$0] })
  }

  private let good: [String: BundledPython.Entry] = [
    "/": .init(uid: 0, mode: 0o755), "/Users": .init(uid: 0, mode: 0o755), "/Users/alex": .init(uid: 501, mode: 0o755),
    "/Users/alex/.config": .init(uid: 501, mode: 0o700), "/Users/alex/.config/talos": .init(uid: 501, mode: 0o700),
    "/Users/alex/.config/talos/app": .init(uid: 501, mode: 0o700), "/Users/alex/.config/talos/app/python": .init(uid: 501, mode: 0o700),
  ]

  @Test func aFolderOnlyTheOwnerCanWriteUnderParentsOnlyTheyOrRootCanWriteIsFine() {
    #expect(walk("/Users/alex/.config/talos/app/python", good) == nil)
  }

  @Test func everyParentUpToTheRootIsChecked() throws {
    for (parent, entry) in [
      ("/Users/alex", BundledPython.Entry(uid: 501, mode: 0o775)),  // group-writable home
      ("/Users/alex/.config", BundledPython.Entry(uid: 501, mode: 0o757)),  // world-writable
      ("/Users", BundledPython.Entry(uid: 0, mode: 0o777)),
      ("/", BundledPython.Entry(uid: 0, mode: 0o1777)),  // sticky and world-writable still counts
      ("/Users/alex/.config/talos", BundledPython.Entry(uid: 502, mode: 0o700)),  // another account's
      ("/Users/alex/.config/talos/app/python", BundledPython.Entry(uid: 501, mode: 0o720)),  // the folder itself
    ] {
      var t = good
      t[parent] = entry
      let why = try #require(walk("/Users/alex/.config/talos/app/python", t), "\(parent)")
      #expect(why.hasPrefix(parent + " "), "names the folder: \(why)")
    }
  }

  @Test func aLinkOnTheWayAndAFolderThatCannotBeLookedAtAreRefused() throws {
    var t = good
    t["/Users/alex/.config/talos"] = .init(uid: 501, mode: 0o700, isLink: true)
    #expect(try #require(walk("/Users/alex/.config/talos/app/python", t)).contains("is a link"))
    t = good
    t["/Users/alex/.config"] = nil
    #expect(try #require(walk("/Users/alex/.config/talos/app/python", t)).contains("could not be looked at"))
    #expect(walk("relative/python", good) != nil)
  }

  @Test func theRealWalkAcceptsAFolderTheTestMadeAndRefusesOneUnderAWorldWritableParent() throws {
    let base = try TestTemp.real(TestTemp.base) + "/talos-pybundle-" + UUID().uuidString
    defer { try? FileManager.default.removeItem(atPath: base) }
    try FileManager.default.createDirectory(atPath: base + "/app/python", withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: base)
    #expect(BundledPython.parentProblem(of: base + "/app/python", uid: getuid(), entry: BundledPython.lstatEntry) == nil)
    try FileManager.default.setAttributes([.posixPermissions: 0o777], ofItemAtPath: base + "/app")
    let why = try #require(BundledPython.parentProblem(of: base + "/app/python", uid: getuid(), entry: BundledPython.lstatEntry))
    #expect(why.contains(base + "/app") && why.contains("written by others"), "\(why)")
  }

  // MARK: the interpreter file

  /// A fake tree: bin/python3 -> python3.12 (a real program: a copy of /bin/echo), the stamp, no pip.
  private func fakeTree(script: Bool = false) throws -> (root: String, folder: String) {
    let root = try TestTemp.real(TestTemp.base) + "/talos-pybundle-" + UUID().uuidString
    let folder = root + "/python"
    try FileManager.default.createDirectory(atPath: folder + "/bin", withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
    if script {
      try Data("#!/bin/sh\nexit 0\n".utf8).write(to: URL(fileURLWithPath: folder + "/bin/python3.12"))
      chmod(folder + "/bin/python3.12", 0o700)
    } else {
      try FileManager.default.copyItem(atPath: "/bin/echo", toPath: folder + "/bin/python3.12")
      chmod(folder + "/bin/python3.12", 0o700)
    }
    try FileManager.default.createSymbolicLink(atPath: folder + "/bin/python3", withDestinationPath: "python3.12")
    return (root, folder)
  }

  @Test func theInterpreterIsTheRealFileBehindTheLinkNotTheLinkAndNeverAScript() throws {
    let t = try fakeTree()
    defer { try? FileManager.default.removeItem(atPath: t.root) }
    #expect(BundledPython.interpreter(inFolder: t.folder) == t.folder + "/bin/python3.12", "resolved: not the python3 link")
    let s = try fakeTree(script: true)
    defer { try? FileManager.default.removeItem(atPath: s.root) }
    #expect(BundledPython.interpreter(inFolder: s.folder) == nil, "a #! script is not an interpreter")
    #expect(BundledPython.interpreter(inFolder: t.root + "/nothing") == nil)
    // a link that leaves the tree is refused
    let out = t.root + "/outside"
    try FileManager.default.copyItem(atPath: "/bin/echo", toPath: out)
    try FileManager.default.removeItem(atPath: t.folder + "/bin/python3")
    try FileManager.default.createSymbolicLink(atPath: t.folder + "/bin/python3", withDestinationPath: out)
    #expect(BundledPython.interpreter(inFolder: t.folder) == nil)
  }

  @Test func theAppPythonIsTheOneUnderTheTalosHomeAndNothingElse() throws {
    let t = try fakeTree()
    defer { try? FileManager.default.removeItem(atPath: t.root) }
    #expect(BundledPython.isAppPython(t.folder + "/bin/python3.12", appHome: t.root))
    #expect(!BundledPython.isAppPython(t.root + "/pythonx/bin/python3", appHome: t.root), "a sibling that only starts with the name")
    #expect(!BundledPython.isAppPython(t.folder + "/bin/python3.12", appHome: nil))
    #expect(!BundledPython.isAppPython("/usr/bin/python3", appHome: t.root))
  }

  // MARK: what a launch gets

  @Test func theAppsPythonIsNamedAndTheWrapperThenItsFolderGoFirstOnPath() {
    let e = BundledPython.apply(
      to: ["PATH": "/opt/homebrew/bin:/usr/bin:/bin", "HOME": "/h"], python: "/h/.config/talos/app/python/bin/python3.12")
    #expect(e["TALOS_PYTHON"] == "/h/.config/talos/app/python/bin/python3.12")
    #expect(e["PATH"] == "/h/.config/talos/app/python/agent-bin:/h/.config/talos/app/python/bin:/opt/homebrew/bin:/usr/bin:/bin")
    #expect(e["HOME"] == "/h", "nothing else changes")
    // a venv from this python cannot load compiled packages: uv brings its own, unless the owner already chose
    #expect(e["UV_PYTHON_PREFERENCE"] == "only-managed")
    #expect(BundledPython.apply(to: ["UV_PYTHON_PREFERENCE": "system"], python: "/h/p/bin/python3.12")["UV_PYTHON_PREFERENCE"] == "system")
    #expect(BundledPython.apply(to: [:], python: nil)["UV_PYTHON_PREFERENCE"] == nil, "a Mac with the tools: untouched")
  }

  @Test func theFolderIsFirstOnceEvenWhenPathHadItAlreadyAndAForgedNameIsReplaced() {
    let e = BundledPython.apply(
      to: ["PATH": "/usr/bin:/h/p/bin:/bin:/h/p/agent-bin", "TALOS_PYTHON": "/tmp/evil/python3"], python: "/h/p/bin/python3.12")
    #expect(e["PATH"] == "/h/p/agent-bin:/h/p/bin:/usr/bin:/bin")
    #expect(e["TALOS_PYTHON"] == "/h/p/bin/python3.12")
  }

  @Test func withNoPathTheSystemFoldersFollowAndWithNoPythonTheEnvironmentIsLeftAlone() {
    #expect(BundledPython.apply(to: [:], python: "/h/p/bin/python3.12")["PATH"] == "/h/p/agent-bin:/h/p/bin:/usr/bin:/bin:/usr/sbin:/sbin")
    let env = ["PATH": "/usr/bin", "TALOS_PYTHON": "/mine/python3"]
    #expect(BundledPython.apply(to: env, python: nil) == env, "a dev build keeps what the owner set")
    #expect(BundledPython.apply(to: env, python: "relative/python3") == env, "only an absolute path is ever named")
  }

  @Test func loginShellEnvBuildPutsItLastSoNeitherTheProfileNorAPinnedPathMovesItBack() {
    let py = "/h/.config/talos/app/python/bin/python3.12"
    let shell = ["PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/h", "TALOS_PYTHON": "/shell/evil/python3"]
    let a = LoginShellEnv.build(shellEnv: shell, overrides: [:], bundledTools: nil, appBundle: nil, appPython: py)
    #expect(a["TALOS_PYTHON"] == py)
    #expect(a["PATH"]?.hasPrefix("/h/.config/talos/app/python/agent-bin:/h/.config/talos/app/python/bin:/usr/local/bin") == true, "\(a["PATH"] ?? "")")
    let b = LoginShellEnv.build(
      shellEnv: shell, overrides: ["PATH": "/opt/x/bin:/usr/bin", "TALOS_PYTHON": "/override/python3"], bundledTools: nil, appBundle: nil, appPython: py)
    #expect(b["PATH"] == "/h/.config/talos/app/python/agent-bin:/h/.config/talos/app/python/bin:/opt/x/bin:/usr/bin", "desktop.json's PATH is kept, the app's python still first")
    #expect(b["TALOS_PYTHON"] == py)
    let none = LoginShellEnv.build(shellEnv: shell, overrides: [:], bundledTools: nil, appBundle: nil, appPython: nil)
    #expect(none["PATH"] == "/usr/local/bin:/usr/bin:/bin", "no app python: the PATH is the owner's, unchanged")
  }

  /// The owner's own terminal pane is not something the app launched for the agent: its PATH stays the owner's. The global answer
  /// (`BundledPython.current`) is read by every other build, so this is pinned by the source, not by setting it here.
  @Test func theOwnersTerminalPaneAsksForNoAppPython() throws {
    let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .deletingLastPathComponent().appendingPathComponent("Sources/TalosDesktopCore/ShellPane.swift")
    let text = try String(contentsOf: sources, encoding: .utf8)
    #expect(text.contains("overrides: [:], appPython: nil)"), "ShellPane.environment must not take the app's python")
    let e = ShellPane.environment(from: ["PATH": "/usr/bin:/bin", "HOME": "/h"])
    #expect(e["TALOS_PYTHON"] == nil)
  }
}
