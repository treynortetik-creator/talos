import Foundation
import Testing

@testable import TalosDesktopCore

/// "Check for Updates": the menu item, the window's words, the request file `talos-app update` leaves, the one-time banner, the relay
/// line and the channels flag. The core models only; the updater that uses them is in AutoUpdaterCheckNowTests.
@Suite("Check for updates: the core")
struct UpdateCheckCoreTests {
  // MARK: the menu

  // MARK: the window's words

  @Test func theRelayStateCarriesBothBuildsAndTheStepToTake() {
    let words = UpdateStatus.relayBehind(version: "0.1.5", relay: "1111111deadbeef", app: "2222222cafef00d").words
    #expect(!words.detail.contains("1111111") && !words.detail.contains("Railway"), "builds and steps only behind Details: \(words.detail)")
    #expect(words.detail.contains("Ask whoever runs your server") && words.detail.contains("doesn\u{2019}t wait for it"))
    let text = words.more ?? ""
    #expect(text.contains("1111111"), "the relay's build")
    #expect(text.contains("2222222"), "the build of the update")
    #expect(!text.contains("deadbeef"), "short builds, 7 characters")
    #expect(text.contains("Railway") && text.contains("Redeploy"))
    // a busy Mac as well: both reasons are on the screen
    let both = UpdateStatus.relayBehind(version: "0.1.5", relay: "1111111", app: "2222222", why: ["main running"]).words.detail
    #expect(both.contains("Ask whoever runs your server") && both.contains("also waiting for a quiet moment") && both.contains("busy"), "\(both)")
  }

  /// #2103: the window said "Press Update now" over a button called Install.
  @Test func theWaitingWindowNamesTheButtonItShows() {
    let postponed = UpdateStatus.postponed(version: "0.1.5", why: AutoUpdate.postponedWhy(notHealthy: true)).words.detail
    let relay = UpdateStatus.relayBehind(version: "0.1.5", relay: "1111111", app: "2222222").words.detail
    for text in [postponed, relay] {
      #expect(text.contains("ress \(AboutCopy.installButton)") && !text.contains("Update now"), "\(text)")
    }
  }

  // MARK: the banner

  @Test func theBannerComesOncePerVersion() {
    let s = UpdateStatus.ready(version: "0.1.5")
    #expect(UpdateBanner.announce(s, announced: []) == "Talos 0.1.5 is ready to update.")
    #expect(UpdateBanner.announce(s, announced: ["0.1.5"]) == nil, "after Later it stays pending, quietly")
    #expect(UpdateBanner.announce(.waitingForQuiet(version: "0.1.6", why: []), announced: ["0.1.5"]) != nil, "a newer one is news")
    #expect(UpdateBanner.announce(.checking, announced: []) == nil)
  }

  // MARK: the request file

  static let now = 1_800_000_000.0
  static func file(_ json: String) -> Data { Data(json.utf8) }
  static func iso(_ t: Double) -> String { ISOTime.string(t) }

  @Test func aFreshWellFormedRequestIsACheck() {
    #expect(CheckNowRequest.evaluate(Self.file(#"{"v":1,"action":"check","ts":"\#(Self.iso(Self.now - 5))"}"#), now: Self.now) == .check)
    #expect(CheckNowRequest.evaluate(Self.file(#"{"v":1,"action":"check","ts":\#((Self.now - 5) * 1000)}"#), now: Self.now) == .check)
    #expect(
      CheckNowRequest.evaluate(Self.file(#"{"v":1,"action":"check","ts":"\#(Self.iso(Self.now))","from":"cli","x":[1]}"#), now: Self.now)
        == .check, "an unknown extra key does not spoil the frame")
  }

  @Test func staleOrFutureOrMalformedRequestsAreIgnored() {
    let ts = Self.iso(Self.now - 5)
    let cases: [(String, CheckNowRequest.Reason)] = [
      (#"{"v":1,"action":"check","ts":"\#(Self.iso(Self.now - 11 * 60))"}"#, .stale),
      (#"{"v":1,"action":"check","ts":"\#(Self.iso(Self.now + 5 * 60))"}"#, .ahead),
      (#"{"v":2,"action":"check","ts":"\#(ts)"}"#, .wrongVersion), (#"{"v":"1","action":"check","ts":"\#(ts)"}"#, .wrongVersion),
      (#"{"v":true,"action":"check","ts":"\#(ts)"}"#, .wrongVersion), (#"{"action":"check","ts":"\#(ts)"}"#, .wrongVersion),
      (#"{"v":1,"action":"update","ts":"\#(ts)"}"#, .wrongAction), (#"{"v":1,"ts":"\#(ts)"}"#, .wrongAction),
      (#"{"v":1,"action":"check"}"#, .noTime), (#"{"v":1,"action":"check","ts":"yesterday"}"#, .noTime),
      (#"{"v":1,"action":"check","ts":true}"#, .noTime), (#"{"v":1,"action":"check","ts":-5}"#, .noTime),
      (#"[1,2]"#, .notAnObject), ("not json at all", .notAnObject), ("", .notAnObject), ("null", .notAnObject),
    ]
    for (json, why) in cases { #expect(CheckNowRequest.evaluate(Self.file(json), now: Self.now) == .ignore(why), "\(json)") }
    let big = Self.file(#"{"v":1,"action":"check","ts":"\#(ts)","pad":"\#(String(repeating: "x", count: 2000))"}"#)
    #expect(CheckNowRequest.evaluate(big, now: Self.now) == .ignore(.tooBig))
  }

  /// What `talos-app update` writes (apps/bridge/src/cli-main.ts askMacAppToCheck): the exact bytes, millisecond ISO time and a newline.
  @Test func theFileTheCliWritesIsAccepted() {
    let line = "{\"v\":1,\"action\":\"check\",\"ts\":\"2027-01-15T08:00:00.123Z\"}\n"
    let at = ISOTime.parse("2027-01-15T08:00:00.123Z") ?? 0
    #expect(CheckNowRequest.evaluate(Data(line.utf8), now: at + 3) == .check)
    #expect(CheckNowRequest.evaluate(Data(line.utf8), now: at + 3600) == .ignore(.stale))
  }

  // MARK: the relay line

  // MARK: the channels flag

  @Test func mainAlwaysPassesTheChannelFlagAfterTheOwnersOwnFlags() {
    let flag = MainChannelFlag.flag
    #expect(MainChannelFlag.ensured(["--model", "opus"]) == ["--model", "opus", flag, "server:talos-app"])
    #expect(MainChannelFlag.ensured([]) == [flag, "server:talos-app"])
    #expect(
      MainChannelFlag.ensured(["--permission-mode", "plan", "--resume", "abc"])
        == ["--permission-mode", "plan", "--resume", "abc", flag, "server:talos-app"], "after the permission-mode picker's flag")
    // a command that ends in a flag waiting for its value: the pair would become that value, so it goes first
    #expect(MainChannelFlag.ensured(["--model"]) == [flag, "server:talos-app", "--model"])
    // nothing after `--` is a flag
    #expect(MainChannelFlag.ensured(["--model", "opus", "--", "hello"]) == ["--model", "opus", flag, "server:talos-app", "--", "hello"])
  }

  @Test func aCommandThatAlreadyNamesTheFlagIsLeftAlone() {
    let a = ["--dangerously-load-development-channels", "server:talos-app", "--model", "opus"]
    #expect(MainChannelFlag.ensured(a) == a)
    // the owner's own channel stays; ours is added beside it (see MainChannelFlagSavedTests)
    let b = ["--dangerously-load-development-channels=server:other"]
    #expect(MainChannelFlag.ensured(b).first == b[0], "the owner's own channel is kept")
    #expect(MainChannelFlag.passes(MainChannelFlag.ensured(["--model", "opus"])))
    #expect(!MainChannelFlag.passes(["--", flag2]), "the flag after -- is the prompt")
    #expect(AutoConfirmGuard.channels(inArgv: MainChannelFlag.ensured(["--model", "opus"])) == ["server:talos-app"])
  }

  private let flag2 = "--dangerously-load-development-channels"

  // MARK: the answers

  @Test func aFailedCheckNeverTurnsTheMenuIntoUpdateTo() {
    #expect(UpdateMenu.title(.couldntCheck(.offline)) == UpdateMenu.checkTitle && !UpdateMenu.showsDot(.couldntCheck(.other)))
    #expect(UpdateMenu.title(.available(version: "0.1.9")) == UpdateMenu.checkTitle)
  }

  // MARK: updates switched off (#1323): the real toggle and where it is, and this one update without the detour

  /// #1463: a check never replaces the "Finish update" offer (the catch-up with automatic updates off), or its button could not be pressed.
  @Test func aCheckMayStartOverTheRestingStatusesButNotOverPendingOnesOrTheFinishOffer() {
    for s in [UpdateStatus.idle, .upToDate(version: "0.1.4"), .off, .couldntCheck(.timedOut), .available(version: "0.1.5")] {
      #expect(s.allowsNewCheck(updatesOn: false) && s.allowsNewCheck(updatesOn: true), "\(s)")
    }
    for s in [UpdateStatus.checking, .downloading(version: "0.1.5"), .ready(version: "0.1.5"), .needsAllow(version: "0.1.5", clone: "/home/alex/talos")] {
      #expect(!s.allowsNewCheck(updatesOn: true), "\(s)")
    }
    #expect(!UpdateStatus.finishUpdate(version: "0.1.5").allowsNewCheck(updatesOn: false), "updates off: the finish offer stays")
    #expect(UpdateStatus.finishUpdate(version: "0.1.5").allowsNewCheck(updatesOn: true), "updates on: Finish is a shortcut, never a gate")
  }
}
