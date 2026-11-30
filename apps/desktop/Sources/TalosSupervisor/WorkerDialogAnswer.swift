import Foundation
import TalosDesktopCore

/// Needs-you prompts: a tap's answer for the dialog a worker's pane shows. The one narrow exception to "nothing is ever typed into a
/// dialog", and only this: an answer file from the bridge (`workers/<id>/dialog-answer.json`) that PROVES ITSELF (`isAuthentic`, the
/// owner's signature checked against devices.json and against the Mac's own record of the dialog) for the CURRENT offered dialog, taken
/// once, becomes Up or Down presses and one Enter, each decided on a fresh read of the screen.
///
/// Every guard, in order: the thread's folder is a real folder, not a link; the file is read with the hardening of an agent request (a
/// link, a big file, a wrong or extra field is nothing); it is taken off the folder before anything is done, so no crash can act on it
/// twice; each control id is acted on once, ever (in memory and in the last result); it is not older than five minutes; it names the
/// current dialog id and the card has not expired; THE PROOF (nothing in the file is believed otherwise: the key must be a paired device's in
/// devices.json, the signature must verify, what was signed must be this card for this dialog as the Mac recorded it, and the Mac has pressed
/// nothing for this dialog id before); the screen has not been seen to change since the offer was made (a dialog that replaced the offered one
/// can read exactly the same, and the tap was for the one the card showed); no tmux client typed within `clientQuiet`; the screen is read again,
/// as the same kind of dialog with the same labels (and the same subject, if the offer had one). Then ONE arrow at a time, each followed by a read that must show the highlighted
/// row one step on; Enter only when the highlighted label is the signed choice's, never twice for one dialog. Anything else sends nothing
/// more and the result says "nothing pressed" and why. An Enter whose send timed out is not repeated for that card, and is not counted as answered either: after a short memory the same unchanged dialog is offered again, new id.
extension WorkerManager {
  /// How long an arrow gets to show on the screen, and the pause between looks. Claude redraws within a frame; this is slack for a busy Mac.
  static let echoWait: Double = 2
  static let echoPoll: UInt32 = 50_000

  struct AnswerOutcome {
    var outcome: DialogResult.Outcome
    var choice: Int?
    var label: String?
    var reason: DialogResult.Reason?
    /// Why nothing was pressed when it was the typing guard (only the popup tells the owner: a card answer says `screen_changed` as before).
    var blocked: Blocked?
    enum Blocked { case typing, unreadable }
    /// The result reason for a usage-limit answer that stopped part way.
    static func partialReason(_ s: UsageLimitScreen.Stop) -> DialogResult.Reason {
      switch s {
      case .closed: return .closed
      case .typed: return .typed
      case .cleared: return .cleared
      }
    }
    static func nothing(_ why: DialogResult.Reason? = .screenChanged) -> AnswerOutcome { .init(outcome: .nothingPressed, reason: why) }
    static func blocked(_ b: Blocked) -> AnswerOutcome { .init(outcome: .nothingPressed, reason: .screenChanged, blocked: b) }
  }

  func answerDialog(_ id: String) {
    // Only an offer THIS process has seen on the screen: a record read back from workers.json after a relaunch is nothing to press on until
    // the dialog is seen to hold still (syncOffer), and then it is the screen's own read.
    guard folderIsReal(id) else { return }
    guard let offer = rt[id]?.entry.dialog, rt[id]?.offer.sinceAwake != nil else { return answerLate(id) }
    let path = dir(id) + "/" + DialogAnswerRequest.fileName
    let taken = path + ".taken"
    guard rename(path, taken) == 0 else { return }  // taken atomically: a rewrite by the bridge lands in a new file
    let read = DialogAnswerFile.read(path: taken)
    unlink(taken)
    guard case .answer(let a) = read else { return }  // not an answer: there is no control id to say anything to
    let resultPath = dir(id) + "/" + DialogResult.fileName
    if rt[id]?.offer.controlsSeen.contains(a.controlId) == true || DialogResult.controlId(path: resultPath) == a.controlId { return }
    let seenBefore = rt[id]?.offer.controlsSeen ?? []
    rt[id]?.offer.controlsSeen = Array((seenBefore + [a.controlId]).suffix(64))
    let o = take(id, offer, a)
    guard folderIsReal(id) else { return }
    let data = DialogResult.encode(dialogId: a.dialogId, controlId: a.controlId, outcome: o.outcome, choice: o.choice, label: o.label, reason: o.reason, at: now())
    try? AtomicFile.write(data, to: resultPath, mode: 0o600)
  }

  /// An answer that comes when no dialog is on offer, for the dialog the Mac itself already pressed or opened (a click on the popup, or an
  /// earlier answer, and the dialog has left the pane since): there is nothing to check it against, but the Mac knows it was answered, so
  /// the later answer gets `already_answered` for its control id instead of waiting for the bridge to give up. Only an answer that names that
  /// dialog id is taken; any other is left where it is. Each control id once, the same file rules as every result.
  private func answerLate(_ id: String) {
    guard let r = rt[id] else { return }
    let answered = [r.offer.enterSentFor, r.offer.enterUnsentFor, r.offer.openedFor].compactMap { $0 }  // an Enter of unknown delivery too: if it landed, the dialog is gone
    guard !answered.isEmpty else { return }
    let path = dir(id) + "/" + DialogAnswerRequest.fileName
    guard case .answer(let peek) = DialogAnswerFile.read(path: path), answered.contains(where: { ExactText.equal($0, peek.dialogId) }) else { return }
    let taken = path + ".taken"
    guard rename(path, taken) == 0 else { return }
    let read = DialogAnswerFile.read(path: taken)
    unlink(taken)
    guard case .answer(let a) = read, answered.contains(where: { ExactText.equal($0, a.dialogId) }), !a.isStale(nowMs: now() * 1000) else { return }
    let resultPath = dir(id) + "/" + DialogResult.fileName
    if rt[id]?.offer.controlsSeen.contains(a.controlId) == true || DialogResult.controlId(path: resultPath) == a.controlId { return }
    let seenBefore = rt[id]?.offer.controlsSeen ?? []
    rt[id]?.offer.controlsSeen = Array((seenBefore + [a.controlId]).suffix(64))
    guard folderIsReal(id) else { return }
    let data = DialogResult.encode(dialogId: a.dialogId, controlId: a.controlId, outcome: .nothingPressed, reason: .alreadyAnswered, at: now())
    try? AtomicFile.write(data, to: resultPath, mode: 0o600)
  }

  /// Whether this answer is the owner's: the one place that decides it, so where the proof's key comes from can change without touching the
  /// rest. The Mac's own record of the dialog (`offer`, in memory) is what the signed card must equal.
  func isAuthentic(_ id: String, _ offer: DialogOffer, _ a: DialogAnswerRequest) -> DialogProofCheck.Verdict {
    let pane = DialogProofCheck.Pane(
      thread: id, dialogId: offer.id, kind: offer.kind, subject: offer.subject, options: offer.options, freeText: offer.free_text, questions: offer.questions)
    let devices = options.talosHome + "/devices.json"
    return DialogProofCheck.verify(
      a,
      env: .init(
        pinnedKey: { DeviceKeys.pinnedKey($0, devicesPath: devices) }, nowMs: now() * 1000, pane: pane,
        alreadyPressed: rt[id]?.offer.pressed(offer.id) == true))
  }

  private func take(_ id: String, _ offer: DialogOffer, _ a: DialogAnswerRequest) -> AnswerOutcome {
    guard !a.isStale(nowMs: now() * 1000) else { return .nothing(.unverified) }
    guard ExactText.equal(a.dialogId, offer.id) else { return .nothing(.unverified) }  // not the dialog on this pane
    guard let expires = ISOTime.parse(offer.expires_at), now() < expires else { return .nothing() }
    // a signed tap is used once per dialog, whatever came of it (the control id is not signed), across a relaunch too: the list is on disk
    let used = DialogProofsUsed.key(dialogId: a.dialogId, proof: a.proof)
    let usedPath = dir(id) + "/" + DialogProofsUsed.fileName
    guard !DialogProofsUsed.contains(used, memory: rt[id]?.offer.proofsUsed ?? [], path: usedPath) else { return .nothing(.alreadyAnswered) }
    switch isAuthentic(id, offer, a) {
    case .no(let why, _): return .nothing(why)  // not the owner's: the offer stands, so a forged file can never end it
    case .ok(let choice, let label, _):
      let o = pressVerified(id, offer, a, used: used, usedPath: usedPath, choice: choice, label: label)
      // The owner's own tap that pressed nothing (the typing guard, clients that could not be read, a changed screen): this offer is over, so the next
      // look at the same dialog on a settled screen makes a new id, and a new card, instead of leaving the question with a dead card for a day.
      // Each new card needs a new real tap, so this cannot repeat on its own (`WorkerReoffer`).
      if o.outcome == .nothingPressed { endOfferAfterRefusedTap(id) }
      return o
    }
  }

  private func pressVerified(_ id: String, _ offer: DialogOffer, _ a: DialogAnswerRequest, used: String, usedPath: String, choice: Int?, label: String?) -> AnswerOutcome {
    // on disk before anything is pressed: a copy of this tap is refused whatever happens next, the app going away included
    let rec = DialogProofsUsed.record(used, memory: rt[id]?.offer.proofsUsed ?? [], path: usedPath) { folderIsReal(id) }
    rt[id]?.offer.proofsUsed = rec.memory
    guard rec.written else { return .nothing(nil) }  // not written, so not acted on
    // The screen was seen to change under this offer: the dialog there now may not be the one the tap was for, however alike it reads.
    // Checked after the proof is used up, so this tap is refused for good, a relaunch (which forgets what it saw) included.
    guard rt[id]?.offer.disturbed != true else { return .nothing() }
    if let tabs = offer.questions {
      guard let answers = DialogProofCheck.signedAnswers(a, for: tabs) else { return .nothing(.unverified) }
      return pressPaneTabs(id, offer, answers)
    }
    guard let choice, let label else {
      // login: no key. The Terminals window comes to the thread. With no window to bring (no handler, or it can't), nothing happened.
      guard let open = openSignIn, open(id) else { return .nothing(nil) }
      rt[id]?.offer.openedFor = offer.id  // once per dialog id, for the popup's button too
      return .init(outcome: .opened)
    }
    return press(id, offer, choice, label, text: DialogProofCheck.signedText(a))
  }

  /// The screen as `DialogReader` reads it, with a few tries: the plain capture and the one with colours are two looks.
  private func readDialog(_ id: String, tries: Int = 3) -> DialogReader.Dialog? {
    for k in 0..<tries {
      if k > 0 { usleep(100_000) }
      if let d = lookAtDialog(id) { return d }
    }
    return nil
  }

  private func lookAtDialog(_ id: String) -> DialogReader.Dialog? {
    let plain = run(tmux(id).capturePane())
    let coloured = run(tmux(id).capturePaneEscaped())
    guard plain.ok, coloured.ok else { return nil }
    // no key ever goes to the usage-limit screen: nothing is read off it, so nothing is pressed
    guard !DialogMatcher.takesNoKeys(TmuxCommands.parseCapture(plain.out)) else { return nil }
    return DialogReader.read(rows: TmuxCommands.parseCapture(plain.out), escapedRows: TmuxCommands.parseCapture(coloured.out), mcpNames: mcpNames(id))
  }

  /// Whether a tmux client may be typing: one typed within `clientQuiet` (`.typing`), or the clients could not be read (`.unreadable`). Unlike
  /// the pointer's guard, which says "not typing" for what it cannot read, a key into a dialog is never sent on a guess.
  func typingBlock(_ id: String) -> AnswerOutcome.Blocked? {
    let c = run(tmux(id).listClientsActivity())
    guard c.ok, let times = TmuxCommands.parseClientActivity(c.out) else { return .unreadable }
    guard let last = times.max() else { return nil }
    return now() - last < options.clientQuiet ? .typing : nil
  }

  func press(_ id: String, _ offer: DialogOffer, _ choice: Int, _ chosen: String, text: String? = nil) -> AnswerOutcome {
    // a tool permission or the agent's question: one number key (and a free-text answer's words), each checked against the offered screen
    if offer.kind.isPaneSelect { return pressPane(id, offer, choice, chosen, text: text) }
    // every key states the offered dialog's kind, and the key guard lets it go only onto that dialog, read exactly (`KeyGuard`)
    guard let intent = KeyGuard.intent(for: offer.kind) else { return .nothing() }
    for _ in 0...offer.options.count {
      if let b = typingBlock(id) { return .blocked(b) }
      let fresh = readDialog(id)
      guard case .keys(let keys) = DialogAnswer.plan(offered: offer.dialog, fresh: fresh, choice: choice), let key = keys.first, let from = fresh?.cursor
      else { return .nothing() }
      if key == .enter {
        // the typing check, then the last look, then the Enter: the Enter goes only onto the signed choice's row, as just seen
        if let b = typingBlock(id) { return .blocked(b) }
        guard let last = readDialog(id), DialogAnswer.differs(offered: offer.dialog, fresh: last) == nil, let c = last.cursor,
          last.options.indices.contains(c), ExactText.equal(last.options[c], chosen)
        else { return .nothing() }
        guard let sent = sendKey(id, tmux(id).sendDialogKey(.enter), intent), sent.ok || sent.timedOut else { return .nothing() }
        if sent.ok {
          rt[id]?.offer.enterSentFor = offer.id
        } else {
          // a timeout may have been delivered, so no second Enter goes for this card (disturbed refuses every answer for the id), but it is not
          // recorded as answered either: a short memory, then the unchanged screen is offered again as a new sighting (`syncOffer`)
          rt[id]?.offer.disturbed = true
          rt[id]?.offer.enterUnsentFor = offer.id
          rt[id]?.offer.enterUnsentUntil = awake() + options.unsentEnterMemory
        }
        // only a delivery tmux confirmed makes the exit that follows the owner's "No"; a timeout may or may not have landed
        if offer.kind == .trust, !chosen.hasPrefix("Yes"), sent.ok { rt[id]?.offer.declinedTrust = true }
        // the other two questions whose "no" ends the session on its own: the disclaimer's "No, exit" and the channel's "Exit"
        if sent.ok, (offer.kind == .bypass && !chosen.hasPrefix("Yes")) || (offer.kind == .devChannels && ExactText.equal(chosen, DialogMatcher.Strings.devExit)) {
          rt[id]?.offer.declinedExit = offer.kind
        }
        return .init(outcome: .pressed, choice: choice, label: chosen)
      }
      guard let sent = sendKey(id, tmux(id).sendDialogKey(key), intent), sent.ok || sent.timedOut, moved(id, offer, key, from: from) else {
        return .nothing()
      }
    }
    return .nothing()
  }

  /// Waits for the arrow to show: the same dialog with the highlighted row one step on. A read that fails while Claude redraws is looked at
  /// again; a different dialog, or the row anywhere else but where it was, ends it.
  private func moved(_ id: String, _ offer: DialogOffer, _ key: DialogKey, from: Int) -> Bool {
    let until = awake() + options.echoWait
    repeat {
      usleep(Self.echoPoll)
      guard let fresh = lookAtDialog(id) else { continue }
      if DialogAnswer.differs(offered: offer.dialog, fresh: fresh) != nil { return false }
      if DialogAnswer.moved(key, from: from, to: fresh.cursor) { return true }
      if fresh.cursor != from { return false }
    } while awake() < until
    return false
  }
}
