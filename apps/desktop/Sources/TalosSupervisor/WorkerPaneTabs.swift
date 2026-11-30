import Foundation
import TalosDesktopCore

/// The agent's several questions on a thread session's pane (`PaneTabs`): read tab by tab with the arrows once the first look has held still, offered as
/// ONE `agent_question` dialog carrying every tab (`DialogOffer.questions`; no popup, which has no way to answer several), and answered by one signed tap
/// carrying every choice (`PaneTabsDriver.submit`). Anything not read exactly stays at the Mac, and the thread gets the several-questions line.
extension WorkerManager {
  private func tabsDriver(_ id: String) -> PaneTabsDriver {
    PaneTabsDriver(
      read: { [self] in
        let c = run(tmux(id).capturePane())
        return c.ok ? TmuxCommands.parseCapture(c.out) : nil
      },
      typing: { [self] in typingBlock(id).map { $0 == .typing ? PaneAnswerDriver.Blocked.typing : .unreadable } },
      send: { [self] step, intent in
        guard let r = sendKey(id, paneKeyArgv(id, step), intent) else { return .refused }
        return r.ok ? .sent : (r.timedOut ? .unknown : .failed)
      },
      awake: { [self] in awake() }, echoWait: options.echoWait, mayWalk: { [self] in mayWalkTabs(id) })
  }

  /// The arrows that read the tabs are pressed on the Mac's own say-so: only while the bridge wants a card of them (`TabsWanted`), and only with
  /// no person's tmux client on the pane, however long it has been quiet. The remote view's own client does not count (`parseClientActivity`),
  /// and clients that cannot be read count as one.
  private func mayWalkTabs(_ id: String) -> Bool {
    guard TabsWanted.read(path: options.talosHome + "/workers/" + id + "/" + TabsWanted.fileName, thread: id, now: now()) else { return false }
    let c = run(tmux(id).listClientsActivity())
    return c.ok && TmuxCommands.parseClientActivity(c.out)?.isEmpty == true
  }

  /// One look at a pane showing a page of several questions. Always true: nothing else ends or replaces the offer while the tabs are up.
  func syncPaneTabs(_ id: String, page: PaneTabs.Page) -> Bool {
    guard let r = rt[id] else { return false }
    let t = awake()
    rt[id]?.offer.paneGoneSince = nil
    rt[id]?.offer.tabsGoneSince = nil
    let signature = PaneTabs.signature(page)
    if r.offer.paneSeen != signature {
      rt[id]?.offer.paneSeen = signature
      rt[id]?.offer.paneSince = t
    }
    // the offer stands only while the pane shows its first tab, nothing answered
    if r.offer.isPane, r.entry.dialog != nil, r.offer.enterUnsentFor == nil, !showsFirstTab(page, bound: r.offer.paneBound) { endOffer(id) }
    guard t - (rt[id]?.offer.paneSince ?? t) >= options.dialogSettle else {
      rt[id]?.offer.cardComing = true  // not looked at for a card yet
      return true
    }
    guard var watch = rt[id]?.offer.tabs else { return true }
    // a copy: the survey's own keys reach this thread's record while it runs
    let found = watch.look(page, canSurvey: { mayWalkTabs(id) && typingBlock(id) == nil }, survey: {
      switch tabsDriver(id).walk() {
      case .read(let tabs):
        audit("worker_pane_tabs_read thread=\(id) ok=true")
        return tabs
      case .leftAtMac(let back):
        audit("worker_pane_tabs_left_at_mac thread=\(id) back=\(back)")
        return nil
      }
    })
    rt[id]?.offer.tabs = watch
    if let found { offerPaneTabs(id, found) }
    return true
  }

  private func showsFirstTab(_ page: PaneTabs.Page, bound: String?) -> Bool {
    guard case .question(let q) = page, !q.header.answered.contains(true), let bound else { return false }
    return bound == q.identity || bound.hasPrefix(q.identity + "\u{1D}")
  }

  private func offerPaneTabs(_ id: String, _ tabs: [PaneTabs.Question]) {
    guard let r = rt[id] else { return }
    let asked = PaneTabs.asked(tabs), bound = PaneTabs.bound(tabs)
    let t = now()
    if let o = r.entry.dialog, o.questions == asked, r.offer.paneBound == bound, !r.offer.disturbed, r.offer.enterSentFor != o.id,
      r.offer.sinceAwake != nil, !WorkerReoffer.ranOut(o, wallNow: t)
    {
      return
    }
    let offer = DialogOffer(
      id: DialogOffer.newId(), kind: .agentQuestion, subject: nil, options: [], cursor: nil, questions: asked, seen_at: ISOTime.string(t),
      expires_at: ISOTime.string(t + options.cardLifetime))
    guard offer.isValid else { return }
    rt[id]?.entry.dialog = offer
    rt[id]?.offer.sinceAwake = awake()
    rt[id]?.offer.disturbed = false
    rt[id]?.offer.enterUnsentFor = nil
    rt[id]?.offer.paneBound = bound
    dirty = true
  }

  /// The pane shows neither a page of tabs nor a tab header: after `dialogSettle` the appearance is over.
  func notePaneWithoutTabs(_ id: String, rows: [String]) {
    guard let r = rt[id], !r.offer.tabs.isEmpty, !PaneTabsWatch.headerShows(rows) else { return }
    if r.offer.tabsGoneSince == nil { rt[id]?.offer.tabsGoneSince = awake() }
    if awake() - (rt[id]?.offer.tabsGoneSince ?? awake()) >= options.dialogSettle { rt[id]?.offer.tabs.forget() }
  }

  /// A verified tap's answers, one per tab. `AnswerOutcome.pressed` is the review tab's own `Submit answers`.
  func pressPaneTabs(_ id: String, _ offer: DialogOffer, _ answers: [TabAnswer]) -> AnswerOutcome {
    guard let tabs = rt[id]?.offer.tabs.tabs, let bound = rt[id]?.offer.paneBound, ExactText.equal(bound, PaneTabs.bound(tabs)),
      PaneTabs.asked(tabs) == offer.questions
    else { return .nothing() }
    let result = tabsDriver(id).submit(tabs: tabs, answers: answers)
    switch result {
    case .blocked(let b): return .blocked(b == .typing ? .typing : .unreadable)
    case .changed: return .nothing()
    default: break
    }
    // a key went: this offer is spent whatever came of it, and these tabs get no second card
    rt[id]?.offer.tabs.spend()
    rt[id]?.offer.enterSentFor = offer.id
    switch result {
    case .delivered:
      audit("worker_pane_tabs_answered thread=\(id) tabs=\(answers.count)")
      return .init(outcome: .pressed, choice: 0, label: DialogOffer.submitLabel)
    case .unknown:
      rt[id]?.offer.disturbed = true
      audit("worker_pane_tabs_send_unconfirmed thread=\(id)")
      return .nothing(.unconfirmed)
    default:
      rt[id]?.offer.disturbed = true
      audit("worker_pane_tabs_partial thread=\(id)")
      return .init(outcome: .partial, reason: .tabs)
    }
  }
}
