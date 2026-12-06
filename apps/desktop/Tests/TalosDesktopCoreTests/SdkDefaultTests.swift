import Foundation
import Testing

@testable import TalosDesktopCore

/// The Mac's twin of the bridge's `sdk_default` rule (SdkDefault.swift), held to the bridge's own reader by one shared table
/// (Fixtures/sdk-handoff/default-runtime.json, read by apps/bridge/test/sdk-thread/default-runtime-vectors.test.ts too).
@Suite("The sdk_default twin")
struct SdkDefaultTests {
  private static func table() -> [String: Any] {
    let url = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Fixtures/sdk-handoff/default-runtime.json")
    let data = (try? Data(contentsOf: url)) ?? Data()
    return ((try? JSONSerialization.jsonObject(with: data)) as? [String: Any]) ?? [:]
  }

  private func rows(_ key: String) -> [[String: Any]] { (Self.table()[key] as? [[String: Any]]) ?? [] }

  @Test func theSharedRuntimeVectorsGiveTheSameAnswerHere() {
    let cases = rows("runtime")
    #expect(cases.count >= 15)
    for c in cases {
      let thread = c["thread"] as? [String: Any] ?? [:]
      let want = c["want"] as? String
      let got = SdkDefault.runtimeIsSdk(thread, on: c["on"] as? Bool == true) ? "sdk" : "cli"
      #expect(got == want, "\(c["name"] ?? "?")")
    }
  }

  @Test func theSharedDesktopFileVectorsGiveTheSameAnswerHere() {
    let cases = rows("desktop")
    #expect(cases.count >= 10)
    for c in cases {
      let data = (c["text"] as? String).map { Data($0.utf8) }
      #expect(SdkDefault.read(data) == (c["want"] as? Bool), "\(c["name"] ?? "?")")
    }
  }

  @Test func theSharedConfigVectorsGiveEveryThreadTheSameRuntimeHere() throws {
    let cases = rows("config")
    #expect(cases.count >= 2)
    for c in cases {
      let threads = c["threads"] as? [[String: Any]] ?? []
      let want = c["want"] as? [String: String] ?? [:]
      let body: [String: Any] = ["default_thread": "general", "dedicated": ["enabled": true], "threads": threads]
      let data = try JSONSerialization.data(withJSONObject: body)
      let s = try #require(DedicatedSettings.readable(data, sdkDefault: c["on"] as? Bool == true))
      // every thread of the case, no filter: the app only keeps a pane or a runner for a thread with its own session, so a shared, system or
      // archived thread is in neither list and its runtime is cli, as the bridge's `configuredRuntime` says
      #expect(threads.compactMap { $0["id"] as? String }.sorted() == want.keys.sorted(), "\(c["name"] ?? "?") ids")
      for id in want.keys.sorted() {
        let got = s.sdkThreads.keys.contains(id) ? "sdk" : "cli"
        #expect(got == want[id], "\(c["name"] ?? "?") \(id)")
        if s.threads.keys.contains(id) { #expect(want[id] == "cli", "\(c["name"] ?? "?") \(id) is a pane") }
      }
      #expect(Set(s.sdkThreads.keys).union(s.threads.keys).isSubset(of: Set(want.keys)), "\(c["name"] ?? "?") no stranger")
    }
  }

  @Test func theSwitchIsOffUnlessAskedFor() throws {
    let data = Data(#"{"default_thread":"general","dedicated":{"enabled":true},"threads":[{"id":"trip","kind":"fixed","session":"dedicated"}]}"#.utf8)
    #expect(try #require(DedicatedSettings.readable(data)).sdkThreads.isEmpty)
    #expect(try #require(DedicatedSettings.readable(data, sdkDefault: true)).sdkThreads.keys.sorted() == ["trip"])
  }

  // MARK: the file is the one truth (R1-3)

  private func tempFile(_ text: String?) throws -> String {
    let dir = NSTemporaryDirectory() + "talos-unit-\(UUID().uuidString)"
    try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let path = dir + "/desktop.json"
    if let text { try Data(text.utf8).write(to: URL(fileURLWithPath: path)) }
    return path
  }

  @Test func theConfigHoldsNoCopyOfTheSwitchAndASaveLeavesTheFilesValueAlone() throws {
    // the app opened with the switch off; the owner then edited the file by hand
    let path = try tempFile(try String(decoding: DesktopConfig.defaults.encoded(), as: UTF8.self))
    defer { try? FileManager.default.removeItem(atPath: (path as NSString).deletingLastPathComponent) }
    #expect(!SdkDefault.read(atPath: path))
    #expect(SdkDefault.write(true, atPath: path) == .written)  // the hand edit
    // an unrelated save from the stale in-memory config
    var c = DesktopConfig.defaults
    c.autoRestart.toggle()
    try ConfigFile.save(c, to: path)
    #expect(SdkDefault.read(atPath: path), "the save wrote the stale off over the hand edit")
    let o = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
    #expect(o["sdk_default"] as? Bool == true)
    #expect(try !String(decoding: DesktopConfig.defaults.encoded(), as: UTF8.self).contains("sdk_default"), "a fresh file does not carry the key")
  }

  @Test func theWriterKeepsEveryOtherKeyAndTurnsOffAgain() throws {
    let path = try tempFile(#"{"v":1,"auto_update":true,"relay_url":"https://relay.example.com","main":{"runtime":"cli"},"future_key":[1,2]}"#)
    defer { try? FileManager.default.removeItem(atPath: (path as NSString).deletingLastPathComponent) }
    #expect(SdkDefault.write(true, atPath: path) == .written)
    #expect(SdkDefault.read(atPath: path))
    #expect(SdkDefault.write(false, atPath: path) == .written)
    let o = try #require(JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: path))) as? [String: Any])
    #expect(o["sdk_default"] as? Bool == false, "off is a real false, which the bridge reads as off")
    #expect(!SdkDefault.read(atPath: path))
    #expect(o["auto_update"] as? Bool == true && o["relay_url"] as? String == "https://relay.example.com")
    #expect((o["main"] as? [String: Any])?["runtime"] as? String == "cli" && (o["future_key"] as? [Int]) == [1, 2], "keys this build does not know stay")
    let mode = try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int
    #expect(mode == 0o600)
  }

  @Test func theWriterNeverCreatesTheFileAndNeverOverwritesAnUnreadableOne() throws {
    let none = try tempFile(nil)
    defer { try? FileManager.default.removeItem(atPath: (none as NSString).deletingLastPathComponent) }
    #expect(SdkDefault.write(true, atPath: none) == .noFile)
    #expect(!FileManager.default.fileExists(atPath: none), "a toggle before setup must not make desktop.json")
    let torn = try tempFile(#"{"v":1,"sdk_def"#)
    defer { try? FileManager.default.removeItem(atPath: (torn as NSString).deletingLastPathComponent) }
    #expect(SdkDefault.write(true, atPath: torn) == .unreadable)
    #expect(try String(contentsOfFile: torn, encoding: .utf8) == #"{"v":1,"sdk_def"#)
  }

  @Test func theToggleWordsArePlainAndSayWhatTheSwitchMoves() {
    for w in [MacSettingsText.sdkDefaultTitle, MacSettingsText.sdkDefaultHelp, MacSettingsText.applies(.sdkDefault)] {
      #expect(MacWords.forbiddenWords(in: w).isEmpty, Comment(rawValue: w))
      // the one place the field name is said is the key the owner may set to keep his agent in its window
      let rest = w.replacingOccurrences(of: "main.runtime", with: "")
      #expect(!rest.contains("SDK") && !rest.contains("runtime"), Comment(rawValue: w))
      #expect(!w.lowercased().contains("owner"), Comment(rawValue: w))
    }
    let say = MacSettingsText.sdkDefaultTitle + MacSettingsText.sdkDefaultHelp
    #expect(say.contains("your agent") || say.contains("Your agent"), "Main moves too")
    #expect(MacSettingsText.sdkDefaultTitle.contains("threads"))
    #expect(MacSettingsText.sdkDefaultHelp.contains("without a window"))
    #expect(MacSettingsText.sdkDefaultHelp.contains("main.runtime"), "the way to keep the agent in its window")
    #expect(MacSettingsText.sdkDefaultHelp.contains("no window to open"), "Open terminal is not available for the agent on the runner")
  }
}
