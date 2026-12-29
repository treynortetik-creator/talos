import Foundation
import Testing
@testable import TalosDesktopCore

/// The key guard (`KeyGuard`): an allowlist by what the sender means to press, decided from the live region only, and no key to the
/// usage-limit menu or to any select Talos cannot name. Checked against the table the Linux supervisor's guard is checked against
/// (Fixtures/key-guard-vectors.json, read by apps/bridge/test/supervisor/usage-limit.test.ts too), so the two sides allow the same keys.
@Suite("The key guard")
struct KeyGuardTests {
  static let fixtures = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("Fixtures")

  struct Vectors: Decodable {
    var captures: [String: [String]]
    struct Probes: Decodable {
      struct Probe: Decodable {
        var name: String
        var rows: [String]
        var box_empty: Bool
      }
      var probes: [Probe]
    }
    var status_row_probes: Probes
    struct PaneIntent: Decodable {
      var name: String
      var capture: String?
      var hostile: String?
      var kind: String
      var bound: String
      var allow: Bool
    }
    var pane_intents: [PaneIntent]
  }

  /// The pane-card rows both guards are checked against. A row's `number` is
  /// Linux's: the Mac's intent carries the screen only. At the usage limit the Mac's key is its own card's Escape.
  @Test func theSharedPaneIntentRowsAllowExactlyWhatTheTableSays() throws {
    struct Hostile: Decodable { var hostile: [String: [String]] }
    let hostile = try JSONDecoder().decode(Hostile.self, from: Data(contentsOf: Self.fixtures.appendingPathComponent("pane-select-vectors.json"))).hostile
    let rows = try Self.vectors().pane_intents
    for v in rows {
      let screen = try v.hostile.map { try #require(hostile[$0], "\(v.name)") } ?? Self.capture(try #require(v.capture, "\(v.name)"))
      let kind = try #require(PaneSelect.Kind(rawValue: v.kind), "\(v.name)")
      let intent: KeyGuard.Intent
      if kind == .usageLimit {
        let limit = UsageLimitScreen.limitKey(PaneSelect.read(rows: screen.map(InputBoxAttributes.stripEscapes))?.limit ?? .init())
        intent = .usageLimit(KeyGuard.UsageBinding(bound: v.bound, limit: limit, step: .escape))
      } else {
        intent = .pane(KeyGuard.PaneBinding(kind: kind, bound: v.bound))
      }
      #expect(KeyGuard.allows(screen, intent: intent) == v.allow, "\(v.name)")
    }
  }

  static func vectors() throws -> Vectors {
    try JSONDecoder().decode(Vectors.self, from: Data(contentsOf: fixtures.appendingPathComponent("key-guard-vectors.json")))
  }

  /// Every intent a Mac sender may state, by the table's names: every `KeyGuard.DialogKind` (the first-start looks `theme`, `security_notes`,
  /// `login_success` and the API-key card's `api_key` are the senders of `SupervisorFirstStart`).
  static let intents: [(String, KeyGuard.Intent)] =
    [("box-empty", .box(.empty)), ("box-ours", .box(.ours))] + KeyGuard.DialogKind.allCases.map { ($0.rawValue, .dialog($0)) }

  /// A capture's rows, coloured when its .ansi.txt exists (the live guard always has colours).
  static func capture(_ rel: String) throws -> [String] {
    let ansi = fixtures.appendingPathComponent(rel.replacingOccurrences(of: ".txt", with: ".ansi.txt"))
    let url = rel.hasSuffix(".txt") && FileManager.default.fileExists(atPath: ansi.path) ? ansi : fixtures.appendingPathComponent(rel)
    return TmuxCommands.parseCapture(try String(contentsOf: url, encoding: .utf8))
  }

  static func allowed(_ rows: [String]) -> [String] { intents.filter { KeyGuard.allows(rows, intent: $0.1) }.map(\.0) }

  static let rule = String(repeating: "─", count: 60)
  static let box = [rule, "❯ ", rule]

  /// A capture whose intents the Mac reads differently from the shared table while a change waits for the table's owner (who agrees it
  /// with the Linux side). Empty: the table holds every change. Remove an entry once the shared table says the same.
  /// api-key.txt: the Mac answers the API-key question from its card (`ApiKeyCard`, a real click moves the cursor and presses Enter). The Linux
  /// guard has no such key yet (its answer is the signed phone tap, the next round of docs/PANE-PROMPTS), so the shared table lists none.
  /// Remove this entry when the table names `api_key` for it.
  static let pendingTableChanges: [String: [String]] = ["real-first-start-2.1.322/api-key.txt": ["api_key"]]

  @Test func everyRealCaptureAllowsExactlyWhatTheSharedTableSays() throws {
    let v = try Self.vectors()
    var seen: [String] = []
    for dir in try FileManager.default.contentsOfDirectory(atPath: Self.fixtures.path) where dir.hasPrefix("real") {
      let root = Self.fixtures.appendingPathComponent(dir)
      let walk = FileManager.default.enumerator(atPath: root.path)
      while let f = walk?.nextObject() as? String {
        if f.hasSuffix(".txt"), !f.hasSuffix(".ansi.txt") { seen.append(dir + "/" + f) }
      }
    }
    #expect(seen.sorted() == v.captures.keys.sorted(), "a capture missing from the table, or one the table names that is gone")
    let mine = Set(Self.intents.map(\.0))
    for rel in seen.sorted() {
      let listed = Self.pendingTableChanges[rel] ?? v.captures[rel] ?? []
      let want = Self.intents.map(\.0).filter { listed.contains($0) && mine.contains($0) }
      #expect(Self.allowed(try Self.capture(rel)) == want, "\(rel)")
    }
  }

  @Test func noIntentOrAnUnreadablePaneGetsNoKey() throws {
    let empty = try Self.capture("real-2.1.318/empty-input.txt")
    #expect(KeyGuard.allows(empty, intent: .box(.empty)), "control: the empty box takes the line")
    #expect(KeyGuard.refusal(empty, intent: nil)?.why == "no_intent")
    for (n, i) in Self.intents { #expect(KeyGuard.refusal(nil, intent: i)?.why == "unreadable", "\(n)") }
  }

  @Test func onlyRecognizedStatusRowsAllowTypingAndEnter() throws {
    let probes = try Self.vectors().status_row_probes.probes
    var wrong: [String] = []
    for t in probes {
      let rows = ["⏺ Done.", Self.rule, "❯ ", Self.rule] + t.rows
      if KeyGuard.allows(rows, intent: .box(.empty)) != t.box_empty { wrong.append(t.name) }
      let ours = ["⏺ Done.", Self.rule, "❯ " + PointerTyper.text, Self.rule] + t.rows
      if KeyGuard.allows(ours, intent: .box(.ours)) != t.box_empty { wrong.append(t.name + " (Enter)") }
    }
    #expect(wrong.isEmpty, "\(wrong)")
    // a refused part's shape for the audit: its length and its character classes, never its text
    let under = ["⏺ Done.", Self.rule, "❯ ", Self.rule, "  ⏸ manual mode on · Proceed?"]
    #expect(KeyGuard.refusedStatusShapes(under) == ["8:aAp"])
  }

  @Test func theEnterGoesOnlyOnExactlyTalossLine() throws {
    let typed = try Self.capture("real-2.1.319/owed-capture/05-typed-30.txt")
    #expect(KeyGuard.allows(typed, intent: .box(.ours)))
    let swap = { (a: String, b: String) in typed.map { $0.replacingOccurrences(of: a, with: b) } }
    #expect(!KeyGuard.allows(swap("thread. Call", "thread.  Call"), intent: .box(.ours)))
    #expect(!KeyGuard.allows(swap("  thread. Call", "    thread. Call"), intent: .box(.ours)))
    #expect(!KeyGuard.allows(swap("read_inbound.", "read_inbound. x"), intent: .box(.ours)))
    #expect(!KeyGuard.allows(swap("Talos: new", "Talos:\tnew"), intent: .box(.ours)))
  }

  private static let working = ["❯ are you there?", "", "✻ Pondering… (19s · ↓ 77 tokens)", "", rule, "❯ ", rule,
    "  ⏵⏵ bypass permissions on · esc to interrupt"]

  @Test func anEscapeMeantAsInterruptGoesOnlyToARequestInFlightWithAnEmptyBox() {
    #expect(KeyGuard.refusal(Self.working, intent: .interrupt) == nil)
  }

  @Test func noEscapeWhileSomeoneIsTypingAPromptIsUpOrNothingIsRunning() {
    var typing = Self.working
    typing[5] = "❯\u{00A0}half a sentence"
    #expect(KeyGuard.refusal(typing, intent: .interrupt)?.why == "box_not_empty")
    let idle = ["❯ hello", "", "⏺ Hi.", "", Self.rule, "❯ ", Self.rule, "  ⏵⏵ bypass permissions on"]
    #expect(KeyGuard.refusal(idle, intent: .interrupt)?.why == "not_working", "an idle Main gets no Escape")
    let permission = ["⏺ Bash(ls)", "", Self.rule, " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again", "   3. No", "", " Esc to cancel"]
    #expect(KeyGuard.refusal(permission, intent: .interrupt) != nil, "a permission dialog is answered by Escape: never sent")
    #expect(KeyGuard.refusal(nil, intent: .interrupt)?.why == "unreadable")
    #expect(KeyGuard.refusal(Self.working, intent: nil)?.why == "no_intent")
  }

  private static let blankIdle = ["❯ hello", "", "⏺ Read(file)", "", rule, "❯ ", rule, "  ⏵⏵ bypass permissions on"]

  @Test func noBlankEscapeOverADraftADialogOrAnUnreadableScreen() {
    var draft = Self.blankIdle
    draft[5] = "❯\u{00A0}half a sentence"
    #expect(KeyGuard.refusal(draft, intent: .interruptBlank)?.why == "box_not_empty")
    let permission = ["⏺ Bash(ls)", "", Self.rule, " Do you want to proceed?", " ❯ 1. Yes", "   2. Yes, and don't ask again", "   3. No", "", " Esc to cancel"]
    #expect(KeyGuard.refusal(permission, intent: .interruptBlank) != nil, "a dialog is answered by Escape: never sent")
    #expect(KeyGuard.refusal(["⏺ Read(file)", "", "no box here"], intent: .interruptBlank)?.why == "no_input_box")
    #expect(KeyGuard.refusal(nil, intent: .interruptBlank)?.why == "unreadable")
  }

  @Test func theBlankEscapeNeedsThisTicksPendingTurnAndTheWait() {
    // the sender's side of the rule (the gate sees only the screen): a nil or an answered transcript, or a wait not yet passed, never picks it
    func ready(_ tail: MainStall.Transcript?, at t: Double) -> Bool {
      var w = MainWatch()
      let told = Date(timeIntervalSince1970: 1_000)
      var s = BridgeStatus(pid: 42, mode: .live, relayConnected: true, lastConnectAt: nil, lastCloseCode: nil, queueDepth: 0, permissionRelay: false, updatedAt: Date())
      s.unseenOldestAt = told
      s.mainResend = true
      for i in 0...Int(t) {
        w.observe(status: s, paneOutputAt: nil, awakeNow: Double(i))
        w.observeStall(rows: Self.blankIdle, transcript: tail, awakeNow: Double(i))
      }
      return w.blankStallReady(awakeNow: t)
    }
    let pending = MainStall.Transcript(size: 100, tail: .awaitingModel(since: nil))
    #expect(ready(pending, at: 90))
    #expect(!ready(pending, at: 89), "the blank wait has not passed")
    #expect(!ready(nil, at: 300), "an unreadable transcript with a blank pane is an idle prompt")
    #expect(!ready(.init(size: 100, tail: .answered), at: 300))
  }
}
