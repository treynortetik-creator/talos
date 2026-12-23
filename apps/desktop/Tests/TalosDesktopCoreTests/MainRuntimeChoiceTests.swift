import Foundation
import Testing
@testable import TalosDesktopCore

/// Which runtime Main uses, from desktop.json and the bridge's config.json: the Mac's twin of `mainRuntime` and the fleet-lead rule of
/// `readSupervisorConfig` (apps/bridge/src/supervisor/main-config.ts).
@Suite("Main's runtime choice")
struct MainRuntimeChoiceTests {
  private func read(_ desktop: String?, _ config: String? = nil) -> MainRuntimeChoice.Outcome {
    MainRuntimeChoice.read(desktop: desktop.map { Data($0.utf8) }, bridgeConfig: config.map { Data($0.utf8) })
  }
  private func runtime(_ o: MainRuntimeChoice.Outcome) -> MainRuntime? { o.runtime }

  @Test func noFileOrNoKeyIsTheTerminal() {
    #expect(runtime(read(nil)) == .cli)
    #expect(runtime(read("{}")) == .cli)
    #expect(runtime(read("{\"main\":{}}")) == .cli)
    #expect(runtime(read("not json")) == .cli)
  }

  @Test func unsetFollowsSdkDefaultOnlyWhenTrue() {
    #expect(runtime(read(#"{"sdk_default":true}"#)) == .sdk)
    #expect(runtime(read(#"{"sdk_default":false}"#)) == .cli)
    // `=== true` of the bridge: a number or a word is not true
    #expect(runtime(read(#"{"sdk_default":1}"#)) == .cli)
    #expect(runtime(read(#"{"sdk_default":"true"}"#)) == .cli)
  }

  @Test(arguments: [
    #"{"main":{"runtime":"tmux"}}"#, #"{"main":{"runtime":""}}"#, #"{"main":{"runtime":"SDK"}}"#, #"{"main":{"runtime":true}}"#,
    #"{"main":{"runtime":null}}"#, #"{"main":"sdk"}"#, #"{"main":null}"#, #"{"main":[]}"#,
  ])
  func aBadValueFallsBackToTheDefaultAndTheWarningNamesTheField(file: String) {
    #expect(runtime(read(file)) == .cli)
    #expect(runtime(read(file.dropLast() + #","sdk_default":true}"#)) == .sdk, "sdk_default decides, as on the bridge")
    let line = MainRuntimeChoice.warning(desktop: Data(file.utf8))
    #expect(line?.contains("\"main") == true, "\(file)")
    #expect(line?.contains("tmux") != true && line?.contains("SDK") != true)
  }

  @Test func theSharedVectorsGiveTheSameAnswerHere() throws {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Fixtures/sdk-handoff/main-runtime.json")
    let table = try #require((try JSONSerialization.jsonObject(with: Data(contentsOf: url))) as? [String: Any])
    let cases = try #require(table["cases"] as? [[String: Any]])
    #expect(cases.count > 10)
    for c in cases {
      let o = read(c["desktop"] as? String, c["config"] as? String)
      #expect(runtime(o)?.rawValue == c["runtime"] as? String, "\(c["name"] ?? "?")")
    }
  }

  // MARK: the fleet lead

  private let markedMain = #"{"default_thread":"general","threads":[{"id":"general","kind":"fixed","session_opts":{"fleet_lead":true}}]}"#
  private func lead(session: String = "dedicated", extra: String = "", enabled: Bool = true) -> String {
    #"{"default_thread":"general","dedicated":{"enabled":\#(enabled)},"threads":[{"id":"general","kind":"fixed","session_opts":{"fleet_lead":true}},"#
      + #"{"id":"ops","kind":"agent","session":"\#(session)"\#(extra),"session_opts":{"fleet_lead":true}}]}"#
  }

  @Test func aMainThatIsTheFleetLeadStaysInTheTerminal() {
    #expect(read(#"{"main":{"runtime":"sdk"}}"#, markedMain) == .runtime(.cli, sdkRefusedForFleetLead: true))
    // by default alone, nothing was asked for in words: no refusal to tell
    #expect(read(#"{"sdk_default":true}"#, markedMain) == .runtime(.cli, sdkRefusedForFleetLead: false))
  }

  @Test func aLiveFleetLeadThreadLeavesMainFree() {
    #expect(read(#"{"main":{"runtime":"sdk"}}"#, lead()) == .runtime(.sdk, sdkRefusedForFleetLead: false))
  }

  @Test(arguments: [
    (session: "shared", extra: "", enabled: true), (session: "dedicated", extra: #","archived":true"#, enabled: true),
    (session: "dedicated", extra: "", enabled: false),
  ])
  func aMarkWithoutALiveLeadSessionIsMain(session: String, extra: String, enabled: Bool) {
    #expect(read(#"{"main":{"runtime":"sdk"}}"#, lead(session: session, extra: extra, enabled: enabled)).runtime == .cli)
  }

  // MARK: the words

}
