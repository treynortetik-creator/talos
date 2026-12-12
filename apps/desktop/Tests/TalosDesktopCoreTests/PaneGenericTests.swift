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

  /// The rows with the blank ones at the bottom taken off, as `PaneSelect.read` hands them on.
  static func tail(_ rows: [String]) -> [String] {
    var t = rows
    while t.last?.trimmingCharacters(in: .whitespaces).isEmpty == true { t.removeLast() }
    return t
  }

  static func shape(_ rows: [String]) -> PaneSelect.GenericShape? { PaneSelect.genericShape(tail(rows)) }

  @Test func aPlainNumberedMenuIsReadWithItsScreenTextAndRows() throws {
    let s = try #require(PaneSelect.read(rows: try Self.menu()))
    #expect(s.kind == .genericSelect && s.tool == nil && s.allow == nil && s.freeText == nil)
    #expect(s.subject == "Export conversation")
    #expect(s.rows.map(\.label) == ["Copy to clipboard", "Save to file"] && s.rows.map(\.number) == [1, 2] && s.cursor == 0)
    #expect(PaneSelect.offered(s) == ["Copy to clipboard", "Save to file"])
    #expect(PaneSelect.row(s, forOption: 1) == 1 && PaneSelect.row(s, forOption: 2) == nil && PaneSelect.freeTextOption(s) == nil)
  }

  @Test func theCursorChangesNothingTheAnswerIsTiedToAndAnyOtherWordDoes() throws {
    let a = try #require(PaneSelect.read(rows: try Self.menu()))
    let moved = try Self.menu().map { $0.replacingOccurrences(of: "\u{276F} 1.", with: "  1.").replacingOccurrences(of: "  2. Save", with: "\u{276F} 2. Save") }
    let b = try #require(PaneSelect.read(rows: moved))
    #expect(b.cursor == 1 && b.bound == a.bound)
    for (old, new) in [("clipboard", "scratchpad"), ("Export conversation", "Export this chat")] {
      #expect(try #require(Self.shape(try Self.menu(old, new))).screen.bound != a.bound, "\(new)")
    }
  }

  @Test func theAnswerIsTiedToTheFooterAsDrawn() throws {
    // the same title, text and rows under the other select footer is another screen
    let a = try #require(PaneSelect.read(rows: try Self.menu()))
    let b = try #require(PaneSelect.read(rows: try Self.menu("Enter to select \u{00B7} \u{2191}/\u{2193} to navigate \u{00B7} Esc", "Enter to confirm \u{00B7} Esc")))
    #expect(a.subject == b.subject && a.rows == b.rows && a.bound != b.bound)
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

  /// Menus of every class, listed or not, harmless or not: each is read whole, so each reaches the phone.
  static let readable: [([String], [String])] = [
    (["Choose an output format"], ["JSON", "CSV", "Cancel"]),
    (["Export conversation"], ["Copy to clipboard", "Mail it to Bob"]),
    (["Choose a use case", "Your requests get the reduced restrictions of the use case you", "choose, from your next request on."],
      ["Cyber defence", "Life sciences (current)", "Forget saved use case"]),
    (["Claude wants to use Bash", "rm -rf ~/x"], ["Once", "Whole project", "Not this time"]),
    (["Do you want to allow this connection?"], ["Yes", "No, and tell Claude what to do differently (esc)"]),
    (["Would you like to proceed?"], ["Proceed", "Cancel"]),
    (["Pick one"], ["Run once", "Run for all projects", "Reject"]),
    (["Set monthly spend limit"], ["Set limit", "Set to unlimited", "Cancel"]),
    (["Choose how to go on"], ["Switch to Max 20x (\u{20AC}180/month)", "Add $20 of usage credits", "Cancel"]),
    (["Choose account"], ["alex@example.com", "owner@example.com"]),
    (["Pick one"], ["Delete the branch", "Keep it"]),
    (["Pick one"], ["Send the email now", "Publish the post"]),
    (["Pick one"], ["S\u{00ED}, permitir siempre", "Cancelar"]),
    (["Pick one"], ["\u{0420}un", "Stay"]),
    (["Pick one"], ["Open System Settings \u{2192} Accessibility", "Try again"]),
  ]
  @Test(arguments: readable)
  func everyReadableNumberedMenuIsACard(title: [String], options: [String]) throws {
    let s = try #require(try Self.card(title, options), "\(title) \(options)")
    #expect(s.kind == .genericSelect && s.rows.map(\.label) == options)
  }

  /// Hidden, drawn or cut characters: what the pane shows is not what the row says, so no card.
  @Test(arguments: [
    "al\u{200B}ways", "JSON \u{202E}", "JSON\u{FE0F}", "JSON\u{FFFD}", "A very long na\u{2026}", "\u{256D}\u{2500}\u{256E}", "Format \u{2193}",
    "\u{2191} more", "\u{E000} JSON", "\u{2588} JSON",
  ])
  func aGarbledOrCutRowStaysAtTheMac(label: String) throws {
    #expect(try Self.card(Self.format, ["Copy it", label]) == nil, "\(label)")
    #expect(try Self.card([label], ["Go on", "Stay"]) == nil, "in the title: \(label)")
  }

  static let format: [String] = ["Choose how to go on"]

  /// Marks of a list that goes on, and a label cut short with three dots.
  @Test(arguments: ["\u{22EF} more", "\u{22EE} more", "\u{21E9} more", "Save to a very x...", "CSV..."])
  func aLabelThatIsCutOrGoesOnStaysAtTheMac(label: String) throws {
    #expect(try Self.card(Self.format, ["Copy it", label]) == nil, "\(label)")
  }

  /// A question's header mark in the text above the options: the question reader's screen.
  @Test(arguments: ["\u{2751} Color", "\u{1F5F9} Color"])
  func aQuestionHeaderMarkStaysAtTheMac(header: String) throws {
    #expect(try Self.card([header, "Which one?"], ["Teal", "Amber"]) == nil, "\(header)")
  }

  /// A row that may focus a text field: a digit would leave the cursor in an input.
  @Test(arguments: [
    "Name:", "Reason: ____", "Give feedback", "Describe what to change", "Specify a path", "Give a reason", "Edit the plan", "Explain first",
    "Add a comment", "Value __", "Write it myself", "Search the list", "Enter a new API key", "No, and tell Claude what to do differently",
    "Yes, and tell Claude what to do next", "No, write my own", "None of the above, type it", "Use a custom value", "Provide your own answer",
    "Say something else", "Or paste it here", "Then enter it",
  ])
  func ARowThatLooksLikeATextFieldStaysAtTheMac(label: String) throws {
    #expect(try Self.card(Self.format, [label, "Cancel"]) == nil, "\(label)")
  }

  /// Words that only hold a field's word inside another, and a deny that goes back to the prompt: ordinary rows.
  @Test(arguments: [
    "Continue with usage credits", "Prototype it", "Accredited source", "No, and tell Claude what to do differently (esc)", "Reasonable default",
  ])
  func aRowThatOnlyContainsAFieldsWordIsStillACard(label: String) throws {
    #expect(try Self.card(Self.format, ["Cancel", label]) != nil, "\(label)")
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

  /// A row under an option may be the rest of its label (a pane's rows carry nothing that tells the two apart): the button would be cut short.
  @Test(arguments: ["     files and logs", "     files and everything", "     One object per row", "  and more", "\n     after a gap"])
  func anOptionThatMayGoOnOverTheNextRowStaysAtTheMac(under: String) throws {
    var rows = try Self.drawn(Self.format, ["Keep the old", "Cancel"])
    let first = try #require(rows.firstIndex { $0.contains("1. Keep the old") })
    rows.insert(contentsOf: under.components(separatedBy: "\n"), at: first + 1)
    #expect(Self.shape(rows) == nil, "\(under)")
    var last = try Self.drawn(Self.format, ["Keep the old", "Cancel"])
    last.insert(contentsOf: under.components(separatedBy: "\n"), at: try #require(last.firstIndex { $0.contains("2. Cancel") }) + 1)
    #expect(Self.shape(last) == nil, "under the last row: \(under)")
  }

  @Test(arguments: [
    "Type something.", "Other\u{2026}", "Other", "Custom value", "Something else", "Type here to name it", "Tell Claude what to do instead",
    "Enter a name",
  ])
  func aMenuWithATextFieldStaysAtTheMac(label: String) throws {
    #expect(try Self.card(Self.format, ["Copy it", label]) == nil, "\(label)")
  }

  @Test(arguments: [
    "[ ] CSV", "[x] CSV", "( ) CSV", "(*) CSV", "\u{2610} CSV", "\u{2612} CSV", "CSV \u{2714}", "\u{25EF} CSV", "\u{26AA} CSV",
    "\u{1F518} CSV", "\u{2B24} CSV", "CSV \u{221A}", "\u{00D7} CSV", "[ x ] CSV", "( * ) CSV", "\u{2751} CSV", "\u{1F5F9} CSV",
  ])
  func aMenuWithCheckboxesOrAPickedMarkStaysAtTheMac(label: String) throws {
    #expect(try Self.card(Self.format, ["Copy it", label]) == nil, "\(label)")
  }

  @Test(arguments: ["Type to search the list", "Search: ____", "Filter: js", "ctrl+g to edit in your editor"])
  func aSearchOrTypingRowAboveTheOptionsStaysAtTheMac(row: String) throws {
    #expect(try Self.card(Self.format + [row], ["First", "Second"]) == nil, "\(row)")
  }

  /// A screen another reader owns that it could not read, drawn the way this reader would need it: still no generic card.
  static let owned: [([String], [String])] = [
    (["Quick safety check", "Is this a project you created or one you trust?"], ["Yes, I trust this folder", "No, exit"]),
    (["Accessing workspace:"], ["Go on", "Stop"]),
    (["New MCP server found in this", "project: github"], ["Use this MCP server", "Continue without it"]),
    (["2 new MCP servers found in this project"], ["Use them", "Leave them"]),
    (["WARNING: Claude Code running in Bypass Permissions mode"], ["No, exit", "Go on"]),
    (["WARNING: Loading development channels"], ["Go on", "Exit"]),
    (["Not logged in \u{00B7} Run /login"], ["Go on", "Stay"]),
    (["Computer Use needs macOS permissions"], ["Try again", "Stay"]),
    (["You've hit your weekly limit"], ["Go on", "Stay"]),
    (["Pick one"], ["Stop and wait for limit to reset", "Stay"]),
    (["Bash command", "Do you want to proceed?"], ["Go on", "Stay"]),
    // folder trust, reworded
    (["Do you trust the files in this folder?"], ["Yes, proceed", "No, exit"]),
    (["Is this a project you created or one you trust?"], ["Go on", "Stop"]),
    (["Pick one"], ["Yes, trust these settings", "Stop"]),
    // MCP consent, reworded and wrapped, with or without a hyphen at the cut
    (["New MCP server found in .mcp.json: github"], ["Use this and all future MCP servers in this project", "Skip it"]),
    (["New MCP server found in this", "project: github"], ["Use this and all future MCP servers in", "Skip it"]),
    (["New MCP server found in this proj-", "ect: github"], ["Use it", "Leave it"]),
    (["A new MCP ser-", "ver: github"], ["Use it", "Leave it"]),
    (["github was found in .mcp.json"], ["Use it", "Leave it"]),
    // sign-in and the API key question
    (["Select login", "method:"], ["Subscription", "Console"]),
    (["Select login method"], ["Subscription", "Console"]),
    (["Detected a custom API", "key in your environment"], ["Use it", "Leave it"]),
    // the usage limit
    (["Usage limit reached"], ["Wait until it resets", "Stay"]),
    (["5-hour limit reached"], ["Go on", "Stay"]),
    (["Pick one"], ["Wait here, then continue", "Stay"]),
    (["Pick one"], ["Stop and wait", "Stay"]),
    (["You're out of usage"], ["Go on", "Stay"]),
    (["What do you want", "to do?"], ["Add funds to continue", "Upgrade your plan"]),
    // a tool's permission question under every header Claude Code has
    (["Bash command", "Would you like to proceed?"], ["Go on", "Stay"]),
    (["Read file", "Do you want to proceed?"], ["Go on", "Stay"]),
    (["Overwrite file", "Do you want to overwrite notes.txt?"], ["Go on", "Stay"]),
    (["Edit notebook", "Do you want to make this edit?"], ["Go on", "Stay"]),
    (["Tool use", "Do you want to proceed?"], ["Go on", "Stay"]),
    (["Create file", "Would you like to create it?"], ["Go on", "Stay"]),
  ]
  @Test(arguments: owned)
  func aScreenAnotherReaderOwnsNeverBecomesAGenericMenu(title: [String], options: [String]) throws {
    #expect(try Self.card(title, options)?.kind != .genericSelect, "\(title) \(options)")
  }

  /// The MCP question on a screen too tall for the dialog reader to see whole.
  @Test func aTallServerQuestionStaysAtTheMac() throws {
    let title = ["New MCP server found in this project: github"] + Array(repeating: "", count: 30) + ["Pick one."]
    #expect(try Self.card(title, ["Use this MCP server", "Continue without it"]) == nil)
  }

  /// Another screen's words quoted in the conversation above the menu's frame rule are not the menu's.
  @Test(arguments: [
    "I am using this for local development", "Yes, I trust this folder", "New MCP server found in this project", "5-hour limit reached",
  ])
  func wordsQuotedAboveTheMenuKeepNothingAtTheMac(quoted: String) throws {
    let rows = ["\u{23FA} The screen said: \(quoted)", ""] + (try Self.drawn(Self.format, ["First", "Second"]))
    #expect(PaneSelect.readGeneric(Self.tail(rows))?.kind == .genericSelect, "\(quoted)")
  }

  @Test func aMenuWithTabsStaysAtTheMac() throws {
    #expect(try Self.card(["\u{2190}  Format  Layout  \u{2192}"], ["First", "Second"]) == nil)
    let footer = try Self.menu("\u{2191}/\u{2193} to navigate", "Tab/Arrow keys to navigate")
    #expect(Self.shape(footer) == nil)
  }

  @Test func onlyTheSelectFootersCount() throws {
    #expect(Self.shape(try Self.menu()) != nil, "control")
    for f in [
      "Esc to cancel", "Esc to cancel \u{00B7} Tab to amend", "Press Enter to continue\u{2026}",
      "Enter to select \u{00B7} \u{2191}/\u{2193} to navigate \u{00B7} ctrl+g to edit in VS Code \u{00B7} Esc to cancel", "Enter to select",
    ] {
      #expect(Self.shape(try Self.menu("Enter to select \u{00B7} \u{2191}/\u{2193} to navigate \u{00B7} Esc to cancel", f)) == nil, "\(f)")
    }
    let confirm = try Self.menu("Enter to select \u{00B7} \u{2191}/\u{2193} to navigate \u{00B7} Esc to cancel", "Enter to confirm \u{00B7} Esc to cancel")
    #expect(PaneSelect.read(rows: confirm)?.kind == .genericSelect)
  }

  @Test func aMenuNotReadWholeStaysAtTheMac() throws {
    let t = Self.tail(try Self.menu())
    #expect(Self.shape(t) != nil, "control")
    // no footer (a frame caught half drawn), no rule above it (its top is off the pane), no title
    #expect(Self.shape(Array(t.dropLast())) == nil)
    let rule = try #require(t.firstIndex { $0.hasPrefix("\u{2500}") })
    #expect(Self.shape(Array(t[(rule + 1)...])) == nil)
    let first = try #require(t.firstIndex { $0.contains("1. Copy to clipboard") })
    #expect(Self.shape(Array(t[0...rule]) + Array(t[first...])) == nil)
    // rows that do not count from 1, no cursor, two cursors, one row, a cut row, a scroll mark, a second rule
    #expect(Self.shape(Array(t[0..<first]) + Array(t[(first + 1)...])) == nil)
    #expect(Self.shape(try Self.menu("\u{276F} 1.", "  1.")) == nil)
    #expect(Self.shape(try Self.menu("  2. Save", "\u{276F} 2. Save")) == nil)
    #expect(Self.shape(t.filter { !$0.contains("2. Save to file") }) == nil)
    #expect(try Self.card(["Export conversation"], ["Copy to clipboard", "Save to a very long na\u{2026}"]) == nil)
    #expect(Self.shape(try Self.menu("  2. Save", "\u{2193} 2. Save")) == nil)
    #expect(Self.shape(try Self.menu(" Export conversation", String(repeating: "\u{2500}", count: 60))) == nil)
    #expect(try Self.card(["\u{256D}\u{2500}\u{2500}\u{256E}"], ["First", "Second"]) == nil)
    #expect(Self.shape(try Self.menu("Export conversation", "1. a numbered line of text")) == nil)
    #expect(Self.shape(try Self.menu("Export conversation", String(repeating: "long ", count: 120))) == nil)
    // an input box under it: the menu is only quoted
    #expect(PaneSelect.read(rows: t + [t[rule], "\u{276F} ", t[rule], "  ? for shortcuts"]) == nil)
  }

  /// Every screen in the fixtures that another reader or no card owns: none becomes a generic menu.
  @Test func noCapturedOrOtherSyntheticScreenBecomesAGenericMenu() throws {
    let root = KeyGuardTests.fixtures
    let files = try #require(FileManager.default.enumerator(atPath: root.path)).compactMap { $0 as? String }
      .filter { $0.hasSuffix(".txt") && ($0.hasPrefix("real-") || $0.hasPrefix("synthetic/")) && ![ "synthetic/generic-select.txt", "synthetic/renderer-offer.txt", "synthetic/autocompact-offer.txt", "synthetic/autocompact-two-keep.txt", "synthetic/renderer-offer-346.txt", "real-2.1.346-main/main-fullscreen-notice-pane.txt" ].contains($0) }
    #expect(files.count > 100)
    for f in files {
      let rows = try KeyGuardTests.capture(f)
      #expect(PaneSelect.read(rows: rows)?.kind != .genericSelect, "\(f)")
    }
  }

  @Test func theKeyGuardLetsOnlyThisExactMenuTakeItsKey() throws {
    let rows = try Self.menu()
    let s = try #require(PaneSelect.read(rows: rows))
    let intent = KeyGuard.Intent.pane(.init(kind: .genericSelect, bound: s.bound))
    #expect(KeyGuard.refusal(rows, intent: intent) == nil)
    #expect(intent.name == "generic_select")
    #expect(KeyGuard.refusal(try Self.menu("Save to file", "Save to disk"), intent: intent)?.why == "not_generic_select")
    #expect(KeyGuard.refusal(try Self.menu("Save to file", "Always save"), intent: intent)?.why == "not_generic_select")
    #expect(KeyGuard.refusal(try RealScreens.rows("askuser-select"), intent: intent)?.why == "not_generic_select")
    // no other intent gets a key onto it
    for (name, other) in KeyGuardTests.intents { #expect(!KeyGuard.allows(rows, intent: other), "\(name)") }
    #expect(!KeyGuard.allows(rows, intent: .pane(.init(kind: .agentQuestion, bound: s.bound))))
  }

  @Test func theOfferIsACardRecordAndTheMacHasNoButtonsForIt() throws {
    let o = DialogOffer(
      id: DialogOffer.newId(), kind: .genericSelect, subject: "Choose an output format", options: ["JSON", "CSV"], cursor: nil,
      seen_at: "2026-11-29T00:00:00.000Z", expires_at: "2026-11-30T00:00:00.000Z")
    #expect(o.isValid && o.kind.rawValue == "generic_select")
    #expect(KeyGuard.intent(for: .genericSelect) == nil, "only the offer's own exact binding gives a key")
  }
}
