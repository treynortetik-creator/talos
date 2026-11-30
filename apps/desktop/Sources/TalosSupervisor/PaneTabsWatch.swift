import Foundation
import TalosDesktopCore

/// What the Mac remembers of one appearance of the agent's several questions, for Main and for a thread session alike: the tabs it read, and that it
/// has read them. The arrows (`PaneTabsDriver.survey`) run once per appearance, so a pane the owner is looking at is not flipped through again: after a
/// read that failed, and after an answer was sent, nothing is read or offered again until the tabs have left the pane. Memory only.
struct PaneTabsWatch {
  /// The surveyed tabs, left to right, while a card for them may stand.
  private(set) var tabs: [PaneTabs.Question]?
  /// The tab names a survey was already made for.
  private var surveyed: [String]?

  var isEmpty: Bool { tabs == nil && surveyed == nil }

  /// One look at a page that has held still. The tabs to offer when the pane shows their first one with nothing answered; nil: offer nothing.
  /// `survey` is called at most once per appearance, and only when `canSurvey` (nobody may be typing).
  mutating func look(_ page: PaneTabs.Page, canSurvey: () -> Bool, survey: () -> [PaneTabs.Question]?) -> [PaneTabs.Question]? {
    guard case .question(let q) = page, !q.header.answered.contains(true) else { return nil }
    if let known = tabs {
      if q.identity == known[0].identity { return known }
      // another of its tabs: someone at the Mac is looking through them
      if known.contains(where: { $0.identity == q.identity }) { return nil }
      forget()  // another ask
    }
    guard surveyed != q.header.labels, PaneTabsDriver.untouched(q), canSurvey() else { return nil }
    surveyed = q.header.labels
    tabs = survey()
    return tabs
  }

  /// A key of an answer went (or may have): these tabs get no second card.
  mutating func spend() { tabs = nil }
  /// The tabs have left the pane.
  mutating func forget() {
    tabs = nil
    surveyed = nil
  }

  /// Whether any row is still a tab header: while one is, the appearance is not over (a text field being typed in reads as no page).
  static func headerShows(_ rows: [String]) -> Bool { rows.contains { PaneTabs.header($0) != nil } }
}
