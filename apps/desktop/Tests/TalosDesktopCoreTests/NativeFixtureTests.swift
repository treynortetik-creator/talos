import Foundation
import JavaScriptCore
import Testing
@testable import TalosDesktopCore

/// Swift decodes every fixture the TypeScript schemas produce (packages/protocol/fixtures/native/messages.json) and
/// refuses what they refuse (scripts/native-fixtures.ts MUST_REJECT).
private func fixtures() throws -> [String: Any] {
  var url = URL(fileURLWithPath: #filePath)
  for _ in 0..<5 { url.deleteLastPathComponent() }
  url.append(path: "packages/protocol/fixtures/native/messages.json")
  let data = try Data(contentsOf: url)
  return try #require(try JSONSerialization.jsonObject(with: data) as? [String: Any])
}

@Suite("Native fixtures")
struct NativeFixtureTests {

  @Test func everyWebToNativeSampleDecodes() throws {
    let w = try #require(try fixtures()["web_to_native"] as? [String: Any])
    for (type, entry) in w {
      let sample = try #require((entry as? [String: Any])?["sample"])
      #expect(WebToNative.decode(sample) != nil, "web_to_native/\(type) sample did not decode")
    }
  }

  @Test func nativeToWebMessagesMatchTheSamplesShape() throws {
    let n = try #require(try fixtures()["native_to_web"] as? [String: Any])
    let cases: [(String, NativeToWeb)] = [
      (
        "mac_settings",
        .macSettings(
          rev: 4,
          rows: [
            MacSettingRow(.openAtLogin, .on(true), note: .loginNeedsApproval),
            MacSettingRow(.keepWorking, .on(true), locked: .lockedWhileAgentAndThreadsRun),
            MacSettingRow(.sdkDefault, .on(false), locked: .notAvailable), MacSettingRow(.characterSize, .size("mini")),
            MacSettingRow(.notifyThread, .thread(nil)),
          ])),
      ("mac_settings_result", .macSettingsResult(req: "r12", reason: .needsClick)),
      ("mac_agent_now", .macAgentNow(stopped: true, height: 96, network: .init(reason: "Your network does not let Talos through.", ask: "Please let this Mac reach talos.example.com on port 443, WebSocket included."))),
      ("compose", .compose(threadId: "general", text: "Hello from the shell.")),
      ("navigate", .navigate(path: "/t/general")),
      ("enroll_code", .enrollCode("0123456789ABCDEFGHJKMNPQRS")),
      ("companion_reply_request", .companionReplyRequest(req: "r12", threadId: "general")),
      ("companion_replies", .companionReplies(on: true, shown: [HeldReply(thread: "general", seq: 7)], epoch: 2)),
      ("notify_permission", .notifyPermission(.granted)),
      ("terminal_resume_result", .terminalResumeResult(threadId: "general", outcome: .asked)),
      ("terminal_select", .terminalSelect(session: "general")),
      ("run_result", .runResult(clientMsgId: "m_01JBF3V7Q8K2M4N6P8R0S1T2V3", ok: false, reason: .expired)),
      ("folder_picked", .folderPicked(req: "r12", path: "/Users/alex/Projects")),
      ("folder_dropped", .folderDropped(req: "r12", name: "Family recipes", drop: "5F0C2E7A9B1D4C3E8A6F7B2D1E9C0A54")),
      ("capture_drop", .captureDrop(req: "r12", threadId: nil, dataB64: "iVBORw0KGgo=", width: 1280, height: 800)),
    ]
    #expect(Set(cases.map(\.0)) == Set(n.keys).subtracting(["terminal_sessions"]), "every other message the fixture has is built here")
    for (type, msg) in cases {
      let sample = try #require(((n[type] as? [String: Any])?["sample"]) as? [String: Any])
      let ours = msg.object
      #expect(Set(ours.keys) == Set(sample.keys), "\(type) fields differ from the fixture")
      for (k, v) in sample {
        func canon(_ x: Any?) -> String {
          guard let x, JSONSerialization.isValidJSONObject(x), let d = try? JSONSerialization.data(withJSONObject: x, options: [.sortedKeys])
          else { return "\(x ?? "")" }
          return String(decoding: d, as: UTF8.self)
        }
        if let b = ours[k] as? Bool { #expect(b == (v as? Bool), "\(type).\(k)") } else if JSONSerialization.isValidJSONObject(v) { #expect(canon(ours[k]) == canon(v), "\(type).\(k)") } else { #expect("\(ours[k] ?? "")" == "\(v)", "\(type).\(k)") }
      }
      #expect(NativeToWeb.validated(msg) == msg)
    }
  }

  /// One Settings on the Mac: this app reads and refuses the page's examples as the page does, and asks for the owner's own click on the same rows.
  @Test func theMacSettingsExamplesAndClickRowsAreTheSharedOnes() throws {
    let mac = try #require(try fixtures()["mac_settings"] as? [String: [[String: Any]]])
    for (list, readable) in [("valid", true), ("invalid", false)] {
      for e in try #require(mac[list]) where e["direction"] as? String == "web_to_native" {
        #expect((WebToNative.decode(try #require(e["message"])) != nil) == readable, "\(e["name"] ?? e["message"] ?? "")")
      }
    }
    let rows = try #require(mac["rows"])
    let page = rows.filter { $0["draw"] as? String == "page" }
    #expect(Set(page.compactMap { $0["id"] as? String }) == Set(MacSettingKey.allCases.map(\.rawValue)))
    #expect(Set(rows.compactMap { $0["id"] as? String }).subtracting(MacSettingKey.allCases.map(\.rawValue)) == Set(MacSettingsNativeRow.allCases.map(\.rawValue)))
    for r in page { #expect(r["press"] as? Bool == MacSettingKey(rawValue: r["id"] as? String ?? "")?.needsPress, "\(r)") }
    for r in rows {  // search finds a row by the words the Mac shows
      let id = r["id"] as? String ?? "", key = MacSettingKey(rawValue: id), native = MacSettingsNativeRow(rawValue: id)
      #expect(r["title"] as? String == key?.title ?? native?.title && r["line"] as? String == key?.line ?? native?.line, "\(id)")
      #expect(native == nil || r["tab"] as? String == native?.section.rawValue, "\(id)")
    }
    func offered(_ here: Bool) -> Bool { WebPolicy.userAgentApplicationName(version: "1", agentRunsHere: here).hasSuffix(",mac-settings") }
    #expect(offered(true) && !offered(false) && !WebPolicy.shellFeatures.contains("mac-settings"), "only on the Mac the agent runs on")
  }

  /// The Mac's part of Settings inside the page has the page's colours: a palette changed on one side alone would leave a patch in the page.
  @Test func theMacsCopyOfTheThemesIsThePages() throws {
    var folder = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { folder.deleteLastPathComponent() }
    for name in MacSettingsLook.ThemeName.allCases {
      let file = try JSONSerialization.jsonObject(with: Data(contentsOf: folder.appending(path: "packages/protocol/themes/\(name).json"))) as? [String: Any]
      for mode in [MacSettingsLook.Mode.light, .dark] {
        let page = try #require(file?[mode.rawValue] as? [String: String])
        for (token, ours) in Mirror(reflecting: MacTheme.palette(name, mode)).children {
          let css = "--" + (token ?? "").replacing(/2$/, with: "-2").replacing(/[A-Z]/) { "-" + $0.output.lowercased() }
          #expect(page[css] == String(format: "#%06x", ours as? UInt32 ?? 0), "\(name) \(mode) \(css)")
        }
      }
    }
  }

  /// The fixture's `run_witness` sample with `changes` applied (a nil value removes the field).
  private func witness(_ changes: [String: Any?]) -> [String: Any] {
    var o: [String: Any] = [
      "type": "run_witness", "thread_id": "general", "client_msg_id": "m_01JBF3V7Q8K2M4N6P8R0S1T2V4",
      "script_sha256": String(repeating: "a", count: 64),
    ]
    for (k, v) in changes { if let v { o[k] = v } else { o.removeValue(forKey: k) } }
    return o
  }

  @Test func theTypeScriptMustRejectListIsRejected() {
    let bad: [[String: Any]] = [
      ["type": "open_external", "url": "javascript:alert(1)"],
      ["type": "open_external", "url": "file:///etc/passwd"],
      ["type": "notify", "title": "T", "body": "b", "navigate": "https://evil.example.net"],
      ["type": "notify", "title": "T", "body": "b", "navigate": "/\\evil.example"],
      ["type": "notify", "title": "T", "body": "b", "navigate": "/\t/evil.example"],
      ["type": "badge", "count": 1, "extra": true],
      ["type": "eval", "js": "1"],
      ["type": "capture_ack", "req": "r12", "ok": false, "reason": "busy"],
      ["type": "capture_ack", "req": "r12", "ok": "yes"],
      ["type": "capture_ack", "req": "has space", "ok": true],
      ["type": "capture_ack", "req": "r12", "ok": true, "extra": 1],
      // the six run_witness entries of scripts/native-fixtures.ts MUST_REJECT, on the fixture's own sample
      witness(["script": "ls\n"]), witness(["input": "ls\n"]), witness(["script_sha256": String(repeating: "A", count: 64)]),
      witness(["script_sha256": String(repeating: "a", count: 63)]), witness(["client_msg_id": nil]), witness(["at": 0]),
    ]
    for m in bad { #expect(WebToNative.decode(m) == nil, "\(m) must be refused") }
  }

  /// The two `companion_state` entries of scripts/native-fixtures.ts MUST_REJECT. They are not on the list above because a bad
  /// `companion_state` is not "unknown": it decodes to `.companionInvalid`, which clears the feed (never nil, never the old feed).
  @Test func theCompanionMustRejectCasesAreInvalidNotNil() throws {
    let w = try #require(try fixtures()["web_to_native"] as? [String: Any])
    let sample = try #require(((w["companion_state"] as? [String: Any])?["sample"]) as? [String: Any])
    #expect(WebToNative.decode(sample) != nil)
    var withText = sample
    withText["text"] = "a thread name or a reply"
    #expect(WebToNative.decode(withText) == .companionInvalid)
    var negative = sample
    negative["needs"] = -1
    #expect(WebToNative.decode(negative) == .companionInvalid)
  }

  @Test func anOverLongNotifyIsRefused() {
    let long = String(repeating: "a", count: 2001)
    #expect(WebToNative.decode(["type": "notify", "title": "T", "body": long, "navigate": "/t/general"]) == nil)
    #expect(WebToNative.decode(["type": "notify", "title": String(repeating: "t", count: 201), "body": "b", "navigate": "/"]) == nil)
    #expect(WebToNative.decode(["type": "notify", "title": "T", "body": "b", "navigate": "/", "tag": ""]) == nil)
    #expect(WebToNative.decode(["type": "notify", "title": "T", "body": String(repeating: "b", count: 2000), "navigate": "/"]) != nil)
  }

  @Test func appPathRules() {
    for good in ["/", "/t/general", "/card/c_01ABC", "/settings/health", "/search?q=a%20b#x"] {
      #expect(AppPath.isValid(good), "\(good)")
    }
    for bad in ["", "t/x", "//evil.example", "https://evil.example", "/media/x", "/MEDIA/x", "/%6dedia/x", "/%256dedia/x", "/api/x",
      "/ws", "/bridge/x", "/hook/x", "/a/../media/x", "/a/%2e%2e/media", "/\\evil.com", "/ x", "/\u{1}", "/a\u{7f}b",
      "/" + String(repeating: "a", count: 600)]
    {
      #expect(!AppPath.isValid(bad), "\(bad)")
    }
  }

  @Test func externalUrls() {
    #expect(ExternalURL.parse("https://example.com/a") != nil)
    #expect(ExternalURL.parse("http://example.com") != nil)
    #expect(ExternalURL.parse("mailto:a@example.com") != nil)
    for bad in ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "talos://x", "https://", "ftp://x.com", ""] {
      #expect(ExternalURL.parse(bad) == nil, "\(bad)")
    }
  }

  @Test func theJavascriptLineIsASingleStringLiteral() throws {
    let nasty = "hi\"); alert(1); (\"\n\u{2028}</script>"
    let js = try #require(NativeToWeb.compose(threadId: "general", text: nasty).javascript())
    #expect(js.hasPrefix("window.talosNative && window.talosNative.receive(\""))
    #expect(js.hasSuffix("\")"))
    #expect(!js.contains("\n"))
    // The argument round-trips to exactly the validated JSON message.
    let arg = String(js.dropFirst("window.talosNative && window.talosNative.receive(".count).dropLast())
    let decoded = try #require(try JSONSerialization.jsonObject(with: Data(arg.utf8), options: [.fragmentsAllowed]) as? String)
    let obj = try #require(try JSONSerialization.jsonObject(with: Data(decoded.utf8)) as? [String: Any])
    #expect(obj["text"] as? String == nasty)
  }

  /// Runs the acknowledged script body against a page that has the given doors. Each door records its name and the raw message.
  private func runAcknowledged(_ m: NativeToWeb, doors: [String]) throws -> (result: JSValue, calls: [String]) {
    let ctx = try #require(JSContext())
    let body = try #require(m.acknowledgedJavascript())
    ctx.evaluateScript("var calls = []; var window = {}; window.talosNative = {};")
    for d in doors { ctx.evaluateScript("window.talosNative.\(d) = function (raw) { calls.push('\(d)'); calls.push(raw); return 'from \(d)' };") }
    if doors.isEmpty { ctx.evaluateScript("window.talosNative = undefined;") }
    let result = try #require(ctx.evaluateScript("(function () { \(body) })()"))
    let calls = try #require(ctx.evaluateScript("calls")?.toArray() as? [String])
    return (result, calls)
  }

  @Test func theAcknowledgedScriptUsesTheNewDoorWhenThePageHasItAndTheOldDoorOtherwise() throws {
    let m = NativeToWeb.compose(threadId: "work", text: "hi \"there\"\n")
    let both = try runAcknowledged(m, doors: ["receive", "receiveAck"])
    #expect(both.calls.first == "receiveAck" && both.calls.count == 2, "a newer page is asked through receiveAck only")
    #expect(both.result.toString() == "from receiveAck")
    let old = try runAcknowledged(m, doors: ["receive"])
    #expect(old.calls.first == "receive" && old.calls.count == 2, "an older page has only receive")
    #expect(old.result.toString() == "from receive")
    let none = try runAcknowledged(m, doors: [])
    #expect(none.result.isUndefined, "no receiver at all answers nothing")
    // The message reaches either door as exactly the validated JSON.
    let raw = try #require(both.calls.last)
    let obj = try #require(try JSONSerialization.jsonObject(with: Data(raw.utf8)) as? [String: Any])
    #expect(obj["text"] as? String == "hi \"there\"\n" && obj["thread_id"] as? String == "work")
    #expect(NativeToWeb.compose(threadId: "All", text: "x").acknowledgedJavascript() == nil)
  }

  @Test func enrollCodeNormalization() {
    #expect(EnrollCode.normalize("0123456789abcdefghjkmnpqrs") == "0123456789ABCDEFGHJKMNPQRS")
    #expect(EnrollCode.normalize("OIl123456789ABCDEFGHJKMNPQ") == "0111234567" + "89ABCDEFGHJKMNPQ")
    #expect(EnrollCode.normalize("ZZZZZZZZZZZZZZZZZZZZZZZZZZ") == nil)  // top bits
    #expect(EnrollCode.normalize("0123") == nil)
  }
}
