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
        let p = Process()
        p.executableURL = URL(fileURLWithPath: args[0])
        p.arguments = Array(args.dropFirst())
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return false }
        p.waitUntilExit()
        return p.terminationStatus == 0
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

  @Test func aSourceInsideASubfolderOfDownloadsIsLeftToo() throws {
    let w = try World()
    defer { w.cleanUp() }
    let src = try w.app(w.home + "/Downloads/talos-0.1.8/Talos.app", marker: "new")
    let seen = Seen()
    _ = AppMover.move(from: src, home: w.home, seam: recording(w, into: seen), tag: "d2")
    #expect(seen.trashed.isEmpty && w.marker(src) == "new")
  }

  @Test func aFolderThatOnlyStartsWithTheNameDownloadsIsStillTrashed() throws {
    let w = try World()
    defer { w.cleanUp() }
    let src = try w.app(w.home + "/Downloads-old/Talos.app", marker: "new")
    let seen = Seen()
    let r = AppMover.move(from: src, home: w.home, seam: recording(w, into: seen), tag: "d3")
    #expect(r == .moved(to: w.home + "/Applications/Talos.app", originalTrashed: true) && seen.trashed == [src])
  }

  @Test func aSourceElsewhereIsStillTrashedAfterTheMove() throws {
    let (w, src, _, _) = try fresh()
    defer { w.cleanUp() }
    let seen = Seen()
    _ = AppMover.move(from: src, home: w.home, seam: recording(w, into: seen), tag: "d4")
    #expect(seen.trashed == [src])
  }

  @Test func nothingTouchesTheDownloadsFolderItselfAndNoCodeForTheTidyIsLeft() throws {
    let w = try World()
    defer { w.cleanUp() }
    let src = try w.app(w.home + "/Downloads/Talos.app", marker: "new")
    let seen = Seen()
    _ = AppMover.move(from: src, home: w.home, seam: recording(w, into: seen), tag: "d5")
    #expect(!seen.paths.contains(w.home + "/Downloads"), "the folder itself is never asked about or listed")
    // the tidy that listed the folder after a move is gone from the sources
    let sources = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Sources")
    var offenders: [String] = []
    for case let u as URL in FileManager.default.enumerator(at: sources, includingPropertiesForKeys: nil)! where u.pathExtension == "swift" {
      let text = (try? String(contentsOf: u, encoding: .utf8)) ?? ""
      if ["DownloadTidy", "MoveMarker"].contains(where: text.contains) { offenders.append(u.lastPathComponent) }
    }
    #expect(offenders.isEmpty, "still mentions the tidy: \(offenders)")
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

  @Test func aWritableApplicationsCopyGoesToTheTrashAfterTheMove() throws {
    let w = try World()
    defer { w.cleanUp() }
    let seen = Seen()
    let r = AppMover.move(from: "/Applications/Talos.app", home: w.home, seam: fromApplications(writable: true, w, seen: seen), tag: "s1")
    #expect(r == .moved(to: w.home + "/Applications/Talos.app", originalTrashed: true))
    #expect(seen.trashed == ["/Applications/Talos.app"])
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

  @Test func aWritableApplicationsFolderWithABundleAnotherUserOwnsLeavesTheCopyAndTrashesNothing() throws {
    let w = try World()
    defer { w.cleanUp() }
    w.foreignOwned = ["/Applications/Talos.app"]
    let seen = Seen()
    let r = AppMover.move(from: "/Applications/Talos.app", home: w.home, seam: fromApplications(writable: true, w, seen: seen), tag: "s3")
    #expect(r == .moved(to: w.home + "/Applications/Talos.app", originalTrashed: false), "R1-1: a shared copy is not this user's to trash")
    #expect(seen.trashed.isEmpty)
  }

  @Test func theRealOwnerCheckSaysYesForMyOwnBundleAndNoForAMissingOne() throws {
    let w = try World()
    defer { w.cleanUp() }
    let mine = try w.app(w.root + "/mine/Talos.app")
    let live = AppMover.liveSeam(runTool: { _ in true }, team: { _ in nil }, isRunning: { _ in false })
    #expect(live.ownedByMe(mine))
    #expect(!live.ownedByMe(w.root + "/nothing/Talos.app"))
  }

  @Test func aHomeApplicationsFolderThatIsALinkToApplicationsIsAlreadyInstalledAndNothingIsCopiedOrRelaunched() throws {
    let w = try World()
    defer { w.cleanUp() }
    let shared = w.root + "/SharedApplications"
    let src = try w.app(shared + "/Talos.app", marker: "only")
    try FileManager.default.createDirectory(atPath: w.home, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: w.home + "/Applications", withDestinationPath: shared)
    let seen = Seen()
    let r = AppMover.move(from: src, home: w.home, seam: recording(w, into: seen), tag: "l1")
    #expect(r == .alreadyInstalled, "R1-4")
    #expect(w.marker(src) == "only" && w.trashed().isEmpty && seen.trashed.isEmpty)
    #expect(!(try FileManager.default.contentsOfDirectory(atPath: shared)).contains { $0.hasPrefix(".Talos-moving") })
  }

  @Test func theDestinationIsOnlyTheOwnersApplicationsFolderAndItIsMadeWhenMissing() throws {
    let (w, src, dest, dir) = try fresh()
    defer { w.cleanUp() }
    #expect(!FileManager.default.fileExists(atPath: dir))
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "a1")
    #expect(r == .moved(to: dest, originalTrashed: true))
    #expect(w.marker(dest) == "new")
    #expect(!FileManager.default.fileExists(atPath: dir + "/.Talos-moving-a1.app"), "no hidden half copy is left")
    #expect(!FileManager.default.fileExists(atPath: "/Applications/.Talos-moving-a1.app"), "never /Applications")
    #expect(w.trashed() == ["Talos.app-1"], "the downloaded copy went to the Trash")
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

  @Test func aTranslocatedSourceIsMovedAndItsTemporaryPathIsNotTrashed() throws {
    let w = try World()
    defer { w.cleanUp() }
    let src = try w.app(w.root + "/var/T/AppTranslocation/8A0F1C52-6D2B-4F0E-9B1E-3F5A7C9D2E10/d/Talos.app", marker: "new")
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "a3")
    #expect(r == .moved(to: w.home + "/Applications/Talos.app", originalTrashed: false))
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

  /// A mode that cannot be put back is a failed move, not a success with a writable hook: the copy is deleted.
  @Test func aModeThatCannotBeRestoredFailsTheMoveAndDeletesTheCopy() throws {
    let (w, src, dest, dir) = try fresh()
    defer { w.cleanUp() }
    let ro = src + "/Contents/MacOS/ro.py"
    try Data("x".utf8).write(to: URL(fileURLWithPath: ro))
    chmod(ro, 0o444)
    // the file is swapped out while its mode is loosened, so the mode can't be put back (a real failed restore)
    w.duringStrip = { copy in try? FileManager.default.removeItem(atPath: copy + "/Contents/MacOS/ro.py") }
    let s = w.seam()
    let r = AppMover.move(from: src, home: w.home, seam: s, tag: "p3")
    guard case .failed = r else { Issue.record("expected a failure, got \(r)"); return }
    #expect(!FileManager.default.fileExists(atPath: dest), "nothing at the destination")
    #expect(((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []).isEmpty, "the copy is deleted")
    #expect(FileManager.default.fileExists(atPath: src), "the original is kept")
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

  // MARK: what is already at the destination (R1-2)

  @Test func aForeignAppCalledTalosIsNeverTouched() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    try w.app(dest, id: "com.example.talos-lookalike", short: "0.0.1", build: "1", marker: "foreign")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b1") == .kept(at: dest, isTalos: false))
    #expect(w.marker(dest) == "foreign" && w.trashed().isEmpty && w.marker(src) == "new")
  }

  @Test func aNewerTalosIsNeverTouched() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    try w.app(dest, short: "0.2.0", build: "200", marker: "newer")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b2") == .kept(at: dest, isTalos: true))
    #expect(w.marker(dest) == "newer" && w.trashed().isEmpty)
  }

  @Test func theSameVersionIsNeverTouched() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    try w.app(dest, marker: "same")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b2b") == .kept(at: dest, isTalos: true))
    #expect(w.marker(dest) == "same")
  }

  @Test func aRunningOlderTalosIsQuitThenReplaced() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", marker: "running")
    w.running = [dest]
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b3") == .moved(to: dest, originalTrashed: true))
    #expect(w.quitAsked == [dest] && w.replaceAsked == 0, "same signer: quit, no question")
    #expect(w.marker(dest) == "new" && w.trashed().compactMap { w.marker(w.trashDir + "/" + $0) }.contains("running"))
  }

  @Test func aRunningOlderTalosThatWontQuitIsSaidAndNothingChanges() throws {
    let (w, src, dest, dir) = try fresh()
    defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", marker: "running")
    w.running = [dest]
    w.quitWorks = false
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b3b")
    #expect(r == .wontQuit(dir: dir))
    #expect(w.marker(dest) == "running" && w.trashed().isEmpty && w.marker(src) == "new")
    #expect(((try? FileManager.default.contentsOfDirectory(atPath: dir)) ?? []) == ["Talos.app"], "no half copy")
    let c = AppMoveOfferTests.Calls()
    #expect(AppMoveOfferTests().run("/home/alex/Downloads/Talos.app", outcome: r, c) == .failed(AppMoveCopy.wontQuit(dir)))
    #expect(c.reports.map { $0.1 } == [AppMoveCopy.wontQuit(dir)], "said in its own words, with no advice about dragging")
    #expect(c.relaunched.isEmpty, "the old one is not opened")
  }

  @Test func aSourceBuiltTalosFromInstallShIsNeverTouchedEvenWhenOlderAndNeverAsked() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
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
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", team: "OTHERTEAM1", marker: "theirs")
    let r = AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b5b")
    #expect(r == .keptOlder(at: dest) && w.replaceAsked == 1)
    #expect(w.marker(dest) == "theirs" && w.trashed().isEmpty && w.quitAsked.isEmpty)
    let c = AppMoveOfferTests.Calls()
    #expect(AppMoveOfferTests().run("/home/alex/Downloads/Talos.app", outcome: r, c) == .kept(dest))
    #expect(c.relaunched.isEmpty && c.reports.count == 1 && c.reports[0].1 == AppMoveCopy.keptOlder, "said, and the old one is not opened")
  }

  @Test func aRunningOlderTalosOfAnotherTeamIsAskedBeforeItIsQuit() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", team: "OTHERTEAM1", marker: "theirs")
    w.running = [dest]
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b5c") == .keptOlder(at: dest))
    #expect(w.quitAsked.isEmpty, "a no quits nothing")
    w.replaceAnswer = true
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b5d") == .moved(to: dest, originalTrashed: true))
    #expect(w.quitAsked == [dest])
  }

  @Test func anUnknownVersionIsNeverReplacedNorAsked() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    try w.app(dest, short: "dev", build: "1", team: "OTHERTEAM1", marker: "odd")
    w.running = [dest]
    w.replaceAnswer = true
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b5e") == .kept(at: dest, isTalos: true))
    #expect(w.marker(dest) == "odd" && w.trashed().isEmpty && w.replaceAsked == 0 && w.quitAsked.isEmpty)
  }

  @Test func aCopyWithNoSigningTeamOfItsOwnReplacesNothingWithoutAYes() throws {
    let (w, _, dest, _) = try fresh()
    defer { w.cleanUp() }
    let src = try w.app(w.home + "/Downloads/Other/Talos.app", team: nil, marker: "new")
    try w.app(dest, short: "0.1.5", build: "105", team: nil, marker: "old")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b6") == .keptOlder(at: dest))
    #expect(w.marker(dest) == "old")
  }

  @Test func anUnreadableBundleAtTheDestinationIsLeftAlone() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    try FileManager.default.createDirectory(atPath: dest, withIntermediateDirectories: true)
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "b7") == .kept(at: dest, isTalos: false))
    #expect(FileManager.default.fileExists(atPath: dest) && w.trashed().isEmpty)
  }

  @Test func anOlderStoppedReleaseTalosOfTheSameTeamGoesToTheTrashAndTheNewOneTakesItsPlace() throws {
    let (w, src, dest, _) = try fresh()
    defer { w.cleanUp() }
    try w.app(dest, short: "0.1.5", build: "105", marker: "old")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "c1") == .moved(to: dest, originalTrashed: true))
    #expect(w.marker(dest) == "new")
    #expect(w.trashed().compactMap { w.marker(w.trashDir + "/" + $0) }.sorted() == ["new", "old"], "the old one is recoverable in the Trash")
  }

  @Test func anOlderShortVersionWithAHugeBuildNumberIsStillReplaced() throws {
    let w = try World()
    defer { w.cleanUp() }
    let src = try w.app(w.home + "/Desktop/Talos.app", short: "0.1.18", build: "412", marker: "new")
    let dest = w.home + "/Applications/Talos.app"
    try w.app(dest, short: "0.1.11", build: "5217.88", marker: "old")
    #expect(AppMover.move(from: src, home: w.home, seam: w.seam(), tag: "c3") == .moved(to: dest, originalTrashed: true), "#1348")
    #expect(w.marker(dest) == "new")
  }

  @Test func ifTheFinalRenameFailsAfterTheOldOneWasTrashedItIsPutBackAndSaid() throws {
    let (w, src, dest, dir) = try fresh()
    defer { w.cleanUp() }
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
    #expect(!AppVersion.isOlder(f("0.1.10", "110"), than: f("0.1.9", "109")))
    #expect(!AppVersion.isOlder(f("0.1.8", "108"), than: f("0.1.8", "108")))
    #expect(AppVersion.isOlder(f("0.1.7", "200"), than: f("0.1.8", "108")), "the short version decides; a bigger old build number does not veto")
    #expect(AppVersion.isOlder(f("0.1.11", "5217.88"), than: f("0.1.18", "412")), "#1348: 0.1.11 (build 5217.88) is older than 0.1.18 (build 412)")
    #expect(!AppVersion.isOlder(f("0.1.18", "412"), than: f("0.1.11", "5217.88")))
    #expect(AppVersion.isOlder(f("0.1.8", "107"), than: f("0.1.8", "108")), "equal short versions: the build breaks the tie")
    #expect(!AppVersion.isOlder(f("0.1.8", "109"), than: f("0.1.8", "108")))
    #expect(!AppVersion.isOlder(f("0.1.8", "108"), than: f("0.1.8", "108")), "equal short and equal build: not older")
    #expect(!AppVersion.isOlder(f("0.1.8", nil), than: f("0.1.8", "108")) && !AppVersion.isOlder(f("0.1.8", "x"), than: f("0.1.8", "108")), "tie with a missing or unreadable build: cannot tell, keep")
    #expect(AppVersion.isOlder(f("0.1.7", nil), than: f("0.1.8", nil)), "a clear short-version gap needs no build")
    #expect(!AppVersion.isOlder(f(nil, "1"), than: f("0.1.8", "108")) && !AppVersion.isOlder(f("beta", "1"), than: f("0.1.8", "108")))
  }

  // MARK: the relaunch script, really run

  @Test func theRelaunchScriptOpensAPathWithSpacesAndQuotesExactlyOnce() throws {
    let w = try World()
    defer { w.cleanUp() }
    let tricky = w.root + "/It's a \"Talos\" folder; echo hacked/Talos $(touch pwned).app"
    try FileManager.default.createDirectory(atPath: tricky, withIntermediateDirectories: true)
    let log = w.root + "/opened.txt"
    let opener = w.root + "/fake-open.sh"
    try "#!/bin/sh\nprintf '%s\\n' \"$#\" \"$1\" >> \"\(log)\"\n".write(toFile: opener, atomically: true, encoding: .utf8)
    chmod(opener, 0o755)
    let gone = Process()  // a process that has already ended: the script must not wait for it
    gone.executableURL = URL(fileURLWithPath: "/usr/bin/true")
    try gone.run(); gone.waitUntilExit()
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    p.arguments = AppRelaunch.arguments(pid: gone.processIdentifier, app: tricky, opener: opener, settle: "0")
    try p.run(); p.waitUntilExit()
    #expect(p.terminationStatus == 0)
    #expect(try String(contentsOfFile: log, encoding: .utf8) == "1\n\(tricky)\n", "one argument, the whole path, unchanged")
    #expect(!FileManager.default.fileExists(atPath: w.root + "/pwned") && !FileManager.default.fileExists(atPath: "pwned"), "the path is data, never shell code")
  }

  @Test func theRelaunchScriptWaitsWhileThisAppIsStillRunning() throws {
    let w = try World()
    defer { w.cleanUp() }
    let log = w.root + "/opened.txt"
    let opener = w.root + "/fake-open.sh"
    try "#!/bin/sh\necho \"$1\" >> \"\(log)\"\n".write(toFile: opener, atomically: true, encoding: .utf8)
    chmod(opener, 0o755)
    let alive = Process()
    alive.executableURL = URL(fileURLWithPath: "/bin/sleep")
    alive.arguments = ["3"]
    try alive.run()
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/sh")
    p.arguments = AppRelaunch.arguments(pid: alive.processIdentifier, app: w.root + "/Talos.app", opener: opener, settle: "0")
    try p.run()
    Thread.sleep(forTimeInterval: 0.8)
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
    var reports: [(String, String)] = []; var activated = 0
    /// report and relaunch in the order they happened (the real relaunch ends the process)
    var events: [String] = []
    var alerted: Set<AppMoveOffer.AlertKind> = []
  }

  func run(
    _ path: String, release: Bool = true, declined: Bool = false, answer: Bool = true, other: Bool = false,
    outcome: AppMover.Outcome = .moved(to: "/home/alex/Applications/Talos.app", originalTrashed: true), otherPath: String? = nil,
    facts: @escaping (String) -> BundleFacts? = { _ in nil }, _ c: Calls
  ) -> AppMoveOffer.Result {
    AppMoveOffer.run(
      bundlePath: path, home: "/home/alex", isRelease: release, declinedBefore: declined, otherInstanceRunning: other,
      ask: { c.asked.append($0); return answer }, move: { c.moves.append($0); return outcome }, relaunch: { c.relaunched.append($0); c.events.append("relaunch") },
      activateOther: { c.activated += 1 }, rememberDecline: { c.declines += 1 },
      report: { c.reports.append(($0, $1)); c.events.append("report") }, otherPath: otherPath, facts: facts,
      alertedBefore: { c.alerted.contains($0) }, rememberAlerted: { c.alerted.insert($0) }, forgetAlerted: { c.alerted = [] })
  }

  private func facts(_ short: String, build: String = "1") -> BundleFacts {
    BundleFacts(bundleID: AppMover.bundleID, shortVersion: short, buildVersion: build, hasCheckoutStamp: false, team: "T", running: true)
  }
  private let dest = "/home/alex/Applications/Talos.app"
  private let mine = "/home/alex/Downloads/Talos.app"

  @Test func aRunningOlderCopyAtTheDestinationDoesNotStopTheMoveAndIsNeverBroughtForward() {
    let c = Calls()
    let table = [dest: facts("0.1.5"), mine: facts("0.1.8")]
    let r = run(mine, other: true, otherPath: dest, facts: { table[$0] }, c)
    #expect(r == .moved(dest), "#1373")
    #expect(c.activated == 0 && c.moves == [mine] && c.relaunched == [dest])
  }

  @Test func aRunningOlderCopyWithDoNotMoveIsBroughtForwardAndThisOneQuits() {
    let c = Calls()
    let table = [dest: facts("0.1.5"), mine: facts("0.1.8")]
    #expect(run(mine, declined: true, other: true, otherPath: dest, facts: { table[$0] }, c) == .declined)
    #expect(c.activated == 1 && c.moves.isEmpty && c.relaunched.isEmpty)
    let c2 = Calls()
    #expect(run(mine, answer: false, other: true, otherPath: dest, facts: { table[$0] }, c2) == .declined)
    #expect(c2.activated == 1 && c2.moves.isEmpty)
  }

  @Test func aRunningOlderSourceBuildIsBroughtForwardNeverAskedAndNeverMoved() {
    let c = Calls()
    var old = facts("0.1.5"); old.hasCheckoutStamp = true
    let table = [dest: old, mine: facts("0.1.8")]
    #expect(run(mine, other: true, otherPath: dest, facts: { table[$0] }, c) == .otherRunning)
    #expect(c.activated == 1 && c.asked.isEmpty && c.moves.isEmpty)
  }

  @Test func aRunningOlderCopyThatWontQuitIsSaidThenBroughtForwardAndThisOneQuits() {
    let c = Calls()
    let table = [dest: facts("0.1.5"), mine: facts("0.1.8")]
    #expect(run(mine, other: true, outcome: .wontQuit(dir: "/home/alex/Applications"), otherPath: dest, facts: { table[$0] }, c) == .failed(AppMoveCopy.wontQuit("/home/alex/Applications")))
    #expect(c.reports.map { $0.1 } == [AppMoveCopy.wontQuit("/home/alex/Applications")])
    #expect(c.activated == 1 && c.relaunched.isEmpty)
  }

  @Test func aRunningOlderCopyThatIsReplacedMovesWithNoActivate() {
    let c = Calls()
    let table = [dest: facts("0.1.5"), mine: facts("0.1.8")]
    #expect(run(mine, other: true, otherPath: dest, facts: { table[$0] }, c) == .moved(dest))
    #expect(c.activated == 0 && c.relaunched == [dest])
  }

  @Test func aRunningNewerOrUndatedCopyAtTheDestinationIsStillBroughtForward() {
    for theirs in [facts("0.2.0"), facts("0.1.8"), facts("dev")] {
      let c = Calls()
      let table = [dest: theirs, mine: facts("0.1.8")]
      #expect(run(mine, other: true, otherPath: dest, facts: { table[$0] }, c) == .otherRunning)
      #expect(c.activated == 1 && c.moves.isEmpty && c.asked.isEmpty)
    }
  }

  @Test func aRunningCopyElsewhereIsStillBroughtForwardEvenWhenOlder() {
    let c = Calls()
    let other = "/home/alex/Desktop/Talos.app"
    let table = [other: facts("0.1.5"), mine: facts("0.1.8")]
    #expect(run(mine, other: true, otherPath: other, facts: { table[$0] }, c) == .otherRunning)
    #expect(c.activated == 1 && c.moves.isEmpty)
  }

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

  @Test func theRightPlaceAsksNothingAndMovesNothing() {
    let c = Calls()
    #expect(run("/home/alex/Applications/Talos.app", c) == .notNeeded)
    #expect(c.asked.isEmpty && c.moves.isEmpty)
    #expect(run("/home/alex/Downloads/Talos.app", release: false, c) == .notNeeded)
  }

  @Test func aCopyOpenedFromApplicationsMovesWithoutAskingAndSaysSoInOneLine() {
    let c = Calls()
    #expect(run("/Applications/Talos.app", c) == .moved("/home/alex/Applications/Talos.app"), "#1422")
    #expect(c.asked.isEmpty && c.declines == 0, "no question: the owner just dragged it there")
    #expect(c.moves == ["/Applications/Talos.app"] && c.relaunched == ["/home/alex/Applications/Talos.app"])
    #expect(c.reports.count == 1 && c.reports[0].1 == AppMoveCopy.movedFromSystemFolder)
    #expect(c.events == ["report", "relaunch"], "the one line is said before the relaunch (which exits)")
    #expect(!AppMoveCopy.movedFromSystemFolder.contains("\n") && AppMoveCopy.all.contains(AppMoveCopy.movedFromSystemFolder))
  }

  @Test func anEarlierDoNotMoveDoesNotStopTheSilentMoveFromApplications() {
    let c = Calls()
    #expect(run("/Applications/Talos.app", declined: true, c) == .moved("/home/alex/Applications/Talos.app"), "R1-5")
    #expect(c.moves == ["/Applications/Talos.app"] && c.asked.isEmpty)
    // an ordinary copy with the old decline is still left alone
    #expect(run("/home/alex/Downloads/Talos.app", declined: true, Calls()) == .declined)
  }

  @Test func aSilentMoveThatIsKeptOrFailedSaysSoOnceNotOnEveryLaunch() {
    let at = "/home/alex/Applications/Talos.app"
    let cases: [AppMover.Outcome] = [.kept(at: at, isTalos: false), .keptOlder(at: at), .failed("Talos may not write to /home/alex/Applications.")]
    for outcome in cases {
      let c = Calls()
      _ = run("/Applications/Talos.app", outcome: outcome, c)
      _ = run("/Applications/Talos.app", outcome: outcome, c)
      #expect(c.reports.count == 1, "R1-2: \(outcome) is said once")
    }
  }

  @Test func eachKindOfSilentAlertHasItsOwnMemory() {
    let c = Calls()
    _ = run("/Applications/Talos.app", outcome: .kept(at: "/home/alex/Applications/Talos.app", isTalos: false), c)
    _ = run("/Applications/Talos.app", outcome: .failed("x"), c)
    #expect(c.reports.count == 2 && c.alerted == [.keptOther, .failed])
  }

  @Test func aKeptOlderAnswerIsNotAskedAgainOnTheNextLaunchFromApplications() {
    let c = Calls()
    c.alerted = [.keptOlder]
    #expect(run("/Applications/Talos.app", facts: { $0 == self.dest ? self.facts("0.1.5") : nil }, c) == .declined)
    #expect(c.moves.isEmpty && c.reports.isEmpty)
  }

  @Test func aKeptOlderAnswerStopsMatteringOnceTheOlderCopyIsGone() {
    let c = Calls()
    c.alerted = [.keptOlder]
    #expect(run("/Applications/Talos.app", c) == .moved(dest), "nothing at the destination any more: the move goes ahead")
    #expect(c.moves == ["/Applications/Talos.app"])
  }

  @Test func aMoveThatWorkedSaysALaterFailureAgain() {
    let c = Calls()
    _ = run("/Applications/Talos.app", outcome: .failed("x"), c)
    _ = run("/Applications/Talos.app", c)
    #expect(c.alerted.isEmpty, "the move worked: the once-alerts start afresh")
    _ = run("/Applications/Talos.app", outcome: .failed("y"), c)
    #expect(c.reports.filter { $0.0 == AppMoveCopy.failedTitle }.count == 2)
  }

  @Test func theFailureWordsForACopyInApplicationsDoNotSendTheOwnerToDragItIn() {
    let c = Calls()
    _ = run("/Applications/Talos.app", outcome: .failed("Talos may not write to /home/alex/Applications."), c)
    #expect(c.reports.count == 1 && !c.reports[0].1.contains("drag") && c.reports[0].1.contains("may not write"))
    let c2 = Calls()
    _ = run("/home/alex/Downloads/Talos.app", outcome: .failed("x"), c2)
    #expect(c2.reports[0].1.contains("drag"), "other copies keep the advice and are not remembered")
    _ = run("/home/alex/Downloads/Talos.app", outcome: .failed("x"), c2)
    #expect(c2.reports.count == 2)
  }

  @Test func aLinkedHomeFolderIsNeverRelaunchedIntoItself() throws {
    let w = try World()
    defer { w.cleanUp() }
    let shared = w.root + "/SharedApplications"
    try FileManager.default.createDirectory(atPath: shared + "/Talos.app", withIntermediateDirectories: true)
    try FileManager.default.createDirectory(atPath: w.home, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: w.home + "/Applications", withDestinationPath: shared)
    let c = Calls()
    let linked = w.home + "/Applications/Talos.app"
    // kept at a path that is this very app, reached through the link
    _ = run(shared + "/Talos.app", outcome: .kept(at: linked, isTalos: true), c)
    #expect(c.relaunched.isEmpty && c.reports.isEmpty, "R1-4")
    let c2 = Calls()
    #expect(run(shared + "/Talos.app", outcome: .alreadyInstalled, c2) == .notNeeded)
    #expect(c2.relaunched.isEmpty && c2.reports.isEmpty)
  }

  @Test func aCopyLeftInApplicationsAndOpenedAgainIsNeverOfferedAndNeverAnAlert() {
    let c = Calls()
    // ~/Applications already holds this Talos (the /Applications copy was left because it could not be trashed)
    let r = run("/Applications/Talos.app", outcome: .kept(at: "/home/alex/Applications/Talos.app", isTalos: true), c)
    #expect(r == .kept("/home/alex/Applications/Talos.app"))
    #expect(c.asked.isEmpty && c.reports.isEmpty, "no card and no alert about the copy left behind")
    #expect(c.relaunched == ["/home/alex/Applications/Talos.app"], "the home copy opens")
    // another kind of "kept" is still said: something at the destination that is not Talos
    let c2 = Calls()
    _ = run("/Applications/Talos.app", outcome: .kept(at: "/home/alex/Applications/Talos.app", isTalos: false), c2)
    #expect(c2.reports.map { $0.1 } == [AppMoveCopy.keptOther])
  }

  @Test func aCopyRunFromDownloadsIsStillAskedAndNothingTidiesTheDownloadAfterTheMove() {
    let c = Calls()
    let r = run("/home/alex/Downloads/Talos.app", outcome: .moved(to: "/home/alex/Applications/Talos.app", originalTrashed: false), c)
    #expect(r == .moved("/home/alex/Applications/Talos.app") && c.asked == [.elsewhere])
    #expect(c.reports.isEmpty, "#1286: no 'move the old copy to the Trash?' card, no word about the download")
  }

  @Test func yesMovesThenOpensTheNewCopy() {
    let c = Calls()
    #expect(run("/home/alex/Downloads/Talos.app", c) == .moved("/home/alex/Applications/Talos.app"))
    #expect(c.asked == [.elsewhere] && c.moves == ["/home/alex/Downloads/Talos.app"] && c.relaunched == ["/home/alex/Applications/Talos.app"])
  }

  @Test func anotherRunningTalosIsBroughtForwardWithNoQuestionAndNoMove() {
    let c = Calls()
    #expect(run("/home/alex/Downloads/Talos.app", other: true, c) == .otherRunning)
    #expect(c.activated == 1 && c.asked.isEmpty && c.moves.isEmpty && c.relaunched.isEmpty)
    // a copy already in the right place never looks for the other one: it is not part of this
    #expect(run("/home/alex/Applications/Talos.app", other: true, Calls()) == .notNeeded)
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

  @Test func aFailedMoveIsReportedAndNothingRelaunches() {
    let c = Calls()
    #expect(run("/home/alex/Downloads/Talos.app", outcome: .failed("Talos may not write to /home/alex/Applications."), c) == .failed("Talos may not write to /home/alex/Applications."))
    #expect(c.reports.count == 1 && c.reports[0].0 == AppMoveCopy.failedTitle && c.reports[0].1.contains("may not write") && c.relaunched.isEmpty)
  }

  @Test func aTalosAlreadyThereIsLeftAloneSaidPlainlyAndUsed() {
    let c = Calls()
    let at = "/home/alex/Applications/Talos.app"
    #expect(run("/home/alex/Downloads/Talos.app", outcome: .kept(at: at, isTalos: true), c) == .kept(at))
    #expect(c.reports.map { $0.1 } == ["There's already a Talos in your Applications folder. Talos will keep using that one."])
    #expect(c.relaunched == [at], "the one that is there is the one that opens")
  }

  @Test func anOlderKeptCopyIsSaidAndNeverOpened() {
    let c = Calls()
    let at = "/home/alex/Applications/Talos.app"
    #expect(run("/home/alex/Downloads/Talos.app", outcome: .keptOlder(at: at), c) == .kept(at))
    #expect(c.reports.map { $0.1 } == [AppMoveCopy.keptOlder] && c.relaunched.isEmpty)
  }

  @Test func aForeignAppThereIsLeftAloneAndNeverOpenedAsIfItWereTalos() {
    let c = Calls()
    #expect(run("/home/alex/Downloads/Talos.app", outcome: .kept(at: "/home/alex/Applications/Talos.app", isTalos: false), c) == .kept("/home/alex/Applications/Talos.app"))
    #expect(c.relaunched.isEmpty && c.reports.count == 1)
  }

  @Test func theQuestionsWordsAreAllPlain() {
    for s in AppMoveCopy.all + [AppMoveCopy.failed("x")] { #expect(OnboardingCopy.forbiddenWords(in: s).isEmpty, Comment(rawValue: s)) }
    #expect(AppMoveCopy.move == "Move to Applications folder" && AppMoveCopy.doNotMove == "Do Not Move")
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
