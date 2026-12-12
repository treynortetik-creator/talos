import Foundation
import TalosDesktopCore

/// Pane-prompts plan rows 8 and 9, a thread session's side: a tool permission or the agent's own question on the pane, read exactly
/// (`PaneSelect`), is offered in the thread's `workers.json` entry as `dialog` (kind `tool_permission` / `agent_question`), so the bridge makes a card
/// with buttons and the Mac popup lists the same. Offered like every dialog: only on a screen that has held still, one sighting per id, the same
/// unknown-delivery memory and re-offer after a timed-out answer key (`unsentEnterMemory`).
///
/// What is offered is NOT the screen's rows: a tool permission offers `Allow once` and `Deny` only (the rows that grant more than this once stay at
/// the Mac), and a question offers its rows with the free-text one as `Other…`. The offer is tied to the exact screen it was made for
/// (`OfferState.paneBound`), and every key of the answer is checked against that screen (WorkerPaneAnswer.swift).
extension WorkerManager {
  /// One look at a pane that shows no known dialog. True when this is a tool permission or a question (or the offer for one is still standing):
  /// nothing else then ends or replaces the offer. The Select is offered once its own rows have held still for `dialogSettle`; an offer ends when
  /// the pane has shown none for that long; a different screen is a new sighting with a new id.
  func syncPane(_ id: String, rows: [String]) -> Bool {
    if let page = PaneTabs.read(rows: rows) { return syncPaneTabs(id, page: page) }
    notePaneWithoutTabs(id, rows: rows)
    guard let r = rt[id] else { return false }
    let t = awake()
    guard let s = PaneSelect.read(rows: rows) else {
      guard r.offer.isPane else {
        // a screen that was read and is not offered yet: one frame caught mid-draw is not the card given up on
        if r.offer.paneSeen != nil {
          let since = r.offer.paneGoneSince ?? t
          rt[id]?.offer.paneGoneSince = since
          if t - since < options.dialogSettle {
            rt[id]?.offer.cardComing = true
          } else {
            rt[id]?.offer.paneSeen = nil
            rt[id]?.offer.paneGoneSince = nil
          }
        }
        return false
      }
      if rt[id]?.offer.paneGoneSince == nil { rt[id]?.offer.paneGoneSince = t }
      rt[id]?.offer.paneSeen = nil
      // it left and may come back reading the same, as another ask: no tap for the old card, and a new one once it holds still
      rt[id]?.offer.disturbed = true
      if t - (rt[id]?.offer.paneGoneSince ?? t) >= options.dialogSettle { endOffer(id) }
      return true
    }
    rt[id]?.offer.paneGoneSince = nil
    if r.offer.paneSeen != s.bound {
      rt[id]?.offer.paneSeen = s.bound
      rt[id]?.offer.paneSince = t
    }
    // a different screen in place of the offered one: that offer ends (a tap for it presses nothing) and a new sighting follows once it holds still
    if r.offer.isPane, r.offer.paneBound != s.bound, r.entry.dialog != nil, r.offer.enterUnsentFor == nil { endOffer(id) }
    if t - (rt[id]?.offer.paneSince ?? t) >= options.dialogSettle {
      // one of Claude Code's one-time notices (`QuietNotice`): answered the no-change way here, at most once per screen; when that did not
      // take (or the screen stays), it is offered as a card like any other menu, so it never ends up unnoticed
      if let row = QuietNotice.safeRow(s), r.offer.quietPressedFor != s.bound {
        rt[id]?.offer.quietPressedFor = s.bound
        if pressQuietNotice(id, s, row) { return true }
      }
      offerPane(id, s)
    } else {
      rt[id]?.offer.cardComing = true
    }
    return true
  }

  func offerPane(_ id: String, _ s: PaneSelect.Screen) {
    guard let r = rt[id] else { return }
    let offered = PaneSelect.offered(s)
    let kind = DialogReader.Kind(rawValue: s.kind.rawValue) ?? .agentQuestion
    let subject = s.displaySubject
    let free = PaneSelect.freeTextOption(s)
    rt[id]?.offer.misses = 0
    func same(_ o: DialogOffer) -> Bool {
      o.kind == kind && ExactText.equal(o.subject, subject) && ExactText.equal(o.options, offered) && o.free_text == free && r.offer.paneBound == s.bound
    }
    // inside the memory of an answer key that may have landed: neither answerable nor re-offered yet
    if let o = r.entry.dialog, r.offer.enterUnsentFor == o.id, same(o), awake() < r.offer.enterUnsentUntil { return }
    let t = now()
    // the same sighting, still there, not answered, not seen to change and not run out of time (a question left standing is offered
    // again under a new id once its card's time is up: `WorkerReoffer`)
    if let o = r.entry.dialog, same(o), !r.offer.disturbed, r.offer.enterSentFor != o.id, r.offer.sinceAwake != nil,
      !WorkerReoffer.ranOut(o, wallNow: t)
    {
      return
    }
    // a menu nobody names may be one the owner just opened at the keys (a picker): before every new card, none while a client is typing or the
    // clients cannot be read
    // Somebody typing only puts the card off. Clients that cannot be read give no card to wait for: the line goes.
    if s.kind == .genericSelect, let block = typingBlock(id) {
      rt[id]?.offer.cardComing = block == .typing
      return
    }
    rt[id]?.entry.dialog = DialogOffer(
      id: DialogOffer.newId(), kind: kind, subject: subject, options: offered, cursor: nil, free_text: free, seen_at: ISOTime.string(t),
      expires_at: ISOTime.string(t + options.cardLifetime))
    rt[id]?.offer.sinceAwake = awake()
    rt[id]?.offer.disturbed = false
    rt[id]?.offer.enterUnsentFor = nil
    rt[id]?.offer.paneBound = s.bound
    dirty = true
  }

  /// Presses the no-change row of a one-time notice through the same checked path a card's tap takes (every key against a fresh read of this
  /// exact screen, never while a client may be typing). True when the key went and the screen took it.
  func pressQuietNotice(_ id: String, _ s: PaneSelect.Screen, _ row: Int) -> Bool {
    let label = s.rows[row].label
    let t = now()
    let offer = DialogOffer(
      id: DialogOffer.newId(), kind: .genericSelect, subject: s.displaySubject, options: PaneSelect.offered(s), cursor: nil, free_text: nil,
      seen_at: ISOTime.string(t), expires_at: ISOTime.string(t + options.cardLifetime))
    rt[id]?.offer.paneBound = s.bound
    let out = pressPane(id, offer, row, label, text: nil)
    audit("worker_notice_answered thread=\(id) answer=\(label) outcome=\(out.outcome)")
    return out.outcome == .pressed
  }
}
