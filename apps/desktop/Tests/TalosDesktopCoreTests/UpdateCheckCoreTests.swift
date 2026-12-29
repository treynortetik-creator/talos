import Foundation
import Testing

@testable import TalosDesktopCore

@Suite("Check for updates: the core")
struct UpdateCheckCoreTests {
  // MARK: the request file

  static let now = 1_800_000_000.0
  static func file(_ json: String) -> Data { Data(json.utf8) }
  static func iso(_ t: Double) -> String { ISOTime.string(t) }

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

  @Test func theFileTheCliWritesIsAccepted() {
    let line = "{\"v\":1,\"action\":\"check\",\"ts\":\"2027-01-15T08:00:00.123Z\"}\n"
    let at = ISOTime.parse("2027-01-15T08:00:00.123Z") ?? 0
    #expect(CheckNowRequest.evaluate(Data(line.utf8), now: at + 3) == .check)
    #expect(CheckNowRequest.evaluate(Data(line.utf8), now: at + 3600) == .ignore(.stale))
  }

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

  // MARK: the answers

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
