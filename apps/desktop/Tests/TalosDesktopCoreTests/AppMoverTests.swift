import Foundation
import Testing
import TalosTestSupport

@testable import TalosDesktopCore

/// A real temp folder standing in for the owner's home: ~/Downloads, ~/Applications and a private Trash. The real disk does every
/// copy, move and rename; only the Trash, the signing team and "is it running" are stood in for (the real Trash is the owner's).
private final class World: @unchecked Sendable {
  let root: String
  let home: String
  let trashDir: String
  var teams: [String: String] = [:]
  var running: Set<String> = []
  var failRename = false
  var failCopy = false
  var failStrip = false
  /// Runs while the download flag is being cleared, between the modes being loosened and being put back.
  var duringStrip: ((String) -> Void)?
  var trashCount = 0
  /// Bundles another user owns (the real owner check reads st_uid; nothing here changes an owner).
  var foreignOwned: Set<String> = []
  /// What the stubbed quit did: the paths it was asked to quit, and whether the app goes away. Nothing real is quit.
  var quitAsked: [String] = []
  var quitWorks = true
  /// What the stubbed question did: how often it was asked, and the answer. No window opens.
  var replaceAsked = 0
  var replaceAnswer = false
  let mineTeam = "TEAM123456"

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
        if self.failStrip { return false }
        self.duringStrip?(args.last ?? "")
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
    s.ownedByMe = { !self.foreignOwned.contains($0) }
    let copy = s.copy
    s.copy = { a, b in
      if self.failCopy { throw CocoaError(.fileWriteOutOfSpace) }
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

  /// Every path the mover hands to the seam, whatever the step.
  private func recording(_ w: World, into seen: Seen) -> AppMover.Seam {
    var s = w.seam()
    let (exists, makeDir, copy, strip, trash, rename, remove, facts, writable) = (s.exists, s.makeDir, s.copy, s.stripQuarantine, s.trash, s.rename, s.remove, s.facts, s.isWritableDir)
    s.exists = { seen.paths.append($0); return exists($0) }
    s.makeDir = { seen.paths.append($0); return makeDir($0) }
    s.copy = { seen.paths.append($0); try copy($0, $1) }
    s.stripQuarantine = { seen.paths.append($0); return strip($0) }
    s.trash = { seen.paths.append($0); seen.trashed.append($0); return trash($0) }
    s.rename = { seen.paths.append($0); try rename($0, $1) }
    s.remove = { seen.paths.append($0); remove($0) }
    s.facts = { seen.paths.append($0); return facts($0) }
    s.isWritableDir = { seen.paths.append($0); return writable($0) }
    return s
  }
  private final class Seen { var paths: [String] = []; var trashed: [String] = [] }

  @Test func aCopyRunFromDownloadsIsCopiedAndLeftThereNotTrashed() throws {
    let w = try World()
    defer { w.cleanUp() }
    let src = try w.app(w.home + "/Downloads/Talos.app", marker: "new")
    let seen = Seen()
    let r = AppMover.move(from: src, home: w.home, seam: recording(w, into: seen), tag: "d1")
    #expect(r == .moved(to: w.home + "/Applications/Talos.app", originalTrashed: false))
    #expect(seen.trashed.isEmpty && w.trashed().isEmpty, "nothing was put in the Trash")
    #expect(w.marker(src) == "new" && w.marker(w.home + "/Applications/Talos.app") == "new", "the download stays, the copy is in place")
  }

  /// A source that is "in /Applications" without touching the real folder: the copy is stood in for, the Trash only records.
  private func fromApplications(writable: Bool, _ w: World, seen: Seen) -> AppMover.Seam {
    var s = w.seam()
    let writableHere = s.isWritableDir
    s.copy = { _, to in try w.app(to, marker: "new") }
    s.isWritableDir = { $0 == "/Applications" ? writable : writableHere($0) }
    s.trash = { seen.trashed.append($0); return w.trashDir + "/x" }
    return s
  }

  @Test func aReadOnlyApplicationsCopyIsLeftWhereItIsAndTheMoveStillSucceeds() throws {
    let w = try World()
    defer { w.cleanUp() }
    let seen = Seen()
    let r = AppMover.move(from: "/Applications/Talos.app", home: w.home, seam: fromApplications(writable: false, w, seen: seen), tag: "s2")
    #expect(r == .moved(to: w.home + "/Applications/Talos.app", originalTrashed: false), "#1422: the copy stays")
    #expect(seen.trashed.isEmpty, "no Trash attempt on a folder the owner can't write")
    #expect(w.marker(w.home + "/Applications/Talos.app") == "new")
  }

  @Test func aHomeApplicationsFolderThatIsALinkToApplicationsIsAlreadyInstalledAndNothingIsCopiedOrRelaunched() throws {
    let w = try World()
    defer { w.cleanUp() }
    let shared = w.root + "/SharedApplications"
    let src = try w.app(shared + "/Talos.app", marker: "only")
    try FileManager.default.createSymbolicLink(atPath: w.home + "/Applications", withDestinationPath: shared)
    let seen = Seen()
    let r = AppMover.move(from: src, home: w.home, seam: recording(w, into: seen), tag: "l1")
    #expect(r == .alreadyInstalled, "R1-4")
    #expect(w.marker(src) == "only" && w.trashed().isEmpty && seen.trashed.isEmpty)
    #expect(!(try FileManager.default.contentsOfDirectory(atPath: shared)).contains { $0.hasPrefix(".Talos-moving") })
  }

  /// Never the advice to drag Talos into the folder that just refused.
  @Test func aFolderThatRefusesNamesWhatWorks() throws {
    let (w, src, _, dir) = try fresh()
    defer { w.cleanUp() }
    for other in ["/Applications", nil] as [String?] {
      var s = w.seam()
      s.isWritableDir = { $0 == other }
      let r = AppMover.move(from: src, home: w.home, seam: s, tag: "n1")
      #expect(r == .noWrite(dir: dir, other: other))
      let c = AppMoveOfferTests.Calls()
      _ = AppMoveOfferTests().run(src, outcome: r, c)
      #expect(c.events == ["report", "stop"] && c.reports[0].1.contains(other ?? "administrator") && !c.reports[0].1.contains("your Applications"))
    }
  }

  @Test func theCopyHasNoDownloadFlagLeftAndAFlagThatCannotBeClearedStopsTheMove() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    w.failStrip = true
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "a2")
    guard case .failed = r else { Issue.record("expected a failure, got \(r)"); return }
    #expect(!FileManager.default.fileExists(atPath: dest) && w.marker(src) == "new", "nothing at the destination, the original kept")
    #expect(w.trashed().isEmpty)
  }

  /// The clean-VM failure: the bundle ships a few files 0444 and macOS refuses to clear the download flag on a file its owner can't write.
  @Test func aReadOnlyFileCarryingTheDownloadFlagMovesAndTheOriginalIsUntouched() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    let rel = "/Contents/Resources/talos-hooks"
    try FileManager.default.createDirectory(atPath: src + rel, withIntermediateDirectories: true)
    let ro = src + rel + "/hook.py"
    try Data("# hook".utf8).write(to: URL(fileURLWithPath: ro))
    // the flag first (a write), then the file goes read-only, as the build leaves it
    try runX(["-w", "com.apple.quarantine", "0083;00000000;Safari;", ro])
    chmod(ro, 0o444)
    chmod(src + rel, 0o755)
    // control: the real tool refuses on the read-only file, so this test fails if the mover stops handling it
    #expect(!(runXOk(["-d", "com.apple.quarantine", ro])), "control: xattr refuses a 0444 file")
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
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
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

  @Test func aFailedCopyLeavesNothingBehind() throws {
    let (w, src, dest, dir) = try fresh()
    defer { w.cleanUp() }
    w.failCopy = true
    guard case .failed = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "a4") else { Issue.record("expected a failure"); return }
    #expect(!FileManager.default.fileExists(atPath: dest))
    #expect(((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []).isEmpty)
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

  // MARK: what is already at the destination (R1-2)

  @Test func aForeignAppCalledTalosIsNeverTouched() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, id: "com.example.talos-lookalike", short: "0.0.1", build: "1", marker: "foreign")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b1") == .kept(at: dest, isTalos: false))
    #expect(w.marker(dest) == "foreign" && w.trashed().isEmpty && w.marker(src) == "new")
  }

  @Test func aNewerTalosIsNeverTouched() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.2.0", build: "200", marker: "newer")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b2") == .kept(at: dest, isTalos: true))
    #expect(w.marker(dest) == "newer" && w.trashed().isEmpty)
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
    let c = AppMoveOfferTests.Calls()
    #expect(AppMoveOfferTests().run("/home/alex/Downloads/Talos.app", outcome: r, c) == .failed(AppMoveCopy.wontQuit(dir)))
    #expect(c.reports.map { $0.1 } == [AppMoveCopy.wontQuit(dir)] && c.events == ["report", "stop"], "said in its own words, then it stops")
    #expect(c.relaunched.isEmpty, "the old one is not opened")
  }

  @Test func aSourceBuiltTalosFromInstallShIsNeverTouchedEvenWhenOlderAndNeverAsked() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", checkout: true, marker: "mine")
    w.replaceAnswer = true
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b4") == .keptOlder(at: dest))
    #expect(w.marker(dest) == "mine" && w.trashed().isEmpty && w.replaceAsked == 0)
  }

  @Test func anOlderTalosSignedByAnotherTeamOrNotSignedIsAskedOnceThenTrashedOnYes() throws {
    for team in ["OTHERTEAM1", nil] as [String?] {
      let (w, src, dest, _) = try fresh()
      defer { w.cleanUp() }
      try w.app(dest, short: "0.1.5", build: "105", team: team, marker: "theirs")
      w.replaceAnswer = true
      #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b5") == .moved(to: dest, originalTrashed: true), Comment(rawValue: String(describing: team)))
      #expect(w.replaceAsked == 1 && w.marker(dest) == "new")
      #expect(w.trashed().compactMap { w.marker(w.trashDir + "/" + $0) }.contains("theirs"))
    }
  }

  @Test func anOlderTalosSignedByAnotherTeamIsKeptAndNeverOpenedOnNo() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", team: "OTHERTEAM1", marker: "theirs")
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b5b")
    #expect(r == .keptOlder(at: dest) && w.replaceAsked == 1)
    #expect(w.marker(dest) == "theirs" && w.trashed().isEmpty && w.quitAsked.isEmpty)
    let c = AppMoveOfferTests.Calls()
    #expect(AppMoveOfferTests().run("/home/alex/Downloads/Talos.app", outcome: r, c) == .kept(dest))
    #expect(c.relaunched.isEmpty && c.reports.count == 1 && c.reports[0].1 == AppMoveCopy.keptOlder, "said, and the old one is not opened")
  }

  @Test func aCopyWithNoSigningTeamOfItsOwnReplacesNothingWithoutAYes() throws {
    let (w, _, dest, _) = try fresh(); defer { w.cleanUp() }
    let src = try w.app(w.home + "/Downloads/Other/Talos.app", team: nil, marker: "new")
    try w.app(dest, short: "0.1.5", build: "105", team: nil, marker: "old")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b6") == .keptOlder(at: dest))
    #expect(w.marker(dest) == "old")
  }

  @Test func anOlderStoppedReleaseTalosOfTheSameTeamGoesToTheTrashAndTheNewOneTakesItsPlace() throws {
    let (w, src, dest, _) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", marker: "old")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "c1") == .moved(to: dest, originalTrashed: true))
    #expect(w.marker(dest) == "new")
    #expect(w.trashed().compactMap { w.marker(w.trashDir + "/" + $0) }.sorted() == ["new", "old"], "the old one is recoverable in the Trash")
  }

  @Test func ifTheFinalRenameFailsAfterTheOldOneWasTrashedItIsPutBackAndSaid() throws {
    let (w, src, dest, dir) = try fresh(); defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", marker: "old")
    w.failRename = true
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "c2")
    guard case .failed(let why) = r else { Issue.record("expected a failure, got \(r)"); return }
    #expect(why.contains("put the older Talos back"), "\(why)")
    #expect(w.marker(dest) == "old", "the owner's Talos is back where it was")
    #expect(w.trashed().isEmpty && w.marker(src) == "new")
    #expect(((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []) == ["Talos.app"], "no hidden half copy")
  }

  @Test func versionsCompareByShortVersionAndTheBuildOnlyBreaksATie() {
    func f(_ s: String?, _ b: String?) -> BundleFacts { BundleFacts(bundleID: AppMover.bundleID, shortVersion: s, buildVersion: b, hasCheckoutStamp: false, team: "T", running: false) }
    #expect(AppVersion.isOlder(f("0.1.9", "109"), than: f("0.1.10", "110")), "0.1.9 is older than 0.1.10, not newer as text would say")
    #expect(!AppVersion.isOlder(f("0.1.8", "108"), than: f("0.1.8", "108")))
    #expect(AppVersion.isOlder(f("0.1.7", "200"), than: f("0.1.8", "108")), "the short version decides; a bigger old build number does not veto")
    #expect(AppVersion.isOlder(f("0.1.11", "5217.88"), than: f("0.1.18", "412")), "#1348: 0.1.11 (build 5217.88) is older than 0.1.18 (build 412)")
    #expect(!AppVersion.isOlder(f("0.1.18", "412"), than: f("0.1.11", "5217.88")))
    #expect(AppVersion.isOlder(f("0.1.8", "107"), than: f("0.1.8", "108")), "equal short versions: the build breaks the tie")
    #expect(!AppVersion.isOlder(f("0.1.8", "109"), than: f("0.1.8", "108")))
    #expect(!AppVersion.isOlder(f("0.1.8", nil), than: f("0.1.8", "108")) && !AppVersion.isOlder(f("0.1.8", "x"), than: f("0.1.8", "108")), "tie with a missing or unreadable build: cannot tell, keep")
    #expect(AppVersion.isOlder(f("0.1.7", nil), than: f("0.1.8", nil)), "a clear short-version gap needs no build")
    #expect(!AppVersion.isOlder(f(nil, "1"), than: f("0.1.8", "108")) && !AppVersion.isOlder(f("beta", "1"), than: f("0.1.8", "108")))
  }

  // MARK: the relaunch script, really run

  @Test(arguments: ["immediate", "stopped", "missing", "held"])
  func theRelaunchScriptWaitsForTheCopy(_ mode: String) throws {
    let w = try World(); defer { w.cleanUp() }
    let tricky = w.root + "/It's a \"Talos\" folder; echo hacked/Talos $(touch pwned).app"
    try FileManager.default.createDirectory(atPath: tricky, withIntermediateDirectories: true)
    let support = try TestTemp.real(w.root) + "/Application Support", log = w.root + "/events"
    let marker = try #require(AppRelaunch.prepare(app: tricky, support: support))
    var st = stat(); #expect(lstat(marker, &st) == 0 && st.st_mode & 0o777 == 0o600)
    let gone = Process()
    gone.executableURL = URL(fileURLWithPath: "/usr/bin/true")
    try gone.run(); gone.waitUntilExit()
    var args = AppRelaunch.arguments(pid: gone.processIdentifier, app: tricky, opener: "start", settle: "0", image: "/Volumes/Talos Installer",
      ejector: "eject", marker: marker, ps: "list", dialog: "alert", poll: "0", grace: 2, limit: 8, retry: "0")
    args[1] = """
      sleep() { wait; }
      start() {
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

  @Test func theRelaunchScriptWaitsWhileThisAppIsStillRunning() throws {
    let w = try World(); defer { w.cleanUp() }
    let log = w.root + "/opened.txt", alive = Process(), p = Process()
    alive.executableURL = URL(fileURLWithPath: "/bin/sleep"); alive.arguments = ["3"]
    try alive.run()
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    var args = AppRelaunch.arguments(pid: alive.processIdentifier, app: log, opener: "/usr/bin/touch", settle: "0")
    args[1] = "sleep() { /bin/sleep 0.005; }\n" + args[1]
    p.arguments = args
    try p.run(); Thread.sleep(forTimeInterval: 0.04)
    #expect(!FileManager.default.fileExists(atPath: log), "nothing is opened while the first Talos still runs")
    alive.terminate(); alive.waitUntilExit(); p.waitUntilExit()
    #expect(FileManager.default.fileExists(atPath: log))
  }
}

@Suite("The move question at launch")
struct AppMoveOfferTests {
  let id = "8A0F1C52-6D2B-4F0E-9B1E-3F5A7C9D2E10"
  final class Calls {
    var asked: [AppLocation.Reason] = []; var moves: [String] = []; var relaunched: [String] = []; var declines = 0
    var reports: [(String, String)] = []; var activated = 0; var moved = false
    /// report and relaunch in the order they happened (the real relaunch ends the process)
    var events: [String] = []
    var alerted: Set<AppMoveOffer.AlertKind> = []
  }

  func run(
    _ path: String, release: Bool = true, declined: Bool = false, answer: Bool = true, other: Bool = false,
    outcome: AppMover.Outcome = .moved(to: "/home/alex/Applications/Talos.app", originalTrashed: true), otherPath: String? = nil,
    facts: @escaping (String) -> BundleFacts? = { _ in nil }, byItself: Bool = false, from: String? = nil, _ c: Calls
  ) -> AppMoveOffer.Result {
    AppMoveOffer.run(
      bundlePath: path, home: "/home/alex", isRelease: release, declinedBefore: declined, otherInstanceRunning: other,
      ask: { c.asked.append($0); return answer }, move: { c.moves.append($0); return outcome }, relaunch: { at, moved in c.relaunched.append(at); c.events.append("relaunch"); c.moved = moved },
      activateOther: { c.activated += 1 }, rememberDecline: { c.declines += 1 },
      report: { c.reports.append(($0, $1)); c.events.append("report") }, otherPath: otherPath, facts: facts,
      alertedBefore: { c.alerted.contains($0) }, rememberAlerted: { c.alerted.insert($0) }, forgetAlerted: { c.alerted = [] }, byItself: byItself,
      startedFrom: from, stop: { c.events.append("stop") })
  }

  private func facts(_ short: String, build: String = "1") -> BundleFacts {
    BundleFacts(bundleID: AppMover.bundleID, shortVersion: short, buildVersion: build, hasCheckoutStamp: false, team: "T", running: true)
  }
  private let dest = "/home/alex/Applications/Talos.app"
  private let mine = "/home/alex/Downloads/Talos.app"

  @Test func waitingForAQuitStopsAsSoonAsTheProcessIsGoneAndGivesUpAtTheLimit() {
    var polls = 0, pauses = 0
    #expect(AppQuitWait.untilGone([7], alive: { _ in polls += 1; return polls <= 3 }, pause: { _ in pauses += 1 }))
    #expect(pauses == 3, "gone after three looks")
    var looks = 0
    #expect(!AppQuitWait.untilGone([7], limit: 1, interval: 0.25, alive: { _ in looks += 1; return true }, pause: { _ in }))
    #expect(looks == 5, "four pauses and a last look")
    #expect(AppQuitWait.limit > QuitPlan.stopLimit, "longer than the old copy's own held quit")
    #expect(AppQuitWait.pidAlive(ProcessInfo.processInfo.processIdentifier))
  }

  @Test func aCopyOpenedFromApplicationsMovesWithoutAskingOrSayingSo() {
    let c = Calls()
    #expect(run("/Applications/Talos.app", c) == .moved("/home/alex/Applications/Talos.app"), "#1422")
    #expect(c.asked.isEmpty && c.declines == 0, "no question: the owner just dragged it there")
    #expect(c.moves == ["/Applications/Talos.app"] && c.relaunched == ["/home/alex/Applications/Talos.app"])
    #expect(c.moved && c.reports.isEmpty && c.events == ["relaunch"], "a move that worked says nothing")
  }

  @Test func aSilentMoveThatIsKeptOrFailedSaysSoOnceNotOnEveryLaunch() {
    let at = "/home/alex/Applications/Talos.app"
    let cases: [AppMover.Outcome] = [.kept(at: at, isTalos: false), .keptOlder(at: at), .noWrite(dir: "/home/alex/Applications", other: nil)]
    for outcome in cases {
      let c = Calls()
      _ = run("/Applications/Talos.app", outcome: outcome, c)
      _ = run("/Applications/Talos.app", outcome: outcome, c)
      #expect(c.reports.count == 1, "R1-2: \(outcome) is said once")
    }
  }

  @Test func yesMovesThenOpensTheNewCopy() {
    let c = Calls()
    #expect(run("/home/alex/Downloads/Talos.app", c) == .moved("/home/alex/Applications/Talos.app"))
    #expect(c.moved && c.asked == [.elsewhere] && c.moves == ["/home/alex/Downloads/Talos.app"] && c.relaunched == ["/home/alex/Applications/Talos.app"])
  }

  @Test func aFirstInstallFromTheDiskImageMovesWithoutAQuestion() {
    let image = "/Volumes/Talos 1.2.3 Installer", temporary = "/private/var/folders/x/T/AppTranslocation/\(id)"
    let mounts: [String: TalosDiskImage.Mount] = [
      image + "/Talos.app": .init(from: "/dev/disk9s1", on: image, readOnly: true),
      temporary + "/d/Talos.app": .init(from: image + "/Talos.app", on: temporary, readOnly: true),
      mine: .init(from: "/dev/disk3s5", on: "/System/Volumes/Data", readOnly: false),
    ]
    for (path, _) in mounts {
      let found = TalosDiskImage.volume(of: path) { mounts[$0] }
      #expect(found == (path == mine ? nil : image))
      let byItself = AppMoveOffer.movesByItself(image: found, firstInstall: true, declinedBefore: false)
      let c = Calls()
      #expect(run(path, answer: false, byItself: byItself, c) == (path == mine ? .declined : .moved(dest)))
      #expect(c.asked.isEmpty == byItself && c.moved == byItself && c.reports.isEmpty)
    }
    let full = Calls()
    _ = run(image + "/Talos.app", outcome: .failed(AppMoveCopy.full), byItself: true, full)
    #expect(full.events == ["report", "stop"], "no setup from the disk image")
    #expect(!AppMoveOffer.isFirstInstall(home: "/home/alex", name: "Talos.app", configPath: "/c") { $0 == "/Applications/Talos.app" })
  }

  @Test func anotherRunningTalosIsBroughtForwardWithNoQuestionAndNoMove() {
    let c = Calls()
    #expect(run("/home/alex/Downloads/Talos.app", other: true, c) == .otherRunning)
    #expect(c.activated == 1 && c.asked.isEmpty && c.moves.isEmpty && c.relaunched.isEmpty)
    // a copy already in the right place never looks for the other one: it is not part of this
    #expect(run("/home/alex/Applications/Talos.app", other: true, Calls()) == .notNeeded)
  }

  @Test func theSameVersionAlreadyInApplicationsOpensWithoutAQuestionAndAnotherOneIsAskedAbout() {
    for at in [dest, "/Applications/Talos.app"] {
      let c = Calls()
      #expect(run(mine, facts: { [at, mine].contains($0) ? facts("0.1.8") : nil }, c) == .kept(at))
      #expect(!c.moved && c.relaunched == [at] && c.asked.isEmpty && c.moves.isEmpty && c.reports.isEmpty)
      let itself = Calls(), temporary = "/private/var/folders/x/T/AppTranslocation/\(id)/d/Talos.app"
      _ = run(temporary, answer: false, facts: { [at, temporary].contains($0) ? facts("0.1.8") : nil }, from: at, itself)
      #expect(itself.relaunched.isEmpty && itself.asked.count == 1, "never opens itself again and again")
      let older = Calls()
      _ = run(mine, facts: { $0 == at ? facts("0.1.7") : $0 == mine ? facts("0.1.8") : nil }, older)
      #expect(older.asked.count == 1 && older.moves == [mine])
    }
  }

  @Test func doNotMoveIsRememberedForARegularCopyAndNeverAskedAgain() {
    let c = Calls()
    #expect(run("/home/alex/Downloads/Talos.app", answer: false, c) == .declined)
    #expect(c.declines == 1 && c.moves.isEmpty && c.relaunched.isEmpty)
    let c2 = Calls()
    #expect(run("/home/alex/Downloads/Talos.app", declined: true, c2) == .declined)
    #expect(c2.asked.isEmpty)
  }

  @Test func aTemporaryCopyIsAskedEveryTimeBecauseItCannotUpdate() {
    let p = "/private/var/folders/xy/abc/T/AppTranslocation/\(id)/d/Talos.app"
    let c = Calls()
    #expect(run(p, declined: true, answer: false, c) == .declined)
    #expect(c.asked == [.temporary] && c.declines == 0)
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
