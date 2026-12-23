import Foundation
import Testing
@testable import TalosDesktopCore

@Suite("ReviewD4 status")
struct ReviewD4StatusTests {
  func icon(_ i: HealthModel.Inputs) -> HealthSummary.Icon { HealthModel.summarize(i).icon }
  let running = HealthModel.Session.running(activity: "idle")

}

@Suite("ReviewD4 notifications")
struct ReviewD4NotificationTests {

}

@Suite("ReviewD5 hotkey")
struct ReviewD5HotkeyTests {
  /// Compose.swift:60 lists "cmd+opt+esc", but the canonical text is "opt+cmd+esc", so the entry can never match.
  @Test func forceQuitIsRefused() {
    #expect(throws: HotkeySpec.ParseError.self) { try HotkeySpec.parse("cmd+opt+esc") }
  }

  /// A bound hotkey is swallowed in every app. ⌘C anywhere would open compose instead of copying; ⌃C would stop reaching
  /// every terminal; ⌥E is how a lot of people type é.
  @Test(arguments: ["cmd+c", "cmd+v", "cmd+x", "cmd+z", "cmd+a", "cmd+s", "cmd+w", "cmd+shift+tab", "ctrl+c", "ctrl+d", "opt+e"])
  func everydayKeysCannotBeBoundSystemWide(_ text: String) {
    #expect(throws: HotkeySpec.ParseError.self) { try HotkeySpec.parse(text) }
  }

}

@Suite("ReviewD6 checklist")
struct ReviewD6ChecklistTests {
  func row(_ id: String, _ i: FirstRun.Inputs) -> FirstRun.Row? { FirstRun.rows(i).first { $0.id == id } }

}
