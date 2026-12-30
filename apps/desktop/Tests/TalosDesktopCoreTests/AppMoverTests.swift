import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore

/// A real temp folder standing in for the owner's home: ~/Downloads, ~/Applications and a private Trash. The real disk does every
/// copy, move and rename; only the Trash, the signing team and "is it running" are stood in for (the real Trash is the owner's).
private final class World: @unchecked Sendable {
  let root: String, home: String, trashDir: String
  var teams: [String: String] = [:]
  var running: Set<String> = []
  var failRename = false, trashCount = 0
  /// What the stubbed quit did: the paths it was asked to quit, and whether the app goes away. Nothing real is quit.
  var quitAsked: [String] = [], quitWorks = true
  /// What the stubbed question did: how often it was asked, and the answer. No window opens.
  var replaceAsked = 0, replaceAnswer = false

  init() throws {
    root = ((TestTemp.base as NSString).appendingPathComponent("talos-mover-" + UUID().uuidString.prefix(8)) as NSString).standardizingPath
    home = root + "/home/alex"
    trashDir = root + "/Trash"
    for d in [home + "/Downloads", trashDir] { try FileManager.default.createDirectory(atPath: d, withIntermediateDirectories: true) }
  }
  func cleanUp() { try? FileManager.default.removeItem(atPath: root) }

  @discardableResult
  func app(
    _ path: String, id: String? = AppMover.bundleID, short: String = "0.1.8", build: String = "108", checkout: Bool = false, team: String? = "TEAM123456",
    marker: String = "x"
  ) throws -> String {
    try FileManager.default.createDirectory(atPath: path + "/Contents/MacOS", withIntermediateDirectories: true)
    var d: [String: Any] = ["CFBundleShortVersionString": short, "CFBundleVersion": build]
    if let id { d["CFBundleIdentifier"] = id }
    if checkout { d["TalosCheckout"] = "/home/alex/talos-app" }
    try (d as NSDictionary).write(to: URL(fileURLWithPath: path + "/Contents/Info.plist"))
    try Data(marker.utf8).write(to: URL(fileURLWithPath: path + "/Contents/MacOS/marker"))
    teams[path] = team
    return path
  }

  func marker(_ path: String) -> String? { (try? String(contentsOfFile: path + "/Contents/MacOS/marker", encoding: .utf8)) }
  func trashed() -> [String] { ((try? FileManager.default.contentsOfDirectory(atPath: trashDir)) ?? []).sorted() }

  func seam() -> AppMover.Seam {
    var s = AppMover.liveSeam(
      runTool: { args in
        return runTool(args[0], Array(args.dropFirst()))
      },
      team: { self.teams[$0] ?? self.teams[($0 as NSString).standardizingPath] }, isRunning: { self.running.contains($0) },
      trash: { p in
        self.trashCount += 1
        let to = self.trashDir + "/\((p as NSString).lastPathComponent)-\(self.trashCount)"
        return (try? FileManager.default.moveItem(atPath: p, toPath: to)) != nil ? to : nil
      })
    s.terminate = { p in
      self.quitAsked.append(p)
      if self.quitWorks { self.running.remove(p) }
      return self.quitWorks
    }
    s.confirmReplace = { self.replaceAsked += 1; return self.replaceAnswer }
    s.ownedByMe = { _ in true }
    let copy = s.copy
    s.copy = { a, b in
      try copy(a, b)
      self.teams[b] = self.teams[a]
    }
    let rename = s.rename
    s.rename = { a, b in
      if self.failRename { throw CocoaError(.fileWriteNoPermission) }
      try rename(a, b)
      self.teams[b] = self.teams[a]
    }
    return s
  }
}

@Suite("Move Talos to ~/Applications", .serialized)
struct AppMoverTests {
  /// The new copy is 0.1.8; the destination's is what each test sets.
  private func fresh() throws -> (World, String, String, String) {
    let w = try World()
    let src = try w.app(w.home + "/Desktop/Talos.app", marker: "new")
    let dest = w.home + "/Applications/Talos.app"
    return (w, src, dest, w.home + "/Applications")
  }

  /// The clean-VM failure: the bundle ships a few files 0444 and macOS refuses to clear the download flag on a file its owner can't write.
  @Test func aReadOnlyFileCarryingTheDownloadFlagMovesAndTheOriginalIsUntouched() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    let rel = "/Contents/Resources/talos-hooks"
    try FileManager.default.createDirectory(atPath: src + rel, withIntermediateDirectories: true)
    let ro = src + rel + "/hook.py"
    try Data("# hook".utf8).write(to: URL(fileURLWithPath: ro))
    // the flag first (a write), then the file goes read-only, as the build leaves it
    try runX(["-w", "com.apple.quarantine", "0083;00000000;Safari;", ro])
    chmod(ro, 0o444)
    chmod(src + rel, 0o755)
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "p1")
    #expect(r == .moved(to: dest, originalTrashed: true))
    let moved = dest + rel + "/hook.py"
    #expect(!runXOk(["-p", "com.apple.quarantine", moved]), "the copy has no download flag")
    var st = stat(); stat(moved, &st)
    #expect(st.st_mode & 0o777 == 0o444, "the mode is put back: the app refuses a writable hook")
    // the original went to the Trash whole: its flag and mode are as they were
    let trashed = w.trashDir + "/Talos.app-1" + rel + "/hook.py"
    var ost = stat(); stat(trashed, &ost)
    #expect(ost.st_mode & 0o777 == 0o444 && runXOk(["-p", "com.apple.quarantine", trashed]), "the original is untouched")
  }

  /// Signing stays intact: a real ad hoc signed bundle with a read-only resource still verifies, deep and strict, after the move.
  @Test func aSignedBundleStillVerifiesAfterTheMove() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try FileManager.default.createDirectory(atPath: src + "/Contents/Resources", withIntermediateDirectories: true)
    let ro = src + "/Contents/Resources/claude-install.sh"
    try Data("#!/bin/sh\n".utf8).write(to: URL(fileURLWithPath: ro))
    let exe = src + "/Contents/MacOS/Talos"
    try FileManager.default.copyItem(atPath: "/usr/bin/true", toPath: exe)
    var d = try #require(PropertyListSerialization.propertyList(from: Data(contentsOf: URL(fileURLWithPath: src + "/Contents/Info.plist")), format: nil) as? [String: Any])
    d["CFBundleExecutable"] = "Talos"
    try (d as NSDictionary).write(to: URL(fileURLWithPath: src + "/Contents/Info.plist"))
    try FileManager.default.removeItem(atPath: src + "/Contents/MacOS/marker")
    chmod(ro, 0o444)
    guard runTool("/usr/bin/codesign", ["--force", "--sign", "-", src]) else { Issue.record("could not sign the fixture"); return }
    #expect(runTool("/usr/bin/codesign", ["--verify", "--deep", "--strict", src]), "control: the fixture verifies")
    try runX(["-w", "com.apple.quarantine", "0083;00000000;Safari;", exe])
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "p2")
    #expect(r == .moved(to: dest, originalTrashed: true))
    #expect(runTool("/usr/bin/codesign", ["--verify", "--deep", "--strict", dest]), "the copy still verifies")
  }

  /// Talos was started twice and the other one was quicker: its copy stays, and no half one is left.
  @Test func aCopyThatArrivesMeanwhileIsKept() throws {
    let (w, src, dest, dir) = try fresh(); defer { w.cleanUp() }
    var s = w.seam()
    let copy = s.copy
    s.copy = { a, b in try copy(a, b); try w.app(dest, marker: "first") }
    #expect(AppMover.move(from: src, home: w.home, seam: s, tag: "r1") == .kept(at: dest, isTalos: true))
    #expect(w.marker(dest) == "first" && w.trashed().isEmpty)
    #expect(try FileManager.default.contentsOfDirectory(atPath: dir) == ["Talos.app"])
  }

  @Test func aNewerTalosIsNeverTouched() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.2.0", build: "200", marker: "newer")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b2") == .kept(at: dest, isTalos: true))
    #expect(w.marker(dest) == "newer" && w.trashed().isEmpty)
  }

  /// A Mac's apps were copied from an Apple-chip Mac to an Intel one: the Talos among them can't start there.
  @Test(arguments: ["0.1.8", "0.2.0"]) func onAnIntelMacACopyWithoutIntelCodeIsReplacedWhateverItsVersion(_ version: String) throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: version, marker: "apple chip")
    #expect(runTool("/usr/bin/lipo", ["/usr/bin/true", "-thin", "arm64e", "-output", dest + "/Contents/MacOS/Talos"]))
    var s = w.seam(); s.facts = { BundleFacts.read(path: $0, team: w.teams[$0], running: false, onIntelMac: true) }
    let r = AppMoveOffer.run(
      bundlePath: src, home: w.home, isRelease: true, declinedBefore: false, otherInstanceRunning: false, ask: { _ in true },
      move: { AppMover.move(from: $0, home: w.home, seam: s, tag: "i1") }, relaunch: { _, moved in #expect(moved) }, activateOther: {},
      rememberDecline: {}, report: { _, _ in }, facts: s.facts)
    #expect(r == .moved(dest) && w.marker(dest) == "new" && w.replaceAsked == 0)
  }

  @Test func aRunningOlderTalosIsQuitThenReplaced() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", marker: "running")
    w.running = [dest]
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b3") == .moved(to: dest, originalTrashed: true))
    #expect(w.quitAsked == [dest] && w.replaceAsked == 0, "same signer: quit, no question")
    #expect(w.marker(dest) == "new" && w.trashed().compactMap { w.marker(w.trashDir + "/" + $0) }.contains("running"))
  }

  @Test func aRunningOlderTalosThatWontQuitIsSaidAndNothingChanges() throws {
    let (w, src, dest, dir) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", marker: "running")
    w.running = [dest]
    w.quitWorks = false
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b3b")
    #expect(r == .wontQuit(dir: dir))
    #expect(w.marker(dest) == "running" && w.trashed().isEmpty && w.marker(src) == "new")
    #expect(((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []) == ["Talos.app"], "no half copy")
  }

  @Test func aSourceBuiltTalosFromInstallShIsNeverTouchedEvenWhenOlderAndNeverAsked() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", checkout: true, marker: "mine")
    w.replaceAnswer = true
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b4") == .keptOlder(at: dest))
    #expect(w.marker(dest) == "mine" && w.trashed().isEmpty && w.replaceAsked == 0)
  }

  @Test func anOlderTalosSignedByAnotherTeamIsKeptAndNeverOpenedOnNo() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", team: "OTHERTEAM1", marker: "theirs")
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b5b")
    #expect(r == .keptOlder(at: dest) && w.replaceAsked == 1)
    #expect(w.marker(dest) == "theirs" && w.trashed().isEmpty && w.quitAsked.isEmpty)
    let offer = AppMoveOffer.run(
      bundlePath: "/home/alex/Downloads/Talos.app", home: "/home/alex", isRelease: true, declinedBefore: false,
      otherInstanceRunning: false, ask: { _ in true }, move: { _ in r },
      relaunch: { _, _ in Issue.record("Opened the refused copy") }, activateOther: {}, rememberDecline: {}, report: { _, _ in })
    #expect(offer == .kept(dest))
  }

  @Test func aCopyInApplicationsThatMayNotMoveSaysWhoCanHelp() {
    var said = ""
    _ = AppMoveOffer.run(
      bundlePath: "/Applications/Talos.app", home: "/home/alex", isRelease: true, declinedBefore: false, otherInstanceRunning: false, ask: { _ in true },
      move: { _ in .noWrite(dir: "/home/alex/Applications", other: "/Applications") }, relaunch: { _, _ in }, activateOther: {}, rememberDecline: {}, report: { said = $1 })
    #expect(said.contains("administrator") && !said.contains("into /Applications instead"))
  }

  @Test func aFailedFinalRenameRestoresTheOldCopy() throws {
    let (w, src, dest, dir) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", marker: "old")
    w.failRename = true
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "c2")
    guard case .failed = r else { Issue.record("expected a failure, got \(r)"); return }
    #expect(w.marker(dest) == "old", "the owner's Talos is back where it was")
    #expect(w.trashed().isEmpty && w.marker(src) == "new")
    #expect(((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []) == ["Talos.app"], "no hidden half copy")
  }

  @Test func versionsCompareByShortVersionAndTheBuildOnlyBreaksATie() {
    func f(_ s: String?, _ b: String?) -> BundleFacts { BundleFacts(bundleID: AppMover.bundleID, shortVersion: s, buildVersion: b, hasCheckoutStamp: false, team: "T", running: false) }
    #expect(AppVersion.isOlder(f("0.1.9", "109"), than: f("0.1.10", "110")), "0.1.9 is older than 0.1.10, not newer as text would say")
    #expect(AppVersion.isOlder(f("0.1.11", "5217.88"), than: f("0.1.18", "412")), "#1348: 0.1.11 (build 5217.88) is older than 0.1.18 (build 412)")
    #expect(AppVersion.isOlder(f("0.1.8", "107"), than: f("0.1.8", "108")), "equal short versions: the build breaks the tie")
    #expect(!AppVersion.isOlder(f("0.1.8", nil), than: f("0.1.8", "108")) && !AppVersion.isOlder(f("0.1.8", "x"), than: f("0.1.8", "108")), "tie with a missing or unreadable build: cannot tell, keep")
    #expect(!AppVersion.isOlder(f(nil, "1"), than: f("0.1.8", "108")) && !AppVersion.isOlder(f("beta", "1"), than: f("0.1.8", "108")))
  }

  @Test(arguments: ["immediate", "stopped", "missing", "held"])
  func theRelaunchScriptWaitsForTheCopy(_ mode: String) throws {
    let w = try World(); defer { w.cleanUp() }
    let tricky = w.root + "/It's a \"Talos\" folder; echo hacked/Talos $(touch pwned).app"
    try FileManager.default.createDirectory(atPath: tricky, withIntermediateDirectories: true)
    let support = try TestTemp.real(w.root) + "/Application Support", log = w.root + "/events"
    let marker = try #require(AppRelaunch.prepare(app: tricky, support: support))
    var st = stat(); #expect(lstat(marker, &st) == 0 && st.st_mode & 0o777 == 0o600)
    var args = AppRelaunch.arguments(pid: 999999, app: tricky, opener: "start", settle: "0", image: "/Volumes/Talos Installer",
      ejector: "eject", marker: marker, ps: "list", dialog: "alert", poll: "0", grace: 2, limit: 8, retry: "0")
    args[1] = """
      kill() {
        if [ "$2" = 999999 ]; then [ "$tries" = 0 ]; else command kill "$@"; fi
      }
      sleep() { wait; }
      start() {
        [ "$tries" -gt 0 ] || echo premature >> "$log"
        printf '%s:%s:%s\\n' "$elapsed" "$#" "$1" >> "$log"
        case "$mode:$attempts" in immediate:1|stopped:2) /bin/rm "$marker";; esac
      }
      list() {
        echo "$app/Contents/MacOS/Talos-helper"
        case "$mode:$attempts:$elapsed" in stopped:1:0|held:1:*) echo "$app/Contents/MacOS/Talos";; esac
      }
      alert() { echo alert >> "$log"; }
      eject() { wait; if [ -f "$marker" ]; then echo "$elapsed" >> "$log"; fi; echo "$*" >> "$log"; }
      """ + "\n" + args[1]
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sh"); p.arguments = args
    p.environment = ProcessInfo.processInfo.environment.merging(["mode": mode, "log": log]) { _, new in new }
    try p.run(); p.waitUntilExit()
    #expect(p.terminationStatus == 0)
    let opened = ":1:\(tricky)\n"
    let extra = ["stopped": "1" + opened, "missing": "2" + opened + "4" + opened + "alert\n6\n", "held": "8\n"]
    let events = try String(contentsOfFile: log, encoding: .utf8)
    #expect(events == "0" + opened + (extra[mode] ?? "") + "detach /Volumes/Talos Installer -quiet\n")
    #expect(!FileManager.default.fileExists(atPath: w.root + "/pwned") && !FileManager.default.fileExists(atPath: "pwned"), "the path is data, never shell code")
    AppRelaunch.launched(app: tricky, support: support)
    #expect(!FileManager.default.fileExists(atPath: marker))
    try FileManager.default.createSymbolicLink(atPath: marker, withDestinationPath: log)
    #expect(AppRelaunch.prepare(app: tricky, support: support) == nil)
    AppRelaunch.launched(app: tricky, support: support)
    #expect(try String(contentsOfFile: log, encoding: .utf8) == events)
  }
}

private func runTool(_ exe: String, _ args: [String]) -> Bool {
  let p = Process()
  p.executableURL = URL(fileURLWithPath: exe)
  p.arguments = args
  p.standardOutput = FileHandle.nullDevice
  p.standardError = FileHandle.nullDevice
  do { try p.run() } catch { return false }
  p.waitUntilExit()
  return p.terminationStatus == 0
}
private func runXOk(_ args: [String]) -> Bool { runTool("/usr/bin/xattr", args) }
private func runX(_ args: [String]) throws {
  struct Failed: Error {}
  if !runXOk(args) { throw Failed() }
}
