import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// A Mac with no Apple developer tools. The release's own source tarball is the first-setup route whenever the app has its hash, and
/// on that route nothing runs /usr/bin/git or /usr/bin/python3 (Apple's stubs: each opens "install the command line developer tools").
/// The fake `xcode-select` here fails `-p` and logs `--install`: a run that asks for the tools shows up in `order()`.
@Suite("Auto clone: no developer tools", .serialized, .enabled(if: AutoCloneWorld.git != nil))
struct CloneProvisionerNoGitTests {
  private func noGit(_ w: AutoCloneWorld, _ c: inout CloneProvisioner.Config) {
    w.viaArchive(&c)
    c.findGit = { _ in nil }  // no safe git on this Mac
  }

  @Test func theTarballRouteNeedsNoDeveloperToolsAndNoGit() throws {
    let w = try AutoCloneWorld(clt: false)
    defer { w.cleanUp() }
    let steps = StepLog()
    let r = w.provisioner({ noGit(w, &$0) }).run { s, st in steps.add(s, st) }
    #expect(r == .ok(clone: w.dest), "\(r)")
    #expect(w.order() == [], "Apple's installer was never asked for, and no git ran: \(w.order())")
    #expect(steps.states(.developerTools) == [], "the screen never shows the developer tools step")
    #expect(!FileManager.default.fileExists(atPath: w.home + "/git.log"))
    // the copy says what it is without git: the commit stamped in the signed app, a plain file nobody else can write
    let marker = w.dest + "/" + CloneProvisioner.commitMarker
    #expect(try String(contentsOfFile: marker, encoding: .utf8) == w.tagSha + "\n")
    var st = stat()
    lstat(marker, &st)
    #expect(st.st_mode & 0o222 == 0, "read-only")
    #expect(!FileManager.default.fileExists(atPath: w.dest + "/.git"), "no repository: the bridge treats `.talos-commit` alone as a release")
    #expect(FileManager.default.fileExists(atPath: w.dest + "/install.sh"))
    #expect(!FileManager.default.fileExists(atPath: w.dest + "/assets"))
    #expect(w.leftovers().isEmpty)
  }

  /// Cut short while the packages were added: what lies there is never used, the kept archive only while it is still the sealed one.
  @Test func aSetupThatWasCutShortGoesOnWithoutTheInternetAndNeverUsesAChangedFile() throws {
    let w = try AutoCloneWorld(clt: false)
    defer { w.cleanUp() }
    let (script, app) = (w.dest + "/install.sh", AutoSetup.appFolder(home: w.home))
    let keep = CloneProvisioner.keptArchive(in: app, tag: "mac-v0.1.4")
    guard case .failed(.dependencies, _) = w.provisioner({ noGit(w, &$0); $0.env["STUB_PNPM_FAIL"] = "1" }).run() else { Issue.record("not cut short"); return }
    let sealed = try String(contentsOfFile: script, encoding: .utf8)
    func again() -> (result: CloneProvisioner.Result, madeHere: Bool) {
      w.provisioner({ noGit(w, &$0); $0.startOver = true; $0.sourceBase = TestTemp.fileURL(w.home + "/offline") }).runReportingOrigin()
    }
    try "changed".write(toFile: script, atomically: true, encoding: .utf8)
    try FileManager.default.createDirectory(atPath: w.dest + "/node_modules/planted", withIntermediateDirectories: true)
    let r = again()
    #expect(r.result == .ok(clone: w.dest) && r.madeHere, "\(r)")
    #expect(try String(contentsOfFile: script, encoding: .utf8) == sealed)
    #expect(!FileManager.default.fileExists(atPath: w.dest + "/node_modules/planted") && !FileManager.default.fileExists(atPath: keep))
    let aside = try FileManager.default.contentsOfDirectory(atPath: app).filter { $0.hasPrefix("talos.old-") }
    #expect(aside.count == 1, "the changed copy is kept, beside it")
    // an archive that unpacks well, with one changed file
    try "changed".write(toFile: script, atomically: true, encoding: .utf8)
    #expect(ProcessRunner.run(["/usr/bin/tar", "-czf", keep, "-C", app, "talos"], timeout: 30 * waitScale).ok)
    guard case .failed(.clone, _) = again().result else { Issue.record("a changed archive was used"); return }
  }

  @Test func theInstallersCheckSeesTheAppsPythonFromTheEnvironmentTheProvisionerWasGiven() throws {
    let w = try AutoCloneWorld(clt: false)
    defer { w.cleanUp() }
    let py = w.home + "/app/python/bin/python3.12"
    #expect(w.provisioner({ noGit(w, &$0); $0.env["TALOS_PYTHON"] = py }).run() == .ok(clone: w.dest))
    let log = try String(contentsOfFile: w.home + "/installer.log", encoding: .utf8)
    #expect(log.contains("py=\(py)"), "\(log)")
  }

  @Test func aSafeGitThatIsThereStillGivesTheUpdaterItsCheckoutWithoutAskingForTheTools() throws {
    let w = try AutoCloneWorld(clt: false)  // `xcode-select -p` fails, but a Homebrew-style git exists
    defer { w.cleanUp() }
    let r = w.provisioner({ w.viaArchive(&$0) }).run()  // findGit answers the wrapper whatever it is asked
    #expect(r == .ok(clone: w.dest), "\(r)")
    #expect(!w.order().contains("install"), "\(w.order())")
    #expect(try w.git(["-C", w.dest, "rev-parse", "HEAD"]) == w.tagSha)
  }

  @Test func theGitRouteStillAsksForTheToolsBecauseItCannotWorkWithoutThem() throws {
    let w = try AutoCloneWorld(clt: false)
    defer { w.cleanUp() }
    #expect(w.provisioner().run() == .ok(clone: w.dest))
    #expect(w.order().contains("install"))
  }
}

/// The one rule for a git that is safe to run, which production calls (`CloneProvisioner.findGit`, also behind `HardenedGit.resolve`):
/// Apple's /usr/bin/git only when the developer tools are installed, never as a stub.
@Suite("Safe git")
struct SafeGitTests {
  @Test func theShimSafeRuleUsesGitOnlyWhenTheToolsAreInstalledOrItIsNotAppleSStub() {
    let present: (String) -> Bool = { ["/usr/bin/git", "/opt/homebrew/bin/git"].contains($0) }
    #expect(CloneProvisioner.findGit(cltInstalled: true, isExecutable: { $0 == "/usr/bin/git" }) == "/usr/bin/git")
    #expect(CloneProvisioner.findGit(cltInstalled: false, isExecutable: present) == "/opt/homebrew/bin/git", "the stub is never named")
    #expect(CloneProvisioner.findGit(cltInstalled: false, isExecutable: { $0 == "/usr/bin/git" }) == nil, "only the stub is there: no git")
    #expect(CloneProvisioner.findGit(cltInstalled: true, isExecutable: { _ in false }) == nil)
  }
}
