import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("The SDK host's live file and the app's pane file")
struct MainSdkLiveTests {
  private let now: Double = 1_800_000_000_000
  private func file(pid: Int = 4242, at: Double) -> Data { Data(#"{"pid":\#(pid),"at":\#(Int64(at))}"#.utf8) }
  private let yes: (Int32) -> Bool = { _ in true }
  private let no: (Int32) -> Bool = { _ in false }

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
  @Test func theFutureIsNotTrustedAndTheLivePidDecides() {
    #expect(MainSdkLive.running(file(at: now + 5_000), nowMs: now, alive: yes), "a few seconds of clock difference is fine")
    let f = MainSdkLive.look(file(at: now + 5_001), nowMs: now, staleSince: nil, monoNow: 0, alive: yes)
    #expect(f.running && f.future && f.staleSince == nil, "running while the pid lives, flagged for the audit")
    let far = MainSdkLive.look(file(at: now + 600_000), nowMs: now, staleSince: nil, monoNow: 0, alive: yes)
    #expect(far.running && far.future)
    #expect(!MainSdkLive.look(file(at: now + 600_000), nowMs: now, staleSince: nil, monoNow: 0, alive: no).running)
  }

  // #303 R1-1: the bridge writes the file for three moments; only the last means the child passed init and the account check.
  private func raw(_ json: String) -> Data { Data(json.utf8) }
  @Test func upNeedsAFreshFileAndALivePid() {
    let running = #"{"pid":4242,"at":\#(Int64(now - 1_000)),"epoch":"e1","busy":false}"#
    #expect(!MainSdkLive.look(raw(running), nowMs: now, staleSince: nil, monoNow: 0, alive: no).up)
    #expect(!MainSdkLive.look(nil, nowMs: now, staleSince: nil, monoNow: 0, alive: yes).up)
    let old = #"{"pid":4242,"at":\#(Int64(now - 200_000)),"epoch":"e1"}"#
    let first = MainSdkLive.look(raw(old), nowMs: now, staleSince: nil, monoNow: 1_000, alive: yes)
    let over = MainSdkLive.look(raw(old), nowMs: now + 130_000, staleSince: first.staleSince, staleAt: first.staleAt, monoNow: 1_130, alive: yes)
    #expect(!over.up, "a stale file nothing rewrote is not up")
  }

}
