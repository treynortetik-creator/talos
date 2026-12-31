import AppKit
import Foundation
import SwiftTerm
import TalosDesktopCore

/// What a pairing run is for: this Mac's own window (the sign-in window with the four words), or the phone step of the setup (the setup
/// screen shows the code and the four words itself, so the separate sign-in window never opens and the code goes nowhere but its QR).
enum PairingPurpose: Equatable {
  case thisMac, phone
  /// The label the code is made with.
  var deviceName: String { self == .phone ? "Phone" : SignInHelp.label }
  /// The only name the program's question may carry. nil: any, because a phone names itself (passkeys.ts deviceName), not by our label.
  var askedName: String? { self == .phone ? nil : SignInHelp.label }
}

/// What the sign-in window says right now.
enum PairingPhase: Equatable {
  case idle
  /// Looking for the talos-app command / waiting for its link.
  case starting
  /// The code went to the Talos window; waiting for it to show the four words.
  case waiting
  /// The four words, whole, from the program's own question.
  case confirm([String])
  case done(String)
  case failed(String)
  /// The supervisor says the agent is not running (or still starting), so nobody could pin the device: said BEFORE any code is made or
  /// any words are shown, with the fix button (or Try again). Decided by the supervisor's phase, never by what the enroll program prints.
  case blocked(PairingBlock.Decision)
  /// The owner said the words do not match: `n` was written, the child ended, nothing is connected. A new code is offered.
  case mismatch
}

/// Sign in with the one-time setup code (DESKTOP-SPEC 5.2). Runs `talos-app enroll --label "Mac app" --no-qr` in a pty the owner
/// does not have to see, and shows the four words in the app's sign-in window with Confirm and Cancel. The terminal pane (tab 2 of
/// the Terminals window) is only a "Show details" option after a failure.
@MainActor
final class PairingController: NSObject, ObservableObject, NSWindowDelegate, LocalProcessTerminalViewDelegate {
  static let shared = PairingController()

  @Published private(set) var phase: PairingPhase = .idle
  /// The one-use link the phone opens (the setup's QR), once the program printed it. nil for this Mac's own sign-in.
  @Published private(set) var link: String?
  /// When a phone's code stops working, and the words for how long that is ("Expires in 9m 30s"). nil and empty with no code up.
  @Published private(set) var expiresAt: Date?
  @Published private(set) var expiryLabel = ""
  /// A phone's code that ran out unused is replaced by itself this many times (about an hour), then the owner has to ask for one.
  static let maxRenewals = 5
  private var renewals = 0
  /// How long past its time a code's program may take to end by itself (it asks about a phone that came at the last moment) before a new
  /// code replaces it anyway. Tests shorten it.
  var renewGrace: TimeInterval = 10
  /// A code ran out and the next one is on its way: the old program is ending.
  private(set) var renewing = false
  private var expiryWatch: Task<Void, Never>?
  private(set) var purpose: PairingPurpose = .thisMac
  /// How the enroll program ended once the owner had said yes (0: it wrote the yes down). For a phone: 0, and only once the phone is
  /// connected. nil until then.
  @Published private(set) var confirmedExit: Int32?
  /// This run ended because the device was paired before and signed in again: no words were asked, and nothing waits for an answer.
  private(set) var signedInAgain = false
  /// Whether Confirm does anything yet (the program counts a too-quick answer as a no).
  @Published private(set) var confirmEnabled = false
  /// Tests: the clock, how long the owner has to answer, and a place to write instead of the pty.
  var now: () -> Date = Date.init
  var pinWait: TimeInterval = PairingSession.defaultPinWait
  var readDelay: TimeInterval = PairingSession.defaultReadDelay
  /// Brings the sign-in window forward; tests count it instead of activating the test process.
  var front: (NSPanel) -> Void = { PairingPanel.bringToFront($0) }
  /// How long after the owner's Confirm the child may take to finish on its own before it is ended (never sooner: it writes the answer).
  var exitGrace: TimeInterval = 15
  /// The same after "They don't match": the program only reads its `n`, writes it down and exits. Shorter than `oldChildEnded` waits.
  private static let noGrace: TimeInterval = 3
  /// "They don't match" was written to this run's program. Until it has exited it is never asked to end: that would read as a cancel.
  private var noWritten = false
  private var exitWatch: Task<Void, Never>?
  /// After the yes to a phone: looks until the phone really is connected. After `connectWait` it says "not yet" and only looks on beside
  /// everything else (`overdue`), until a new code or a close: the phone may still get through.
  private var connecting: Task<Void, Never>?
  private var overdue = false
  private var waitingForPhone: Bool { connecting != nil && !overdue }
  /// The four words the owner said yes to, and when.
  private var saidYes: (words: [String], at: Date)?
  var connectWait: TimeInterval = 60
  var panelForTest: PairingPanel? { panel }
  /// Starts the agent (the menu's Start): set by whoever opens the window. nil: only Try again is offered.
  var startAgent: ((_ asOwner: Bool) -> Void)?
  /// The app's own "Sign in to Claude" action, for the block that says it isn't signed in.
  var signInToClaude: (() -> Void)?
  var canStartAgent: Bool { startAgent != nil }
  /// The supervisor's own word on whether the agent runs (its phase). nil: cannot tell, which never blocks.
  var agentState: (@Sendable () -> PairingBlock.AgentState)?
  var sdkStarting: () -> Bool = { false }
  /// How long Start Talos waits for the agent to run before it says why not. Tests shorten it.
  var startBound: TimeInterval = 30
  var startPoll: TimeInterval = 0.5
  /// The phone's own window (the menu's "Connect a phone…"); the setup screen shows its own phone step and leaves this false.
  private(set) var phoneWindow = false
  private var pinTimer: Task<Void, Never>?
  private var panel: PairingPanel?
  /// Tests: how many times the details pane was opened.
  private(set) var detailsShown = 0

  private var container: NSView?
  private var terminal: LocalProcessTerminalView?
  private var session: PairingSession?
  private var web: WebController?
  private var starting = false
  private var launched: [String]?
  private var launchedEnv: [String: String] = [:]
  private var lastConfig: DesktopConfig?

  var isRunning: Bool { terminal?.process.running ?? false }
  /// Anything of a pairing is under way, one that is only just being made included.
  var isBusy: Bool { starting || isRunning || renewing || restartPending || waitingForPhone }

  func start(config: DesktopConfig, web: WebController, purpose: PairingPurpose = .thisMac, ownWindow: Bool = false) {
    // Connect this Mac is running: no other pairing starts beside it.
    guard !OwnWindowGate.active else { return }
    leaveUnseenWait()
    // A sign-in is already open: bring its window forward, never a second enroll.
    guard !isBusy else { frontPanel(); return }
    stopWaitingForPhone()
    phoneWindow = purpose == .phone && ownWindow
    // the purpose first: whoever listens for this run's phases reads it, so a failure said below is never taken for another run's
    self.purpose = purpose
    link = nil
    expiresAt = nil
    renewals = 0
    guard let relay = web.relay else {
      if purpose == .phone { phase = .failed(OnboardingCopy.pairFailed) }
      return
    }
    lastConfig = config
    self.web = web
    // The supervisor says no agent is running: nothing is made or shown, only the one plain sentence and its button.
    let decision = PairingBlock.decide(agentState?())
    if purpose == .thisMac, let agentState, decision == .starting || (decision == .notRunning(reason: nil) && sdkStarting()) {
      confirmedExit = nil
      confirmEnabled = false
      phase = .starting
      let poll = startPoll
      restarting = Task { [weak self] in
        let last = await Task.detached { PairingBlock.waitForRunning(poll: agentState, bound: 20, interval: poll) }.value
        guard let self, !Task.isCancelled else { return }
        self.restarting = nil
        guard web.relay == relay, !web.signedIn, !OwnWindowGate.active else { return self.cancel() }
        if last == .running { self.newCode() } else { self.phase = .blocked(PairingBlock.decide(last)) }
      }
      frontPanel()
      return
    }
    if decision != .proceed {
      confirmedExit = nil
      confirmEnabled = false
      phase = .blocked(decision)
      frontPanel()
      return
    }
    starting = true
    confirmedExit = nil
    signedInAgain = false
    phase = .starting
    confirmEnabled = false
    if purpose == .thisMac { web.showUnlessSettingUp(.connectThisMac) }  // the page must be up to receive the code
    Task.detached {
      let r = TalosAppCLI.resolve(config: config)
      await MainActor.run {
        self.starting = false
        guard let r else {
          PlainFailure.log("pairing", TalosAppLocator.notFoundMessage)
          self.phase = .failed(SignInHelp.noCode)
          self.frontPanel()
          return
        }
        self.launch(r, relay: relay)
      }
    }
  }

  private func launch(_ r: TalosAppCLI.Resolved, relay: RelayOrigin, bringForward: Bool = true) {
    launched = r.command
    launchedEnv = r.env
    exitWatch?.cancel()
    noWritten = false
    var fresh = PairingSession(relay: relay, deviceName: purpose.askedName)
    fresh.readDelay = readDelay
    fresh.pinWait = pinWait
    session = fresh
    let term = SafeTerminalView(frame: NSRect(x: 0, y: 0, width: 720, height: 300))
    term.processDelegate = self
    term.setProcessOutputHandler { [weak self] in
      DispatchQueue.main.async { self?.screenChanged() }
    }
    terminal = term
    // Every run gets a fresh pane; the old one (shown or not) is gone, and the sign-in window, not the pane, is where the owner answers.
    container = nil
    TerminalWindowController.shared.setPairingTab(nil)
    phase = .starting
    if bringForward { frontPanel() }
    let env = r.env.keys.sorted().map { "\($0)=\(r.env[$0] ?? "")" }
    term.startProcess(
      executable: r.command[0], args: Array(r.command.dropFirst()) + ["enroll", "--label", purpose.deviceName, "--no-qr"], environment: env)
  }

  private func screenChanged() {
    guard let term = terminal, var s = session else { return }
    ingest(screen: Self.screenText(term), session: &s)
    session = s
  }

  /// Rows the terminal wrapped are joined back, so a long relay address is still one link.
  private static func screenText(_ term: LocalProcessTerminalView) -> String {
    ScreenText.join(term.terminalStateSnapshot().visibleRows.map { (text: $0.text, wrapped: $0.isWrapped) })
  }

  private func markSignedInAgain() {
    guard !signedInAgain else { return }
    signedInAgain = true
    pinTimer?.cancel()
    phase = .done("This device was already paired. It signed in again, so there is nothing to confirm.")
  }

  private static let withdrawn = "That sign-in question was withdrawn (another device used the code, or it timed out). Nothing was signed in. Try again."

  private func ingest(screen text: String, session s: inout PairingSession) {
    let code = s.update(screen: text, now: now())
    if let code {
      // This Mac's own window gets the code; a phone's code is only ever shown as the QR the phone scans.
      if purpose == .thisMac { web?.sendWhenReady(.enrollCode(code), reveal: !SetupHold.holds(.connectThisMac)) } else { link = s.link }
      phase = .waiting
    } else if s.ambiguous {
      phase = .failed("Two different setup links appeared, so nothing was sent. Close this and try again.")
      endChild()
      return
    }
    guard s.answered == nil else { return }
    if purpose == .phone, phase == .waiting { showPhoneCode(s) }
    if let words = s.words(now: now()) {
      if phase != .confirm(words) {
        phase = .confirm(words)
        frontPanel()
        armPinTimers(remaining: pinWait - now().timeIntervalSince(s.readySince ?? now()))
      }
      confirmEnabled = s.confirmable(now: now())
    } else {
      confirmEnabled = false
      if case .confirm = phase { phase = .waiting }  // withdrawn, or only part of the question is left
      if s.pin == .signedInAgain { markSignedInAgain() }
      if s.pin == .withdrawn { phase = .failed(Self.withdrawn) }
    }
  }

  /// Keeps the QR's link and its time up to date: the part the Talos phone app needs, and the time, are printed just after the link.
  private func showPhoneCode(_ s: PairingSession) {
    if let l = s.link, l != link { link = l }
    guard let at = s.expiresAt, at != expiresAt else { return }
    expiresAt = at
    expiryLabel = PairingExpiry.label(until: at, now: now())
    expiryWatch?.cancel()
    expiryWatch = Task { @MainActor [weak self] in
      while !Task.isCancelled, let self, self.isRunning, let at = self.expiresAt {
        self.screenChanged()  // a question printed a moment ago counts
        if self.renewIfExpired(programEnded: false) { return }
        self.expiryLabel = PairingExpiry.label(until: at, now: self.now())
        try? await Task.sleep(nanoseconds: 1_000_000_000)
      }
    }
  }

  /// A phone's code that ran out with nobody on it (the program never asked about any device) is replaced by a fresh one in the same window,
  /// without bringing it forward. The program ends by itself at that time; one that does not is ended after `renewGrace`. Only the new
  /// code's four words can be answered. Returns whether it ran out.
  private func renewIfExpired(programEnded: Bool) -> Bool {
    guard purpose == .phone, phase == .waiting, let at = expiresAt, now() >= at.addingTimeInterval(programEnded ? 0 : renewGrace),
      let s = session, s.answered == nil, !s.asked
    else { return false }
    let decision = PairingBlock.decide(agentState?())
    guard decision == .proceed, renewals < Self.maxRenewals, let launched, let relay = web?.relay else {
      link = nil
      expiresAt = nil
      phase = decision == .proceed
        ? .failed("The code ran out and nothing was connected. Make a new code when you have your phone with you.") : .blocked(decision)
      endChild()
      return true
    }
    renewals += 1
    renewing = true  // before `expiresAt`: whoever listens reads it to know a new code is coming
    session = nil
    link = nil
    expiresAt = nil
    phase = .starting
    endChild()
    let again = TalosAppCLI.Resolved(command: launched, env: launchedEnv)
    restarting = Task { @MainActor [weak self] in
      guard let self else { return }
      await self.oldChildEnded()
      guard !Task.isCancelled else { return }
      self.restarting = nil
      self.renewing = false
      self.launch(again, relay: relay, bringForward: false)
    }
    return true
  }

  /// Enables Confirm after the read delay, and ends the offer when the program would have withdrawn the question.
  private func armPinTimers(remaining: TimeInterval) {
    pinTimer?.cancel()
    let delay = readDelay
    pinTimer = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
      guard !Task.isCancelled, let self else { return }
      self.refresh()
      try? await Task.sleep(nanoseconds: UInt64(max(0, remaining - delay) * 1_000_000_000))
      guard !Task.isCancelled else { return }
      self.refresh()
      if case .confirm = self.phase { self.timedOut() }
    }
  }

  private func refresh() {
    guard let s = session else { return }
    confirmEnabled = s.words(now: now()) != nil && s.confirmable(now: now())
  }

  /// Out of time: the program withdraws its question on its own; nothing is confirmable, and the child is ended.
  func timedOut() {
    guard var s = session, s.answered == nil else { return }
    _ = s.decline()
    session = s
    confirmEnabled = false
    phase = .failed("The four words were not confirmed in time, so nothing was signed in. Try again.")
    endChild()
  }

  /// The owner's Confirm, from a real click on the panel's button and from nowhere else: an agent's synthetic key or click, an Accessibility
  /// press or AppleScript (no mouse event) approve nothing. Writes `y` and Return to our own enroll child, once. Returns whether it wrote.
  @discardableResult
  func approve(clickedBy event: NSEvent?, on button: NSButton) -> Bool {
    guard NeedsYouPopupView.isRealClick(event, on: button) else {
      SyntheticInput.flight.drop(event.map(SyntheticInputGuard.token(of:)) ?? 0)  // the agent that tried is told it answered nothing
      return false
    }
    return writeYes()
  }

  private func writeYes() -> Bool {
    guard var s = session, isRunning, let words = s.words(now: now()), s.confirm(now: now()) else { return false }
    session = s
    confirmEnabled = false
    pinTimer?.cancel()
    saidYes = (words, now())
    write(PairingSession.yesBytes)
    phase = .done(
      purpose == .phone
        ? OnboardingCopy.pairConnecting
        : "Confirmed. If the Talos window shows This device is ready, you're signed in.")
    // From here the child is never ended early: it writes the owner's answer and exits by itself; only a stuck one is ended, after a grace.
    endChild(after: exitGrace)
    return true
  }

  /// The program only wrote the yes down. The phone is connected once the agent has put it on this Mac's list and, when the Talos window is
  /// signed in, the server says so too (that is what the phone itself waits for).
  private func waitForPhone(_ words: [String], since: Date, screen: String) {
    switch PinPrompt.read(screen: screen, name: nil) {
    case .signedInAgain:  // it was connected before the yes was taken
      markSignedInAgain()
      confirmedExit = 0
      return
    case .withdrawn:
      phase = .failed(Self.withdrawn)
      return
    default: break
    }
    let home = SupervisorController.talosHome(cfg: lastConfig ?? .defaults, env: launchedEnv)
    let page = web?.signedIn == true ? web : nil
    let end = Date().addingTimeInterval(connectWait)
    overdue = false
    connecting = Task { @MainActor [weak self] in
      var late = false
      while !Task.isCancelled, self != nil {
        if let id = PinnedDevices.pinned(words: words, since: since, home: home), await page?.serverHasPinned(id) ?? true { break }
        if !late, Date() >= end {
          guard !Task.isCancelled, let self else { return }
          late = true
          self.overdue = true
          PlainFailure.log("pairing", "the phone was not connected in time")
          self.phase = .failed(OnboardingCopy.pairNotYet)
        }
        try? await Task.sleep(nanoseconds: late ? 3_000_000_000 : 500_000_000)
      }
      guard !Task.isCancelled, let self else { return }
      self.connecting = nil
      self.phase = .done(OnboardingCopy.pairDone)
      self.confirmedExit = 0
    }
  }

  /// A new code takes the place of a yes that is still being waited on (the agent still acts on that yes).
  func stopWaitingForPhone() {
    connecting?.cancel()
    connecting = nil
  }

  /// Another pairing is asked for while only the wait for a phone is left, with no window of ours to bring forward: the press goes on, and
  /// the setup or phone page that waits is told, so it offers Try again.
  private func leaveUnseenWait() {
    guard waitingForPhone, !phoneWindow else { return }
    stopWaitingForPhone()
    phase = .failed(OnboardingCopy.pairNotYet)
  }

  /// Leaves the child to write the owner's answer and exit by itself; ends it only if it is still there after `grace`.
  private func endChild(after grace: TimeInterval) {
    exitWatch?.cancel()
    let mine = terminal  // only this run's child: a later run's must never be ended by this timer
    exitWatch = Task { @MainActor in
      try? await Task.sleep(nanoseconds: UInt64(grace * 1_000_000_000))
      guard !Task.isCancelled, let mine, mine.process.running else { return }
      mine.terminate()
    }
  }

  /// "They don't match": writes `n` (only while a whole question is open), lets the child write that no down, and offers a new code.
  /// Nothing is connected. The one place a no is written: ending the child without it only cancels the question.
  func mismatch() {
    guard var s = session, s.answered == nil, case .confirm = phase else { return cancel() }
    let wordsWereUp = s.decline()
    session = s
    confirmEnabled = false
    pinTimer?.cancel()
    if wordsWereUp {
      noWritten = true
      write(PairingSession.noBytes)
      endChild(after: Self.noGrace)
    } else {
      endChild()
    }
    phase = .mismatch
    frontPanel()
  }

  /// Ends our own enroll child for good (SIGKILL by its process id): the one that ignored the polite end. Nothing else is touched.
  func killChild() {
    if let pid = terminal?.process.shellPid, pid > 0 { kill(pid, SIGKILL) }
  }

  /// "Start Talos" on the block: starts the agent, waits on the supervisor's own phase (up to `startBound`), and then connects. If the agent
  /// does not come up, the block says why (the supervisor's reason) instead of waiting for ever.
  func startAgentAndRetry(asOwner: Bool = false) {
    guard let startAgent, let agentState else { return newCode() }
    startAgent(asOwner)
    phase = .blocked(.starting)
    let bound = startBound
    let poll = startPoll
    Task { @MainActor [weak self] in
      let last = await Task.detached { PairingBlock.waitForRunning(poll: agentState, bound: bound, interval: poll) }.value
      guard let self, case .blocked = self.phase else { return }  // the owner closed it meanwhile
      if last == .running { self.newCode() } else { self.phase = .blocked(PairingBlock.decide(last)) }
    }
  }

  /// How long the old run's program may take to end before it is ended by force (tests shorten it).
  var endWait: TimeInterval = 5
  private var restarting: Task<Void, Never>?
  /// A Start again is waiting for the old child to end before it makes the new code.
  var restartPending: Bool { restarting != nil }
  /// True only while `restart` ends the old try: the `.idle` that publishes is the restart's own, not the owner closing the window.
  private(set) var cancellingForRestart = false
  private var lastPageRestart: Date?
  /// Called when a restart goes ahead (setup's try starts its limit over with the new words).
  var onRestart: (() -> Void)?

  /// Whether the page's Start again is answered now (`new_pair_code`). Never over a phone's try, never while a restart is already
  /// waiting, never over words the owner is answering (unless setup's own Connect this Mac step is on screen), at most one per `every`.
  static func pageRestartAllowed(
    purpose: PairingPurpose, running: Bool, starting: Bool, phase: PairingPhase, restartPending: Bool, setupMacActive: Bool,
    sinceLast: TimeInterval?, every: TimeInterval = 10
  ) -> Bool {
    if let sinceLast, sinceLast < every { return false }
    if restartPending || starting { return false }
    if purpose == .phone, running { return false }
    if setupMacActive { return true }
    switch phase {
    case .confirm, .done: return false  // the owner is answering, or has answered
    default: return true  // idle, starting, waiting (a code nobody used), failed, mismatch, blocked: this window's try is over or unanswered
    }
  }

  /// The page's Start again, checked and counted. true: go ahead.
  func acceptPageRestart(setupMacActive: Bool) -> Bool {
    let ok = Self.pageRestartAllowed(
      purpose: purpose, running: isRunning, starting: starting, phase: phase, restartPending: restartPending, setupMacActive: setupMacActive,
      sinceLast: lastPageRestart.map { now().timeIntervalSince($0) })
    if ok { lastPageRestart = now() }
    return ok
  }

  /// "Start again" from the page: a try that is still waiting is ended (cancelled, never a no), then a fresh code is made. A try the owner
  /// already said yes to is left to finish; one that is being made right now is not made twice.
  func restart(config: DesktopConfig, web: WebController, purpose: PairingPurpose = .thisMac, ownWindow: Bool = false) {
    guard !starting else { return }
    leaveUnseenWait()
    if waitingForPhone || (isRunning && session?.answered == true) { return frontPanel() }
    stopWaitingForPhone()
    restarting?.cancel()
    restarting = nil
    renewing = false
    onRestart?()
    if isRunning {
      cancellingForRestart = true
      cancel()
      cancellingForRestart = false
    }
    restarting = Task { @MainActor [weak self] in
      guard let self else { return }
      await self.oldChildEnded()
      guard !Task.isCancelled else { return }
      self.restarting = nil
      self.start(config: config, web: web, purpose: purpose, ownWindow: ownWindow)
    }
  }

  /// Waits for the old run's program to end, and ends it by force after `endWait`.
  private func oldChildEnded() async {
    var waited: TimeInterval = 0
    while isRunning, waited < endWait, !Task.isCancelled {
      try? await Task.sleep(nanoseconds: 100_000_000)
      waited += 0.1
    }
    guard isRunning else { return }
    killChild()
    for _ in 0..<20 where isRunning { try? await Task.sleep(nanoseconds: 100_000_000) }
  }

  /// "Make a new code" after a mismatch or a failure: a fresh enroll (a new one-use code). The old child is gone, or still
  /// writing down "They don't match": then the new code waits for it.
  func newCode() {
    guard let cfg = lastConfig, let web, !starting else { return }
    if isRunning, noWritten { return restart(config: cfg, web: web, purpose: purpose, ownWindow: phoneWindow) }
    guard !isRunning else { return }
    start(config: cfg, web: web, purpose: purpose, ownWindow: phoneWindow)
  }

  /// One place the sign-in answer is written to our own enroll child's pty (KeyGuardTests names it).
  private func write(_ bytes: [UInt8]) {
    terminal?.send(data: bytes[...])
  }

  /// Ends our own enroll child (SIGTERM via LocalProcess) and removes tab 2 and the sign-in window. Nothing else is touched. It writes no
  /// `n`: nobody said no, and a no would unpin a phone that was paired before. A "They don't match" still being written down is left to finish.
  @objc func cancel() {
    // a Start again, or a new code after one ran out, still waiting for the old child never launches after this
    restarting?.cancel()
    restarting = nil
    renewing = false
    // After the owner confirmed, nothing ends the child: it has the answer to write. The window just goes away; `exitWatch` ends a stuck one.
    if session?.answered == true, isRunning || waitingForPhone {
      panel?.orderOut(nil)
      return
    }
    stopWaitingForPhone()
    if var s = session {
      _ = s.decline()
      session = s
    }
    pinTimer?.cancel()
    if !(noWritten && isRunning) {
      exitWatch?.cancel()
      endChild()
    }
    container = nil
    TerminalWindowController.shared.setPairingTab(nil)
    phase = .idle
    link = nil
    expiresAt = nil
    confirmEnabled = false
    panel?.close()
    panel = nil
  }

  /// Close, and the title-bar X: before the owner confirmed it cancels (ends the child, no answer); after, it only hides the window.
  func closeWindow() {
    if renewing || restartPending { return cancel() }  // a pending code must not appear after a close
    if isRunning, session?.answered != true { return cancel() }
    if isRunning { panel?.orderOut(nil); return }
    stopWaitingForPhone()
    panel?.close()
    panel = nil
    phase = .idle
  }

  private func endChild() {
    pinTimer?.cancel()
    expiryWatch?.cancel()
    if isRunning { terminal?.terminate() }
  }

  // MARK: the sign-in window
  /// The app's own sign-in window: forward and key, over the Talos window, so the owner never hunts for it.
  func frontPanel() {
    guard purpose == .thisMac || phoneWindow else { return }  // the setup screen is the window for a phone's four words
    let p = panel ?? PairingPanel(controller: self)
    panel = p
    front(p)
  }

  /// Whether there is a pane for "Show details" to open.
  var hasDetails: Bool { terminal != nil }

  /// The "Show details" option: the terminal pane in the Terminals window, in front.
  func showDetails() {
    guard let t = terminal else { return }
    detailsShown += 1
    if container == nil {
      let l = NSTextField(wrappingLabelWithString: "The sign-in command's own output. You don't need to type here: use Confirm in the sign-in window.")
      let stack = NSStackView()
      stack.orientation = .vertical
      stack.alignment = .leading
      stack.spacing = 8
      stack.edgeInsets = NSEdgeInsets(top: 12, left: 12, bottom: 12, right: 12)
      stack.addArrangedSubview(l)
      t.setContentHuggingPriority(.defaultLow, for: .vertical)
      stack.addArrangedSubview(t)
      t.widthAnchor.constraint(equalTo: stack.widthAnchor, constant: -24).isActive = true
      container = stack
      TerminalWindowController.shared.setPairingTab(stack)
    }
    TerminalWindowController.shared.show()
  }

  // MARK: LocalProcessTerminalViewDelegate
  func sizeChanged(source: LocalProcessTerminalView, newCols: Int, newRows: Int) {}
  func setTerminalTitle(source: LocalProcessTerminalView, title: String) {}
  func hostCurrentDirectoryUpdate(source: TerminalView, directory: String?) {}
  func processTerminated(source: TerminalView, exitCode: Int32?) {
    // Only the run on screen speaks: a cancelled run's late exit must not overwrite a new run's message, and a "two links"
    // answer is not the same as "ended before it showed a link".
    guard let term = terminal, source === term else { return }
    if renewing { return }  // the old program's end: a new code is already on its way
    // The program prints that line and ends at once: its end can be heard before its last output was read.
    if let s = session, s.sent, s.answered == nil, PinPrompt.read(screen: Self.screenText(term), name: s.deviceName) == .signedInAgain {
      markSignedInAgain()
    }
    // The code ran out: the program ends by itself then, and that is not a failure. A new code is on its way.
    if renewIfExpired(programEnded: true) { return }
    pinTimer?.cancel()
    confirmEnabled = false
    // The child died while the question was open (or before it was asked): nothing can be confirmed any more.
    if var s = session, s.answered == nil { _ = s.decline(); session = s }
    if purpose == .phone, session?.answered == true, let saidYes { return waitForPhone(saidYes.words, since: saidYes.at, screen: Self.screenText(term)) }
    if case .done = phase { confirmedExit = exitCode ?? -1 }
    switch phase {
    case .done, .failed, .idle, .mismatch, .blocked: return
    default: break
    }
    if let m = SignInHelp.exitMessage(sent: session?.sent == true, ambiguous: session?.ambiguous == true) {
      phase = session?.sent == true ? .failed("The sign-in stopped before you confirmed. Nothing was signed in. Try again.") : .failed(m)
    }
  }
}
