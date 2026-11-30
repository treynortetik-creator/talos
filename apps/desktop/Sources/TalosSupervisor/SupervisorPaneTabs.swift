import Foundation
import TalosDesktopCore

/// The agent's several questions on Main's pane: the same read, offer and answer as a thread session's (`WorkerPaneTabs.swift`), through Main's gate.
/// The phone card is the only face of it: the Mac popup has no way to answer several, and the pane itself is at the Mac.
extension Supervisor {
  private func mainTabsDriver() -> PaneTabsDriver {
    PaneTabsDriver(
      read: { [self] in host.visibleRows() },
      typing: { [self] in clientsMayBeTyping() ? .typing : nil },
      send: { [self] step, intent in
        switch step {
        case .number(let n): return sendKey(intent) { $0.sendSelectNumber(n) }
        case .text(let t): return sendKey(intent) { $0.sendAnswerText(t) }
        case .enter: return sendKey(intent) { $0.sendDialogKey(.enter) }
        case .arrow(let a): return sendKey(intent) { $0.sendTabArrow(a) }
        case .escape, .backspaces: return .refused
        }
      },
      awake: { [self] in options.awake() }, echoWait: WorkerManager.echoWait, mayWalk: { [self] in mayWalkMainTabs() })
  }

  /// As a thread session's (`WorkerPaneTabs.swift`): arrows nobody asked for go only while the bridge wants a card of them for Main's thread (the
  /// default one), and only with no person's tmux client on Main's pane. Never without tmux: that host has no clients to ask about, so it cannot say
  /// whether the owner is at its terminal, which has keys of its own.
  private func mayWalkMainTabs() -> Bool {
    guard host.kind == .tmux, let thread = defaultThread, WorkerSpec.isThreadId(thread),
      TabsWanted.read(path: talosAppHome + "/workers/" + thread + "/" + TabsWanted.fileName, thread: thread, now: options.wallClock() / 1000)
    else { return false }
    return host.clientActivities()?.isEmpty == true
  }

  /// One look at Main's pane while it shows a page of several questions.
  func mainPaneTabs(_ page: PaneTabs.Page, launch l: inout Launch, now: Double) {
    l.paneGone = nil
    let signature = PaneTabs.signature(page)
    if l.paneSeen != signature {
      l.paneSeen = signature
      l.paneSince = now
    }
    var showsFirst = false
    if case .question(let q) = page, !q.header.answered.contains(true), let bound = l.paneBound {
      showsFirst = bound == q.identity || bound.hasPrefix(q.identity + "\u{1D}")
    }
    if l.paneOffer != nil, !showsFirst { l.paneOffer = nil }
    guard now - l.paneSince >= timings.promptSettle else { return }
    let found = l.paneTabs.look(page, canSurvey: { mayWalkMainTabs() && !clientsMayBeTyping() }, survey: {
      switch mainTabsDriver().walk() {
      case .read(let tabs):
        audit("main_pane_tabs_read", ["session": l.sessionId, "ok": "true"])
        return tabs
      case .leftAtMac(let back):
        audit("main_pane_tabs_left_at_mac", ["session": l.sessionId, "back": "\(back)"])
        return nil
      }
    })
    guard let tabs = found else { return }
    let asked = PaneTabs.asked(tabs), bound = PaneTabs.bound(tabs)
    let seen = options.wallClock() / 1000
    if let o = l.paneOffer, !l.paneDisturbed, l.paneBound == bound, o.questions == asked, let expires = ISOTime.parse(o.expires_at), seen < expires { return }
    let o = DialogOffer(
      id: DialogOffer.newId(), kind: .agentQuestion, subject: nil, options: [], cursor: nil, questions: asked, seen_at: ISOTime.string(seen),
      expires_at: ISOTime.string(seen + Self.paneLifetime))
    guard o.isValid else { return }
    l.paneOffer = o
    l.paneDisturbed = false
    l.paneOfferedAt = now
    l.paneBound = bound
    l.panePressedFor = nil
    audit("main_pane_offered", ["session": l.sessionId, "kind": "agent_question_tabs"])
  }

  /// A verified tap's answers on Main's tabs.
  func pressMainPaneTabs(_ offer: DialogOffer, _ answers: [TabAnswer], launch l: inout Launch) -> WorkerManager.AnswerOutcome {
    guard let tabs = l.paneTabs.tabs, let bound = l.paneBound, ExactText.equal(bound, PaneTabs.bound(tabs)), PaneTabs.asked(tabs) == offer.questions
    else { return .nothing() }
    let result = mainTabsDriver().submit(tabs: tabs, answers: answers)
    switch result {
    case .blocked(let b): return .blocked(b == .typing ? .typing : .unreadable)
    case .changed: return .nothing()
    default: break
    }
    l.paneTabs.spend()
    l.panePressedFor = offer.id
    l.paneOffer = nil
    switch result {
    case .delivered:
      audit("main_pane_answered", ["session": l.sessionId, "kind": "agent_question_tabs", "dialog": offer.id])
      return .init(outcome: .pressed, choice: 0, label: DialogOffer.submitLabel)
    case .unknown:
      audit("main_pane_send_unconfirmed", ["session": l.sessionId, "dialog": offer.id])
      return .nothing(.unconfirmed)
    default:
      audit("main_pane_partial", ["session": l.sessionId, "dialog": offer.id])
      return .init(outcome: .partial, reason: .tabs)
    }
  }
}
