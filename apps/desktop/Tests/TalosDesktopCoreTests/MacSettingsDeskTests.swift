import Foundation
import Testing

@testable import TalosDesktopCore

/// One Settings on the Mac: what goes to the page, in which order. A Mac made of plain values; "Show Talos in the Dock" stands for every row.
@MainActor
@Suite("One Settings: the answers")
struct MacSettingsDeskTests {
  @MainActor final class Mac {
    var facts = MacSettingsGate.Facts()
    var answers = true
    var sent: [[String: Any]] = []
    var refusesAtOnce = false
    var saves: [@MainActor @Sendable (Bool) -> Void] = []
    var late: [@MainActor @Sendable () -> Void] = []
    lazy var desk = MacSettingsDesk(
      deps: .init(
        answers: { self.answers }, facts: { _ in self.facts }, windowIsKey: { true }, takePress: { _ in false },
        apply: { _, value, then in
          if self.refusesAtOnce { return then(false) }
          self.facts.dockIcon = value == .on(true)
          self.saves.append(then)
        }, send: { self.sent.append($0.object) }, after: { _, run in self.late.append(run) }))

    /// What the page got: the Dock row's value of each list, or the answer to a set.
    var heard: [String] { Self.heard(sent) }
    static func heard(_ messages: [[String: Any]]) -> [String] {
      messages.map { m in
        if let rows = m["rows"] as? [[String: Any]] { return "\(rows.first { $0["key"] as? String == "show_in_dock" }?["value"] as? Bool ?? false)" }
        return m["reason"] as? String ?? "ok"
      }
    }
    func asked(_ value: Bool = true) {
      desk.get()
      sent = []
      desk.set(req: "r12", key: .showInDock, value: .on(value))
    }
  }

  /// The four exchanges both sides agreed on (`sequences` in packages/protocol/fixtures/native/messages.json).
  @Test func theListGoesBeforeTheAnswerAndAFailedSaveShowsTheOldValueFirst() throws {
    let macs = (0..<4).map { _ in Mac() }
    macs[3].refusesAtOnce = true
    for mac in macs { mac.asked() }
    macs[0].saves[0](true)
    macs[1].facts.dockIcon = false
    macs[1].saves[0](false)
    macs[2].facts.dockIcon = false  // changed back in a menu before the save was over
    macs[2].saves[0](true)
    var url = URL(fileURLWithPath: #filePath)
    for _ in 0..<5 { url.deleteLastPathComponent() }
    let file = try JSONSerialization.jsonObject(with: Data(contentsOf: url.appending(path: "packages/protocol/fixtures/native/messages.json")))
    let shared = try #require(((file as? [String: Any])?["mac_settings"] as? [String: Any])?["sequences"] as? [[String: Any]])
    let agreed = shared.map { Mac.heard(($0["steps"] as? [[String: Any]] ?? []).dropFirst().compactMap { $0["message"] as? [String: Any] }) }
    #expect(macs.map(\.heard) == agreed)
    #expect(macs[1].sent.compactMap { $0["rev"] as? Int } == [2, 3], "the number only grows")
  }

  @Test func aSaveThatTakesTooLongIsRefusedInTimeAndAPressRowWithoutAPressIsNotSaved() {
    let slow = Mac()
    slow.asked()
    slow.late[0]()
    #expect(slow.heard == ["true", "false", "could_not_save"])
    slow.saves[0](true)
    #expect(slow.heard.last == "true", "it came through after all")
    let mac = Mac()
    mac.asked()
    mac.desk.set(req: "r13", key: .autoUpdate, value: .on(false))
    #expect(mac.heard.last == "needs_click" && mac.saves.count == 1)
  }

  @Test func aPageThatIsNotAnsweredHearsNothingAndNullAlwaysHides() {
    let mac = Mac()
    let look = MacSettingsLook(mode: .dark, name: .talos, textSize: .standard)
    let room = TerminalViewRect(x: 300, y: 80, width: 500, height: 400)
    mac.desk.open(.setup, rect: room, look: look, row: nil)
    #expect(mac.desk.part?.section == .setup)
    mac.answers = false
    mac.desk.open(.setup, rect: nil, look: look, row: nil)
    #expect(mac.desk.part == nil)
    mac.desk.open(.setup, rect: room, look: look, row: nil)
    mac.asked()
    #expect(mac.desk.part == nil && mac.sent.isEmpty && mac.saves.isEmpty)
  }
}
