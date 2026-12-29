import Foundation
import Testing
import TalosDesktopCore
import TalosTestSupport

@testable import TalosSupervisor

/// Update now: what the window says while it waits, the draft it keeps, and the automatic path that still waits on a draft. The same
/// real rig as AutoUpdaterCheckNowTests (a signed file feed, a real clone, the real apply script).
@Suite("Update now: why it waits and the draft")
struct ForcedUpdateWaitTests {
  typealias Rig = AutoUpdaterTests.Rig
  typealias Box = AutoUpdaterTests.Box

  static func step(_ r: Rig, _ u: AutoUpdater) { AutoUpdaterCheckNowTests.step(r, u) }

  /// What the hooks were asked to do about the draft.
  final class Drafts: @unchecked Sendable {
    let plan = Box<UpdateStatus.DraftPlan>(.keep)
    let keepAnswer = Box<UpdateStatus.DraftPlan>(.keep)
    let kept = Box(0)
    let keptFor = Box<[String]>([])
  }

  static func ready(_ r: Rig, _ d: Drafts, real: Bool = true) throws -> AutoUpdater {
    try r.publish()
    let u = r.updater(
      realSwap: real,
      hooks: { h in
        h.draftPlan = { d.plan.get() }
        h.keepDraft = { version in
          d.keptFor.edit { $0.append(version) }
          d.kept.edit { $0 += 1 }
          return d.keepAnswer.get()
        }
      })
    u.tick()
    #expect(u.status.pendingVersion == "1.5.0")
    return u
  }

  // MARK: Update now overrides a draft

  @Test func updateNowWithADraftDoesNotWaitOnItSavesItAndGoes() throws {
    let r = try Rig()
    let d = Drafts()
    r.busy.set([UpdateWaitReason.mainDraft.logToken, "main running"])  // unsent text in Main's box, and a turn running (#1827: it holds nothing)
    let u = try Self.ready(r, d)
    u.updateNow()
    u.queue.sync {}
    for _ in 0..<6 { Self.step(r, u) }
    #expect(r.spawns.get().count == 1, "the draft did not hold the update: \(u.status)")
    #expect(d.kept.get() == 1, "the draft was saved once, right before the swap")
    #expect(d.keptFor.get() == ["1.5.0"], "bound to the version it is saved for")
  }

  @Test func aDraftThatCannotBeKeptIsSaidBeforehandAndTheUpdateStillGoesAndTheOwnerIsToldAfterToo() throws {
    let r = try Rig()
    let d = Drafts()
    d.plan.set(.cannotKeep)
    d.keepAnswer.set(.cannotKeep)
    r.busy.set([UpdateWaitReason.mainDraft.logToken, "main keys"])
    let u = try Self.ready(r, d)
    u.updateNow()
    u.queue.sync {}
    #expect(u.status == .waitingForTurn(version: "1.5.0", why: ["main keys"], draft: .cannotKeep))
    #expect(u.status.words.detail.contains("couldn\u{2019}t keep a copy of your unsent text"))
    r.busy.set([UpdateWaitReason.mainDraft.logToken])
    for _ in 0..<6 { Self.step(r, u) }
    #expect(r.spawns.get().count == 1, "still updates")
    #expect(r.posts.get().contains(AutoUpdate.draftLostLine), "and says the text is gone")
  }

  @Test func theAutomaticPathStillWaitsOnADraftAndSavesNothing() throws {
    let r = try Rig()
    let d = Drafts()
    r.busy.set([UpdateWaitReason.mainDraft.logToken])
    let u = try Self.ready(r, d)  // no Update now
    for _ in 0..<12 { Self.step(r, u) }
    #expect(r.spawns.get().isEmpty && d.kept.get() == 0)
    #expect(!r.posts.get().contains(AutoUpdate.noticeLine("1.5.0")), "no notice while a draft is there")
    if case .waitingForQuiet = u.status {} else { Issue.record("expected waiting for a quiet moment, got \(u.status)") }
  }

  // MARK: an update that settles shows or drops the copy (R1-2)

  final class Settled: @unchecked Sendable {
    let calls = Box<[String]>([])
  }

  @Test func anUnhealthyUpdateThatRollsBackOffersTheCopyBecauseMainWasRestarted() throws {
    let r = try Rig()
    try r.publish()
    let u = r.updater(realSwap: true)
    u.tick()
    u.updateNow()
    u.queue.sync {}
    for _ in 0..<4 { Self.step(r, u) }
    let s = Settled()
    _ = r.runNewApp(healthy: false, hooks: { h in h.draftSettled = { v, o in s.calls.edit { $0.append("\(v):\(o)") } } })
    #expect(s.calls.get() == ["1.5.0:triedAndFailed"], "offered once, after the rollback: \(s.calls.get()) \(r.audit())")
  }
}
