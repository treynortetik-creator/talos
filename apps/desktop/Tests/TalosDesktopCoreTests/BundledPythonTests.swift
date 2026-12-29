import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore

/// The app's own python: a Mac with no developer tools has only Apple's /usr/bin/python3 stub, which opens the install dialog. The
/// decisions here are pure (copy or keep, where the copy may live, what a launch's environment says); the fake tree stands in for
/// python-build-standalone, and nothing is downloaded.
@Suite("BundledPython")
struct BundledPythonTests {
  @Test func theCopyIsMadeOnFirstRunAndWheneverTheTreeIsNotExactlyTheBundledOneOrIsBroken() {
    #expect(BundledPython.plan(bundledIdentity: nil, installedIdentity: "a", installedRuns: { true }) == .notBundled, "a dev build ships none")
    #expect(BundledPython.plan(bundledIdentity: "a", installedIdentity: nil, installedRuns: { true }) == .copy(.missing))
    #expect(BundledPython.plan(bundledIdentity: "b", installedIdentity: "a", installedRuns: { true }) == .copy(.changed), "any difference: a version, a changed file, an extra .pth")
    #expect(BundledPython.plan(bundledIdentity: "a", installedIdentity: "a", installedRuns: { false }) == .copy(.broken), "the same tree that does not start")
    #expect(BundledPython.plan(bundledIdentity: "a", installedIdentity: "a", installedRuns: { true }) == .keep)
  }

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

  private func walk(_ path: String, uid: UInt32 = 501, _ table: [String: BundledPython.Entry]) -> String? {
    BundledPython.parentProblem(of: path, uid: uid, entry: { table[$0] })
  }

  private let good: [String: BundledPython.Entry] = [
    "/": .init(uid: 0, mode: 0o755), "/Users": .init(uid: 0, mode: 0o755), "/Users/alex": .init(uid: 501, mode: 0o755),
    "/Users/alex/.config": .init(uid: 501, mode: 0o700), "/Users/alex/.config/talos": .init(uid: 501, mode: 0o700),
    "/Users/alex/.config/talos/app": .init(uid: 501, mode: 0o700), "/Users/alex/.config/talos/app/python": .init(uid: 501, mode: 0o700),
  ]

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
}
