import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// The look at the release feed that "Check for Updates" makes before anything else is running: on the same signed file feed as the
/// updater's own tests. The updater here is never started and never ticked (the app before sign-in), automatic updates are off in most
/// of these, there is no agent and no clone.
@Suite("Check for updates: the look at the feed")
struct UpdateProbeTests {
  typealias Rig = AutoUpdaterTests.Rig

  /// The window's What's new button: the tag is the verified manifest's own, and a release that does not verify gives none.
  @Test func aVerifiedNewerReleaseNamesItsNotesAndATamperedOneDoesNot() throws {
    let r = try Rig()
    let seen = AutoUpdaterTests.Box<[ReleaseNotes]>([])
    let tweak: @Sendable (inout AutoUpdater.Hooks) -> Void = { $0.onRelease = { n in seen.edit { $0.append(n) } } }
    let want = ReleaseNotes(version: "1.5.0", tag: "v1.5.0")
    try r.publish(version: "1.5.0")
    let u = r.updater(version: "1.4.0", hooks: tweak)
    _ = u.probe()
    #expect(seen.get() == [want], "the look at the feed")
    u.tick()
    #expect(seen.get() == [want, want], "the full check")
    try r.publish(version: "1.5.0", tamper: true)
    _ = r.updater(version: "1.4.0", hooks: tweak).probe()
    #expect(seen.get().count == 2)
  }

  @Test func aReleaseSignedWithAnUnknownKeyIsUnverified() throws {
    let r = try Rig()
    try r.publish(version: "1.5.0", key: "other")
    #expect(r.updater(version: "1.4.0").probe() == .problem(.unverified))
  }
}
