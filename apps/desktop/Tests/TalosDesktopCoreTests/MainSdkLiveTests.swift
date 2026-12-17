import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("The SDK host's live file and the app's pane file")
struct MainSdkLiveTests {
  private let now: Double = 1_800_000_000_000
  private func file(pid: Int = 4242, at: Double) -> Data { Data(#"{"pid":\#(pid),"at":\#(Int64(at))}"#.utf8) }
  private let yes: (Int32) -> Bool = { _ in true }
  private let no: (Int32) -> Bool = { _ in false }

  @Test func noFileIsGone() { #expect(!MainSdkLive.running(nil, nowMs: now, alive: yes)) }
  @Test func badJsonIsGone() {
    for text in ["not json", "[1]", #"{"at":1800000000000}"#, #"{"pid":4242}"#, #"{"pid":"4242","at":1800000000000}"#, #"{"pid":0,"at":1800000000000}"#,
      #"{"pid":true,"at":1800000000000}"#]
    {
      #expect(!MainSdkLive.running(Data(text.utf8), nowMs: now, alive: yes), Comment(rawValue: text))
    }
  }
  @Test func freshWithALivePidIsRunning() {
    #expect(MainSdkLive.running(file(at: now - 1_000), nowMs: now, alive: yes))
    #expect(MainSdkLive.running(file(at: now - 89_000), nowMs: now, alive: yes))
  }
  @Test func freshWithADeadPidIsGone() { #expect(!MainSdkLive.running(file(at: now - 1_000), nowMs: now, alive: no)) }
  @Test func staleWithALivePidWaitsForARewriteBeforeItIsGone() {
    let stale = file(at: now - 600_000)
    let first = MainSdkLive.look(stale, nowMs: now, staleSince: nil, monoNow: 1_000, alive: yes)
    #expect(first.running && first.staleSince == 1_000, "the first look at a stale file starts the wait: \(first)")
    let later = MainSdkLive.look(stale, nowMs: now + 119_000, staleSince: first.staleSince, staleAt: first.staleAt, monoNow: 1_119, alive: yes)
    #expect(later.running && later.staleSince == 1_000, "119 s of the app's own clock: still waiting")
    let over = MainSdkLive.look(stale, nowMs: now + 120_000, staleSince: first.staleSince, staleAt: first.staleAt, monoNow: 1_120, alive: yes)
    #expect(!over.running, "120 s with no rewrite: a reused pid")
  }
  @Test func anOldWaitNeverCarriesOverToANewStaleStamp() {
    // a wait ran out on one stale stamp; the bridge wrote again, then the Mac slept and the new stamp is stale too
    let old = file(at: now - 600_000)
    let first = MainSdkLive.look(old, nowMs: now, staleSince: nil, monoNow: 1_000, alive: yes)
    let over = MainSdkLive.look(old, nowMs: now + 130_000, staleSince: first.staleSince, staleAt: first.staleAt, monoNow: 1_130, alive: yes)
    #expect(!over.running, "the old stamp's wait ran out")
    let newer = file(at: now + 200_000)
    let after = MainSdkLive.look(newer, nowMs: now + 4_000_000, staleSince: over.staleSince, staleAt: over.staleAt, monoNow: 5_000, alive: yes)
    #expect(after.running && after.staleSince == 5_000, "a new stamp starts its own wait: a live SDK Main is not read as gone: \(after)")
  }

  @Test func aSleepJumpsTheWallClockButNotTheWaitAndARewriteEndsIt() {
    // the Mac slept for an hour: the file is 3,600 s old by the wall clock, the app's clock has seen nothing stale yet
    let slept = file(at: now - 3_600_000)
    let l = MainSdkLive.look(slept, nowMs: now, staleSince: nil, monoNow: 50, alive: yes)
    #expect(l.running, "a live pid whose file is old only because of a sleep is still running")
    // the bridge woke and rewrote the file: fresh again, the wait is forgotten
    let rewritten = MainSdkLive.look(file(at: now + 20_000), nowMs: now + 25_000, staleSince: l.staleSince, staleAt: l.staleAt, monoNow: 100, alive: yes)
    #expect(rewritten.running && rewritten.staleSince == nil)
    // and a later stale spell starts its own 120 s
    let again = MainSdkLive.look(slept, nowMs: now + 400_000, staleSince: rewritten.staleSince, staleAt: rewritten.staleAt, monoNow: 400, alive: yes)
    #expect(again.running && again.staleSince == 400)
  }
  @Test func aDeadPidIsGoneAtOnceWhateverTheAge() {
    for at in [now, now - 600_000, now + 600_000] {
      let l = MainSdkLive.look(file(at: at), nowMs: now, staleSince: 10, monoNow: 11, alive: no)
      #expect(!l.running && l.staleSince == nil && !l.future)
    }
  }
  @Test func theFutureIsNotTrustedAndTheLivePidDecides() {
    #expect(MainSdkLive.running(file(at: now + 5_000), nowMs: now, alive: yes), "a few seconds of clock difference is fine")
    let f = MainSdkLive.look(file(at: now + 5_001), nowMs: now, staleSince: nil, monoNow: 0, alive: yes)
    #expect(f.running && f.future && f.staleSince == nil, "running while the pid lives, flagged for the audit")
    let far = MainSdkLive.look(file(at: now + 600_000), nowMs: now, staleSince: nil, monoNow: 0, alive: yes)
    #expect(far.running && far.future)
    #expect(!MainSdkLive.look(file(at: now + 600_000), nowMs: now, staleSince: nil, monoNow: 0, alive: no).running)
  }
  @Test func theRealPidCheckSeesThisProcess() {
    #expect(MainSdkLive.running(file(pid: Int(getpid()), at: now), nowMs: now))
  }
  @Test func readsTheFileUnderTheHome() throws {
    let home = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString.prefix(8))"
    defer { try? FileManager.default.removeItem(atPath: home) }
    #expect(MainSdkLive.idle(talosHome: home, nowMs: now, alive: yes))
    try FileManager.default.createDirectory(atPath: home + "/run", withIntermediateDirectories: true)
    try file(at: now).write(to: URL(fileURLWithPath: home + "/" + MainSdkLive.file))
    #expect(!MainSdkLive.idle(talosHome: home, nowMs: now, alive: yes))
  }

  // #303 R1-1: the bridge writes the file for three moments; only the last means the child passed init and the account check.
  private func raw(_ json: String) -> Data { Data(json.utf8) }
  @Test func onlyTheRunningFormWithAnEpochIsUp() {
    let at = Int64(now)
    let claim = MainSdkLive.look(raw(#"{"pid":4242,"at":\#(at)}"#), nowMs: now, staleSince: nil, monoNow: 0, alive: yes)
    #expect(claim.running && !claim.up, "the claim carries the bridge's own pid: it is running, not up")
    let spawn = MainSdkLive.look(raw(#"{"pid":4242,"at":\#(at),"session":"s1"}"#), nowMs: now, staleSince: nil, monoNow: 0, alive: yes)
    #expect(spawn.running && !spawn.up, "spawned, but init and the account check are not done")
    let live = MainSdkLive.look(raw(#"{"pid":4242,"at":\#(at),"session":"s1","epoch":"e1","busy":false}"#), nowMs: now, staleSince: nil, monoNow: 0, alive: yes)
    #expect(live.running && live.up)
    for bad in [#""epoch":"""#, #""epoch":7"#, #""epoch":null"#, #""epoch":true"#] {
      let l = MainSdkLive.look(raw(#"{"pid":4242,"at":\#(at),\#(bad)}"#), nowMs: now, staleSince: nil, monoNow: 0, alive: yes)
      #expect(!l.up, Comment(rawValue: bad))
    }
  }
  @Test func upNeedsAFreshFileAndALivePid() {
    let running = #"{"pid":4242,"at":\#(Int64(now - 1_000)),"epoch":"e1","busy":false}"#
    #expect(!MainSdkLive.look(raw(running), nowMs: now, staleSince: nil, monoNow: 0, alive: no).up)
    #expect(!MainSdkLive.look(nil, nowMs: now, staleSince: nil, monoNow: 0, alive: yes).up)
    let old = #"{"pid":4242,"at":\#(Int64(now - 200_000)),"epoch":"e1"}"#
    let first = MainSdkLive.look(raw(old), nowMs: now, staleSince: nil, monoNow: 1_000, alive: yes)
    let over = MainSdkLive.look(raw(old), nowMs: now + 130_000, staleSince: first.staleSince, staleAt: first.staleAt, monoNow: 1_130, alive: yes)
    #expect(!over.up, "a stale file nothing rewrote is not up")
  }

  @Test func thePaneFileShape() throws {
    let o = try #require(try JSONSerialization.jsonObject(with: MainAppPane.encode(active: .sdk, panePid: 0, atMs: now)) as? [String: Any])
    #expect(o["active"] as? String == "sdk" && o["pane_pid"] as? Int == 0 && o["at"] as? Int64 == Int64(now))
    let c = try #require(try JSONSerialization.jsonObject(with: MainAppPane.encode(active: .cli, panePid: 77, atMs: now)) as? [String: Any])
    #expect(c["active"] as? String == "cli" && c["pane_pid"] as? Int == 77)
    // #1814: the heartbeat says this app falls back to its pane when the SDK gives up (the bridge stays silent about that only while it reads this)
    #expect(o["fallback"] as? Int == 1 && c["fallback"] as? Int == 1)
  }
}
