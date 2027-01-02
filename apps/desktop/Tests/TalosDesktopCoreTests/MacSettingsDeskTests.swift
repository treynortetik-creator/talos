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
    /// The box: what came of the last question, and its yes button.
    var box = MacSettingsDesk.Asked.noPress
    var yes: (@MainActor () -> Void)?
    var applied: [Bool] = []
    var front = true
    lazy var desk = MacSettingsDesk(
      deps: .init(
        answers: { true }, facts: { _ in self.facts }, windowIsKey: { self.front }, takePress: { _ in false },
        apply: { _, value, pressed, then in
          self.facts.dockIcon = value == .on(true)
          self.saves.append(then)
          self.applied.append(pressed)
        }, ask: { _, _, yes in
          self.yes = yes
          return self.box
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

  @Test func aSaveThatTakesTooLongIsRefusedInTime() {
    let slow = Mac()
    slow.asked()
    slow.late[0]()
    #expect(slow.heard == ["true", "false", "could_not_save"])
    slow.saves[0](true)
    #expect(slow.heard.last == "true", "it came through after all")
  }

  @Test func theRowsThatTakeAPress() {
    #expect(MacSettingKey.allCases.filter(\.needsPress) == [.openAtLogin, .autoUpdate, .startSessionOnLaunch, .autoRestart, .keepWorking, .unstickMain, .sdkDefault, .ownCheck])
  }

  /// The eight rows that take a press, each turned the other way.
  @Test(arguments: MacSettingKey.allCases.filter(\.needsPress))
  func withoutAPressNothingIsSavedBeforeTheYesAndAChangeMeanwhileSavesNothing(key: MacSettingKey) {
    let mac = Mac()
    (mac.facts.configured, mac.facts.tmuxUsable) = (true, true)
    let turned = MacSettingsGate.value(key, mac.facts) == .on(false)
    func ask() -> String {
      mac.desk.set(req: "r1", key: key, value: .on(turned))
      return mac.heard.last ?? ""
    }
    #expect(ask() == "needs_click" && mac.applied.isEmpty, "no press, and no click that was seen")
    (mac.box, mac.front, mac.yes) = (.box, false, nil)
    #expect(ask() == "needs_click" && mac.applied.isEmpty && mac.yes == nil, "the window is not in front")
    mac.front = true
    #expect(ask() == "ok" && mac.applied.isEmpty, "the box is up, nothing is saved")
    let yes = mac.yes
    mac.box = .notNow
    #expect(ask() == "needs_click" && mac.applied.isEmpty)
    yes?()
    #expect(mac.applied == [true], "the yes saves, as a press would")
    mac.box = .box
    (mac.facts.loginItem, mac.facts.sdkDefault, mac.facts.fullGuards) = (true, true, true)
    (mac.facts.config.autoUpdate, mac.facts.config.startSessionOnLaunch, mac.facts.config.autoRestart, mac.facts.config.unstickMain) = (turned, turned, turned, turned)
    (mac.facts.config.host, mac.facts.config.ownCheck) = (KeepWorking.choice(turningOn: turned), turned)
    yes?()
    #expect(mac.applied == [true], "the row changed since the box came up")
  }

  @Test func keepingAwakeAsksBeforeItAlsoSetsTalosToOpenAtLogin() {
    let mac = Mac()
    mac.box = .box
    mac.desk.set(req: "r1", key: .keepAwakeOnAC, value: .whileWorking)
    #expect(mac.applied.isEmpty)
    mac.box = .notNow
    mac.desk.set(req: "r2", key: .keepAwakeOnAC, value: .whileWorking)
    #expect(mac.applied.isEmpty && mac.heard.last == "needs_click", "never the sleep alone after a click that was seen")
    mac.box = .noPress
    mac.desk.set(req: "r3", key: .keepAwakeOnAC, value: .whileWorking)
    #expect(mac.applied == [false], "an older page: the sleep alone, as before")
  }
}
