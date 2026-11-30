import Foundation
import TalosDesktopCore

/// The agent's several questions at once (`PaneTabs`), on the pane. The same three things the caller alone can do as `PaneAnswerDriver` (read the pane,
/// say whether a person may be typing, send one key through its gate), and every key is tied to the exact page it is pressed on
/// (`KeyGuard.Intent.paneTabs`), read again right before it. After each key the next page must be seen before another key goes.
///
/// Two jobs. `walk` reads every tab so a card can show them all: only `←` and `→`, which pick nothing, only on an ask nobody has started answering,
/// never while the cursor is in a text field (there the arrows edit the text), never while a person's terminal is attached to the pane, and never onto
/// the review tab, where one key submits. `submit` answers: one digit per tab (a free-text tab: its digit, the
/// owner's words, Enter), then `1` on the review tab, and only when that tab lists exactly the answers given. Anything else stops where it is and sends
/// nothing more; nothing is submitted unless the whole review matched.
struct PaneTabsDriver {
  var read: () -> [String]?
  var typing: () -> PaneAnswerDriver.Blocked?
  var send: (PaneAnswerDriver.Step, KeyGuard.Intent) -> SendOutcome
  var awake: () -> Double
  var pause: () -> Void = { usleep(50_000) }
  /// How long a key gets to show.
  var echoWait: Double = 2
  /// Whether the Mac may press arrows nobody asked for, asked before each one. Both callers set it: false while a person's tmux client is attached
  /// (or the clients cannot be read). An answer the owner signed does not ask.
  var mayWalk: () -> Bool = { true }

  private func page(freeTextAt: Int? = nil) -> PaneTabs.Page? { read().flatMap { PaneTabs.read(rows: $0, freeTextAt: freeTextAt) } }

  /// A key tied to the page just read, its cursor included; `freeText` and `typed` for a key into the field.
  private func intent(_ page: PaneTabs.Page, freeText: Int? = nil, typed: String? = nil) -> KeyGuard.Intent {
    .paneTabs(.init(signature: PaneTabs.signature(page), cursor: PaneTabs.cursor(page), freeText: freeText, typed: typed))
  }

  /// A question tab nobody has touched: no tab answered, and the cursor not in its text field.
  static func untouched(_ q: PaneTabs.Question) -> Bool { !q.header.answered.contains(true) && !PaneTabs.inTextField(q) }

  /// Asked of the read right before every digit and arrow: not while the cursor is in a text field.
  static func takesDigitsAndArrows(_ page: PaneTabs.Page) -> Bool {
    if case .question(let q) = page { return !PaneTabs.inTextField(q) }
    return true
  }

  // MARK: reading every tab

  /// What one arrow did: another page with the same tabs, seen the same on two looks (a frame caught half drawn is not a page, and neither is one
  /// seen once); the very page it was pressed on, still showing when the wait ran out; or anything else, no key included.
  private enum Move {
    case moved(PaneTabs.Page)
    case still
    case stopped
  }

  private func move(_ arrow: TabArrow, from: PaneTabs.Page) -> Move {
    guard mayWalk(), typing() == nil, let now = page(), PaneTabs.signature(now) == PaneTabs.signature(from), Self.takesDigitsAndArrows(now) else {
      return .stopped
    }
    guard send(.arrow(arrow), intent(now)) == .sent else { return .stopped }
    let until = awake() + echoWait
    var last: PaneTabs.Page?
    var unchanged = false
    // by the clock and by count: a `←` on the first tab waits the whole of it, so a clock that stands still must not hold the tick for good
    var looks = Int(echoWait / 0.05) + 1
    repeat {
      pause()
      looks -= 1
      let p = page()
      unchanged = p.map { PaneTabs.signature($0) == PaneTabs.signature(from) } ?? false
      if let p, !unchanged, p.header == from.header {
        if let l = last, PaneTabs.signature(l) == PaneTabs.signature(p) { return .moved(p) }
        last = p
      } else {
        last = nil
      }
    } while awake() < until && looks > 0
    return unchanged ? .still : .stopped
  }

  /// What a walk came to: every tab, left to right, with the pane on the first; or no card, the ask left at the Mac. `back`: the pane shows the tab
  /// the walk started on. False: it could not be put back safely, and no further key was sent.
  enum Survey: Equatable {
    case read([PaneTabs.Question])
    case leftAtMac(back: Bool)
  }

  /// Back over the `offset` tabs between the one showing (`at`) and the one the walk started on, each arrow under the same rules as any other.
  private func goBack(from: PaneTabs.Page, offset: Int, to first: PaneTabs.Question) -> Bool {
    var at = from
    var left = offset
    while left != 0 {
      guard case .moved(let next) = move(left > 0 ? .left : .right, from: at) else { return false }
      at = next
      left -= left.signum()
    }
    guard case .question(let q)? = page() else { return false }
    return q.identity == first.identity
  }

  /// The tab on screen is marked by colour only, so the walk finds out where it is: left until `←` does nothing (the first tab; measured), then
  /// right over as many tabs as the header names LESS ONE, so the last `→` lands on the last question and never on the review, then back left.
  func walk() -> Survey {
    guard mayWalk(), typing() == nil, let start = page(), case .question(let first) = start, Self.untouched(first) else { return .leftAtMac(back: true) }
    let count = first.header.labels.count
    var at = start
    var offset = 0  // tabs to the right of the one it started on
    var tabs = [first]  // left to right
    func stop() -> Survey { .leftAtMac(back: goBack(from: at, offset: offset, to: first)) }
    func isNew(_ q: PaneTabs.Question) -> Bool { !tabs.contains { $0.screen.subject == q.screen.subject } }

    var onFirst = false
    while !onFirst {
      switch move(.left, from: at) {
      case .still: onFirst = true
      case .stopped: return stop()
      case .moved(let next):
        at = next
        offset -= 1
        guard tabs.count < count, case .question(let q) = next, Self.untouched(q), isNew(q) else { return stop() }
        tabs.insert(q, at: 0)
      }
    }
    for i in 1..<count {
      guard case .moved(let next) = move(.right, from: at) else { return stop() }
      at = next
      offset += 1
      guard case .question(let q) = next, Self.untouched(q) else { return stop() }
      if i < tabs.count {
        guard q.identity == tabs[i].identity else { return stop() }
      } else {
        guard isNew(q) else { return stop() }
        tabs.append(q)
      }
    }
    for i in stride(from: count - 2, through: 0, by: -1) {
      guard case .moved(let next) = move(.left, from: at) else { return stop() }
      at = next
      offset -= 1
      guard case .question(let q) = next, Self.untouched(q), q.identity == tabs[i].identity else { return stop() }
    }
    return .read(tabs)
  }

  /// `walk`'s tabs, or nil when the ask is left at the Mac.
  func survey() -> [PaneTabs.Question]? {
    if case .read(let tabs) = walk() { return tabs }
    return nil
  }

  // MARK: answering

  /// The signature `tab` has with the first `done` tabs answered.
  private static func expected(_ tab: PaneTabs.Question, done: Int) -> String {
    var q = tab
    q.header.answered = q.header.answered.indices.map { $0 < done }
    return PaneTabs.signature(.question(q))
  }

  /// Waits for a page that `matches`. nil: not seen in time.
  private func wait(freeTextAt: Int? = nil, _ matches: (PaneTabs.Page) -> Bool) -> PaneTabs.Page? {
    let until = awake() + echoWait
    repeat {
      pause()
      if let p = page(freeTextAt: freeTextAt), matches(p) { return p }
    } while awake() < until
    return nil
  }

  /// `tabs`: the surveyed tabs the card was made for. `answers`: the owner's signed choice per tab (an offered option's index; its words for the free one).
  func submit(tabs: [PaneTabs.Question], answers: [TabAnswer]) -> PaneAnswerDriver.Result {
    // all of it is checked before the first key: a bad answer for the last tab presses nothing on the first
    guard tabs.count >= 2, answers.count == tabs.count else { return .changed }
    var keys: [(number: SelectNumber, row: Int, text: AnswerText?)] = []
    var said: [String] = []
    for (tab, answer) in zip(tabs, answers) {
      guard let row = PaneSelect.row(tab.screen, forOption: answer.choice), let n = SelectNumber(tab.screen.rows[row].number) else { return .changed }
      if row == tab.screen.freeText {
        guard let text = answer.text, let typed = AnswerText(text) else { return .changed }
        keys.append((n, row, typed))
        said.append(typed.text)
      } else {
        guard answer.text == nil else { return .changed }
        keys.append((n, row, nil))
        said.append(tab.screen.rows[row].label)
      }
    }
    if let b = typing() { return .blocked(b) }
    // words this pane, as wide as it is now, could not show back are refused before anything is filled in
    if keys.contains(where: { $0.text != nil }) {
      guard case .question(let on)? = page(), zip(tabs, keys).allSatisfy({ tab, key in
        key.text.map { PaneTabs.takes(tab, text: $0.text, width: on.width) } ?? true
      }) else { return .changed }
    }
    var sentAny = false
    /// Where it stopped: before any key, nothing was touched; after one, some tabs may be filled in and nothing is submitted.
    func stopped() -> PaneAnswerDriver.Result { sentAny ? .partial : .changed }

    for (i, key) in keys.enumerated() {
      let want = Self.expected(tabs[i], done: i)
      guard let here = (i == 0 ? page() : wait { PaneTabs.signature($0) == want }), PaneTabs.signature(here) == want else { return stopped() }
      if typing() != nil { return stopped() }
      guard let last = page(), PaneTabs.signature(last) == want, Self.takesDigitsAndArrows(last) else { return stopped() }
      let sent = send(.number(key.number), intent(last))
      if sent.notSent { return stopped() }
      sentAny = true
      guard sent == .sent else { return .partial }
      guard let text = key.text else { continue }
      let field = key.row
      /// `p` is this tab with the cursor in its field, and the field holds exactly `words` (nil: nothing yet).
      func fieldOpen(_ p: PaneTabs.Page, holding words: String?) -> Bool {
        guard case .question(let q) = p, PaneTabs.signature(p) == want, q.screen.cursor == field else { return false }
        return PaneTabs.fieldHolds(q, words)
      }
      // each key into the field: the screen is waited for, then the typing check, then one more read, and the key goes tied to that read
      guard wait(freeTextAt: field, { fieldOpen($0, holding: nil) }) != nil, typing() == nil, let focused = page(freeTextAt: field),
        fieldOpen(focused, holding: nil), send(.text(text), intent(focused, freeText: field)) == .sent
      else { return .partial }
      // the field holds exactly the owner's words, and only then Enter
      guard wait(freeTextAt: field, { fieldOpen($0, holding: text.text) }) != nil, typing() == nil, let shown = page(freeTextAt: field),
        fieldOpen(shown, holding: text.text), send(.enter, intent(shown, freeText: field, typed: text.text)) == .sent
      else { return .partial }
    }

    // the review tab: every tab answered, and the list is exactly the questions with the answers given
    let listed = PaneTabs.listing(questions: tabs.map(\.screen.subject), answers: said)
    let labels = tabs[0].header.labels
    func isOurReview(_ p: PaneTabs.Page) -> Bool {
      guard case .review(let r) = p else { return false }
      return r.header.labels == labels && !r.header.answered.contains(false) && !r.unanswered && r.cursor == 0 && ExactText.equal(r.listed, listed)
    }
    guard wait(isOurReview) != nil, typing() == nil, let review = page(), isOurReview(review), let one = SelectNumber(1) else { return .partial }
    let submit = send(.number(one), intent(review))
    if submit.notSent { return .partial }
    guard submit == .sent else { return .unknown }
    // the tabs go: the answers were taken. Seen the same on two looks, with something drawn: one cleared or half redrawn frame says nothing, and
    // neither does a pane that cannot be read
    let until = awake() + echoWait
    var gone: [String]?
    repeat {
      pause()
      if let rows = read(), PaneTabs.read(rows: rows) == nil, !rows.contains(where: { PaneTabs.header($0) != nil }),
        rows.contains(where: { !$0.trimmingCharacters(in: .whitespaces).isEmpty })
      {
        if gone == rows { return .delivered }
        gone = rows
      } else {
        gone = nil
      }
    } while awake() < until
    return .unknown
  }
}
