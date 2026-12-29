import Foundation
import Testing
import TalosDesktopCore

@testable import TalosSupervisor

/// `PaneAnswerDriver` on scripted screens: the steps of an answer, and every way it stops. No tmux: a scripted pane, a log of what was sent (the gate
/// is asked with the real `KeyGuard` against the scripted pane, so a send the gate would refuse comes back `.refused`, as `sendKey` does).
@Suite("Pane answer driver")
struct PaneAnswerDriverTests {
  final class Pane: @unchecked Sendable {
    private let lock = NSLock()
    var screens: [[String]]
    var sent: [String] = []
    var typing: PaneAnswerDriver.Blocked?
    var outcome: SendOutcome = .sent
    var reads = 0
    /// What a successful key does to the screen: the next scripted screen is drawn.
    var advance: [String: Int] = [:]
    var now = 0.0
    init(_ s: [[String]]) { screens = s }
    var current: [String]? { lock.withLock { screens.first } }
    func read() -> [String]? { lock.withLock { reads += 1; return screens.first } }
    func key(_ step: PaneAnswerDriver.Step, _ intent: KeyGuard.Intent) -> SendOutcome {
      lock.withLock {
        guard KeyGuard.refusal(screens.first, intent: intent) == nil else { return .refused }
        let name: String
        switch step {
        case .number(let n): name = "DIGIT:\(n.value)"
        case .text(let t): name = "TEXT:\(t.text)"
        case .enter: name = "ENTER"
        case .escape: name = "ESC"
        case .backspaces(let n): name = "BSPACE:\(n)"
        case .arrow(let a): name = a.rawValue
        }
        if outcome == .sent || outcome == .unknown { sent.append(name) }
        if let n = advance[name], screens.count > 1 {
          for _ in 0..<min(n, screens.count - 1) { screens.removeFirst() }
        }
        return outcome
      }
    }
  }

  static func rows(_ n: String, synthetic: Bool = false) throws -> [String] {
    let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("Fixtures/" + (synthetic ? "synthetic" : "real-2.1.318"))
    return TmuxCommands.parseCapture(try String(contentsOf: dir.appendingPathComponent(n + ".txt"), encoding: .utf8))
  }

  func driver(_ p: Pane, _ screen: PaneSelect.Screen) -> PaneAnswerDriver {
    var d = PaneAnswerDriver(
      kind: screen.kind, bound: screen.bound, freeText: screen.freeText, read: { p.read() }, typing: { p.typing }, send: { p.key($0, $1) },
      awake: { p.now })
    d.pause = { p.now += 0.5 }
    d.echoWait = 2
    return d
  }

  func screen(_ rows: [String]) throws -> PaneSelect.Screen { try #require(PaneSelect.read(rows: rows)) }

  @Test func aScreenThatChangedSinceTheOfferPressesNothingAtEachLook() throws {
    let tool = try Self.rows("bash-permission"), other = try Self.rows("bash-permission-other", synthetic: true)
    let s = try screen(tool)
    // changed before the first look
    let a = Pane([other])
    #expect(driver(a, s).run(option: 0, text: nil) == .changed && a.sent.isEmpty)
    // between the first look and the last look, straight before the key
    final class Flip: @unchecked Sendable { var n = 0 }
    let flip = Flip()
    let p = Pane([tool])
    var d = driver(p, s)
    d.read = {
      flip.n += 1
      return flip.n >= 2 ? other : tool
    }
    #expect(d.run(option: 0, text: nil) == .changed && p.sent.isEmpty, "the last look is another prompt")
    // unreadable, the usage-limit menu
    var e = driver(Pane([tool]), s)
    e.read = { nil }
    #expect(e.run(option: 0, text: nil) == .changed)
    let limit = Pane([try Self.rows("usage-limit", synthetic: true)])
    #expect(driver(limit, s).run(option: 0, text: nil) == .changed && limit.sent.isEmpty)
  }

  @Test func aPersonTypingInThePaneBlocksEveryKeyAndASendThatCannotBeCheckedIsNotMade() throws {
    let tool = try Self.rows("bash-permission"), s = try screen(tool)
    for b in [PaneAnswerDriver.Blocked.typing, .unreadable] {
      let p = Pane([tool])
      p.typing = b
      #expect(driver(p, s).run(option: 0, text: nil) == .blocked(b) && p.sent.isEmpty)
    }
  }

  @Test func theWordsAreNotTypedUnlessTheFieldTookFocusAndNotEnteredUnlessTheyShow() throws {
    let ask = try Self.rows("askuser-select"), onText = try Self.rows("askuser-cursor-on-text", synthetic: true)
    let s = try screen(ask)
    // the digit did nothing (the field never took focus): nothing more is sent
    let a = Pane([ask])
    #expect(driver(a, s).run(option: 2, text: "purple") == .partial && a.sent == ["DIGIT:3"])
    // the field took focus, but the words never show: no Enter
    let b = Pane([ask, onText])
    b.advance = ["DIGIT:3": 1]
    #expect(driver(b, s).run(option: 2, text: "purple") == .partial && b.sent == ["DIGIT:3", "TEXT:purple"], "\(b.sent)")
    // the screen became another prompt after the digit: the words are not typed
    let c = Pane([ask, try Self.rows("askuser-multi", synthetic: true)])
    c.advance = ["DIGIT:3": 1]
    #expect(driver(c, s).run(option: 2, text: "purple") == .partial && c.sent == ["DIGIT:3"], "\(c.sent)")
  }

  static func usage(_ n: String) throws -> [String] { try rows(n, synthetic: true) }
  static func typed(_ rows: [String], _ text: String) -> [String] { rows.map { r in r.hasPrefix("❯") && r.dropFirst().allSatisfy { $0 == " " || $0 == "\u{00A0}" } ? "❯\u{00A0}" + text : r } }

  @Test func switchModelIsEscapeThenSlashModelThenEnterEachOnItsOwnLook() throws {
    let menu = try Self.usage("usage-limit"), idle = try Self.usage("usage-limit-after-esc"), s = try screen(menu)
    let p = Pane([menu, idle, Self.typed(idle, "/model"), idle])
    p.advance = ["ESC": 1, "TEXT:/model": 1, "ENTER": 1]
    #expect(driver(p, s).run(option: 1, text: nil) == .delivered)
    #expect(p.sent == ["ESC", "TEXT:/model", "ENTER"])
  }

  @Test func theTypingAndTheEnterAreRefusedWhenThePromptAfterEscapeIsNotThatLimits() throws {
    let menu = try Self.usage("usage-limit"), s = try screen(menu)
    // after Escape the pane shows another limit's headline: /model is not typed
    let otherIdle = try Self.usage("usage-limit-after-esc").map { $0.replacingOccurrences(of: "Fable", with: "Opus") }
    let p = Pane([menu, otherIdle])
    p.advance = ["ESC": 1]
    #expect(driver(p, s).run(option: 1, text: nil) == .usageStopped(.closed) && p.sent == ["ESC"])
    // the words never reached the box: no Enter
    let idle = try Self.usage("usage-limit-after-esc")
    let q = Pane([menu, idle])
    q.advance = ["ESC": 1]
    #expect(driver(q, s).run(option: 1, text: nil) == .usageStopped(.closed) && q.sent == ["ESC", "TEXT:/model"])
  }

  /// R1-2: the Enter was refused (the cursor of Claude's list is on /memory), `/model` is in the box: guarded Backspaces take it out, and it is said as it is.
  @Test func anEnterThatIsRefusedIsFollowedByBackspacesAndSaidAsClosedAndCleared() throws {
    let menu = try Self.usage("usage-limit"), idle = try Self.usage("usage-limit-after-esc"), s = try screen(menu)
    let memory = ["  ❯ /memory       Edit memory files", "    /model        Set the AI model"]
    func withList(_ r: [String]) -> [String] { Array(r[...r.lastIndex(where: { $0.hasPrefix("────") })!]) + memory }
    let typedList = withList(Self.typed(idle, "/model"))
    let p = Pane([menu, idle, typedList, idle])
    p.advance = ["ESC": 1, "TEXT:/model": 1, "BSPACE:6": 1]
    #expect(driver(p, s).run(option: 1, text: nil) == .usageStopped(.cleared))
    #expect(p.sent == ["ESC", "TEXT:/model", "BSPACE:6"], "no Enter, and the Backspaces once: \(p.sent)")
    // the Backspaces went and the words are still there
    let stuck = Pane([menu, idle, typedList])
    stuck.advance = ["ESC": 1, "TEXT:/model": 1]
    #expect(driver(stuck, s).run(option: 1, text: nil) == .usageStopped(.typed))
    #expect(stuck.sent == ["ESC", "TEXT:/model", "BSPACE:6"])
    // someone typing in the pane after the words went in: no Enter and no Backspace, and it says /model is still there
    let busy = Pane([menu, idle, Self.typed(idle, "/model")])
    busy.advance = ["ESC": 1, "TEXT:/model": 1]
    var d = driver(busy, s)
    final class Calls: @unchecked Sendable { var n = 0 }
    let c = Calls()
    d.typing = { c.n += 1; return c.n >= 4 ? .typing : nil }
    #expect(d.run(option: 1, text: nil) == .usageStopped(.typed))
    #expect(busy.sent == ["ESC", "TEXT:/model"], "\(busy.sent)")
    // the box holds something else by then (the owner typed): the guard refuses the Backspaces, so nothing of theirs is deleted
    let theirs = Pane([menu, idle, withList(Self.typed(idle, "/model and my own words"))])
    theirs.advance = ["ESC": 1, "TEXT:/model": 1]
    #expect(driver(theirs, s).run(option: 1, text: nil) == .usageStopped(.closed))
    #expect(theirs.sent == ["ESC", "TEXT:/model"], "no Enter and no Backspace on words that are not ours: \(theirs.sent)")
  }
}
