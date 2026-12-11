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

  @Test func eachKeyValueIsRead() {
    #expect(runtime(read(#"{"main":{"runtime":"cli"}}"#)) == .cli)
    #expect(runtime(read(#"{"main":{"runtime":"sdk"}}"#)) == .sdk)
  }

  @Test func theKeyWinsOverTheDefault() {
    #expect(runtime(read(#"{"sdk_default":true,"main":{"runtime":"cli"}}"#)) == .cli)
    #expect(runtime(read(#"{"sdk_default":false,"main":{"runtime":"sdk"}}"#)) == .sdk)
  }

  @Test func unsetFollowsSdkDefaultOnlyWhenTrue() {
    #expect(runtime(read(#"{"sdk_default":true}"#)) == .sdk)
    #expect(runtime(read(#"{"sdk_default":false}"#)) == .cli)
    // `=== true` of the bridge: a number or a word is not true
    #expect(runtime(read(#"{"sdk_default":1}"#)) == .cli)
    #expect(runtime(read(#"{"sdk_default":"true"}"#)) == .cli)
  }

  @Test func theSwitchReaderIsTheSharedOne() {
    #expect(SdkDefault.read(Data(#"{"sdk_default":true}"#.utf8)))
    #expect(!SdkDefault.read(Data(#"{"sdk_default":"true"}"#.utf8)))
    #expect(!SdkDefault.read(nil) && !SdkDefault.read(Data("not json".utf8)))
    #expect(!SdkDefault.read(atPath: nil) && !SdkDefault.read(atPath: "") && !SdkDefault.read(atPath: "/nonexistent/desktop.json"))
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

  @Test func theWarningNamesTheFieldNeverTheValue() {
    let w = MainRuntimeChoice.warning(desktop: Data(#"{"main":{"runtime":"secret-word"}}"#.utf8))
    #expect(w?.contains("main.runtime") == true)
    #expect(w?.contains("secret-word") == false)
    #expect(MainRuntimeChoice.warning(desktop: Data(#"{"main":"secret-word"}"#.utf8))?.contains("secret-word") == false)
    for ok in [nil, "{}", #"{"main":{}}"#, #"{"main":{"runtime":"sdk"}}"#, "not json"] {
      #expect(MainRuntimeChoice.warning(desktop: ok.map { Data($0.utf8) }) == nil, "\(ok ?? "nil")")
    }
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

  @Test func aLeadThatCannotHaveASessionIsNotALead() {
    // the default thread, general and inbox are never dedicated; a system thread neither
    let system = #"{"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"ops","kind":"system","session":"dedicated","session_opts":{"fleet_lead":true}}]}"#
    #expect(read(#"{"main":{"runtime":"sdk"}}"#, system).runtime == .cli)
    let inbox = #"{"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"inbox","kind":"agent","session":"dedicated","session_opts":{"fleet_lead":true}}]}"#
    #expect(read(#"{"main":{"runtime":"sdk"}}"#, inbox).runtime == .cli)
  }

  @Test func noMarkOrNoConfigIsFree() {
    #expect(read(#"{"main":{"runtime":"sdk"}}"#, nil).runtime == .sdk)
    #expect(read(#"{"main":{"runtime":"sdk"}}"#, "not json").runtime == .sdk)
    #expect(read(#"{"main":{"runtime":"sdk"}}"#, #"{"threads":[{"id":"ops","kind":"agent","session_opts":{}}]}"#).runtime == .sdk)
    #expect(read(#"{"main":{"runtime":"sdk"}}"#, #"{"threads":[{"id":"ops","kind":"agent","session_opts":{"fleet_lead":"yes"}}]}"#).runtime == .sdk)
  }

  @Test func theTerminalIsNeverRefused() {
    #expect(read(#"{"main":{"runtime":"cli"}}"#, markedMain) == .runtime(.cli, sdkRefusedForFleetLead: false))
  }

  // MARK: the words

  @Test func theMenuWords() {
    #expect(MainRuntimeChoice.menuLine(.sdk, advanced: false) == "Main: on the SDK")
    #expect(MainRuntimeChoice.menuLine(.sdk, advanced: true) == "Main: on the SDK")
    #expect(MainRuntimeChoice.menuLine(.cli, advanced: true) == "Main: in the terminal")
    // outside Advanced the engineer words stay out (MacWords.forbidden)
    for r in [MainRuntime.cli, .sdk] {
      #expect(MacWords.forbiddenWords(in: MainRuntimeChoice.menuLine(r, advanced: false)).isEmpty)
    }
    #expect(MacWords.forbiddenWords(in: MainRuntimeChoice.agentLineOnSdk).isEmpty)
  }
}
