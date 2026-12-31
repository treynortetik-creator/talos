import Foundation

/// Reads the agent's screen (DESKTOP-SPEC 4.3 steps 3 and 7, 4.4). Every CLI string lives in `Strings`; an unknown screen is never answered, only reported.
public enum DialogMatcher {
  public enum Strings {
    public static let devTitle = "WARNING: Loading development channels"
    public static let channelsPrefix = "Channels:"
    public static let devConfirm = "I am using this for local development"
    /// The other row of the same select (real 2.1.312 screen: "2. Exit").
    public static let devExit = "Exit"
    /// The selection cursor in front of the focused option (SMOKE S3 confirms the rendering).
    public static let pointer: Character = "❯"
    // (There is no matcher for the "Channels (experimental) messages from <…> inject directly in this session" notice: Claude Code
    // 2.1.322 prints none on a resumed start, even with its MCP server connected. A start is answered when the warning is gone
    // and live when its bridge says so: `SupervisorBridge.swift`.)
    public static let resumeMissing = "No session found with ID"
    /// What `--resume <id>` itself prints in the CLI (read from 2.1.314); `resumeMissing` is the other path's wording.
    public static let resumeMissingConversation = "No conversation found with session ID"
    public static let trust = ["Yes, I trust this folder", "Yes, I trust these settings"]
    /// The folder question's heading, a row of its own: Claude Code 2.1.318 to 2.1.322, and since 2.1.353 at the latest (Fixtures/real-2.1.358-start).
    public static let trustHeadings = ["Accessing workspace:", "Trust this folder?"]
    public static let mcpConsent = ["New MCP server found in this project", "new MCP servers found in this project"]
    public static let bypass = "WARNING: Claude Code running in Bypass Permissions mode"
    public static let login = ["Please run /login", "Run /login", "Not logged in", "OAuth token has expired"]
    /// The computer-use permission dialog (real 2.1.322, Tests/Fixtures/real-2.1.322/computer-use-permissions.txt): its title, the two
    /// permission rows (each may read granted or not), its three UNNUMBERED options in this order (the cursor starts on the first, and
    /// Enter there opens System Settings on the owner's Mac) and its footer. The one key Talos ever sends it is Escape.
    public static let computerUseTitle = "Computer Use needs macOS permissions"
    public static let computerUseRows = ["Accessibility: ", "Screen Recording: "]
    public static let computerUseOptions = ["Open System Settings → Accessibility", "Open System Settings → Screen Recording", "Try again"]
    public static let selectFooter = "Enter to confirm · Esc to cancel"
  }

  public struct DevChannels: Equatable, Sendable {
    /// Entries of the `Channels:` line, nil when the line wasn't found.
    public var channels: [String]?
    /// Text of the one highlighted row (cursor stripped), nil when there are none or more than one.
    public var highlighted: String?
    /// How many times the title is on screen (more than one = ambiguous, never confirmed).
    public var titleCount: Int
    public var channelLineCount: Int
  }

  public enum Screen: Equatable, Sendable {
    case devChannels(DevChannels)
    case trust
    case mcpConsent
    case bypassDisclaimer
    case loginExpired
    /// The computer-use permission dialog: dismissed with Escape, never answered (ComputerUseDismiss).
    case computerUsePermissions
    /// Claude Code's usage-limit screen: no row of it is ever pressed (one option spends usage credits); only its card's own Escape, and `/model` after it, may go (UsageLimitScreen, `KeyGuard.Intent.usageLimit`).
    case usageLimit(UsageLimitScreen.Info)
    case resumeMissing
    /// A selection cursor in front of a numbered option we don't know.
    case unknownSelection
    case none

    public var isDialog: Bool { self != .none && self != .resumeMissing }

    public var label: String {
      switch self {
      case .devChannels: return "dev-channel warning"
      case .trust: return "folder trust"
      case .mcpConsent: return "MCP server consent"
      case .bypassDisclaimer: return "bypass-permissions disclaimer"
      case .loginExpired: return "login expired"
      case .computerUsePermissions: return "computer-use permissions"
      case .usageLimit: return UsageLimitScreen.kind
      case .resumeMissing: return "conversation not found"
      case .unknownSelection: return "an unknown question"
      case .none: return "nothing"
      }
    }

    /// A dialog the owner must never be asked to answer: its first row's Enter does something on the Mac (computer use: System Settings)
    /// or spends money (the usage-limit screen). Nothing raises Terminals for it and no line about it says "answer"; the most Talos ever
    /// sends it is Escape (computer use, and the usage-limit card's own two buttons, from the owner's tap alone).
    public var answerless: Bool {
      switch self {
      case .computerUsePermissions, .usageLimit: return true
      default: return false
      }
    }

    /// `answerless` by a needs-you label (`label`, which Main's `.dialog` carries).
    public static func answerless(label: String) -> Bool {
      label == Screen.computerUsePermissions.label || label == UsageLimitScreen.kind
    }

    /// No key of any kind may go to this screen from any sender but its own card's answer (`PaneAnswerDriver`, `KeyGuard.Intent.usageLimit`): not Enter,
    /// not a digit, not an arrow, not Escape.
    public var takesNoKeys: Bool {
      if case .usageLimit = self { return true }
      return false
    }
  }

  /// The one check every key sender makes on the rows it is about to press into: true when the usage-limit screen is on them, so the key
  /// is not sent (`UsageLimitScreen`). The dev-warning auto-accept, the dev card and its popup, the other tap answers and the pointer typer; the
  /// usage-limit card's own Escape is the one key past it, through `KeyGuard`.
  public static func takesNoKeys(_ rows: [String]) -> Bool { UsageLimitScreen.read(rows) != nil }

  /// Strips borders and padding a dialog box may draw around a row.
  public static func clean(_ row: String) -> String {
    let box: Set<Character> = ["│", "┃", "║", "╭", "╮", "╰", "╯", "─", "━", "┌", "┐", "└", "┘"]
    var s = Substring(row)
    while let f = s.first, f == " " || f == "\t" || box.contains(f) { s = s.dropFirst() }
    while let l = s.last, l == " " || l == "\t" || box.contains(l) { s = s.dropLast() }
    return String(s)
  }

  static func isHighlighted(_ cleaned: String) -> Bool { cleaned.first == Strings.pointer }

  /// Whether `footer` is one of `list`, whatever the case (Claude Code 2.1.346 draws Select footers in lower case).
  static func footer(_ footer: String, in list: [String]) -> Bool {
    let l = footer.lowercased()
    return list.contains { $0.lowercased() == l }
  }

  /// A Select's footer row: `Enter to confirm · Esc to cancel`. Claude Code 2.1.346 draws it in lower case (`enter to confirm · esc to cancel`, the
  /// tester's screenshot of the renderer offer), so the words are matched without regard to case.
  static func isSelectFooter(_ cleaned: String) -> Bool {
    let l = cleaned.lowercased()
    return l.hasPrefix("enter to confirm") || l.contains("esc to cancel")
  }

  /// The footer of the question about several new MCP servers at once (real 2.1.358, checkboxes): `space to select · esc to reject all`. No
  /// reader offers that question for a tap; it only counts as one that waits, so the thread says so.
  static func isServersFooter(_ cleaned: String) -> Bool { cleaned.lowercased() == "space to select \u{00B7} esc to reject all" }

  /// `❯ 2. Something`: a cursor in front of a numbered option.
  static func isIndexedCursor(_ cleaned: String) -> Bool {
    guard isHighlighted(cleaned) else { return false }
    let s = cleaned.dropFirst().drop { $0 == " " }
    guard let dot = s.firstIndex(of: ".") else { return false }
    return !s[..<dot].isEmpty && s[..<dot].allSatisfy(\.isNumber)
  }

  /// The highlighted row's label: cursor and a `1. ` index removed.
  static func label(ofHighlighted cleaned: String) -> String {
    var s = cleaned.dropFirst().drop { $0 == " " }
    if let dot = s.firstIndex(of: "."), s[..<dot].allSatisfy(\.isNumber), !s[..<dot].isEmpty {
      s = s[s.index(after: dot)...].drop { $0 == " " }
    }
    return String(s).trimmingCharacters(in: .whitespaces)
  }

  /// The computer-use permission dialog, matched on its whole shape at the bottom of the screen, or nil: the last row with text is its
  /// footer, the last frame rule above it opens it, and between them, in order and nothing else, the title, the two permission rows, the
  /// dialog's own text, and its three options with the one `❯` cursor on one of them. Returns the dialog's rows (cleaned, blank rows out),
  /// which is what a re-read before Escape must find again.
  public static func computerUseBlock(_ rows: [String], region: Int = 24) -> [String]? {
    var tail = rows
    while let l = tail.last, l.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { tail.removeLast() }
    guard let footer = tail.last, clean(footer) == Strings.selectFooter else { return nil }
    let bottom = Array(tail.suffix(region))
    guard let rule = bottom.lastIndex(where: { isFrameRule($0) }), rule < bottom.count - 1 else { return nil }
    let block = bottom[(rule + 1)...].map(clean).filter { !$0.isEmpty }
    // title, two permission rows, at least one row of text, three options, the footer
    guard block.count >= 8, block[0] == Strings.computerUseTitle, block.last == Strings.selectFooter else { return nil }
    for (i, prefix) in Strings.computerUseRows.enumerated() {
      guard block[1 + i].hasPrefix(prefix), block[1 + i].count > prefix.count else { return nil }
    }
    let options = Array(block[(block.count - 4)..<(block.count - 1)])
    guard options.map({ isHighlighted($0) ? label(ofHighlighted: $0) : $0 }) == Strings.computerUseOptions else { return nil }
    guard block.filter(isHighlighted).count == 1, options.contains(where: isHighlighted) else { return nil }
    let text = block[3..<(block.count - 4)]
    guard !text.isEmpty, !text.contains(where: { Strings.computerUseOptions.contains($0) || $0 == Strings.computerUseTitle }) else { return nil }
    return block
  }

  public static func classify(_ rows: [String]) -> Screen {
    let cleaned = rows.map(clean)
    let joined = cleaned.joined(separator: "\n")
    if joined.contains(Strings.resumeMissing) || joined.contains(Strings.resumeMissingConversation) { return .resumeMissing }
    if computerUseBlock(rows) != nil { return .computerUsePermissions }
    if let u = UsageLimitScreen.read(rows) { return .usageLimit(u) }

    let titles = cleaned.filter { $0.contains(Strings.devTitle) }.count
    // The dialog is on screen only with its selection: a title alone is what an answered dialog leaves behind (or a line
    // that quotes it) and must not hold the "press Enter" question open. A pane too short for the title reads as an unknown
    // question (the owner is told, nothing is confirmed): a highlighted row alone, without the title, can be quoted text.
    if titles > 0 && cleaned.contains(where: isIndexedCursor) {
      let channelRows = cleaned.filter { $0.hasPrefix(Strings.channelsPrefix) }
      var channels: [String]?
      if channelRows.count == 1, let at = cleaned.firstIndex(where: { $0.hasPrefix(Strings.channelsPrefix) }) {
        // Ink hard-wraps the list at the pane width and `capture-pane -J` can't re-join that, so the rows after
        // `Channels:` up to the blank line belong to it (D1-REVIEW finding 4). Empty entries are kept: a dangling
        // comma never shortens the list.
        var text = String(cleaned[at].dropFirst(Strings.channelsPrefix.count))
        var k = at + 1
        while k < cleaned.count, !cleaned[k].trimmingCharacters(in: .whitespaces).isEmpty {
          text += " " + cleaned[k]
          k += 1
        }
        let t = text.trimmingCharacters(in: .whitespaces)
        channels = t.isEmpty ? [] : t.split(separator: ",", omittingEmptySubsequences: false).map {
          $0.trimmingCharacters(in: .whitespaces)
        }
      }
      let hl = cleaned.filter(isHighlighted)
      return .devChannels(
        DevChannels(
          channels: channels, highlighted: hl.count == 1 ? label(ofHighlighted: hl[0]) : nil, titleCount: titles,
          channelLineCount: channelRows.count))
    }
    if Strings.trust.contains(where: joined.contains) { return .trust }
    if Strings.mcpConsent.contains(where: joined.contains) { return .mcpConsent }
    if joined.contains(Strings.bypass) { return .bypassDisclaimer }
    if Strings.login.contains(where: joined.contains) { return .loginExpired }
    if cleaned.contains(where: isIndexedCursor) { return .unknownSelection }
    return .none
  }

  /// The rows that are live when Claude's input box is drawn, else all rows. What is above a normal, ready input box is the redrawn
  /// transcript: a phrase or an old `❯ 1.` prompt in a message that a LATER message follows is history, not on the screen now (#1453). The last
  /// message above the box stays live (a real `Please run /login · API Error: 401` is that), and so do the rows under the box. A bare login
  /// screen, a dialog, or anything with no box is all live. When unsure it keeps the rows: a false sign-in ask beats a silent dead end.
  static func liveRows(_ rows: [String]) -> [String] {
    guard let box = PointerTyper.inputBox(rows: rows) else { return rows }
    let topRule = box.lowerBound - 1
    var start = (0..<max(topRule, 0)).last { startsMessage(rows[$0]) } ?? 0
    // Claude Code's signed-out hint, right-aligned on the row above the top rule, is never history
    if FirstStartScreens.notLoggedInHint(rows), box.lowerBound >= 2 { start = min(start, box.lowerBound - 2) }
    return Array(rows[start..<max(topRule, start)]) + Array(rows[box.upperBound...])
  }

  /// A row that begins a transcript message: Main's `⏺`/`●` bullet, a system line `∷`, an inbound `←` message, or the owner's past `❯ text` prompt.
  static func startsMessage(_ row: String) -> Bool {
    if row.hasPrefix("\u{23FA}") || row.hasPrefix("\u{25CF}") || row.hasPrefix("\u{2237}") || row.hasPrefix("\u{2190}") { return true }
    guard row.hasPrefix("\u{276F}") else { return false }
    return !row.dropFirst().trimmingCharacters(in: .whitespacesAndNewlines.union(.init(charactersIn: "\u{00A0}"))).isEmpty
  }

  /// `classify` for the screen of a CLI Main, where a resumed transcript is redrawn above the input box (#1453): the phrase-only dialogs (trust,
  /// MCP consent, bypass, login expired) and a numbered `❯` row are dropped only when they are history, that is, when a later message starts
  /// between them and a normal input box. Without one they stay live, so a bare login screen still raises. The dialogs with a shape of their own keep `classify`'s answer.
  public static func liveClassify(_ rows: [String]) -> Screen {
    let s = classify(rows)
    switch s {
    case .trust, .mcpConsent, .bypassDisclaimer, .loginExpired, .unknownSelection:
      let live = liveRows(rows)
      return live.count == rows.count ? s : classify(live)
    default: return s
    }
  }

  /// `classify` for a worker, whose screen is a conversation: a resumed thread may well quote these phrases. A dialog
  /// needs its shape, not just its words: a selection cursor for the question dialogs, and for "not logged in" a line
  /// that is that message, not a sentence that mentions it. Rows that only quote the development-channels warning or a
  /// resume error are left out before classifying, so they can't hide a real dialog below them either.
  public static func workerScreen(_ rows: [String]) -> Screen { workerScreens.answer(rows) { readWorkerScreen(rows) } }
  private static let workerScreens = ScreenMemo<Screen>()

  private static func readWorkerScreen(_ rows: [String]) -> Screen {
    let hasCursor = rows.map(clean).contains(where: isIndexedCursor)
    let shown = rows.filter { row in
      let c = clean(row)
      if c.contains(Strings.devTitle), !hasCursor { return false }
      return !(mentionsResumeError(c) && !isResumeError(c))
    }
    let s = liveClassify(shown)  // an old login line or `❯ 1.` prompt above a normal input box is history, not a screen to wait on (#1453)
    let cleaned = shown.map(clean)
    switch s {
    case .trust, .mcpConsent, .bypassDisclaimer:
      return cleaned.contains(where: isIndexedCursor) ? s : .none
    case .loginExpired:
      let isMessage = cleaned.contains { row in
        Strings.login.contains { row.hasPrefix($0) || row.lowercased().contains("· \($0)".lowercased()) }
      }
      return isMessage ? s : .none
    default:
      return s
    }
  }

  /// The development-channels warning is really on the screen (not quoted in a conversation): its footer is the last row that has text, with
  /// nothing below it (a conversation ends in Claude's input box), and above it, in the bottom `region` rows, the title, the `Channels:` line
  /// and one selection cursor, read as the warning. Real 2.1.312 capture: Tests/Fixtures/real-dev-channels.
  public static func liveDevChannels(_ rows: [String], region: Int = 24) -> Bool {
    var tail = rows
    while let l = tail.last, l.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { tail.removeLast() }
    guard let last = tail.last, isSelectFooter(clean(last)) else { return false }
    let bottom = Array(tail.suffix(region))
    guard let title = bottom.lastIndex(where: { clean($0).contains(Strings.devTitle) }) else { return false }
    let block = Array(bottom[title...])
    guard case .devChannels = classify(block) else { return false }
    return block.map(clean).filter { $0.first == Strings.pointer }.count == 1
  }

  /// What a thread session's pane is really showing for the owner: `liveDialog`, and the development-channels question (no frame rule above
  /// its title, so `liveDialog` never names it), each only when it is on screen and not quoted in a conversation.
  public static func liveScreen(_ rows: [String], region: Int = 24) -> Screen {
    let d = liveDialog(rows, region: region)
    if d != .none { return d }
    guard liveDevChannels(rows, region: region), case .devChannels = classify(rows) else { return d }
    return classify(rows)
  }

  /// A rule row of a dialog's frame: the line Claude draws above it (`────────`), or a box edge (`╭──────╮`).
  static func isFrameRule(_ row: String) -> Bool {
    let box: Set<Character> = ["─", "━", "╭", "╮", "╰", "╯", "┌", "┐", "└", "┘", "═"]
    let t = row.filter { $0 != " " && $0 != "\t" }
    guard t.count >= 10 else { return false }
    return t.filter { box.contains($0) }.count * 10 >= t.count * 8 || isLabelledRule(row)
  }

  /// A rule that carries the session's title (Claude Code 2.1.340, real-2.1.340-named-session): a run of at least 10 rule characters, a space, the
  /// title (any text, so mostly not box drawing and under the 80% share), then a space and 1 to 3 rule characters at the end of the row.
  static func isLabelledRule(_ row: String) -> Bool {
    let rule: Set<Character> = ["─", "━"]
    let chars = Array(row.trimmingCharacters(in: .whitespaces))
    var open = 0
    while open < chars.count, rule.contains(chars[open]) { open += 1 }
    guard open >= 10, open + 1 < chars.count, chars[open] == " " else { return false }
    var close = 0
    while close < chars.count - open - 1, rule.contains(chars[chars.count - 1 - close]) { close += 1 }
    // the closing run is 1-3 rule characters after a space that follows a non-empty title
    guard (1...3).contains(close), chars[chars.count - 1 - close] == " ", chars.count - 1 - close > open + 1 else { return false }
    return true
  }

  /// A dialog that is really waiting on a worker (live, busy or starting), where a conversation is on screen and any of the
  /// dialogs' words may be quoted in it. Read from real 2.1.318 captures (Tests/Fixtures/real-2.1.318): Claude's dialogs are a
  /// rule row, their text, and a Select whose rows are numbered or NOT (the trust and MCP dialogs hide the numbers) with one `❯`
  /// cursor, then `Enter to confirm · Esc to cancel`. All of these, or it is not one: the frame's rule row, one selection cursor
  /// and either that footer or numbered options below it, the dialog's phrase below the rule (not in output above it), and all
  /// of it in the bottom `region` rows. The worker's own question menu is not a dialog (its words are the worker's), and neither
  /// is the input box (rule, `❯` row, rule: no cursor below the last rule).
  public static func liveDialog(_ rows: [String], region: Int = 24) -> Screen {
    liveDialogs.answer(rows, region: region) { readLiveDialog(rows, region: region) }
  }
  private static let liveDialogs = ScreenMemo<Screen>()

  private static func readLiveDialog(_ rows: [String], region: Int) -> Screen {
    if computerUseBlock(rows, region: region) != nil { return .computerUsePermissions }
    if let u = UsageLimitScreen.read(rows, region: region) { return .usageLimit(u) }
    var tail = rows
    while let l = tail.last, l.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { tail.removeLast() }
    let bottom = Array(tail.suffix(region))
    guard let rule = bottom.lastIndex(where: { isFrameRule($0) }) else { return .none }
    let block = Array(bottom[(rule + 1)...])
    let cleaned = block.map(clean)
    // Not logged in is not a Select at all (real 2.1.318): the input box stays and the footer row below its last rule ends
    // with `Not logged in · Run /login`. Only that row counts; the same words in output are above the box.
    if !cleaned.contains(where: { $0.first == Strings.pointer }),
      cleaned.contains(where: { row in Strings.login.contains { row.lowercased().hasSuffix("\u{00B7} \($0)".lowercased()) } })
    {
      return .loginExpired
    }
    guard cleaned.filter({ $0.first == Strings.pointer }).count == 1 else { return .none }
    let footer = cleaned.contains(where: isSelectFooter)
    let servers = cleaned.last.map(isServersFooter) ?? false
    guard footer || servers || cleaned.contains(where: isIndexedCursor) else { return .none }
    let s = classify(block)
    if servers, s != .mcpConsent { return .none }
    switch s {
    case .trust, .mcpConsent, .bypassDisclaimer, .loginExpired: break
    default: return .none
    }
    // the phrase is part of the dialog: one of its rows, below the rule, not a line that merely quotes it
    let phraseRows = cleaned.filter { row in
      Strings.trust.contains(where: row.contains) || Strings.mcpConsent.contains(where: row.contains)
        || row.contains(Strings.bypass) || Strings.login.contains(where: { row.hasPrefix($0) || row.lowercased().contains("\u{00B7} \($0)".lowercased()) })
    }
    return phraseRows.isEmpty ? .none : s
  }

  private static func mentionsResumeError(_ row: String) -> Bool {
    row.contains(Strings.resumeMissing) || row.contains(Strings.resumeMissingConversation)
  }

  /// The CLI prints the error on a line of its own. A sentence that mentions it is a conversation.
  private static func isResumeError(_ row: String) -> Bool {
    row.hasPrefix(Strings.resumeMissing) || row.hasPrefix(Strings.resumeMissingConversation)
  }

  /// `--resume` failed: the positive signal in 4.3 step 7. Any other early exit is a crash.
  public static func resumeMissing(_ rows: [String]) -> Bool {
    rows.map(clean).contains(where: isResumeError)
  }
}

/// `claude --version` → `2.1.312 (Claude Code)`.
public struct CLIVersion: Hashable, Sendable, CustomStringConvertible {
  public var major: Int, minor: Int, patch: Int
  public init(_ major: Int, _ minor: Int, _ patch: Int) {
    self.major = major
    self.minor = minor
    self.patch = patch
  }

  public static func parse(_ text: String) -> CLIVersion? {
    guard let tok = text.split(whereSeparator: { $0 == " " || $0 == "\n" }).first else { return nil }
    let nums = tok.split(separator: ".").map { Int($0) }
    guard nums.count == 3, let a = nums[0], let b = nums[1], let c = nums[2] else { return nil }
    return CLIVersion(a, b, c)
  }

  public var description: String { "\(major).\(minor).\(patch)" }
}
