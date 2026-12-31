import AppKit
import Combine
import Foundation
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// The phone step's pairing, as the coordinator needs it. The live one is `PairingController` (the same `talos-app enroll` run, the
/// same four words, the same real-click rule); a test hands in a fake that refuses what the real one refuses.
@MainActor
protocol PhonePairing: AnyObject {
  /// What happened, as flow events (`pairLink`, `pairWords`, `pairConnected`, `pairFailed`).
  var onEvent: ((OnboardingFlow.Event) -> Void)? { get set }
  /// A fresh one-use code. Anything already running is ended first.
  func start()
  /// The owner's yes. false: it was refused (not a real click, no whole question on screen) and nothing was written.
  func approve(event: NSEvent?, button: NSButton) -> Bool
  /// The owner's no: the question is answered no, the code is cancelled, nothing is connected.
  func decline()
  func cancel()
}

/// This Mac's own chat window sign-in, as the coordinator needs it. The live one is `LiveMacPairing` (the same enroll run as the menu's Connect
/// this Mac, whose four words are answered in the small Talos window); a test hands in a fake.
@MainActor
protocol MacPairing: AnyObject {
  /// What happened, as flow events (`macPaired`: this Mac's chat window is signed in; `macFailed`).
  var onEvent: ((OnboardingFlow.Event) -> Void)? { get set }
  func start()
  func cancel()
}

/// What running the whole "Getting Talos ready" came to.
enum ProvisionOutcome: Equatable, Sendable {
  case ok
  /// Stopped at a step; `message` is the existing plain-words reason and `onTools` says it stopped at Apple's install window.
  case failed(message: String, onTools: Bool)
  /// Apple's tools are missing and there is not enough free space for their installer: it was not asked. `have` is the free bytes.
  case needSpace(have: Int64)
  /// Stopped for a reason that has its own words and buttons (`SetupFailure`); its raw text is `log`.
  case stopped(SetupFailure)
}

/// Drives the first-run screens by reusing the app's existing installers, sign-in and pairing; it re-implements none of them.
@MainActor
final class OnboardingCoordinator: ObservableObject {
  struct Deps {
    var home: String = NSHomeDirectory()
    var choosePermissionMode: (PermissionMode) -> Void = { _ in }
    /// The choice an earlier run of this setup was given, for Welcome to show; nil: none.
    var savedPermissionMode: () -> PermissionMode? = { nil }
    var now: () -> Date = Date.init
    /// Fetches Talos, makes the agent's folder (one installer run, the scheduler included). Reports the bar (0...100) and Apple's-tools states as it goes.
    /// `ignoreSpace`: skip the free-space check ("Try anyway"): Apple's own installer then has the final say.
    var provision:
      (
        _ progress: @escaping @Sendable (Int) -> Void, _ tools: @escaping @Sendable (ToolsSignal) -> Void, _ ignoreSpace: Bool
      ) async -> ProvisionOutcome = { _, _, _ in .ok }
    /// Whether Talos's code and Claude load behind the invite and the sign-in.
    var loadsTogether: () -> Bool = { false }
    /// Installs Claude when this Mac has none, beside `provision`. true: it was missing and is there now. False leaves it to `provision`.
    var getClaude: () async -> Bool = { false }
    /// Hears how far Claude's download is; nil: no installer runs.
    var onClaudeLoad: (@escaping @Sendable (ClaudeLoad?) -> Void) -> Void = { _ in }
    /// Whether the internet answers (any reply at all from GitHub counts).
    var isOnline: () async -> Bool = { true }
    /// Whether there is internet at all: false only when GitHub, Claude's server and its sign-in page all stay silent.
    var hasInternet: () async -> Bool = { true }
    /// "Update it" on an older agent folder: the installer's own apply, then the check that the agent's entry launches. `.ok` only when both pass.
    var updateFolder: (_ dir: String) async -> ProvisionOutcome = { _ in .ok }
    /// "Choose another folder": the folder picker; true when a folder was chosen and the setup should go on with it.
    var pickFolder: () -> Bool = { false }
    /// The two answers about a copy of Talos that setup found: use it (nil: remembered, else what stopped that), or leave it and get a fresh one.
    var useFoundCopy: () -> ProvisionOutcome? = { nil }
    var getFreshCopy: () -> Void = {}
    var reportBug: () -> Void = {}
    /// The setup log (raw installer words go here, never on screen).
    var log: (String) -> Void = { _ in }
    /// Claude's state on this Mac after the download: signed in, or not (nil: could not tell), with what sign-in needs.
    var checkSignIn: () async -> SignInCheck = { SignInCheck(claude: nil, env: [:], signedIn: nil) }
    var signIn: ClaudeSignInCoordinator = .shared
    /// Whether Main runs on the SDK. On the SDK, Claude's sign-in is read from `talos-app ready --json` (and polled after the code is sent);
    /// on the terminal runtime the login's own screen decides, as before.
    /// The live one reads `MainRuntimeChoice` (OnboardingLive); this default is the terminal path.
    var isSdkRuntime: () -> Bool = { false }
    /// `talos-app ready --json`, parsed. nil: it could not be run or read (no data, never "ready").
    var readFacts: () async -> ReadyFacts? = { nil }
    /// `talos-app chats list` and `chats add`. nil: it could not be run or read.
    var listPastChats: @MainActor () async -> [PastChat]? = { [] }
    var addPastChats: @MainActor ([String]) async -> PastChatsAdded? = { _ in nil }
    /// `talos-app claude install`: true when it exited 0.
    var installClaude: () async -> Bool = { true }
    /// How often the facts are read again while Claude is being checked or installed, and while a sign-in is polled.
    var readinessPoll: TimeInterval = SignInPoll.interval
    /// How often it is read again while the Claude row waits on the owner (a sign-in done in another window is noticed).
    var settledPoll: TimeInterval = 10
    /// How long reads may all fail before the row says Talos could not check Claude.
    var readFailLimit: TimeInterval = 120
    /// How long a sign-in is polled after the code was sent.
    var signInPollLimit: TimeInterval = SignInPoll.limit
    var openURL: (URL) -> Void = { NSWorkspace.shared.open($0) }
    /// Apple's installer helper, by bundle id: found, and brought in front of Talos's own window.
    var appleApps: any AppActivating = NoApps()
    /// "I don't see Apple's window" when Apple's installer is not running at all: asks macOS for it again (`xcode-select --install`).
    var askAppleAgain: () -> Void = {}
    /// How long the finished "Getting Talos ready" stays up before it goes on by itself (after Apple's step), and the pause between
    /// looks for Apple's window.
    var readyHold: TimeInterval = 2.5
    var frontInterval: TimeInterval = 0.5
    var pairing: any PhonePairing
    /// Starts the agent (if it does not run yet) and waits until it runs and, with `needsServer`, until its connection to the server is up.
    /// nil: it is up. Otherwise the plain reason it is not (the supervisor's own sentence when it gave one). Before any pairing is offered.
    var startTalos: (_ needsServer: Bool) async -> String? = { _ in nil }
    /// Stops a start that is under way. false: the stop was not taken.
    var stopTalos: () async -> Bool = { true }
    /// How long the first of these lines stands before a start that nobody pressed really begins.
    var startHold: TimeInterval = 3
    /// How long one part of the start may take before the screen says that it runs long.
    var longAfter: (OnboardingFlow.StartStage) -> TimeInterval = { $0 == .window ? 15 : 30 }
    /// Read after a start fails: the helper refused it because Claude is signed out (#1432), so setup shows its own sign-in step.
    var startNeedsSignIn: () -> Bool = { false }
    /// "Fix it and start": the helper's install asked again (it replaces an older kit's helper); returns when it is taken in.
    var replaceHelper: () async -> Void = {}
    /// This Mac's own chat window sign-in, and whether that window is already signed in (the page said so).
    var macPairing: any MacPairing = NoMacPairing()
    var thisMacPinned: () -> Bool = { true }
    /// Connect this Mac: the pairing of this window without the four words.
    var ownWindow: any OwnWindowPairing = NoOwnWindow()
    /// "Copy details" on a screen that failed: the sentence on screen and the step's name; the live one puts a redacted block on the pasteboard.
    var copyDetails: (_ reason: String?, _ step: String) -> Void = { _, _ in }
    /// The Join a server screen's own machinery (the command, the window's address, the log). The live one is `JoinLive`.
    var join: JoinServerModel.Deps = .inert
    /// After a join: the agent that already runs (it started before there was a server) restarts so it connects to the new one. Never starts a stopped one.
    var restartAgent: () -> Void = {}
    /// Whether a phone link can be made on this Mac now (the Mac already has somewhere to connect phones through).
    var hasRelay: () -> Bool = { false }
    /// Whether this is a fresh setup: no `desktop.json` and no setup under way. Only then is the invite choice asked although a relay is known (the
    /// relay may be an earlier install's).
    var freshSetup: () -> Bool = { false }
    /// Whether an earlier run of this setup was told to go on without a server (read once, when the setup opens).
    var localOnlyChosen: () -> Bool = { false }
    /// Keeps or drops that choice (`OnboardingMarker`), whenever the flow's choice changes.
    var rememberLocalOnly: (Bool) -> Void = { _ in }
    /// What setting an earlier install's relay files aside would do now (the files and the folder), or nil when `OldRelayLeftovers` would
    /// move nothing. The invite screen shows it before the press.
    var oldRelayPlan: () -> OldRelayLeftovers.Plan? = { nil }
    /// Sets an earlier install's relay files aside (`OldRelayLeftovers`) and drops the relay the window found in them, but only when the plan
    /// is still the one passed (what the screen showed); otherwise it moves nothing and says `.changed`. Only the owner's press of "I don't
    /// have an invite" runs it, never launch or Get started.
    var setAsideOldRelay: (OldRelayLeftovers.Plan?) -> OldRelayLeftovers.Outcome = { _ in .nothing }
    /// "I have a copy of my agent": the file panel, the script and the question to the server; the note the script left.
    var chooseCopy: () -> URL? = { nil }
    var restore = AgentRestoreRunner()
    var loadRestored: () -> RestoredAgent? = { nil }
    var saveRestored: (RestoredAgent) -> Void = { _ in }
    /// The setup of the agent's folder goes on with the one that came back.
    var useRestored: (RestoredAgent) -> Void = { _ in }
    var config: () -> DesktopConfig = { .defaults }
    /// Asks the bridge for the agent's first hello (kept pending until the bridge takes it): `true` when the phone was connected.
    var requestHello: (Bool) -> Void = { _ in }
    /// Setup ended without a word about the phone: the chat asks, once.
    var askAboutPhone: () -> Void = {}
    /// Whether the agent's folder and `desktop.json` are there (a resumed setup falls back when they are not).
    var configured: () -> Bool = { false }
    /// Where an earlier run of this setup was, and keeping where this one is (`SetupResume`).
    var loadResume: () -> SetupResume? = { nil }
    var saveResume: (SetupResume) -> Void = { _ in }
    /// What the updater reads to leave a setup in use alone.
    var activity = SetupActivity()
    /// The owner chose to go on without a server: the chat window lets go of the relay it found (in memory only; no file is touched), so
    /// Talos opens on the local chat, not on a page from a server that may be gone.
    var forgetWindowRelay: () -> Void = {}
    /// Without an invite: the server inside this app, when this Mac may have it, and then this app's window connected to it.
    var startOwnServer: () async -> Bool = { false }
    var ownWindowConnected: () async -> Void = {}
    var showTalos: () -> Void = {}
    var closeWindow: () -> Void = {}
    /// The setup window comes back in front of the big one, after this Mac's connect step.
    var showSetup: () -> Void = {}
    /// How often the internet is looked for while offline, and how often Apple's install is looked at.
    var offlinePoll: TimeInterval = 4
    var toolsPoll: TimeInterval = 3
    /// Whether macOS is installing Apple's tools now (as opposed to still showing its question).
    var toolsInstalling: () -> Bool = { FileManager.default.fileExists(atPath: "/Library/Developer/CommandLineTools") }
  }

  @MainActor final class NoMacPairing: MacPairing {
    var onEvent: ((OnboardingFlow.Event) -> Void)?
    nonisolated init() {}
    func start() {}
    func cancel() {}
  }

  @MainActor final class NoOwnWindow: OwnWindowPairing {
    var onEvent: ((OnboardingFlow.Event) -> Void)?
    var onServer: ((String?) -> Void)?
    var askedForYes: Bool { false }
    nonisolated init() {}
    func offer() {}
    func connect(server: String) {}
    func cancel() {}
  }

  struct NoApps: AppActivating {
    func isRunning(bundleID: String) -> Bool { false }
    func yieldActivation(toBundleID: String) {}
    func activate(bundleID: String) -> Bool { false }
    var frontmostBundleId: String? { nil }
  }

  enum ToolsSignal: Sendable { case asking, done }
  struct SignInCheck: Sendable {
    var claude: String?
    var env: [String: String]
    var signedIn: Bool?
  }

  @Published private(set) var flow = OnboardingFlow()
  @Published private(set) var extras = OnboardingExtras()

  /// The Join a server screen. One per setup: it forgets what was typed when the owner goes back.
  private(set) lazy var join: JoinServerModel = {
    let model = JoinServerModel(deps: deps.join)
    model.holdJoin = { [weak self] in self?.takeInvite() ?? false }
    return model
  }()

  private var deps: Deps
  private var downloadTask: Task<Void, Never>?
  private var offlineTask: Task<Void, Never>?
  private var toolsTask: Task<Void, Never>?
  private var frontTask: Task<Void, Never>?
  private var holdTask: Task<Void, Never>?
  private var startTask: Task<Void, Never>?
  private var longTask: Task<Void, Never>?
  private var readinessTask: Task<Void, Never>?
  private var installTask: Task<Void, Never>?
  private var claudeTask: Task<Void, Never>?
  private var claudeLooked = false
  private var autoStartTask: Task<Void, Never>?
  /// The start of `startTask` has begun; until then there is nothing to stop.
  private var startBegan = false
  private var signInPollTask: Task<Void, Never>?
  private var signInToken: UUID?
  private var ended = false
  /// What `deps.rememberLocalOnly` was last told (or `localOnlyChosen` read at the start).
  private var localOnlyKept = false
  /// A resumed setup's work, held until its window is on screen.
  private var resumeEffects: [OnboardingFlow.Effect] = []
  private var invite: String?
  private var joinedServer = false
  private var joinWatch: AnyCancellable?
  private var inputMonitor: Any?
  /// This run was started again by itself, after a stop that may have been the internet.
  private var startedAgain = false
  /// Set by "Try anyway" for the one run it starts.
  private var ignoreSpace = false
  /// The copy that was chosen, and the page of the server that asks for the passkey.
  private var copyFile: URL?
  private var askPage: URL?

  init(deps: Deps) {
    self.deps = deps
    let remembered = deps.localOnlyChosen()
    localOnlyKept = remembered
    let restored = deps.loadRestored()
    extras.restored = restored
    // a remembered "no server" answers the invite question and the server wait for the rest of this setup
    flow = OnboardingFlow(needsInviteChoice: !remembered && (!deps.hasRelay() || deps.freshSetup()), choseLocalSetup: remembered, restored: restored != nil, together: deps.loadsTogether())
    extras.savedPermissionMode = deps.savedPermissionMode()
    if let saved = deps.loadResume() {
      (flow, resumeEffects) = OnboardingFlow.resumed(
        saved, configured: deps.configured(), choseLocalSetup: remembered, restored: restored != nil, together: deps.loadsTogether())
      invite = saved.invite
      joinedServer = saved.joined
    } else if let restored, !deps.configured() {
      resumeEffects = flow.startRestored(hasServer: restored.server != nil)  // quit right after the folders were in place
    }
    if let restored { deps.useRestored(restored) }
    self.deps.pairing.onEvent = { [weak self] e in self?.send(e) }
    self.deps.macPairing.onEvent = { [weak self] e in self?.send(e) }
    self.deps.ownWindow.onEvent = { [weak self] e in self?.send(e) }
    self.deps.ownWindow.onServer = { [weak self] server in
      if let self, self.extras.macServer != server { self.extras.macServer = server }
    }
  }

  func setCloseWindow(_ f: @escaping () -> Void) { deps.closeWindow = f }

  // MARK: events in

  func send(_ e: OnboardingFlow.Event) {
    switch e {
    case .startAgainPressed, .macTryAgain, .agentFailed, .macFailed: extras.detailsCopied = false
    default: break
    }
    var next = flow
    let effects = next.apply(e)
    if next.step != flow.step { deps.activity.touched(at: deps.now()) }
    let connectedHere = e == .macPaired && next.step != flow.step
    flow = next
    if flow.choseLocalSetup != localOnlyKept {
      localOnlyKept = flow.choseLocalSetup
      deps.rememberLocalOnly(localOnlyKept)  // before the effects: `.finish` clears it with the marker
    }
    if connectedHere, windowOpen { deps.showSetup() }
    // #1393 R1-5: the offer follows the reason the screen shows, never a separate read of the helper's last problem
    if case .failed(let why) = flow.start { extras.replaceHelperOffered = SuperviseAgent.offersReplace(problem: why) } else { extras.replaceHelperOffered = false }
    // the finished-screen hold ends with any press of Continue or Back and with any change of step: it must never fire later, on a
    // screen the owner reached by going back
    if e == .continuePressed || e == .back || flow.step != .ready {
      holdTask?.cancel()
      holdTask = nil
    }
    perform(effects)
    refreshOldRelayWarning()
    keepPlace()
  }

  /// Tells the updater what setup is doing, and keeps where it is for a restart.
  private func keepPlace() {
    deps.activity.setWorking(flow.isWorking, at: deps.now())
    guard !ended else { return }
    deps.saveResume(
      SetupResume(
        step: flow.step, inviteChoice: flow.needsInviteChoice, joined: joinedServer || flow.joinedDuringSetup, invite: invite,
        phoneConnected: flow.phoneConnected ? true : nil, stopped: flow.wasStopped ? true : nil))
  }

  /// The invite field is kept as typed until the join worked; then the link goes and the join is remembered.
  private func joinChanged(_ screen: JoinScreen) {
    switch screen.phase {
    case .joined: (joinedServer, invite) = (true, nil)
    case .undone: (joinedServer, invite) = (false, nil)
    default: invite = screen.text.isEmpty ? nil : screen.text
    }
    deps.activity.touched(at: deps.now())
    keepPlace()
    // the invite that waited for Talos's code: joined goes on behind the page, anything that asks the person comes on screen
    guard flow.invitePending, !flow.loading else { return }
    switch screen.phase {
    case .joined: send(.joinDone)
    case .joining, .undoing, .discarding: break
    default: send(.joinNeedsYou)
    }
  }

  /// Join was pressed. While Talos's code still loads the invite waits for it, and setup goes on.
  private func takeInvite() -> Bool {
    guard flow.step == .join, flow.needsInviteChoice, flow.loading else { return false }
    send(.inviteTaken)
    return true
  }

  /// What the invite screen showed before the press: the plan, and the words made from it. The press moves only when the plan is still this.
  private var shownOldRelayPlan: OldRelayLeftovers.Plan?

  /// The invite screen says, before the press, that an earlier server setup would be set aside (only when it would be).
  private func refreshOldRelayWarning() {
    // not while things load: the installer works in that folder
    let showing = flow.step == .join && flow.needsInviteChoice && !flow.loading
    let plan = showing ? deps.oldRelayPlan() : nil
    shownOldRelayPlan = plan
    let warning = plan.map { JoinCopy.oldServerWarning(folder: Self.shownPath($0.folder, userHome: deps.home)) }
    if extras.oldRelayWarning != warning { extras.oldRelayWarning = warning }
  }

  /// A path the way the owner reads it: the user's folder as `~`.
  static func shownPath(_ path: String, userHome: String) -> String {
    path == userHome || path.hasPrefix(userHome + "/") ? "~" + path.dropFirst(userHome.count) : path
  }

  /// The plain line the next screen shows after the move was tried; nil when nothing was planned.
  /// `serverKnown`: an old server is still known to the app, so `.nothing` (it was left in place) is said too.
  static func oldRelayLine(_ outcome: OldRelayLeftovers.Outcome, userHome: String, serverKnown: Bool = false) -> String? {
    switch outcome {
    case .nothing, .changed: return serverKnown ? JoinCopy.oldServerLeftInPlace : nil
    case .moved(let folder): return JoinCopy.oldServerMoved(folder: shownPath(folder, userHome: userHome))
    case .notMoved: return JoinCopy.oldServerNotMoved
    case .stuck(let folder, _): return JoinCopy.oldServerStuck(folder: shownPath(folder, userHome: userHome))
    }
  }

  var actions: OnboardingActions {
    OnboardingActions(
      getStarted: { [weak self] mode in
        guard let self, flow.step == .welcome else { return }
        deps.choosePermissionMode(mode)
        extras.savedPermissionMode = mode
        send(.getStarted)
      },
      haveCopy: { [weak self] mode in
        guard let self, flow.step == .welcome else { return }
        extras.savedPermissionMode = mode
        chooseCopy()
      },
      chooseCopy: { [weak self] in self?.chooseCopy() },
      bringBack: { [weak self] in self?.send(.bringBackPressed) },
      putAside: { [weak self] in
        // never the second click of a double click on "Bring my agent back", which was in the same place
        let e = NSApp.currentEvent
        guard OnboardingFlow.answersQuestion(mouseClicks: e?.type == .leftMouseUp ? e?.clickCount : nil) else { return }
        self?.send(.putAsidePressed)
      },
      openAskPage: { [weak self] in
        if let self, let page = askPage { deps.openURL(page) }
      },
      takeOverAgain: { [weak self] in self?.send(.takeOverAgain) },
      askRemove: { [weak self] id in self?.extras.askRemove = id },
      removeDevice: { [weak self] id in self?.removeDevice(id) },
      showAside: { names in
        let home = URL(fileURLWithPath: NSHomeDirectory())
        NSWorkspace.shared.activateFileViewerSelecting(names.map { home.appendingPathComponent($0) })
      },
      broughtBackSeen: { [weak self] in self?.send(.broughtBackSeen) },
      tryAgain: { [weak self] in self?.send(.tryAgain) },
      continuePressed: { [weak self] in self?.send(.continuePressed) },
      signIn: { [weak self] in self?.send(.signInPressed) },
      installClaude: { [weak self] in self?.send(.installPressed) },
      retryReadiness: { [weak self] in self?.send(.readinessRetry) },
      listPastChats: { [weak self] in await self?.deps.listPastChats() },
      addPastChats: { [weak self] ids in await self?.deps.addPastChats(ids) },
      startTalos: { [weak self] in
        // after a Stop the helper starts again only on the person's own press, read inside the button's action
        if self?.flow.wasStopped == true { SuperviseAgentHost.shared.notePress(site: .setup) }
        self?.send(.startPressed)
      },
      stopStart: { [weak self] in self?.send(.stopStart) },
      startAnyway: { [weak self] in self?.send(.startAnyway) },
      openSignInPage: { [weak self] in self?.openSignInPage() },
      submitCode: { [weak self] c in self?.submitCode(c) },
      back: { [weak self] in self?.send(.back) },
      choosePhone: { [weak self] in self?.choosePhone() },
      chooseThisMacOnly: { [weak self] in self?.chooseThisMacOnly() },
      chooseJoin: { [weak self] in self?.chooseJoin() },
      joinBack: { [weak self] in self?.joinBack() },
      joinDone: { [weak self] in
        guard let self, case .joined = join.screen.phase else { return }
        send(.joinDone)
      },
      withoutInvite: { [weak self] in
        guard let self, flow.step == .join, flow.needsInviteChoice, !join.screen.busy else { return }
        if case .joined = join.screen.phase { return }
        // the one place an earlier install's relay files move: only what the screen showed, and only when plan() says nothing is in use
        let outcome = flow.loading ? .nothing : deps.setAsideOldRelay(shownOldRelayPlan)
        if outcome == .changed {
          refreshOldRelayWarning()  // what would move is not what was shown: nothing moved, the screen says what it is now
          return
        }
        join.reset()
        extras.oldRelayNote = Self.oldRelayLine(outcome, userHome: deps.home, serverKnown: deps.hasRelay())
        send(.withoutInvite)
      },
      wordsMatch: { [weak self] e, b in self?.wordsMatch(event: e, button: b) },
      wordsDontMatch: { [weak self] in self?.send(.wordsDontMatch) },
      retryPairing: { [weak self] in self?.retryPairing() },
      startAgain: { [weak self] in
        SuperviseAgentHost.shared.notePress(site: .setup)  // #1487: the owner's own press, read inside the button's action
        guard let self, !self.extras.replacing else { return }  // #1393 R1-6: not while the replace runs
        self.send(.startAgainPressed)
      },
      replaceHelper: { [weak self] in self?.replaceHelper() },
      macTryAgain: { [weak self] in self?.send(.macTryAgain) },
      connectMac: { [weak self] e, b in self?.connectMac(event: e, button: b) },
      wordsInstead: { [weak self] in self?.wordsInstead() },
      setUpWithoutServer: { [weak self] in self?.send(.setUpWithoutServer) },
      copyDetails: { [weak self] in self?.copyDetails() },
      showAppleWindow: { [weak self] in self?.showAppleWindow() },
      recheckSpace: { [weak self] in self?.recheckSpace() },
      openStorage: { [weak self] in
        if let u = URL(string: ToolsSpace.storageSettingsURL) { self?.deps.openURL(u) }
      },
      tryAnyway: { [weak self] in self?.tryAnyway() },
      updateFolder: { [weak self] in self?.send(.updateFolderPressed) },
      chooseAnotherFolder: { [weak self] in self?.chooseAnotherFolder() },
      useFoundCopy: { [weak self] in self?.answerFoundCopy(use: true) },
      getFreshCopy: { [weak self] in self?.answerFoundCopy(use: false) },
      reportBug: { [weak self] in self?.deps.reportBug() })
  }

  /// "The words match": only a real click goes through. The pairing refuses an agent's synthetic click or key; then nothing changes.
  func wordsMatch(event: NSEvent?, button: NSButton) {
    guard case .confirm = flow.pair, flow.step == .pair else { return }
    guard deps.pairing.approve(event: event, button: button) else { return }
    send(.wordsMatch)
  }

  /// Connect this Mac: only the owner's own click, on the offered button, starts it.
  func connectMac(event: NSEvent?, button: NSButton) {
    guard flow.step == .thisMac, flow.mac == .offer, extras.macServer != nil else { return }
    guard NeedsYouPopupView.isRealClick(event, on: button) else {
      SyntheticInput.flight.drop(event.map(SyntheticInputGuard.token(of:)) ?? 0)
      return
    }
    send(.connectMacPressed)
  }

  /// The way for a keyboard or VoiceOver: today's flow, whose own answer still takes a real click.
  func wordsInstead() {
    guard flow.step == .thisMac, flow.mac == .offer else { return }
    deps.ownWindow.cancel()
    send(.wordsInsteadPressed)
  }

  /// "Yes, on my phone too": with somewhere to connect phones, the code and the four words; on a fresh Mac straight on, and the agent
  /// leads the phone setup after its hello.
  func choosePhone() {
    send(.phoneLinkKnown(deps.hasRelay()))
    send(.choosePhone)
  }

  var isActive: Bool { flow.isActive }

  /// The page's Start again belongs to setup's Connect this Mac step: only while the setup window is on screen and a try is working. A window
  /// closed on that step leaves the step (and its Try again) but gives the page's Start again no say over the pairing.
  var pageRestartBelongsToSetup: Bool { windowOpen && flow.step == .thisMac && flow.mac == .working }
  private var windowOpen = false
  func windowOpened() {
    windowOpen = true
    deps.activity.opened(at: deps.now())
    watchInput()
    if case .failed = flow.signIn, case .finished(let o) = deps.signIn.state, o.isSuccess { send(.signInEnded(success: true, message: nil)) }  // it finished as the window closed
    if joinWatch == nil {
      if let invite { join.edit(invite) }  // the pasted link is back in its field; nothing presses Join
      joinWatch = join.$screen.dropFirst().sink { [weak self] s in self?.joinChanged(s) }
    }
    let resume = resumeEffects
    resumeEffects = []
    perform(resume)
    refreshOldRelayWarning()
    keepPlace()
    if flow.step == .thisMac, flow.mac == .offer { deps.ownWindow.offer() }
    // a window opened again on the readiness screen looks at Claude again (closing stopped the looking)
    if flow.step == .readiness, !flow.loading, !resume.contains(.checkReadiness) { watchReadiness() }
    if case .offline = flow.download { watchForInternet() }  // closing stopped the looking
  }

  /// "Join a server": a fresh screen with the field empty.
  func chooseJoin() {
    join.reset()
    send(.chooseJoin)
  }

  /// Back from the join screen: not while the command runs (a join that is half done is not left behind a button).
  func joinBack() {
    guard flow.step == .join, !join.screen.busy else { return }
    if flow.needsInviteChoice || flow.choseLocalSetup, case .joined = join.screen.phase { return }
    send(.back)
    join.reset()
  }

  /// "Just this Mac for now", also from a pairing that failed: the code in flight is cancelled first.
  func chooseThisMacOnly() {
    if flow.step == .pair {
      deps.pairing.cancel()
      var next = flow
      next.apply(.back)
      flow = next
    }
    send(.chooseThisMacOnly)
  }

  /// "Choose another folder": the picker; with a folder chosen the same setup runs again on it (a stop that needs a choice never ran by itself).
  func chooseAnotherFolder() {
    guard flow.step == .ready, case .failed = flow.download, deps.pickFolder() else { return }
    send(.tryAgain)
  }

  /// The question about a copy that setup found. "Use this copy" comes only from a real click (`PillRealClickButton`).
  private func answerFoundCopy(use: Bool) {
    guard flow.step == .ready, case .failed(_, let f) = flow.download, f.kind == .copyFound else { return }
    if !use { deps.getFreshCopy() } else if case .stopped(let why)? = deps.useFoundCopy() { return send(.downloadFailed(why)) }
    send(.tryAgain)
  }

  func retryPairing() {
    var next = flow
    let effects = next.retryPairing()
    flow = next
    perform(effects)
  }

  /// A press or a key in the setup window is somebody there.
  private func watchInput() {
    guard inputMonitor == nil else { return }
    inputMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .keyDown, .scrollWheel]) { [weak self] e in
      let number = e.windowNumber
      MainActor.assumeIsolated {
        if let self, number != 0, PressWindows.place(of: .setup) == .window(number) { self.deps.activity.touched() }
      }
      return e
    }
  }

  // MARK: effects out

  private func perform(_ effects: [OnboardingFlow.Effect]) {
    for e in effects {
      switch e {
      case .startDownload: runDownload()
      case .getClaude: getClaude()
      case .joinNow:
        join.send(.join)
        if !join.screen.busy, flow.invitePending { send(.joinNeedsYou) }
      case .bringBack(let putAside, let renames): bringBack(renames ? "bring-aside-projects" : putAside ? "bring-aside" : "bring")
      case .stopCopy, .stopAsking: deps.restore.stop()
      case .askServer: askServer()
      case .updateFolder(let dir): runUpdate(dir)
      case .holdReady: holdThenContinue()
      case .checkReadiness: watchReadiness()
      case .installClaude: runInstall()
      case .startSignIn: beginSignIn()
      case .cancelSignIn:
        signInPollTask?.cancel()
        signInPollTask = nil
        deps.signIn.cancel()
        stopWatchingSignIn()
      case .startPairing: deps.pairing.start()
      case .cancelPairing: deps.pairing.cancel()
      case .startAgent: runStart()
      case .startAgentSoon: runStart(after: deps.startHold)
      case .stopAgent: stopStart()
      case .restartAgent: if !join.bridgeWillConnect { deps.restartAgent() }
      case .startMacPairing: deps.macPairing.start()
      case .offerMacConnect: deps.ownWindow.offer()
      case .connectMac: deps.ownWindow.connect(server: extras.macServer ?? "")
      case .confirmWords: break  // already written by `wordsMatch`, on the real click
      case .declineWords: deps.pairing.decline()
      case .finish: finish()
      }
    }
  }

  // MARK: an agent from a copy

  private func chooseCopy() {
    guard let file = deps.chooseCopy() else { return }
    copyFile = file
    send(.copyChosen)
    deps.restore.copy("check", file) { [weak self] line in
      switch line {
      case .progress(let pct): self?.send(.copyProgress(pct: pct))
      case .good(let found): self?.send(.copyFound(found))
      case .failed(let why): self?.send(.copyFailed(why ?? .other))
      case .done: break
      }
    }
  }

  private func bringBack(_ how: String) {
    guard let file = copyFile, case .bringing(let found, _) = flow.copy else { return }
    let places = Set(found.asks.map(\.place)).sorted()
    Task {
      // this app opens the folders, so macOS asks in its name, and before anything is moved
      let home = deps.home
      let no = await Task.detached { PrivacyPlaces.refused(places.map { home + "/" + $0 }).map { ($0 as NSString).lastPathComponent } }.value
      PrivacyPlaces.remember(places.map { $0.lowercased() })
      guard case .bringing = flow.copy, copyFile == file else { return }
      if Set(no).isSubset(of: found.refused) { bringBack(how, file, without: no) } else { send(.copyRefused(no)) }
    }
  }

  private func bringBack(_ how: String, _ file: URL, without: [String]) {
    OnboardingMarker.set(home: deps.home)  // a quit from here on opens this setup again
    deps.choosePermissionMode(extras.savedPermissionMode ?? .auto)
    deps.restore.copy(how, file, without: without) { [weak self] line in
      guard let self else { return }
      switch line {
      case .progress(let pct): send(.copyProgress(pct: pct))
      case .failed(let why): send(.copyFailed(why ?? .other))
      case .good: break
      case .done(let leftOut):
        if !leftOut.isEmpty { deps.log("not taken out of the copy: \(leftOut.joined(separator: ", "))") }
        guard let back = deps.loadRestored() else { return send(.copyFailed(.other)) }
        extras.restored = back
        deps.useRestored(back)
        send(.copyDone(hasServer: back.server != nil))
      }
    }
  }

  /// This Mac asks the agent's server to take the old Mac's place. The devices that stay are read at once, before this Mac's own window
  /// is one of them.
  private func askServer() {
    guard let server = extras.restored?.server else { return send(.takeOverFailed(JoinCopy.cannotRun)) }
    let ask = deps.restore
    ask.ask(
      server: server, config: deps.config(),
      shown: { [weak self] page, words in
        guard let self else { return }
        askPage = page
        send(.takeOverWords(words))
        deps.openURL(page)
      },
      ended: { [weak self] outcome in
        guard let self else { return }
        askPage = nil
        switch outcome {
        case .joined:
          Task {
            let devices = await AgentRestoreRunner.devices(config: self.deps.config())
            self.keepDevices(devices)
            self.deps.join.addressChanged()
            self.send(.takeOverDone)
          }
        default: send(.takeOverFailed(JoinCopy.why(outcome)))
        }
      })
  }

  private func keepDevices(_ devices: [AgentRestore.Device]?) {
    guard var back = extras.restored else { return }
    back.devices = devices
    extras.restored = back
    deps.saveRestored(back)
  }

  private func removeDevice(_ id: String) {
    guard extras.removing == nil, let devices = extras.restored?.devices else { return }
    (extras.removing, extras.askRemove, extras.removeFailed) = (id, nil, false)
    Task {
      let gone = await AgentRestoreRunner.remove(id, config: deps.config())
      extras.removing = nil
      extras.removeFailed = !gone
      if gone { keepDevices(devices.filter { $0.id != id }) }
    }
  }

  // MARK: 1 and 2: Getting Talos ready

  private func runDownload() {
    guard downloadTask == nil else { return }
    offlineTask?.cancel()
    offlineTask = nil
    OnboardingMarker.set(home: deps.home)  // the folder is about to be made: a quit from here on reopens this setup
    let progress: @Sendable (Int) -> Void = { pct in DispatchQueue.main.async { MainActor.assumeIsolated { self.progressed(pct) } } }
    let tools: @Sendable (ToolsSignal) -> Void = { s in DispatchQueue.main.async { MainActor.assumeIsolated { self.toolsSignal(s) } } }
    deps.onClaudeLoad { [weak self] l in DispatchQueue.main.async { MainActor.assumeIsolated { _ = self?.send(.claudeLoads(l)) } } }
    let ignore = ignoreSpace
    ignoreSpace = false
    downloadTask = Task { [weak self] in
      guard let self else { return }
      let outcome = await self.deps.provision(progress, tools, ignore)
      await self.conclude(outcome)
    }
  }

  private func progressed(_ pct: Int) {
    send(.downloadProgress(pct: pct))
    if pct >= ProvisionProgress.claudeIn { lookAtClaude() }
  }

  /// Claude's own install, beside the download of Talos's code. What fails here is tried again, and said, by the download's own step.
  private func getClaude() {
    guard claudeTask == nil, !claudeLooked else { return }
    claudeTask = Task { [weak self] in
      let here = await self?.deps.getClaude() ?? false
      self?.claudeTask = nil
      if here { self?.lookAtClaude() }
    }
  }

  /// Claude is there while Talos's code still loads: is somebody signed in? Asked once.
  private func lookAtClaude() {
    guard flow.together, flow.download != .done, !claudeLooked else { return }
    claudeLooked = true
    Task { [weak self] in
      guard let c = await self?.deps.checkSignIn(), let self, !self.ended else { return }
      guard c.claude != nil else { return self.claudeLooked = false }
      self.send(.claudeIsHere(signedIn: c.signedIn))
    }
  }

  /// "Update it": the older agent folder is updated, then setup goes on as a finished download does. Success only when the update says so;
  /// a failure goes back to the categorised stop.
  private func runUpdate(_ dir: String) {
    guard downloadTask == nil else { return }
    offlineTask?.cancel()
    offlineTask = nil
    extras.updatingFolder = true
    OnboardingMarker.set(home: deps.home)
    downloadTask = Task { [weak self] in
      guard let self else { return }
      let outcome = await self.deps.updateFolder(dir)
      self.extras.updatingFolder = false
      await self.conclude(outcome)
    }
  }

  /// What a finished run (download or update) came to.
  private func conclude(_ outcome: ProvisionOutcome) async {
    downloadTask = nil
    toolsTask?.cancel()
    toolsTask = nil
    guard !ended else { return }
    let behind = flow.loading
    switch outcome {
    case .needSpace(let have):
      // the install is not asked for yet: the screen says how much is free, and Try again runs the same check again
      send(.toolsNeedSpace(have: have))
    case .ok:
      send(.downloadDone)
    case .failed(let message, let onTools):
      deps.log("setup stopped\(onTools ? " at Apple's tools" : ""): \(message)")
      if onTools {
        send(.downloadFailed(.needsChoice(log: message, sentence: OnboardingCopy.appleClosed)))
      } else {
        await stop(.download(log: message))
      }
    case .stopped(let failure):
      deps.log("setup stopped (\(failure.kind)): \(failure.log)")
      await stop(failure)
    }
    // the person was told to do something else meanwhile: now it is their turn, so the window comes back in front
    // but what loaded behind the page never pulls them out of the browser, unless it stopped and needs them
    if windowOpen, !ended, !behind || flow.step == .ready { deps.showSetup() }
  }

  /// Offline wins for a stop that may be the internet (Talos then checks again by itself). When the internet is back by then (a short gap,
  /// a Mac that just woke up), a download is started again once; every other stop waits for the owner.
  private func stop(_ failure: SetupFailure) async {
    if failure.mayBeNetwork, await !deps.isOnline() {
      startedAgain = false
      send(.downloadOffline)
      watchForInternet()
    } else if !startedAgain, failure.kind == .download || failure.kind == .versionCheck, case .running = flow.download {
      startedAgain = true
      runDownload()
    } else {
      startedAgain = false
      send(.downloadFailed(failure))
    }
  }

  /// "Try again" on the not-enough-space screen: the same run, which looks at the free space first.
  func recheckSpace() {
    guard case .needSpace = flow.tools, flow.step == .appleTools else { return }
    runDownload()
  }

  /// "Try anyway": the space gate is soft (Apple's real figure is not known), so this asks Apple's installer without it.
  func tryAnyway() {
    guard case .needSpace = flow.tools, flow.step == .appleTools else { return }
    ignoreSpace = true
    runDownload()
  }

  /// Apple's installer opens behind Talos's own window: bring it in front (looking for a few seconds, it takes a moment to appear).
  private func bringAppleForward() {
    frontTask?.cancel()
    let apps = deps.appleApps
    let interval = deps.frontInterval
    frontTask = Task { [weak self] in
      let front = await AppleInstallerFront.bringForward(apps, interval: interval)
      guard !Task.isCancelled else { return }
      // running but not in front after all the tries: the window is behind ours, and the step says where to click
      self?.send(.appleWindowBehind(!front && AppleInstallerFront.isRunning(apps)))
    }
  }

  /// "I don't see Apple's window": bring Apple's installer forward; only when it is not running at all is macOS asked for it again.
  func showAppleWindow() {
    if !AppleInstallerFront.isRunning(deps.appleApps) { deps.askAppleAgain() }
    bringAppleForward()
  }

  /// The finished "Getting Talos ready" stays up for a moment (ticks done), then goes on, unless the owner already did or went back.
  private func holdThenContinue() {
    holdTask?.cancel()
    let hold = deps.readyHold
    holdTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(hold * 1_000_000_000))
      guard let self, !Task.isCancelled else { return }
      if self.flow.step == .ready, self.flow.continueLit { self.send(.continuePressed) }
    }
  }

  private func toolsSignal(_ s: ToolsSignal) {
    switch s {
    case .asking:
      send(.toolsAsked)
      bringAppleForward()
      toolsTask?.cancel()
      let poll = deps.toolsPoll
      toolsTask = Task { [weak self] in
        while !Task.isCancelled {
          try? await Task.sleep(nanoseconds: UInt64(poll * 1_000_000_000))
          guard let self, !Task.isCancelled else { return }
          if self.deps.toolsInstalling() { self.send(.toolsInstalling(pct: nil)) }
        }
      }
    case .done:
      toolsTask?.cancel()
      send(.toolsDone)
    }
  }

  /// While offline, the internet is looked for every few seconds; when it answers the download goes on by itself (what was already
  /// downloaded is kept). "Try again now" does the same at once.
  private func watchForInternet() {
    offlineTask?.cancel()
    let poll = deps.offlinePoll
    offlineTask = Task { [weak self] in
      while !Task.isCancelled {
        try? await Task.sleep(nanoseconds: UInt64(poll * 1_000_000_000))
        guard let self, !Task.isCancelled else { return }
        if await self.deps.isOnline() {
          if case .offline = self.flow.download { self.send(.tryAgain) }
          return
        }
      }
    }
  }

  // MARK: 3: the readiness screen (Claude row)

  /// Reads `talos-app ready --json` now and again until the Claude row is Ready, and sends each answer to the flow. One
  /// reader at a time: a new ask replaces the old. While this app's own install runs, the answers are held back (the status file may
  /// not say "installing" yet, and a flicker back to "Install Claude" would invite a second press).
  private func watchReadiness() {
    readinessTask?.cancel()
    let poll = deps.readinessPoll
    let began = deps.now()
    readinessTask = Task { [weak self] in
      var lastAnswer = began
      while !Task.isCancelled {
        guard let self else { return }
        // no look while an install of ours runs: its end asks again
        if self.installTask == nil {
          let facts = await self.deps.readFacts()
          guard !Task.isCancelled, !self.ended, self.flow.step == .readiness else { return }
          if self.installTask == nil {
            if facts != nil { lastAnswer = self.deps.now() }
            self.send(.readinessFacts(facts))
            if self.flow.accountUnproven {
              let online = await self.deps.hasInternet()
              guard !Task.isCancelled, !self.ended else { return }
              self.send(.accountUnchecked(online: online))
            }
            self.startByItself()
            // a command that never answers: say so plainly after a while, and stop asking until the owner presses Try again
            if facts == nil, self.deps.now().timeIntervalSince(lastAnswer) >= self.deps.readFailLimit {
              self.send(.readinessFailed)
              return
            }
          }
        }
        if self.flow.claude.allowsStart, self.installTask == nil, !self.flow.accountUnproven { return }
        // quick while Claude is being checked or installed; slow while it waits on the owner (a sign-in done in another window is noticed)
        let busy = self.flow.claude == .checking || self.flow.claude == .installing || (self.flow.checksAccount && !self.flow.accountOffline)
        // slower still for a sign-in Claude did not confirm: each look asks Claude's server
        let wait = busy ? poll : self.deps.settledPoll * (self.flow.offersSignInAgain || self.flow.signInAgain ? 3 : 1)
        try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
      }
    }
  }

  /// "Install Claude": the one command behind the button; the screen shows Installing until it ends, then looks again.
  private func runInstall() {
    guard installTask == nil else { return }
    extras.installFailed = false
    installTask = Task { [weak self] in
      guard let self else { return }
      let ok = await self.deps.installClaude()
      self.installTask = nil
      guard !self.ended else { return }
      self.extras.installFailed = !ok
      self.watchReadiness()
    }
  }

  // MARK: 3a: Sign in to Claude

  private func beginSignIn() {
    signInPollTask?.cancel()
    signInPollTask = nil
    watchSignIn()
    deps.signIn.reset()
    Task { [weak self] in
      guard let self else { return }
      let c = await deps.checkSignIn()
      guard flow.signIn == .waiting, !ended else { return }
      if !deps.signIn.start(claude: c.claude, env: c.env, needed: flow.signInAgain), !deps.signIn.isRunning {
        send(.signInEnded(success: false, message: OnboardingCopy.signInCouldNot))
      }
    }
  }

  /// The code was typed. On the terminal runtime the login's own screen decides what follows; on the SDK `ready --json` is asked until it
  /// says signed in, or the time is up.
  private func submitCode(_ code: String) {
    guard deps.signIn.submit(code: code) else { return }
    if deps.isSdkRuntime(), !flow.signInAgain, !flow.loading { pollSignIn() }
  }

  /// SDK runtime: `account.signedIn` from `ready --json`, every `readinessPoll`, until it is true or `signInPollLimit` passes. null is "unknown":
  /// it keeps waiting. Nothing the login printed is read for this.
  private func pollSignIn() {
    signInPollTask?.cancel()
    let began = deps.now()
    let poll = deps.readinessPoll
    let limit = deps.signInPollLimit
    signInPollTask = Task { [weak self] in
      while !Task.isCancelled {
        guard let self else { return }
        let facts = await self.deps.readFacts()
        guard !Task.isCancelled, !self.ended, self.flow.step == .readiness, self.flow.signIn == .waiting else { return }
        let waited = self.deps.now().timeIntervalSince(began)
        switch SignInPoll.verdict(signedIn: facts?.account?.signedIn, waited: waited, limit: limit) {
        case .signedIn:
          self.send(.readinessFacts(facts))
          if self.flow.signIn == .waiting { self.endSignIn(success: true) }
          return
        case .timedOut:
          self.endSignIn(success: false, message: OnboardingCopy.signInNotYet)
          return
        case .keepWaiting:
          try? await Task.sleep(nanoseconds: UInt64(poll * 1_000_000_000))
        }
      }
    }
  }

  /// Cancels the running sign-in and puts the screen in its end state in one step: the listener goes with it, so nothing else would hear the cancel.
  private func endSignIn(success: Bool, message: String? = nil) {
    deps.signIn.cancel()
    stopWatchingSignIn()
    send(.signInEnded(success: success, message: message))
  }

  private func watchSignIn() {
    stopWatchingSignIn()
    let c = deps.signIn
    signInToken = c.observe { [weak self] in
      Task { @MainActor in self?.signInChanged() }
    }
  }

  private func stopWatchingSignIn() {
    if let t = signInToken { deps.signIn.unobserve(t) }
    signInToken = nil
    extras.signInLink = nil
    extras.signInWantsCode = false
  }

  private func signInChanged() {
    switch deps.signIn.state {
    case .idle: break
    case .waiting(let screen):
      extras.signInLink = screen.url
      extras.signInWantsCode = screen.wantsCode
    case .finished(let o):
      extras.signInLink = nil
      extras.signInWantsCode = false
      // signing in again: `ready --json` says "signed in" all along, so there the login's own end decides. Also while Talos's code still loads:
      // there is no `ready --json` yet, and it checks this sign-in as soon as it is there
      if deps.isSdkRuntime(), !flow.signInAgain, !flow.loading {
        // whether it worked, `ready --json` says (pollSignIn). A login that did not is told now: no answer can still come.
        switch o {
        case .couldNotRun, .noClaude: send(.signInEnded(success: false, message: OnboardingCopy.signInCouldNot))
        case .loginEndedNotSignedIn, .timedOut: if flow.signIn == .waiting { endSignIn(success: false, message: OnboardingCopy.signInNotYet) }
        case .cancelled: if flow.signIn == .waiting { send(.signInEnded(success: false, message: nil)) }
        default: if signInPollTask == nil { pollSignIn() }
        }
      } else if o.isSuccess {
        stopWatchingSignIn()
        send(.signInEnded(success: true, message: nil))
      } else if o == .cancelled {
        // the owner went Back, or closed the window: the flow already left the waiting state
        if flow.signIn == .waiting { send(.signInEnded(success: false, message: nil)) }
      } else {
        send(.signInEnded(success: false, message: OnboardingCopy.signInMessage(for: o)))
      }
    }
  }

  private func openSignInPage() {
    // the link was read from Claude's own screen and already limited to Claude's hosts (`ClaudeLoginScreen.parse`)
    if let s = extras.signInLink, let u = URL(string: s) { deps.openURL(u) }
  }

  // MARK: 3b: Starting Talos

  /// Starts the agent and waits for it, with the server's connection when there is a server. Never in `finish`: by then pairing was offered.
  private func runStart(after hold: TimeInterval = 0) {
    startTask?.cancel()
    startBegan = hold == 0
    askPage = nil
    let needsServer = !flow.choseLocalSetup && (flow.joinedDuringSetup || deps.hasRelay())  // "Continue without an invite" means no server, old or not
    let alone = flow.choseLocalSetup
    waitsFor(alone ? .server : .agent)
    startTask = Task { [weak self] in
      if hold > 0 { try? await Task.sleep(nanoseconds: UInt64(hold * 1_000_000_000)) }
      guard let self, !Task.isCancelled, !self.ended else { return }
      self.startBegan = true
      let own = alone ? await self.deps.startOwnServer() : false
      guard !Task.isCancelled, !self.ended else { return }
      if alone { self.waitsFor(.agent) }
      let why = await self.deps.startTalos(needsServer)
      guard !Task.isCancelled, !self.ended else { return }
      if own, why == nil {
        self.waitsFor(.window)
        await self.deps.ownWindowConnected()
      }
      guard !Task.isCancelled, !self.ended else { return }
      if let why { self.send(self.deps.startNeedsSignIn() ? .agentNeedsSignIn : .agentFailed(why)) } else { self.send(.agentUp(hasServer: needsServer, thisMacPinned: self.deps.thisMacPinned())) }
    }
  }

  /// The screen names this part of the start, and says so when it runs long.
  private func waitsFor(_ stage: OnboardingFlow.StartStage) {
    longTask?.cancel()
    send(.startWaits(stage))
    let limit = deps.longAfter(stage)
    longTask = Task { [weak self] in
      try? await Task.sleep(nanoseconds: UInt64(limit * 1_000_000_000))
      guard let self, !Task.isCancelled, self.flow.startStage == stage else { return }
      self.send(.startRunsLong)
    }
  }

  /// The sign-in is there and nothing is left to decide: Talos starts without a press. Chats of this Mac that could come along, or a note about
  /// an earlier server, are the person's to look at first, so there the button waits.
  private func startByItself() {
    guard flow.startsByItself, extras.oldRelayNote == nil, autoStartTask == nil else { return }
    autoStartTask = Task { [weak self] in
      let chats = await self?.deps.listPastChats()
      guard let self, chats?.isEmpty == true, self.windowOpen, !self.ended, self.flow.startsByItself else { return }
      // the person may still be in the browser: the window that says Starting, with its Stop, comes to the front
      if self.flow.signInOpened { self.deps.showSetup() }
      self.send(.startByItself)
    }
  }

  private func stopStart() {
    extras.stopFailed = false
    startTask?.cancel()
    guard startBegan else { return send(.startStopped(true)) }
    Task { [weak self] in
      guard let ok = await self?.deps.stopTalos(), let self, !self.ended else { return }
      self.extras.stopFailed = !ok
      self.send(.startStopped(ok))
    }
  }

  /// #1393: "Fix it and start" on the failed Start screen: the install is asked again, then the start goes again.
  func replaceHelper() {
    guard flow.step == .readiness, case .failed = flow.start, extras.replaceHelperOffered else { return }
    guard !extras.replacing else { return }
    extras.replaceHelperOffered = false
    extras.replacing = true
    Task { [weak self] in
      guard let self else { return }
      await self.deps.replaceHelper()
      self.extras.replacing = false
      guard !self.ended else { return }
      self.send(.startAgainPressed)
    }
  }

  /// The words on the failed screen, handed to Copy details with the step's name.
  private func copyDetails() {
    switch flow.step {
    case .readiness: if case .failed(let m) = flow.start { deps.copyDetails(m, OnboardingCopy.startTitle) }
    case .thisMac: if case .failed(let m) = flow.mac { deps.copyDetails(m, OnboardingCopy.macTitle) }
    default: return
    }
    extras.detailsCopied = true
  }

  // MARK: 5: the end

  /// Setup is over. Talos already runs and, with a server, this Mac's chat window is signed in
  /// (its step came first), so the chat window opens now. Without a server the local chat window takes over.
  private func finish() {
    OnboardingMarker.clear(home: deps.home)
    ended = true
    longTask?.cancel()
    deps.requestHello(flow.phoneConnected)
    if flow.choseLocalSetup {
      if !flow.restored { deps.askAboutPhone() }  // an agent from a copy is past its first answer
      deps.forgetWindowRelay()
    }
    deps.showTalos()
    deps.closeWindow()
  }

  /// The window went away before the end: nothing it started keeps running. The download is not interrupted,
  /// so the next open finds the work done.
  func windowClosed() {
    windowOpen = false
    deps.activity.closed()
    if let m = inputMonitor { NSEvent.removeMonitor(m) }
    inputMonitor = nil
    offlineTask?.cancel()
    toolsTask?.cancel()
    frontTask?.cancel()
    holdTask?.cancel()
    // Talos starting or this Mac connecting is not left running behind a window nobody sees: it ends here, and the screen offers it again
    if flow.step == .readiness, flow.start == .starting {
      startTask?.cancel()
      send(.agentFailed(OnboardingCopy.startClosed))
    }
    // asking the server needs the words on screen; bringing the agent back goes on, so the next open finds it done
    if flow.step == .takeOver {
      deps.restore.stop()
      send(.takeOverFailed(OnboardingCopy.startClosed))
    }
    if flow.step == .thisMac, flow.mac == .working {
      deps.macPairing.cancel()
      send(.macFailed(OnboardingCopy.macClosed))
    }
    if flow.step == .thisMac, flow.mac == .offer { deps.ownWindow.cancel() }
    if flow.step == .thisMac, flow.mac == .connecting {
      let asked = deps.ownWindow.askedForYes
      deps.ownWindow.cancel()
      send(.macFailed(asked ? OnboardingCopy.macClosedFinish : OnboardingCopy.macClosed))
    }
    // a code the owner has not confirmed is cancelled with the window, and the flow goes back to the phone choice with it: this coordinator is
    // reused when setup opens again in the same run, and it would draw the cancelled code with nothing waiting to confirm it
    if flow.step == .pair {
      var next = flow
      let effects = next.closedMidPairing()
      flow = next
      perform(effects)
    }
    if flow.step == .readiness, flow.signIn == .waiting {
      endSignIn(success: false)
    }
    signInPollTask?.cancel()
    signInPollTask = nil
    readinessTask?.cancel()
    readinessTask = nil
    stopWatchingSignIn()
  }
}
