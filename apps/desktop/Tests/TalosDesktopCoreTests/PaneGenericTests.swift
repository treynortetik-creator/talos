import Foundation
import Testing

@testable import TalosDesktopCore

/// The generic menu card's reader: every numbered menu read whole is a card (how risky it is, the bridge says); one with a field, tabs, boxes,
/// hidden or cut text, or that another reader owns, is none. SYNTHETIC screens (../synthetic).
@Suite("Generic menu reader")
struct PaneGenericTests {
  static func menu() throws -> [String] { try RealScreens.rows("generic-select", in: "synthetic") }

  /// The menu with one text swapped for another (the text must be there, or the test proves nothing).
  static func menu(_ old: String, _ new: String) throws -> [String] {
    let rows = try menu()
    #expect(rows.contains { $0.contains(old) }, "not in the menu: \(old)")
    return rows.map { $0.replacingOccurrences(of: old, with: new) }
  }

  /// A menu drawn like the fixture's, with other words: the rows of text under the rule, then the numbered rows, `❯` on the first.
  static func drawn(_ title: [String], _ options: [String]) throws -> [String] {
    let rows = try menu()
    let rule = try #require(rows.firstIndex { $0.hasPrefix("\u{2500}") })
    let numbered = options.enumerated().map { ($0.offset == 0 ? "\u{276F} " : "  ") + "\($0.offset + 1). \($0.element)" }
    return Array(rows[...rule]) + title.map { " " + $0 } + [""] + numbered + ["", PaneSelect.genericFooters[0]]
  }

  /// Whether the drawing is a card: the Mac reads every readable numbered menu; the bridge says how risky it is (apps/bridge/src/generic-menu.ts).
  static func card(_ title: [String], _ options: [String]) throws -> PaneSelect.Screen? { PaneSelect.read(rows: try drawn(title, options)) }

  static let format: [String] = ["Choose how to go on"]

  /// A row that may focus a text field: a digit would leave the cursor in an input.
  @Test(arguments: ["Name:", "Other", "Enter a new API key"])
  func ARowThatLooksLikeATextFieldStaysAtTheMac(label: String) throws {
    #expect(try Self.card(Self.format, [label, "Cancel"]) == nil, "\(label)")
  }

  /// With the cursor on a row that can open a field, a digit may be typed into it: no card, and no key onto a card already made.
  @Test func noDigitGoesWhileTheCursorIsOnATypingRow() throws {
    let deny = "No, and tell Claude what to do differently (esc)"
    let rows = try Self.drawn(Self.format, ["Go on", deny])
    let s = try #require(PaneSelect.read(rows: rows), "control: the cursor is elsewhere")
    let moved = rows.map { $0.replacingOccurrences(of: "\u{276F} 1.", with: "  1.").replacingOccurrences(of: "  2. No", with: "\u{276F} 2. No") }
    #expect(moved != rows && PaneSelect.read(rows: moved) == nil)
    let intent = KeyGuard.Intent.pane(.init(kind: .genericSelect, bound: s.bound))
    #expect(KeyGuard.refusal(rows, intent: intent) == nil)
    #expect(KeyGuard.refusal(moved, intent: intent)?.why == "not_generic_select")
  }

  @Test(arguments: ["[ ] CSV", "CSV \u{2714}"])
  func aMenuWithCheckboxesOrAPickedMarkStaysAtTheMac(label: String) throws {
    #expect(try Self.card(Self.format, ["Copy it", label]) == nil, "\(label)")
  }

  @Test(arguments: ["real-2.1.318/trust-dialog.txt", "real-2.1.318/bash-permission.txt", "synthetic/bash-permission-garbled.txt"])
  func aPermissionPromptNeverBecomesAGenericMenu(path: String) throws {
    let rows = try KeyGuardTests.capture(path)
    #expect(PaneSelect.read(rows: rows)?.kind != .genericSelect)
  }

  @Test func theKeyGuardLetsOnlyThisExactMenuTakeItsKey() throws {
    let rows = try Self.menu()
    let s = try #require(PaneSelect.read(rows: rows))
    let intent = KeyGuard.Intent.pane(.init(kind: .genericSelect, bound: s.bound))
    #expect(KeyGuard.refusal(rows, intent: intent) == nil)
    #expect(KeyGuard.refusal(try Self.menu("Save to file", "Always save"), intent: intent)?.why == "not_generic_select")
    #expect(KeyGuard.refusal(try RealScreens.rows("askuser-select"), intent: intent)?.why == "not_generic_select")
    // no other intent gets a key onto it
    for (name, other) in KeyGuardTests.intents { #expect(!KeyGuard.allows(rows, intent: other), "\(name)") }
    #expect(!KeyGuard.allows(rows, intent: .pane(.init(kind: .agentQuestion, bound: s.bound))))
  }
}
