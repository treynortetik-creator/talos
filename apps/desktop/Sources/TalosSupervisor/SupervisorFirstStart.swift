import Foundation
import TalosDesktopCore

/// Main's first start: the screens a fresh Claude Code shows before its input box (`FirstStartScreens`, the Mac twin of Linux's first-start.ts).
///
/// - Theme, security notes and "Login successful. Press Enter to continue": a look, nothing more. ONE Enter per kind per start, through the key
///   guard (`sendKey(.dialog(kind))`: the live screen must be exactly that screen), never while a client may be typing, never on the usage-limit
///   screen. A screen that wants more than an Enter (a question, a word about terms or accepting) is not read as one of these.
/// - Login method and the paste-code screen are a sign-in: they raise the "sign in" needs-you (the Sign in to Claude again window answers it,
///   `SignInCardController`). Nothing is typed there by this file.
/// - The API-key question is a Mac popup, "Use this key" / "Don't use it" (`apiKeyOffer`). Only a real human click on its buttons reaches
///   `apiKeyClick` (`NeedsYouPopupView.isRealClick` drops every other press before the controller hears of it), so no agent or synthetic input
///   answers it; the key goes through the same guard, one arrow at a time from a fresh read.
extension Supervisor {
  public static let signInLabel = "sign in"
  /// Claude is signed in again (the phone's sign-in, or the Mac's window): a Main that shows either sign-in starts afresh. Both may
  /// say so for one sign-in: the first takes the question down, so the second finds nothing to do.
  public func restartAfterSignIn() {
    q.async {
      guard case .dialog(let label)? = self.needsYou, Self.isSignIn(label: label) else { return }
      self.needsYou = nil
      self.publish()
      if self.ownerStopped { return }  // the owner pressed Stop at the question: signing in does not start the agent
      self.restartColdLocked()
    }
  }

  public static let apiKeyLabel = "api key"
  static let apiKeyLifetime: Double = 900

  /// The pane shows the real sign-in: a first-start login screen, or Claude's own `Not logged in · Run /login` hint under its live input box
  /// (`DialogMatcher.liveDialog`: the row below the last rule, not a word anywhere). A transcript that quotes it is not this.
  func signInIsLive() -> Bool {
    guard let rows = host.visibleRows() else { return false }
    return signInIsLive(rows)
  }

  func signInIsLive(_ rows: [String]) -> Bool {
    let first = FirstStartScreens.read(rows)
    return first == .loginMethod || first == .oauthPaste || FirstStartScreens.notLoggedInHint(rows) || DialogMatcher.liveDialog(rows) == .loginExpired
  }

  /// Where the record of a told spell lives (beside `main-restart-check.json`): present means the phone has this spell's line.
  var signInToldPath: String { talosAppHome + "/main-sign-in-told" }

  /// Main's sign-in screen and the phone. A spell is Main sitting at Claude's sign-in (the login-method or paste-code screen, or the
  /// signed-out hint under its box), in any phase: a first start, an attach to a pane already there, or a `/login` typed into a running Main.
  /// - The screen must hold for `signInTellWait` (awake seconds) before the line goes, so an owner signing in at the Mac in that time is not
  ///   pinged; a fresh look at the pane just before the post must still show it.
  /// - One line per spell, in fixed words (nothing from the pane, which is untrusted); nothing is typed into the pane. The line counts as told
  ///   only once the post came out sent (or may have: a timeout is never repeated); a failed post is tried again after `signInRetry`.
  /// - The spell is on record in a file, so an app relaunch in the same spell says nothing again. It ends only when Main is really signed in
  ///   (Claude's input box up, no sign-in on screen): a blank pane, a boot screen, the theme screen or a screen that could not be read ends
  ///   nothing, and the screen going away before the wait is over just starts the wait again.
  func mainSignInWatch(_ rows: [String], now: Double) {
    if !recovery.signIn.loaded {
      recovery.signIn.loaded = true
      recovery.signIn.told = probe.readFile(signInToldPath) != nil
    }
    if signInIsLive(rows) {
      guard !recovery.signIn.told, !recovery.signIn.inFlight else { return }
      guard let since = recovery.signIn.since else {
        recovery.signIn.since = now
        audit("main_sign_in_seen", ["told": recovery.signIn.told ? "yes" : "no"])
        return
      }
      guard now - since >= timings.signInTellWait, now >= recovery.signIn.retryAfter else { return }
      guard let fresh = host.visibleRows() else { return }  // a look that could not be read ends nothing: the wait goes on, the line waits for the next look
      guard signInIsLive(fresh) else {  // a fresh look: it was signed in while the wait ran
        recovery.signIn.since = nil
        return
      }
      recovery.signIn.inFlight = true
      let me = WeakRef(self)
      // `result` runs for every way a post ends, also when none could be started
      _ = postToPhone(
        // asMac: the words are fixed (nothing of the pane or of config.json), so when no phone post can be made the Mac's own signed row carries them
        asMac: true, { _ in SupervisorNotice.mainSignedOutLine },
        result: { outcome in
          me.value?.signedOutPostEnded(outcome)
        })
      return
    }
    recovery.signIn.since = nil
    guard recovery.signIn.told else { return }
    let ready = Self.claudeIsReady(rows: rows, live: DialogMatcher.liveDialog(rows), warningLive: DialogMatcher.liveDevChannels(rows))
    guard ready else { return }
    recovery.signIn.told = false
    do { try FileManager.default.removeItem(atPath: signInToldPath) } catch { audit("main_sign_in_record_not_removed", ["error": "\(error)"]) }
    audit("main_signed_in", [:])
  }

  /// How the phone line came out, on the supervisor queue.
  func signedOutPostEnded(_ outcome: PostOutcome) {
    recovery.signIn.inFlight = false
    guard outcome != .failed else {
      recovery.signIn.retryAfter = options.awake() + timings.signInRetry
      audit("main_signed_out_post_failed", [:])
      return
    }
    recovery.signIn.told = true  // sent, or a timeout that may have been: never twice in a spell
    audit("main_signed_out_told", ["outcome": outcome == .sent ? "sent" : "unknown"])
    do { try AtomicFile.write(Data("1\n".utf8), to: signInToldPath, mode: 0o600) } catch { audit("main_sign_in_record_not_written", ["error": "\(error)"]) }
  }

  func mainFirstStart(_ rows: [String], launch l: inout Launch) {
    guard phase == .starting else { return }
    let s = FirstStartScreens.read(rows)
    if s != .apiKey, l.apiKeyOffer != nil { endApiKeyOffer(&l) }
    switch s {
    case .none:
      return
    case .theme, .securityNotes, .loginSuccess:
      guard FirstStartScreens.autoEnter(s), !l.firstStartEntered.contains(s.rawValue) else { return }
      // a key goes into a screen: "I could not look" is not "nobody is typing"
      guard !clientsMayBeTyping(), !DialogMatcher.takesNoKeys(rows) else { return }
      let kind: KeyGuard.DialogKind = s == .theme ? .theme : s == .securityNotes ? .securityNotes : .loginSuccess
      switch sendKey(.dialog(kind), { $0.send(keys: [0x0d]) }) {
      case .refused: return  // the live screen was not exactly it: the next look decides again
      case .failed:
        audit("first_start_send_failed", ["session": l.sessionId, "screen": s.rawValue])  // nothing arrived: not counted
      default:
        l.firstStartEntered.insert(s.rawValue)  // a timeout may have been delivered: never twice
        audit("first_start_enter", ["session": l.sessionId, "screen": s.rawValue])
      }
    case .loginMethod, .oauthPaste:
      raiseNeedsYou(.dialog(Self.signInLabel), key: "first-start:sign-in", launch: &l)
    case .apiKey:
      raiseNeedsYou(.dialog(Self.apiKeyLabel), key: "first-start:api-key", launch: &l)
      offerApiKey(rows, launch: &l)
    }
  }

  private func offerApiKey(_ rows: [String], launch l: inout Launch) {
    let seen = options.wallClock() / 1000
    if let o = l.apiKeyOffer, let expires = ISOTime.parse(o.expires_at), seen < expires { return }
    guard let card = ApiKeyCard.card(rows: rows) else { return }
    let o = DialogOffer(
      id: DialogOffer.newId(), kind: .apiKey, subject: card.subject.map { String($0.prefix(500)) }, options: card.buttons, cursor: nil,
      seen_at: ISOTime.string(seen), expires_at: ISOTime.string(seen + Self.apiKeyLifetime))
    guard o.isValid else { return }
    l.apiKeyOffer = o
    l.apiKeyPressedFor = nil
    audit("api_key_card_offered", ["session": l.sessionId])
  }

  func endApiKeyOffer(_ l: inout Launch) {
    l.apiKeyOffer = nil
    if case .dialog(let n)? = needsYou, n == Self.apiKeyLabel { needsYou = nil }
  }

  /// The popup item for the API-key question, while it is offered and not past its time.
  func apiKeyPopupItem() -> NeedsYouPopupItem? {
    guard let d = status.apiKeyDialog, d.isValid, (ISOTime.parse(d.expires_at) ?? 0) > options.wallClock() / 1000 else { return nil }
    return NeedsYouPopupItem(thread: Self.mainPopupThread, threadName: "Main", dialog: d, phoneTold: false, first: true)
  }

  /// A click on "Use this key" (0) or "Don't use it" (1), after the popup layer has checked it was the owner's own hand. One key per
  /// sighting: the arrow toward the chosen row from a fresh read, then Enter once it is the highlighted row; anything else sends nothing more.
  func apiKeyClick(_ choiceIndex: Int, label: String, offer: DialogOffer, launch l: inout Launch) -> PopupAnswerResult {
    guard offer.kind == .apiKey, offer.options.indices.contains(choiceIndex), ExactText.equal(offer.options[choiceIndex], label) else {
      return .nothing(.screenChanged)
    }
    guard l.apiKeyPressedFor != offer.id else { return .nothing(.alreadyAnswered(by: nil)) }
    guard !clientsMayBeTyping() else { return .nothing(.typing) }
    let choice: ApiKeyCard.Choice = choiceIndex == 0 ? .use : .dontUse
    for _ in 0..<4 {
      guard let rows = host.visibleRows(), !DialogMatcher.takesNoKeys(rows) else { return .nothing(.couldNotCheck) }
      guard case .key(let k) = ApiKeyCard.step(choice, rows: rows) else { return .nothing(.screenChanged) }
      let dk: DialogKey = k == .enter ? .enter : k == .up ? .up : .down
      let sent = sendKey(.dialog(.apiKey)) { $0.sendDialogKey(dk) }
      if sent == .refused { return .nothing(.screenChanged) }
      if sent == .failed { return .nothing(.screenChanged) }
      if k == .enter {
        l.apiKeyPressedFor = offer.id
        audit("api_key_answered", ["session": l.sessionId, "choice": choice == .use ? "use" : "dont_use"])
        l.apiKeyOffer = nil
        return .pressed(choice: choiceIndex, label: label)
      }
      usleep(150_000)  // the arrow shows on the next draw; the loop reads the screen again before any further key
    }
    return .nothing(.screenChanged)
  }
}
