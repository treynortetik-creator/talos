import Foundation
import Testing
@testable import TalosDesktopCore

/// The seven rows of one Settings that need a person's own press (LOCKED): one press on that very row, in the last two seconds, for one set.
@Suite("One Settings: the press")
struct SettingsPressTests {
  /// A person's click at 10.0 that the script saw on "Automatic updates", then sets of those rows at those times: which were taken.
  private func taken(_ sets: [(MacSettingKey, Double)], before: (inout SettingsPress) -> Void = { _ in }, clicked: Bool = true) -> [Bool] {
    var p = SettingsPress(); p.began()
    if clicked { p.reached(at: 10) }
    p.pressed(.autoUpdate); before(&p)
    return sets.map { p.take($0.0, now: $0.1) }
  }

  @Test func onlyAPersonsPressOnThatRowCountsOnceAndNotForLong() {
    #expect(taken([(.autoUpdate, 12), (.autoUpdate, 12)]) == [true, false], "one press, one set")
    #expect(taken([(.autoUpdate, 12.1)]) == [false], "too long ago")
    #expect(taken([(.openAtLogin, 10.1), (.autoUpdate, 10.1)]) == [false, false], "another row, and the press is spent")
    #expect(taken([(.autoUpdate, 10)], clicked: false) == [false], "the page's word without an event of a person")
    #expect(taken([(.autoUpdate, 10.1)], before: { _ = $0.take(.autoUpdate, now: 10); $0.pressed(.autoUpdate) }) == [false], "one event, one press")
    var tab = SettingsPress(); tab.terminalDown(1, at: 10); var other = tab
    #expect(!other.takeTerminal(2, now: 10.1) && !other.takeTerminal(1, now: 10.1))
    #expect(tab.takeTerminal(1, now: 10.1) && !tab.takeTerminal(1, now: 10.1))
    var held = SettingsPress(), none = SettingsPress()
    held.reached(at: 7); held.released(at: 10); held.pressed(.autoUpdate)
    none.released(at: 10); none.pressed(.autoUpdate)
    #expect(held.take(.autoUpdate, now: 10.1) && !none.take(.autoUpdate, now: 10.1), "a held Space counts from its release, and a release alone is no press")
    #expect(taken([(.autoUpdate, 10.1)], before: { $0.began() }) == [false], "something else was pressed since, by whoever it was")
    let row = MacSettingsNativeRow.joinServer; var join = SettingsPress(); join.reached(at: 10); join.pressed(row)
    #expect(join.take(row, now: 10.1) && !join.take(row, now: 10.1), "\"Use another server…\" is a press of its own")
  }
  @Test func onePressCopiesOnlyTheChosenFile() throws {
    var run = SettingsPress(); run.reached(at: 10)
    var copy = run, setting = run; setting.pressed(.autoUpdate)
    let request = copy.pressed(copy: "a") ?? ""; var other = copy, wrong = copy, row = copy
    let window = try ShellPaneReachTests.code("apps/desktop/Sources/TalosDesktop/SyntheticInputGuard.swift")
    let clearsRun = window.contains("settingAimedAt()\n    return settingsPress.pressed(copy: id)") && window.contains("func settingAimedAt() { activation = HumanActivation() }")
    func takes(_ p: inout SettingsPress, _ id: String = "a") -> Bool { p.take(copy: id, request: request, now: 10.1) }
    let separate = clearsRun && !takes(&run) && !takes(&setting) && !row.take(.autoUpdate, now: 10.1)
    #expect(separate && !takes(&other, "b") && !wrong.take(copy: "a", request: "other", now: 10.1) && takes(&copy) && !takes(&copy))
  }
}
