import Foundation
import Testing

@testable import TalosDesktopCore

/// One Settings on the Mac: what goes to the page, in which order. A Mac made of plain values; "Show Talos in the Dock" stands for every row.
@MainActor
@Suite("One Settings: the answers")
struct MacSettingsDeskTests {
  @MainActor final class Mac {
    var facts = MacSettingsGate.Facts()
    var sent: [[String: Any]] = []
    var saves: [@MainActor @Sendable (Bool) -> Void] = []
    var late: [@MainActor @Sendable () -> Void] = []
    lazy var desk = MacSettingsDesk(
      deps: .init(
        answers: { true }, facts: { _ in self.facts }, windowIsKey: { true }, takePress: { _ in false },
        apply: { _, value, then in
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
}
