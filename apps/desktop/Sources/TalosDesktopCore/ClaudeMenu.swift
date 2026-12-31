import Foundation

/// A menu of Claude Code's own that Talos has no name for ("Autocompact now defaults to 400k tokens"), as the app may quote it to the owner: its
/// title and what its choices are called, each only when it is read for sure. Display only, in `workers.json` `needs_you.menu`: no key and no
/// card is ever made from it, and it is never put in a thread's line, which an agent reads as Talos speaking (`SupervisorNotice.promptWhat`).
/// A tool's permission and a screen another reader owns, or one about an account or a sign-in, is no such menu.
public enum ClaudeMenu {
  static let maxText = 100
  /// `QUESTION_WAIT_FEATURE` in the protocol, in `supervisor.app_features`: this app keeps a thread's wait, and since when, over a relaunch until it
  /// has looked at the pane again, so the page may take a wait that is gone from the file for a question that is over.
  public static let waitFeature = "question-wait"

  public static func read(_ p: PromptDetector.Prompt) -> WorkersFile.NeedsYou.Menu? {
    var rows = p.region
    while let l = rows.last, PaneSelect.isBlank(l) { rows.removeLast() }
    guard p.kind == .other, p.question?.hasPrefix("Do you want to ") != true, let footer = rows.last.map(DialogMatcher.clean)?.lowercased(),
      !footer.hasPrefix("esc to cancel"), !PaneSelect.genericOwnedElsewhere(rows, labels: [])
    else { return nil }
    let all = rows.joined(separator: " ").lowercased()
    guard !["account", "sign in", "log in", "api key"].contains(where: all.contains) else { return nil }
    // the title stands right under the menu's frame rule, and a footer ends the menu: without them nothing says what the rows are
    guard DialogMatcher.isFrameRule(rows[0]), footer.hasPrefix("enter to "), let options = options(rows) else { return .init() }
    let text = rows[1..<options.first].drop(while: PaneSelect.isBlank).prefix { !PaneSelect.isBlank($0) && !DialogMatcher.isFrameRule($0) }
    var title: [String] = []
    for (i, row) in zip(text.indices, text) {
      title.append(row)
      guard i + 1 < text.endIndex, wraps(row, into: text[i + 1], width: rows[0].count) else { break }
      // a long word at the pane's edge may be cut in two, and a secret in two halves is not seen as one
      if (row.split(separator: " ").last?.count ?? 0) >= 16 { return .init(choices: options.labels) }
    }
    return .init(title: plain(title.joined(separator: " ")), choices: options.labels)
  }

  /// Where the choices start, and their names: nil names when one may be cut, or a row among them may be something else.
  private static func options(_ rows: [String]) -> (first: Int, labels: [String]?)? {
    guard let cursor = rows.firstIndex(where: { DialogMatcher.clean($0).first == DialogMatcher.Strings.pointer }) else { return nil }
    var end = cursor + 1
    while end < rows.count, !PaneSelect.isBlank(rows[end]), !DialogMatcher.isFrameRule(rows[end]) { end += 1 }
    let whole = !(cursor..<end - 1).contains { wraps(rows[$0], into: rows[$0 + 1], width: rows[0].count) }
    if PaneSelect.numbered(rows[cursor]) != nil {
      guard let found = PaneSelect.optionRows(rows, above: end, descriptions: true) else { return nil }
      let read = PaneSelect.finish(.genericSelect, tool: nil, subject: "-", found: found.rows, freeTextAt: nil)
      return (found.first, whole ? read.flatMap { names($0.rows.map(\.label)) } : nil)
    }
    var first = cursor
    while first > 1, !PaneSelect.isBlank(rows[first - 1]) { first -= 1 }
    // with no numbers, only rows that all start in the same column are its choices
    let block = rows[first..<end].map { $0.replacingOccurrences(of: String(DialogMatcher.Strings.pointer), with: " ") }
    let columns = Set(block.map { $0.prefix { $0 == " " }.count })
    return (first, whole && columns.count == 1 ? names(block) : nil)
  }

  private static func names(_ labels: [String]) -> [String]? {
    let read = labels.compactMap { l in l.trimmingCharacters(in: .whitespaces).contains("  ") ? nil : plain(l) }
    return (2...6).contains(read.count) && read.count == labels.count ? read : nil
  }

  /// Whether `next` goes on with `row`'s sentence: its first word did not fit in the pane any more.
  private static func wraps(_ row: String, into next: String, width: Int) -> Bool {
    let word = next.split(separator: " ").first?.count ?? 0
    return row.count + 1 + word >= width
  }

  /// One line of plain words, `maxText` characters at most. The bridge takes out what looks like a secret (`cleanClaudeMenu` in the protocol).
  private static func plain(_ s: String) -> String? {
    let kept = s.unicodeScalars.filter { ![.control, .format, .privateUse].contains($0.properties.generalCategory) }
    let one = DialogMatcher.clean(String(String.UnicodeScalarView(kept))).split(whereSeparator: \.isWhitespace).joined(separator: " ")
    return one.isEmpty ? nil : one.count > maxText ? one.prefix(maxText - 1) + "\u{2026}" : one
  }
}
