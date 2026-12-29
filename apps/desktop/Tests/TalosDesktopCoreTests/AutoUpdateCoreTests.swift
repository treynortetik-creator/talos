import Foundation
import Testing
@testable import TalosDesktopCore
import TalosTestSupport

/// The app updater's decisions: the setting (on for a new install, off for a desktop.json from before it), the feed address, the owner's
/// lines, settling a pending update, the quiet wait and what counts as background work.
@Suite("Auto update: decisions")
struct AutoUpdateCoreTests {
  @Test func savingAnOldFileDoesNotTurnItOn() throws {
    let dir = TestTemp.base + "au-cfg-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(atPath: dir) }
    let path = dir + "/desktop.json"
    try Data(#"{"v":1,"agent_dir":"/home/alex/agent","relay_url":"https://relay.example.com"}"#.utf8).write(to: URL(fileURLWithPath: path))
    var c = try #require(try ConfigFile.load(path))
    c.keepAwakeOnAC = true  // some other change
    try ConfigFile.save(c, to: path)
    #expect(try ConfigFile.load(path)?.autoUpdate == false)
    // the owner switches it on: now it is written
    c.autoUpdate = true
    try ConfigFile.save(c, to: path)
    #expect(try ConfigFile.load(path)?.autoUpdate == true)
  }

  @Test func theFeedIsHttpsOnly() {
    #expect(AutoUpdate.feedBase(nil)?.absoluteString == AutoUpdate.defaultFeed)
    #expect(AutoUpdate.feedBase("https://example.com/rel")?.absoluteString == "https://example.com/rel/")
    #expect(AutoUpdate.feedBase("http://example.com/rel/") == nil)
    #expect(AutoUpdate.feedBase("file:///home/alex/feed/") == nil, "file:// only for tests")
    #expect(AutoUpdate.feedBase("http://example.com/", allowLocal: true) == nil)
    #expect(AutoUpdate.feedBase("https://example.com/rel/?x=1") == nil)
    #expect(AutoUpdate.feedBase("https://user@example.com/rel/") == nil)
    let base = AutoUpdate.feedBase("https://example.com/a/b")!
    #expect(AutoUpdate.fileURL(base, "latest.json")?.absoluteString == "https://example.com/a/b/latest.json")
  }

  @Test func afterAnUpdateTheBridgeMustRunTheReleaseStartedAfterTheSwapUnderMain() {
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let commit = "0123456789abcdef0123456789abcdef01234567"
    let swap = now.addingTimeInterval(-120)
    func status(commit c: String?, started: Date) -> BridgeStatus? {
      let commitField = c.map { #","bridge_commit":"\#($0)""# } ?? ""
      return BridgeStatus.decode(
        Data(
          (#"{"v":1,"pid":4242,"mode":"live","relay":{"connected":true},"started_at":"\#(ISOTime.string(started.timeIntervalSince1970))","updated_at":"\#(ISOTime.string(now.timeIntervalSince1970 - 3))""#
            + commitField + "}").utf8))
    }
    let alive: (Int32) -> Bool = { $0 == 4242 }
    func ok(_ b: BridgeStatus?, under: Bool = true, running: Bool = true) -> Bool {
      AutoUpdate.healthyAfterUpdate(
        mainRunning: running, bridge: b, now: now, pidAlive: alive, commit: commit, since: swap, bridgeUnderMain: under)
    }
    #expect(ok(status(commit: "0123456", started: now.addingTimeInterval(-30))))
    #expect(!ok(status(commit: "fedcba9", started: now.addingTimeInterval(-30))), "the old bridge's commit")
    #expect(!ok(status(commit: nil, started: now.addingTimeInterval(-30))), "no commit known")
    #expect(!ok(status(commit: "0123456", started: now.addingTimeInterval(-600))), "started before the swap: a Main left running")
    #expect(!ok(status(commit: "0123456", started: now.addingTimeInterval(-30)), under: false), "not this app's Main's bridge")
    #expect(!ok(status(commit: "0123456", started: now.addingTimeInterval(-30)), running: false), "Main not running")
    #expect(AutoUpdate.bridgeOnOlderCode(status(commit: "fedcba9", started: now), commit: commit))
    #expect(!AutoUpdate.bridgeOnOlderCode(status(commit: "0123456", started: now), commit: commit))
  }

  @Test func afterAnUpdateTheSdkNeedsTheBridgeHelperAndMainToHaveRestartedOntoTheRelease() {
    // #1449: "Main is up" alone passed with every process still on the old code
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let commit = "0123456789abcdef0123456789abcdef01234567"
    let swap = now.addingTimeInterval(-120)
    let fresh = now.addingTimeInterval(-30), old = now.addingTimeInterval(-9000)
    func status(commit c: String?, started: Date) -> BridgeStatus? {
      let commitField = c.map { #","bridge_commit":"\#($0)""# } ?? ""
      return BridgeStatus.decode(
        Data(
          (#"{"v":1,"pid":4242,"mode":"live","relay":{"connected":true},"started_at":"\#(ISOTime.string(started.timeIntervalSince1970))","updated_at":"\#(ISOTime.string(now.timeIntervalSince1970 - 3))""#
            + commitField + "}").utf8))
    }
    func ok(_ b: BridgeStatus?, up: Bool = true, helper: Date? = fresh, main: Date? = fresh) -> Bool {
      AutoUpdate.healthyAfterUpdate(
        mainRunning: false, bridge: b, now: now, pidAlive: { $0 == 4242 }, commit: commit, since: swap, bridgeUnderMain: false,
        sdk: AutoUpdate.SdkProof(mainUp: up, helperStart: helper, mainStart: main))
    }
    #expect(ok(status(commit: "0123456", started: fresh)), "everything restarted onto the release")
    #expect(!ok(status(commit: "0123456", started: fresh), up: false), "Main down")
    #expect(!ok(nil), "no bridge status")
    #expect(!ok(status(commit: "fedcba9", started: fresh)), "the old bridge's commit")
    #expect(!ok(status(commit: "0123456", started: old)), "the bridge started before the swap")
    #expect(!ok(status(commit: "0123456", started: fresh), helper: old), "the helper (the bun supervisor) kept running from before the swap")
    #expect(!ok(status(commit: "0123456", started: fresh), helper: nil), "the helper's start is unknown")
    #expect(!ok(status(commit: "0123456", started: fresh), main: old), "SDK Main's child kept running from before the swap")
    #expect(!ok(status(commit: "0123456", started: fresh), main: nil), "SDK Main's child start is unknown")
    // the CLI rule is unchanged: no proof given, so the pane's own checks apply
    #expect(
      !AutoUpdate.healthyAfterUpdate(
        mainRunning: false, bridge: nil, now: now, pidAlive: { _ in false }, commit: commit, since: swap, bridgeUnderMain: false))
  }

  @Test func aRolledBackVersionWaitsAWeekThenIsTriedOnceMore() {
    let at = 1_800_000_000.0
    #expect(AutoUpdate.skipped(["1.5.0": at], version: "1.5.0", now: at + 6 * 24 * 3600))
    #expect(!AutoUpdate.skipped(["1.5.0": at], version: "1.5.0", now: at + AutoUpdate.skipFor))
    #expect(!AutoUpdate.skipped(["1.5.0": at], version: "1.6.0", now: at + 1))
    #expect(!AutoUpdate.skipped(["1.5.0": at], version: "1.5.0", now: at - 60), "a clock set back never holds it for ever")
  }

  @Test func quietTwiceInARowGoes() {
    var w = QuietWait()
    #expect(w.look(quiet: true, now: 0) == .wait)
    #expect(w.look(quiet: false, now: 30) == .wait, "one busy look starts the count again")
    #expect(w.look(quiet: true, now: 60) == .wait)
    #expect(w.look(quiet: true, now: 90) == .go)
  }

  @Test func neverQuietGivesUpAtTheCap() {
    var w = QuietWait()
    #expect(w.look(quiet: false, now: 100) == .wait)
    #expect(w.look(quiet: false, now: 100 + AutoUpdate.quietCap - 1) == .wait)
    #expect(w.look(quiet: false, now: 100 + AutoUpdate.quietCap) == .gaveUp)
  }

  typealias P = BackgroundWork.Proc
  /// A pane as a real one looks: the pane's sh runs claude, claude runs its MCP servers (bun, node, python), caffeinate, and Bash tool shells.
  static let table: [P] = [
    P(pid: 100, ppid: 1, name: "sh"),
    P(pid: 101, ppid: 100, name: "claude"),
    P(pid: 102, ppid: 101, name: "bun", argv: ["bun", "run", "--cwd", "/home/alex/talos/apps/bridge", "src/server.ts"]),
    P(pid: 103, ppid: 101, name: "python3.12"),
    P(pid: 104, ppid: 101, name: "node", argv: ["node", "/home/alex/mcp/server.mjs", "mcp"]),
    P(pid: 105, ppid: 101, name: "caffeinate"),
    P(pid: 106, ppid: 104, name: "zsh"),  // under an MCP server: the server's own
  ]

  @Test func aShellUnderClaudeIsWork() {
    let t = Self.table + [P(pid: 200, ppid: 101, name: "zsh"), P(pid: 201, ppid: 200, name: "sleep")]
    #expect(BackgroundWork.offenders(t, panes: [100]).map(\.pid) == [200], "named once, at the top of its tree")
  }

  @Test func aSwapThatRefusedACheckoutItWillNotTouchIsNotRestoredAgain() {
    let p = AutoUpdate.Pending(
      version: "1.5.0", old_version: "1.4.0", checkout: "/home/alex/talos", old_ref: "main", old_head: String(repeating: "a", count: 40),
      helper_pid: 1, started_at: "2026-11-21T10:00:00Z")
    // exit 21, why checkout-config, restored false: nothing can put it back safely, and the way back would refuse it just the same
    let refused = AutoUpdate.settle(pending: p, result: .init(ok: false, why: "checkout-config", restored: false), running: "1.4.0", helperAlive: false)
    #expect(refused == .failed(.checkoutConfig, restoreCheckout: false))
    // the control: any other swap failure that could not put the checkout back is tried once more by the app
    let other = AutoUpdate.settle(pending: p, result: .init(ok: false, why: "checkout", restored: false), running: "1.4.0", helperAlive: false)
    #expect(other == .failed(.checkout, restoreCheckout: true))
    let local = AutoUpdate.settle(pending: p, result: .init(ok: false, why: "local-commits", restored: false), running: "1.4.0", helperAlive: false)
    #expect(local == .failed(.localCommits, restoreCheckout: true))
  }
}
