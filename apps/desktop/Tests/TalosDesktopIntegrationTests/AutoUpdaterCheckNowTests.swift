import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// "Check for Updates", "Update now", the check-now.json request and what the update window is told, on the same real rig as
/// AutoUpdaterTests (a signed file feed, a real git clone, the real apply script).
@Suite("Check for updates: the updater")
struct AutoUpdaterCheckNowTests {
  typealias Rig = AutoUpdaterTests.Rig
  typealias Box = AutoUpdaterTests.Box

  static func requestPath(_ r: Rig) -> String { r.home + "/auto-update/" + CheckNowRequest.fileName }

  static func fresh(_ r: Rig, ageSeconds: Double = 2) -> String {
    #"{"v":1,"action":"check","ts":"\#(ISOTime.string(Date().timeIntervalSince1970 - ageSeconds))"}"#
  }

  /// A link in the folder, or a directory, is never read as the request (it could point at any file of the owner's).
  @Test func aRequestThatIsALinkIsNeverFollowed() throws {
    let r = try Rig()
    try r.publish(version: "1.4.0")
    let u = r.updater()
    u.tick()
    let target = r.root + "/elsewhere.json"
    try Data(Self.fresh(r).utf8).write(to: URL(fileURLWithPath: target))
    try FileManager.default.createDirectory(atPath: r.home + "/auto-update", withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(atPath: Self.requestPath(r), withDestinationPath: target)
    u.tick()
    #expect(r.fetches.get() == 2, "a link is not a request")
    #expect(FileManager.default.fileExists(atPath: target), "what it pointed at is untouched")
  }

  @Test(arguments: [true, false]) func aKeptDownloadGoesOnceTalosIsUpToDateOrSwitchedOff(on: Bool) throws {
    let r = try Rig()
    try r.publish(version: "1.4.0")
    r.on.set(on)
    let u = r.updater()
    try FileManager.default.createDirectory(atPath: u.dir, withIntermediateDirectories: true)
    try r.write(u.retryZip, "zip")
    u.tick()
    #expect(!FileManager.default.fileExists(atPath: u.retryZip))
  }

  /// #1323: Install this update with the setting off fetches and readies this one release; the timer's next look keeps it (it is not
  /// dropped as "switched off"), and the setting itself stays off.
  @Test func switchedOffInstallThisUpdateReadiesThisOneAndTheSettingStaysOff() throws {
    let r = try Rig(); try r.publish()
    r.on.set(false)
    let u = r.updater()
    u.installOnce()
    u.queue.sync {}
    u.tick()
    #expect(u.status == .ready(version: "1.5.0"), "a look while off keeps the update the owner asked for")
    #expect(!r.on.get())
  }

  // MARK: Update now

  /// Switched off while a download waits: it is dropped, and the window offers the release for one install instead of a dead Update now.
  @Test func switchingOffWhileAnUpdateWaitsTakesTheOfferAway() throws {
    let r = try Rig(); try r.publish(); r.busy.set(["main keys"]); let u = r.updater(); u.tick(); r.on.set(false); u.tick(); #expect(u.status == .available(version: "1.5.0"))
    u.installOnce(); u.queue.sync {}; u.tick()
    #expect(u.status != .available(version: "1.5.0") && u.status != .off, "one press starts the install: \(u.status)")
  }

  /// One tick, 30 s on.
  static func step(_ r: Rig, _ u: AutoUpdater) {
    r.clock.edit { $0 += 30 }
    u.tick()
  }

  /// The owner typing (keys in a client, or a message since the last look) still holds an Update now; one quiet look after it goes.
  @Test func updateNowWaitsWhileTheOwnerIsTyping() throws {
    let r = try Rig(); try r.publish()
    r.busy.set(["main keys"])
    let u = r.updater(realSwap: true)
    u.tick(); r.on.set(false); u.updateNow(); u.queue.sync {}  // automatic updates just switched off: the press still counts
    Self.step(r, u)
    Self.step(r, u)
    #expect(r.head() == r.a, "keys in a client hold it")
    r.busy.set([])
    r.owner.set("2026-11-19T22:10:00Z")  // and they wrote
    Self.step(r, u)
    #expect(r.head() == r.a, "that look was not quiet: they wrote since the last one")
    Self.step(r, u)
    #expect(r.head() == r.b, "one quiet look since they wrote: now it prepares")
  }

  @Test func updateNowStillStopsWhenMainCouldNotComeBack() throws {
    let r = try Rig(); try r.publish()
    r.mainCanRestart.set(false)
    let u = r.updater(realSwap: true)
    u.tick()
    u.updateNow()
    u.queue.sync {}
    for _ in 0..<6 { Self.step(r, u) }
    #expect(r.spawns.get().isEmpty && r.head() == r.a)
    #expect(u.status == .failed(line: AutoUpdate.cannotRestartLine, logPath: u.logPathForOwner))
  }

  // MARK: one action

  /// App, clone, packages and agent in one action: the code folder moves to the release's commit and its packages install (prepare),
  /// the app is swapped (without waiting for the relay), and the new app restarts Main onto the release.
  @Test func oneUpdateMovesTheCloneInstallsPackagesSwapsTheAppAndRestartsTheAgent() throws {
    let r = try Rig(); try r.publish()
    let u = r.updater(realSwap: true)
    u.tick()
    u.updateNow()
    u.queue.sync {}
    for _ in 0..<4 { Self.step(r, u) }
    let next = r.runNewApp(healthy: true)
    #expect(r.head() == r.b, "the clone is on the release's commit")
    #expect(r.log().contains("pnpm"), "its packages were installed")
    #expect(r.log().contains("install B --from-release"), "the app was swapped")
    #expect(r.mainRestarts.get().first == r.b, "the agent is cold-restarted onto the release")
    next.tick()
    #expect(next.status == .done(version: "1.5.0"))
  }

  // MARK: the recorded clone

  /// The updater only ever uses the clone its hook names, and never writes a record of any clone itself. An unaccepted one raises the
  /// owner's card; nothing is downloaded or moved until they say yes.
  @Test func theRecordedCloneIsNeverRepointedByTheUpdater() throws {
    let r = try Rig(); try r.publish()
    let record = r.root + "/userhome/Library/Application Support/app.talos.desktop/checkout"
    try FileManager.default.createDirectory(atPath: (record as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try Data("/home/alex/talos-recorded\n".utf8).write(to: URL(fileURLWithPath: record))
    let offers = Box<[String]>([])
    let co = r.checkout
    let u = r.updater(hooks: { h in
      h.checkout = { nil }
      h.unacceptedClone = { co }
      h.offerClone = { c, _ in offers.edit { $0.append(c) } }
    })
    u.tick()
    u.checkNow()
    u.queue.sync {}
    #expect(r.downloads.get() == 0 && r.spawns.get().isEmpty && r.head() == r.a, "nothing moved without the owner's yes")
    #expect(!offers.get().isEmpty && offers.get().allSatisfy { $0 == co })
    #expect(u.status == .needsAllow(version: "1.5.0", clone: co))
    #expect(try String(contentsOfFile: record, encoding: .utf8) == "/home/alex/talos-recorded\n", "the record is as the owner left it")
  }
}
