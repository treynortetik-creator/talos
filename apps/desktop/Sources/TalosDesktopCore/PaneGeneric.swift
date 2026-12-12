import Foundation

/// The fallback card's reader: a numbered select menu on the pane that no other reader names. Every such menu that is read whole becomes a phone
/// card. How risky it is, and the line that says so, is the bridge's job (apps/bridge/src/generic-menu.ts): this reader only decides whether one
/// digit can answer exactly what the card shows.
///
/// A menu stays at the Mac when it is not read whole (`genericShape`), when what is drawn is not what its words say (`genericCharacters`), when it
/// has checkboxes, tabs or a place to type (`genericTakesADigit`), or when it is a screen another reader owns (`genericOwnedElsewhere`),
/// however little of it that reader could read.
extension PaneSelect {
  /// The only footers a generic menu may end in. A tool permission's (`Esc to cancel …`), the tabs' (`Tab/Arrow keys …`) and a focused text
  /// field's (`ctrl+g to edit …`) are not among them.
  static let genericFooters = [
    "Enter to select \u{00B7} \u{2191}/\u{2193} to navigate \u{00B7} Esc to cancel",
    "Enter to confirm \u{00B7} Esc to cancel",
    "Enter to select \u{00B7} Esc to cancel",
  ]
  /// The most rows of text the menu may have above its first option.
  static let genericMaxText = 8

  /// Marks of something other than plain words: the replacement mark and cut text; the arrows of tabs and of a list that scrolls or goes on;
  /// drawn boxes, blocks and shapes; checkboxes, radio circles, ticks, crosses and a question header's box; spinner dots. A right arrow is a
  /// word of Claude Code's own menus and is read.
  private static let genericMarks: [ClosedRange<UInt32>] = [
    0x00D7...0x00D7, 0x2026...0x2026, 0xFFFD...0xFFFD, 0x2190...0x2191, 0x2193...0x2195, 0x21E9...0x21E9, 0x221A...0x221A,
    0x22EE...0x22EF, 0x2500...0x25FF, 0x2610...0x2612, 0x26AA...0x26AB, 0x2705...0x2705, 0x2713...0x2718, 0x274C...0x274C,
    0x2751...0x2751, 0x2800...0x28FF, 0x2B1B...0x2B1C, 0x2B24...0x2B24, 0x1F518...0x1F518, 0x1F5F9...0x1F5F9,
  ]

  /// Whether every character of a row shows as what it is: nothing hidden, direction-changing, private or unknown, and none of `genericMarks`.
  static func genericCharacters(_ row: String) -> Bool {
    row.unicodeScalars.allSatisfy { c in
      switch c.properties.generalCategory {
      case .control, .format, .privateUse, .unassigned, .surrogate, .lineSeparator, .paragraphSeparator:
        return c.properties.isWhitespace
      default:
        return !c.properties.isDefaultIgnorableCodePoint && !genericMarks.contains { $0.contains(c.value) }
      }
    }
  }

  /// An option that may be a box to tick or a place to type, where a digit would only mark it or put the cursor in a field, or one cut short.
  private static let genericFieldLabels = [
    #"^(\[\s*[^\]\s]{0,2}\s*\]|\(\s*[^)\s]{0,2}\s*\))"#, #"^(other|chat about)\b"#, #":$"#, #"__"#, #"\.\.\.$"#,
    #"\b(write|type|enter|paste|custom|your own|something else)\b"#, #"^[^a-z0-9]*input\b"#,
    #"\b(feedback|describe|specify|reason|edit|explain|comment|search|filter)\b"#,
  ]
  /// Words of a typing row anywhere in the menu.
  private static let genericFieldRows = [#"\btype (to|something|here|your|a |an )"#, #"\bsearch:"#, #"\bfilter:"#, #"ctrl\+g"#, #"__"#]
  /// The row that may send the owner on to type. Claude Code's own deny ends `(esc)` and is only a pick; worded otherwise it may be a field.
  private static let genericTellClaude = "tell claude"

  private static func lowered(_ s: String) -> String {
    s.precomposedStringWithCompatibilityMapping.lowercased().split(whereSeparator: \.isWhitespace).joined(separator: " ")
  }

  private static func matches(_ text: String, _ patterns: [String]) -> Bool {
    patterns.contains { text.range(of: $0, options: .regularExpression) != nil }
  }

  /// Whether nothing in the menu is a checkbox or a place to type, and the cursor is not on a row that speaks of telling Claude something:
  /// were that row a field with the cursor in it, the digit would be typed into it.
  static func genericTakesADigit(_ region: [String], labels: [String], cursor: Int) -> Bool {
    let picks = labels.map(lowered)
    guard !picks.indices.contains(cursor) || !picks[cursor].contains(genericTellClaude) else { return false }
    return !matches(lowered(region.joined(separator: " ")), genericFieldRows)
      && !picks.contains { matches($0, genericFieldLabels) || ($0.contains(genericTellClaude) && !$0.hasSuffix("(esc)")) }
  }

  /// Words only a screen with a reader of its own carries: folder trust, MCP consent, bypass, the development channel, signing in, the API key
  /// question, computer use and the usage limit. Their readers come first; this keeps a screen one of them could not read, reworded or wrapped,
  /// from becoming a generic card. Short stems on purpose.
  private static let genericOwnedWords =
    DialogMatcher.Strings.trust + DialogMatcher.Strings.mcpConsent + DialogMatcher.Strings.login
    + [
      DialogMatcher.Strings.bypass, DialogMatcher.Strings.devTitle, DialogMatcher.Strings.devConfirm, DialogMatcher.Strings.computerUseTitle,
      "Quick safety check", "Accessing workspace:", "trust th", "one you trust", "mcp server", ".mcp.json", "login method", "custom api key",
      "hit your", "reached your", "limit reached", "out of usage", "stop and wait", "wait here", "wait for limit to reset",
    ]
  /// The headers of a tool's permission question, those the tool reader answers and those it does not.
  private static let genericToolHeaders = toolHeaders + ["Read file", "Overwrite file", "Edit notebook", "Tool use"]

  /// `region`: the menu's rows under its frame rule, and the only rows looked at (the conversation above may quote any of these words). They
  /// are read with the rows joined by a space (a phrase wrapped over two rows) and with a word cut by a hyphen at a row's end put back.
  static func genericOwnedElsewhere(_ region: [String], labels: [String]) -> Bool {
    // a screen another reader owns, however little of it that reader could read
    if case .devChannels = DialogMatcher.classify(region) { return true }
    if FirstStartScreens.read(region) != .none { return true }
    let rows = region.map(DialogMatcher.clean).filter { !$0.isEmpty }
    let hyphenJoined = rows.reduce(into: "") { all, row in
      if all.hasSuffix("-") { all.removeLast() } else { all += " " }
      all += row
    }
    let texts = [lowered(rows.joined(separator: " ")), lowered(hyphenJoined)]
    func says(_ words: String) -> Bool { texts.contains { $0.contains(lowered(words)) } }
    if genericOwnedWords.contains(where: says) { return true }
    // the usage-limit menu with its title wrapped, which its reader does not find. Its option words alone are not enough: money menus that
    // are not that screen use them too.
    if says(UsageLimitScreen.title), labels.contains(where: { l in UsageLimitScreen.optionForms.contains { lowered(l).contains($0) } }) {
      return true
    }
    // a tool's permission question under a footer its reader does not know
    return (says("do you want") || says("would you like")) && genericToolHeaders.contains(where: says)
  }

  /// A menu of the right shape, with the rows between the frame rule and the footer. A shape alone is never a card.
  struct GenericShape {
    var screen: Screen
    var region: [String]
  }

  /// `tail`: the pane's rows with the blank ones at the bottom taken off; its last row is the footer.
  static func readGeneric(_ tail: [String]) -> Screen? {
    guard let shape = genericShape(tail), shape.region.allSatisfy(genericCharacters),
      genericTakesADigit(shape.region, labels: shape.screen.rows.map(\.label), cursor: shape.screen.cursor),
      !genericOwnedElsewhere(shape.region, labels: shape.screen.rows.map(\.label))
    else { return nil }
    return shape.screen
  }

  /// Every part of the menu read whole: `❯ 1. …`, `2. …` with nothing but blank rows under an option, one frame rule and some text of its own
  /// above them, then a select footer.
  static func genericShape(_ tail: [String]) -> GenericShape? {
    // the words only, not their case: Claude Code 2.1.346 draws a Select's footer in lower case
    guard let footer = tail.last.map(DialogMatcher.clean)?.lowercased(), genericFooters.contains(where: { $0.lowercased() == footer }) else { return nil }
    var end = tail.count - 1
    while end > 0, isBlank(tail[end - 1]) { end -= 1 }
    // exactly one frame rule above the menu, so a rule printed inside it can never move where it starts
    let rules = (0..<end).filter { DialogMatcher.isFrameRule(tail[$0]) }
    guard rules.count == 1, let top = rules.first, let opts = optionRows(tail, above: end, descriptions: true), opts.first > top + 1 else {
      return nil
    }
    guard tail[top...].filter({ DialogMatcher.clean($0).first == DialogMatcher.Strings.pointer }).count == 1 else { return nil }
    // nothing but blank rows under an option: a row there may be the rest of its label, and the pane's text cannot tell it from a description,
    // so the button could name only a part of what it picks
    let optionAt = Set(opts.rows.map(\.index))
    guard (opts.first..<end).allSatisfy({ optionAt.contains($0) || isBlank(tail[$0]) }) else { return nil }
    let region = Array(tail[(top + 1)..<end])
    // no second numbered list: no row of the text above the options is numbered
    guard !((top + 1)..<opts.first).contains(where: { numbered(tail[$0]) != nil }) else { return nil }
    let text = tail[(top + 1)..<opts.first].filter { !isBlank($0) }.map { $0.trimmingCharacters(in: .whitespaces) }
    guard (1...genericMaxText).contains(text.count) else { return nil }
    guard text.allSatisfy({ exactText($0) != nil }), let subject = exactText(text.joined(separator: rowBreak)),
      var screen = finish(.genericSelect, tool: nil, subject: subject, found: opts.rows, freeTextAt: nil), screen.freeText == nil
    else { return nil }
    // tied to every row of the menu as drawn, the cursor's mark aside
    let drawn = region.map { $0.replacingOccurrences(of: String(DialogMatcher.Strings.pointer), with: " ").trimmingCharacters(in: .whitespaces) }
      .filter { !$0.isEmpty }
    screen.bound = ([screen.bound, footer] + drawn).joined(separator: "\u{1F}")
    return GenericShape(screen: screen, region: region)
  }
}
