import Foundation

/// The new first-run screens as a state machine: Welcome, Getting Talos ready (with its Apple-tools and offline variants), Sign in,
/// Starting Talos, then the app's own hello. With an invite three steps come before that: this Mac's own chat window, Use Talos on your phone,
/// Scan and check the words. Without one the chat asks about the phone, after the first answer (`PhoneQuestion`). Whether this Mac
/// stays awake is the agent's question after the first schedule. The old awake step still decodes for interrupted setups.
/// Pure: it holds no process and no window; `apply` answers each event with the things the app must now do (`Effect`).
///
/// The agent starts BEFORE any pairing is offered and the flow waits for it (and, with a server, for its connection); then this Mac's own
/// chat window is signed in; only then is the phone offered, and the chat window opens last.
///
/// On a new Mac (`together`) Talos's code and Claude load at the same time, behind the invite and the sign-in: Get started goes to the invite
/// at once, one line says what still loads, and only what needs Talos's code (joining, the check of the sign-in, Start) waits for it.
///
/// Skips, all decided here: Apple's tools present means the Apple step never shows; Claude already signed in skips the sign-in step;
/// a chat window that is already signed in skips this Mac's step; "Just this Mac for now" skips the phone's pairing step. An Mac that is already set up never starts this (`isNeeded`).
public struct OnboardingFlow: Equatable, Sendable {
  public enum Step: String, Codable, Equatable, Sendable { case welcome, copy, ready, appleTools, readiness, takeOver, thisMac, broughtBack, phone, pair, join, awake, hello }

  public enum Download: Equatable, Sendable {
    case running(pct: Int)
    /// No internet: paused where it was, one button (Try again now). Talos also tries again by itself.
    case offline(pct: Int)
    /// Stopped for another reason: `SetupFailure` has the heading, the plain sentence and which buttons fit. Only the offline stop (above)
    /// goes on by itself; this one waits for the owner.
    case failed(pct: Int, failure: SetupFailure)
    /// Finished. Going back to this screen shows Continue lit.
    case done
  }

  public enum Tools: Equatable, Sendable {
    /// macOS is showing its own Install window: the owner clicks Install in it.
    case asking
    /// macOS is installing. `pct` is nil when the system gives no progress (the bar then just moves).
    case installing(pct: Int?)
    /// There is not enough free space for Apple's installer, so it was not asked yet. `have` is the free bytes; Try again looks again.
    case needSpace(have: Int64)
  }

  public enum SignIn: Equatable, Sendable {
    case idle
    case waiting
    /// The last try did not end signed in (plain words); the one button is Sign in again.
    case failed(String)
  }

  public enum Start: Equatable, Sendable {
    /// Start has not been pressed (or the owner came back to this screen).
    case idle
    /// Talos is starting (or already runs and the connection to the server is being waited for).
    case starting
    /// It did not come up (plain words, the supervisor's own reason when it gave one): Start again, or Report a bug.
    case failed(String)
  }

  /// What the start waits for: the server inside this app (only without an invite), the agent, this app's window.
  public enum StartStage: Equatable, Sendable { case server, agent, window }

  /// "I have a copy of my agent": the chosen file is read, shown, and brought back.
  public enum Copy: Equatable, Sendable {
    case checking(pct: Int)
    case found(AgentRestore.Found)
    case bringing(AgentRestore.Found, pct: Int)
    /// An earlier Talos left schedules, settings, messages or conversations here: only the person's press puts them aside.
    case oldSettings(AgentRestore.Found)
    /// Folders stand where project folders go: only the person's press renames them.
    case projectsThere(AgentRestore.Found, [String])
    case failed(AgentRestore.Trouble)
  }

  /// The brought-back agent's server lets this Mac in: a connected device says yes.
  public enum TakeOver: Equatable, Sendable {
    case starting
    case asking(words: [String])
    case failed(String)
  }

  public enum Mac: Equatable, Sendable {
    /// The button Connect this Mac waits for the owner's press; nothing has been started.
    case offer
    /// The press was made: the window is being paired without the four words.
    case connecting
    /// This Mac's own chat window is being signed in (the four words are answered in the small Talos window).
    case working
    case failed(String)
  }

  public enum Pair: Equatable, Sendable {
    /// Making a one-use code.
    case starting
    /// The code to scan, as the link it holds.
    case scan(link: String)
    /// The phone opened it: these four words must be the ones the phone shows.
    case confirm(link: String, words: [String])
    /// The owner said the words match; waiting for the connection to finish.
    case connecting(words: [String])
    public var isConnecting: Bool { if case .connecting = self { return true } else { return false } }
    case failed(String)
  }

  public enum Event: Equatable, Sendable {
    case getStarted
    /// A copy was chosen and is being read.
    case copyChosen
    case copyProgress(pct: Int)
    case copyFound(AgentRestore.Found)
    case copyFailed(AgentRestore.Trouble)
    /// macOS asked and the person said no for these places: said once, before anything is brought back.
    case copyRefused([String])
    case bringBackPressed
    case putAsidePressed
    /// The agent's folders are in place.
    case copyDone(hasServer: Bool)
    case takeOverWords([String])
    case takeOverDone
    case takeOverFailed(String)
    case takeOverAgain
    /// Continue on "Your agent is back".
    case broughtBackSeen
    case toolsAsked
    /// After the tries to bring Apple's window forward: true, it runs but stayed behind Talos's window; false, it is in front (or not up).
    case appleWindowBehind(Bool)
    case toolsInstalling(pct: Int?)
    case toolsNeedSpace(have: Int64)
    case toolsDone
    case downloadProgress(pct: Int)
    /// How far Claude's download is; nil: its installer is over.
    case claudeLoads(ClaudeLoad?)
    case downloadOffline
    case downloadFailed(SetupFailure)
    /// While Talos's code still loads: Claude is on this Mac, new enough, and says whether somebody is signed in (nil: it did not say).
    case claudeIsHere(signedIn: Bool?)
    /// Join was pressed while Talos's code still loads: the invite waits for it, and setup goes on.
    case inviteTaken
    /// The waiting invite was tried and needs the person (refused, a question).
    case joinNeedsYou
    /// "Update it" on the update card.
    case updateFolderPressed
    case tryAgain
    /// The download and setup finished: the readiness screen shows and Claude is looked at.
    case downloadDone
    /// What `talos-app ready --json` said (nil: it could not be read, which is no data, never ready).
    case readinessFacts(ReadyFacts?)
    /// The facts left the saved sign-in unconfirmed (`accountUnproven`), and whether the internet answers.
    case accountUnchecked(online: Bool)
    /// The check could not run for a long while (no answer at all): the row says so and offers Try again.
    case readinessFailed
    /// "Try again" on that failure, or while the account is being checked.
    case readinessRetry
    /// "Install Claude" / "Update Claude" on the Claude row.
    case installPressed
    /// Start: only when the Claude row is Ready.
    case startPressed
    /// Nothing is left to decide on the page (the coordinator looked at the rest): Talos starts by itself, once.
    case startByItself
    /// "Stop" while Talos starts, and what the stop came to.
    case stopStart
    case startStopped(Bool)
    /// "Go on anyway", with a sign-in nobody could check (`signInDoubt`).
    case startAnyway
    case continuePressed
    case signInPressed
    /// Claude's sign-in ended; `message` is the plain reason when it did not succeed.
    case signInEnded(success: Bool, message: String?)
    case back
    /// Whether a phone link can be made now (the Mac already has a place to connect phones through). Said before `choosePhone`.
    case phoneLinkKnown(Bool)
    /// Talos runs, and with a server it is connected to it. `hasServer`: there is somewhere to connect through (a phone link can be made);
    /// `thisMacPinned`: this Mac's own chat window is already signed in.
    case agentUp(hasServer: Bool, thisMacPinned: Bool)
    /// The start waits for this now, and it has waited longer than it should.
    case startWaits(StartStage)
    case startRunsLong
    /// Talos did not come up (the plain reason).
    case agentFailed(String)
    /// The start was refused because Claude is signed out (#1432): the readiness screen's own sign-in step, not a failed start.
    case agentNeedsSignIn
    case startAgainPressed
    /// This Mac's own chat window is signed in (the page itself said so), or it could not be.
    case macPaired
    case macFailed(String)
    case macTryAgain
    /// The owner's own click on Connect this Mac (the coordinator checks the click before it sends this).
    case connectMacPressed
    /// "Check four words instead" under the button.
    case wordsInsteadPressed
    /// The try without the words did not end paired: go on with the four words.
    case macNeedsWords
    /// "Set up without a server" on the failed Connect this Mac screen.
    case setUpWithoutServer
    case choosePhone
    case chooseThisMacOnly
    /// "Join a server" on the phone step: the screen with the invite field (`JoinScreen` runs inside it).
    case chooseJoin
    /// Continue setting up this Mac without connecting a phone or using an invite.
    case withoutInvite
    /// Continue after the invite was redeemed. A join from the phone step also restarts the running agent.
    case joinDone
    case pairLink(String)
    /// When the code on screen stops working; nil: it just ran out and a new one is being made.
    case pairExpires(Date?)
    case pairWords([String])
    case wordsMatch
    case wordsDontMatch
    case pairConnected
    /// The phone was paired before and signed in again with this code: connected, with no words to answer.
    case pairSignedInAgain
    case pairFailed(String)
  }

  /// What the app must do now. The coordinator is the only place that does any of it.
  public enum Effect: Equatable, Sendable {
    case startDownload
    /// Install Claude, when it is missing, while Talos's code loads.
    case getClaude
    /// Talos's code is there: use the invite that waits for it.
    case joinNow
    /// `renames`: the folders that stand where project folders go, too.
    case bringBack(putAside: Bool, renames: Bool = false)
    case stopCopy
    case askServer
    case stopAsking
    /// Update the older agent folder `dir` (the installer's own apply), then go on as a finished download does.
    case updateFolder(dir: String)
    /// The setup finished while the owner was on Apple's step: "Getting Talos ready" shows with its ticks done and Continue lit, and
    /// goes on by itself after a short hold (the owner can press Continue sooner). It never skips straight to sign-in.
    case holdReady
    /// Read `talos-app ready --json` and answer with `readinessFacts` (the coordinator keeps looking while an install or a sign-in runs).
    case checkReadiness
    /// Run `talos-app claude install`.
    case installClaude
    case startSignIn
    case cancelSignIn
    /// Start the agent and wait for it (never from anywhere but the start step, and always before any pairing is offered).
    case startAgent
    /// The same a moment later: a Stop until then means that nothing was started.
    case startAgentSoon
    case stopAgent
    /// Restart the agent that already runs, so it connects to the server just joined (it started before there was one).
    case restartAgent
    /// Sign this Mac's own chat window in (its four words are answered in the small Talos window).
    case startMacPairing
    /// Show the Connect this Mac button (watch the page); nothing is started.
    case offerMacConnect
    /// The press: one try without the four words.
    case connectMac
    case startPairing
    case cancelPairing
    /// The owner's yes to the four words. Only ever from `wordsMatch` on a screen that showed them.
    case confirmWords
    /// The owner's no: the code is cancelled and nothing is connected.
    case declineWords
    /// Setup is over: the Talos window opens on the agent's first hello.
    case finish
  }

  public private(set) var step: Step = .welcome
  public private(set) var copy: Copy = .checking(pct: 0)
  public private(set) var takeOver: TakeOver = .starting
  /// The agent came back from a copy: its phones are connected already, and no invite is asked for.
  public private(set) var restored = false
  public private(set) var download: Download = .running(pct: 0)
  public private(set) var tools: Tools = .asking
  public private(set) var signIn: SignIn = .idle
  /// Apple's step was shown in this run (the download then finished behind it, and the owner has not yet seen the finished screen).
  public private(set) var toolsShown = false
  /// Apple's window runs but could not be brought in front: step 1 then says where it is instead of asking for a click.
  public private(set) var appleBehind = false
  public private(set) var pair: Pair = .starting
  /// When the code on the phone step stops working.
  public private(set) var pairExpires: Date?
  public private(set) var start: Start = .idle
  public private(set) var startStage: StartStage = .agent
  public private(set) var startLong = false
  public private(set) var mac: Mac = .offer
  /// The try without the words ended: the step says the four words are needed this time.
  public private(set) var macNeedsWords = false
  /// The button was pressed in this setup: it is never offered again.
  private var macPressed = false
  /// The Claude row of the readiness screen.
  public private(set) var claude: ClaudeRowState = .checking
  /// The sign-in was seen to work: Claude's server answered with it, or the person just made it anew.
  public private(set) var signInProven = false
  /// The person signs in again although a sign-in is saved: only a new login, or an answer of Claude's server, ends it.
  public private(set) var signInAgain = false
  /// How often Claude did not confirm the saved sign-in while there was internet.
  private var uncheckedLooks = 0
  /// The last look at the account found no internet.
  public private(set) var accountOffline = false
  /// The check could not run for a long while.
  public private(set) var readFailed = false
  /// The Claude account's plan, for the row's detail when it is Ready.
  public private(set) var planLabel: String?
  /// The refused-account sentence, for the row's detail when it needs attention.
  public private(set) var problem: String?
  /// The account that is signed in has no paid plan.
  private var needsPaidPlan = false
  /// A phone was connected in this run. "They don't match" and "Just this Mac" never set it.
  public private(set) var phoneConnected = false
  /// A phone link can be made on this Mac (nothing is asked of the owner for it). A fresh Mac has none: "Yes, on my phone too" then goes
  /// straight on, and the agent leads the phone setup after its hello.
  public private(set) var phoneLinkAvailable = false
  /// The phone step's third card, "Join a server": only while there is none.
  public var offersJoinChoice: Bool { !phoneLinkAvailable }

  public private(set) var needsInviteChoice: Bool
  public private(set) var joinedDuringSetup = false
  /// The owner chose to go on without a server ("Continue without an invite", or "Set up without a server"): nothing after that waits for or
  /// connects to one, whether or not an old one is still known.
  public private(set) var choseLocalSetup = false

  /// Talos's code and Claude load behind the invite and the sign-in.
  public private(set) var together: Bool
  /// Join was pressed; the join runs as soon as Talos's code is there.
  public private(set) var invitePending = false
  /// The waiting invite needs the person, who is still signing in.
  private var joinHeld = false
  private var claudeIn = false
  private var savedSignIn: Bool?
  /// The sign-in opens by itself once.
  public private(set) var signInOpened = false
  /// Talos was started in this setup, by itself or by the person: from here on only a press starts it.
  private var startedOnce = false
  /// Stop was pressed and has not ended the start yet.
  public private(set) var stopping = false
  /// The person stopped a start here: the next press has to lift that.
  public private(set) var wasStopped = false
  /// The page a stopped download took the place of: it comes back when the download goes on.
  private var stoppedAt: Step?

  /// Talos's code still loads (or has stopped) behind the page on screen.
  public var loading: Bool { together && download != .done && (step == .join || step == .readiness) }

  private var claudeLoad: ClaudeLoad?
  /// The most of Claude's download that was here, 0 to 1.
  private var claudeShare = 0.0

  /// What the bar shows: the steps that are done, and Claude's download, which runs beside them, as it comes in. Below 62 Claude is not in.
  public var shownPct: Int { pctNow < 62 ? min(61, pctNow + Int(17 * claudeShare)) : pctNow }

  /// Claude's download in numbers, while it runs.
  public var claudeLine: String? {
    guard !claudeIn, pctNow < 62, case .running = download else { return nil }
    return claudeLoad?.line
  }

  /// The one line about what goes on behind the page.
  public var loadingLine: String? {
    if joinHeld { return OnboardingCopy.inviteLater }
    guard loading else { return invitePending ? OnboardingCopy.inviteNow : nil }
    if case .offline = download { return OnboardingCopy.loadingOffline }
    guard case .running = download else { return OnboardingCopy.loadingStopped }
    return invitePending ? OnboardingCopy.loadingThenInvite(pct: shownPct) : OnboardingCopy.loading(pct: shownPct)
  }

  /// `choseLocalSetup`: the owner chose, earlier in this setup, to go on without a server (kept across a relaunch by `OnboardingMarker`).
  public init(needsInviteChoice: Bool = false, choseLocalSetup: Bool = false, restored: Bool = false, together: Bool = false) {
    self.together = together && !restored
    self.needsInviteChoice = needsInviteChoice && !restored
    self.restored = restored
    self.choseLocalSetup = choseLocalSetup
  }

  /// The flow of a setup that a restart cut short, at the earliest step that is true now, with what it takes to get there again. Finished
  /// work is not repeated, and Join is never pressed. `configured`: the agent's folder and `desktop.json` are there.
  public static func resumed(_ saved: SetupResume, configured: Bool, choseLocalSetup: Bool, restored: Bool = false, together: Bool = false)
    -> (flow: OnboardingFlow, effects: [Effect])
  {
    var f = OnboardingFlow(needsInviteChoice: saved.inviteChoice, choseLocalSetup: choseLocalSetup, restored: restored, together: together)
    f.joinedDuringSetup = saved.joined
    f.phoneConnected = saved.phoneConnected == true
    if saved.step == .join, saved.joined { f.choseLocalSetup = false }  // joined late, in a setup that began without an invite
    if saved.stopped == true { (f.wasStopped, f.startedOnce) = (true, true) }  // the person's Stop outlives a quit
    if f.together, !configured, !saved.joined, [.ready, .join, .readiness].contains(saved.step) {
      // cut short while things loaded: they load on, behind the question that was open
      f.step = f.needsInviteChoice ? .join : .readiness
      return (f, [.startDownload, .getClaude])
    }
    switch saved.step {
    case .welcome, .hello, .copy:
      return (f, [])
    case .ready, .appleTools:
      f.step = .ready
      return (f, [.startDownload])
    case .readiness, .takeOver, .thisMac, .broughtBack, .phone, .pair, .join, .awake:
      // the folder is gone: the download's screen is the earliest true one
      guard configured else {
        f.step = .ready
        return (f, [.startDownload])
      }
      f.download = .done
      if !saved.joined, saved.step == .join || (saved.step == .readiness && f.needsInviteChoice) {
        f.step = .join
        return (f, [])
      }
      f.step = .readiness
      if saved.step == .readiness || saved.step == .takeOver { return (f, [.checkReadiness]) }
      // past Start (or a join from the phone step): Talos is started again, and its answer leads on to where the owner was
      if saved.step == .join, saved.inviteChoice {
        f.needsInviteChoice = false
        return (f, [.checkReadiness])
      }
      f.start = .starting
      return (f, saved.step == .join ? [.checkReadiness, .restartAgent, .startAgent] : [.checkReadiness, .startAgent])
    }
  }

  /// A step that runs by itself right now (the download, an install, Talos starting).
  public var isWorking: Bool {
    if loading, case .running = download { return true }
    switch step {
    case .copy:
      switch copy {
      case .checking, .bringing: return true
      case .found, .oldSettings, .projectsThere, .failed: return false
      }
    case .ready: if case .running = download { return true }
    case .appleTools: if case .installing = tools { return true }
    case .readiness: return claude == .installing || start == .starting
    default: break
    }
    return false
  }

  /// An already set-up Mac (its `desktop.json` exists) never sees the new screens: they are for a Mac with no agent yet.
  public static func isNeeded(configured: Bool) -> Bool { !configured }

  /// Which of the three bars is current (1...3); nil on the welcome and hello screens, which have no progress bar.
  /// The page right after "Getting Talos ready" (the invite, or Claude): macOS's notes about Talos may lie over it. Not while a sign-in
  /// runs, whose code box needs the room.
  public var saysNotesOnTop: Bool { (step == .join && needsInviteChoice) || (step == .readiness && signIn != .waiting && start == .idle) }

  public var stepNumber: Int? {
    switch step {
    case .welcome, .copy, .hello: return nil
    case .ready, .appleTools: return 1
    case .readiness: return 2
    case .join: return needsInviteChoice ? (together ? 1 : 2) : 3  // loading together, the invite is the first page after Welcome
    case .takeOver, .thisMac, .broughtBack, .phone, .pair, .awake: return 3
    }
  }

  public enum Segment: Equatable, Sendable { case done, current, todo }

  public var segments: [Segment] {
    guard let n = stepNumber else { return [] }
    return (1...3).map { $0 < n ? .done : ($0 == n ? .current : .todo) }
  }

  /// The setup is going on right now: a download that runs (or waits for the internet), Apple's install, sign-in, the phone step. A
  /// download that stopped on a failure, the first screen and the end are not: another route setting the Mac up then is not a clash.
  public var isActive: Bool {
    switch step {
    case .welcome, .hello: return false
    case .copy, .appleTools, .readiness, .takeOver, .thisMac, .broughtBack, .phone, .pair, .join, .awake: return true
    case .ready:
      switch download {
      case .running, .offline: return true
      case .failed, .done: return false
      }
    }
  }

  /// Continue on the ready screen is lit only when the work is done (it also goes on by itself).
  public var continueLit: Bool { step == .ready && download == .done }

  @discardableResult
  public mutating func apply(_ e: Event) -> [Effect] {
    switch e {
    case .getStarted:
      guard step == .welcome else { return [] }
      download = .running(pct: 0)
      if together, needsInviteChoice {
        step = .join
        return [.startDownload, .getClaude]
      }
      step = .ready
      return [.startDownload]

    case .copyChosen:
      guard step == .welcome || step == .copy else { return [] }
      step = .copy
      copy = .checking(pct: 0)
      return []

    case .copyProgress(let pct):
      guard step == .copy else { return [] }
      switch copy {
      case .checking: copy = .checking(pct: pct)
      case .bringing(let f, _): copy = .bringing(f, pct: pct)
      default: break
      }
      return []

    case .copyFound(let found):
      guard step == .copy, case .checking = copy else { return [] }
      copy = .found(found)
      return []

    case .copyFailed(let why):
      guard step == .copy else { return [] }
      switch (why, copy) {
      case (.oldSettings, .bringing(let f, _)): copy = .oldSettings(f)
      case (.projectsThere(let names), .bringing(let f, _)): copy = .projectsThere(f, names)
      default: copy = .failed(why)
      }
      return []

    case .copyRefused(let places):
      guard step == .copy, case .bringing(var f, _) = copy else { return [] }
      f.refused = places
      copy = .found(f)
      return []

    case .bringBackPressed:
      guard step == .copy, case .found(let f) = copy else { return [] }
      copy = .bringing(f, pct: 0)
      return [.bringBack(putAside: false)]

    case .putAsidePressed:
      guard step == .copy else { return [] }
      switch copy {
      case .oldSettings(let f):
        copy = .bringing(f, pct: 0)
        return [.bringBack(putAside: true)]
      case .projectsThere(let f, _):
        copy = .bringing(f, pct: 0)
        return [.bringBack(putAside: true, renames: true)]
      default: return []
      }

    case .copyDone(let hasServer):
      guard step == .copy, case .bringing = copy else { return [] }
      return startRestored(hasServer: hasServer)

    case .takeOverWords(let words):
      guard step == .takeOver, takeOver == .starting, words.count == 4 else { return [] }
      takeOver = .asking(words: words)
      return []

    case .takeOverDone:
      guard step == .takeOver else { return [] }
      joinedDuringSetup = true
      return enterStart()

    case .takeOverFailed(let why):
      guard step == .takeOver else { return [] }
      takeOver = .failed(why)
      return []

    case .takeOverAgain:
      guard step == .takeOver, case .failed = takeOver else { return [] }
      takeOver = .starting
      return [.askServer]

    case .broughtBackSeen:
      guard step == .broughtBack else { return [] }
      return finishSetup()

    case .toolsAsked:
      // only while the download is running: a late message from a download that already stopped or finished is not news
      guard step == .ready || step == .appleTools, case .running = download else { return [] }
      step = .appleTools
      tools = .asking
      appleBehind = false
      toolsShown = true
      return []

    case .appleWindowBehind(let behind):
      guard step == .appleTools, case .asking = tools else { return [] }
      appleBehind = behind
      return []

    case .toolsNeedSpace(let have):
      guard step == .ready || step == .appleTools, case .running = download else { return [] }
      step = .appleTools
      tools = .needSpace(have: have)
      toolsShown = true
      return []

    case .toolsInstalling(let pct):
      guard step == .appleTools else { return [] }
      tools = .installing(pct: pct.map { min(100, max(0, $0)) })
      appleBehind = false
      return []

    case .toolsDone:
      guard step == .appleTools else { return [] }
      step = .ready
      return []

    case .downloadProgress(let pct):
      // a progress report that arrives after the download stopped (offline, failed, done) changes nothing: the stop is the truth
      guard step == .ready || step == .appleTools || loading, case .running(let old) = download else { return [] }
      if step == .appleTools { step = .ready }
      download = .running(pct: max(old, min(100, max(0, pct))))
      return []

    case .claudeLoads(let l):
      claudeLoad = l
      claudeShare = max(claudeShare, l?.bytes.fraction ?? 0)
      return []

    case .downloadOffline:
      return stopped(.offline(pct: pctNow))

    case .downloadFailed(let failure):
      return stopped(.failed(pct: pctNow, failure: failure))

    case .updateFolderPressed:
      guard step == .ready, case .failed(let p, let f) = download, f.kind == .folderNeedsUpdate, let dir = f.update?.dir ?? f.dir, !dir.isEmpty
      else { return [] }
      download = .running(pct: p)
      return [.updateFolder(dir: dir)]

    case .tryAgain:
      guard step == .ready || loading else { return [] }
      switch download {
      case .offline(let p), .failed(let p, _): download = .running(pct: p)
      default: return []
      }
      backToStoppedPage()
      return loading ? [.startDownload, .getClaude] + claudeCameIn() : [.startDownload]

    case .downloadDone:
      guard step == .ready || step == .appleTools || loading else { return [] }
      backToStoppedPage()
      let behind = loading
      download = .done
      if behind {
        guard step == .readiness else { return [] }  // the invite page stays: Join works now
        if signIn != .waiting { claude = .checking }
        return (invitePending ? [.joinNow] : []) + [.checkReadiness]
      }
      if toolsShown {
        // Apple's step took the owner's attention while the download ran: show "Getting Talos ready" finished, never skip past it
        toolsShown = false
        step = .ready
        return [.holdReady]
      }
      return advanceFromReady()

    case .claudeIsHere(let signedIn):
      guard together, download != .done else { return [] }  // afterwards the check of the sign-in says it all
      claudeIn = true
      savedSignIn = signedIn
      return claudeCameIn()

    case .inviteTaken:
      guard step == .join, needsInviteChoice, loading else { return [] }
      invitePending = true
      return advanceFromReady()

    case .joinNeedsYou:
      guard invitePending, step == .readiness else { return [] }
      joinHeld = true
      return showHeld()

    case .continuePressed:
      guard continueLit else { return [] }
      return advanceFromReady()

    case .readinessFacts(let facts):
      guard step == .readiness else { return [] }
      if facts != nil { readFailed = false }
      planLabel = facts?.account?.planLabel
      problem = facts?.account?.problem
      needsPaidPlan = facts?.account?.needsPaidPlan == true
      let signedInKnown = facts?.account?.signedIn == true
      if facts?.account?.checked == true { signInProven = true } else if facts?.account?.signedIn == false { signInProven = false }
      if signIn != .waiting, facts?.account?.signedIn == false { signInAgain = false }
      if signIn == .waiting {
        // a login in progress keeps its row (and its code box) through a read that knows nothing or only a problem; only "signed in"
        // says it is over. The facts are asked for again so a read that was already in flight cannot put the row back.
        guard signedInKnown, !signInAgain || (facts?.account?.checked == true && !needsPaidPlan) else { return [] }
        signIn = .idle
        signInAgain = false
        if !takesOver { signInProven = true }  // it was signed out until now, or Claude's server answered
        claude = ClaudeReadiness.state(facts, needsReport: takesOver)
        let held = showHeld()
        return [.cancelSignIn] + (step == .readiness ? [.checkReadiness] : held)
      }
      claude = ClaudeReadiness.state(facts, needsReport: takesOver)
      return claude == .signIn ? openSignIn() : []

    case .accountUnchecked(let online):
      guard accountUnproven else { return [] }
      accountOffline = !online
      if online { uncheckedLooks += 1 }
      return []

    case .readinessFailed:
      guard step == .readiness else { return [] }
      readFailed = true
      return []

    case .readinessRetry:
      guard step == .readiness, readFailed || checksAccount else { return [] }
      if readFailed { claude = .checking }
      readFailed = false
      return [.checkReadiness]

    case .installPressed:
      guard step == .readiness, claude == .install || claude == .update else { return [] }
      claude = .installing
      return [.installClaude]

    case .signInPressed:
      guard step == .readiness, claude == .signIn || offersSignInAgain || offersOtherAccount, signIn != .waiting else { return [] }
      signInAgain = signInAgain || claude != .signIn
      claude = .signIn
      signIn = .waiting
      signInOpened = true
      return [.startSignIn]

    case .signInEnded(let ok, let message):
      guard step == .readiness else { return [] }
      if ok {
        // the login ended well, but only the facts say Ready: Start stays dark until they do
        signIn = .idle
        if signInAgain || !takesOver { signInProven = true }
        signInAgain = false
        if loading {
          // Talos's own check of it needs Talos's code
          savedSignIn = true
          claude = .checking
          return showHeld()
        }
        let held = showHeld()
        return step == .readiness ? [.checkReadiness] : held
      } else {
        signIn = .failed(message ?? "Claude isn't signed in yet. Press Try sign-in again.")
      }
      return showHeld()

    case .startAnyway:
      guard signInDoubt, start == .idle else { return [] }
      step = .takeOver
      takeOver = .starting
      return [.askServer]

    case .startPressed:
      guard startEnabled else { return [] }
      startedOnce = true
      if takesOver {
        step = .takeOver
        takeOver = .starting
        return [.askServer]
      }
      start = .starting
      return [.startAgent]

    case .startByItself:
      guard startsByItself else { return [] }
      startedOnce = true
      start = .starting
      return [.startAgentSoon]

    case .stopStart:
      guard step == .readiness, start == .starting, !stopping else { return [] }
      stopping = true
      return [.stopAgent]

    case .startStopped(let ok):
      guard stopping else { return [] }
      stopping = false
      guard ok else { return [.startAgent] }  // it still runs or comes up: go on waiting for it
      (wasStopped, startedOnce) = (true, true)  // a look at Claude that comes in now starts nothing
      start = .idle
      return signInProven ? [] : [.checkReadiness]

    case .back:
      switch step {
      case .copy:
        if case .bringing = copy { return [] }
        step = .welcome
        return [.stopCopy]
      case .takeOver:
        _ = backToStart()
        return [.stopAsking, .checkReadiness]
      case .readiness:
        // Talos is starting: the start is not left running behind a Back
        if start == .starting { return [] }
        let was = signIn
        signIn = .idle
        if choseLocalSetup, !joinedDuringSetup, !restored {
          choseLocalSetup = false
          needsInviteChoice = true
        }
        if together, needsInviteChoice {
          // the invite page itself: what was pressed there is open again
          invitePending = false
          joinHeld = false
          step = .join
          return was == .waiting ? [.cancelSignIn] : []
        }
        step = .ready
        download = .done
        return was == .waiting ? [.cancelSignIn] : []
      case .phone:
        return backToStart()
      case .pair:
        step = .phone
        pair = .starting
        return [.cancelPairing]
      case .join:
        if together, needsInviteChoice { return [] }  // nothing is behind it
        // a setup without an invite that was cut short while an invite was pasted late: it goes on to the chat
        if choseLocalSetup, !needsInviteChoice { return [.checkReadiness] + enterStart() }
        step = needsInviteChoice ? .ready : .phone
        return []
      default: return []
      }

    case .phoneLinkKnown(let known):
      phoneLinkAvailable = known
      return []

    case .startWaits(let stage):
      (startStage, startLong) = (stage, false)
      return []

    case .startRunsLong:
      startLong = start == .starting
      return []

    case .agentUp(let hasServer, let pinned):
      guard step == .readiness, start == .starting else { return [] }
      phoneLinkAvailable = hasServer
      if hasServer, !pinned {
        step = .thisMac
        if macPressed {
          mac = .working
          macNeedsWords = true
          return [.startMacPairing]
        }
        mac = .offer
        return [.offerMacConnect]
      }
      return afterStart()

    case .agentFailed(let message):
      guard step == .readiness, start == .starting else { return [] }
      stopping = false
      start = .failed(message)
      return []

    case .agentNeedsSignIn:
      guard step == .readiness, start == .starting else { return [] }
      start = .idle
      signIn = .idle
      claude = .signIn
      (signInAgain, signInProven) = (true, false)  // a saved sign-in that was refused does not count as one
      return []

    case .startAgainPressed:
      guard step == .readiness, case .failed = start else { return [] }
      start = .starting
      return [.startAgent]

    case .macPaired:
      guard step == .thisMac else { return [] }
      return afterStart()

    case .macFailed(let message):
      guard step == .thisMac else { return [] }
      mac = .failed(message)
      return []

    case .macTryAgain:
      guard step == .thisMac, case .failed = mac else { return [] }
      // the page never came up, so the button was never pressed: it is offered again
      mac = macPressed ? .working : .offer
      return [macPressed ? .startMacPairing : .offerMacConnect]

    case .connectMacPressed:
      guard step == .thisMac, mac == .offer, !macPressed else { return [] }
      macPressed = true
      mac = .connecting
      return [.connectMac]

    case .wordsInsteadPressed:
      guard step == .thisMac, mac == .offer else { return [] }
      macPressed = true
      mac = .working
      return [.startMacPairing]

    case .macNeedsWords:
      guard step == .thisMac, mac == .connecting else { return [] }
      mac = .working
      macNeedsWords = true
      return [.startMacPairing]

    case .setUpWithoutServer:
      guard offersSetUpWithoutServer else { return [] }
      choseLocalSetup = true
      return step == .takeOver ? enterStart() : afterStart()

    case .choosePhone:
      guard step == .phone else { return [] }
      guard phoneLinkAvailable else {
        // no link to make: nothing is connected here
        return finishSetup()
      }
      step = .pair
      pair = .starting
      return [.startPairing]

    case .chooseThisMacOnly:
      guard step == .phone else { return [] }
      return finishSetup()

    case .chooseJoin:
      guard step == .phone else { return [] }
      step = .join
      return []

    case .withoutInvite:
      guard step == .join, needsInviteChoice else { return [] }
      needsInviteChoice = false
      choseLocalSetup = true
      return advanceFromReady()

    case .joinDone:
      // Joined: the agent started before there was a server, so it restarts onto this one, and setup goes on as it does for a Mac that
      // had a server from the start: wait for the connection, sign this Mac's chat window in, then the phone.
      if invitePending, step == .readiness {  // the invite that waited for Talos's code; the page stays
        invitePending = false
        needsInviteChoice = false
        joinedDuringSetup = true
        return [.checkReadiness]
      }
      guard step == .join else { return [] }
      joinedDuringSetup = true
      choseLocalSetup = false  // an invite after all, in a setup that began without one
      if needsInviteChoice {
        needsInviteChoice = false
        return advanceFromReady()
      }
      return enterStart(restart: true)

    case .pairLink(let link):
      guard step == .pair else { return [] }
      switch pair {
      case .starting, .scan: pair = .scan(link: link)  // the same code's link can still gain the part the Talos phone app needs
      default: break
      }
      return []

    case .pairExpires(let at):
      guard step == .pair, case .scan = pair else { return [] }
      pairExpires = at
      if at == nil { pair = .starting }
      return []

    case .pairWords(let words):
      guard step == .pair, words.count == 4 else { return [] }
      switch pair {
      case .scan(let link), .confirm(let link, _): pair = .confirm(link: link, words: words)
      default: break
      }
      return []

    case .wordsMatch:
      guard step == .pair, case .confirm(_, let words) = pair else { return [] }
      pair = .connecting(words: words)
      return [.confirmWords]

    case .wordsDontMatch:
      guard step == .pair, case .confirm = pair else { return [] }
      // nothing is connected: the old code is cancelled and a new one is made
      pair = .starting
      return [.declineWords, .startPairing]

    case .pairConnected:
      guard step == .pair, pair.isConnecting || pair == .failed(OnboardingCopy.pairNotYet) else { return [] }  // it may come late
      phoneConnected = true
      return finishSetup()

    case .pairSignedInAgain:
      guard step == .pair else { return [] }
      switch pair {
      case .scan, .confirm, .connecting: break
      default: return []
      }
      phoneConnected = true
      return finishSetup()

    case .pairFailed(let message):
      guard step == .pair else { return [] }
      pair = .failed(message)
      return []
    }
  }

  /// The setup window was closed on the phone step. Before the owner confirmed the four words, closing ends the enrollment and clears its
  /// link, so the flow goes back to the phone choice with it (`.back`): this flow is reused when setup opens again in the same run, and it
  /// would draw the cancelled code with nothing waiting to confirm it. After they were confirmed the connection is finishing and the
  /// enrollment must not be cancelled (it has the answer to write): the flow stays, and only the window goes. `.cancelPairing` is safe
  /// there because `PairingController.cancel()` only hides the window once the words were answered (it ends nothing).
  @discardableResult
  public mutating func closedMidPairing() -> [Effect] {
    guard step == .pair else { return [] }
    if pair.isConnecting { return [.cancelPairing] }
    return apply(.back)
  }

  /// "Try again" after a pairing failure: a new code.
  @discardableResult
  public mutating func retryPairing() -> [Effect] {
    guard step == .pair, case .failed = pair else { return [] }
    pair = .starting
    return [.startPairing]
  }

  public enum LineState: Equatable, Sendable { case done, active, waiting }

  /// The three lines under the bar: Talos's own files, the tools it needs, the agent's folder (`ProvisionProgress`'s shares). A line
  /// turns green when the work it names is behind the bar (`pct`), and only the first not-yet-done line spins.
  public static func readyLines(pct: Int, done: Bool) -> [LineState] {
    if done { return [.done, .done, .done] }
    let talos: LineState = pct >= 44 ? .done : .active
    let tools: LineState = pct >= 88 ? .done : (talos == .done ? .active : .waiting)
    let agent: LineState = tools == .done ? .active : .waiting
    return [talos, tools, agent]
  }

  private var pctNow: Int {
    switch download {
    case .running(let p), .offline(let p), .failed(let p, _): return p
    case .done: return 100
    }
  }

  /// Whether a press on one of the question's cards counts. `mouseClicks` is nil for the keyboard and VoiceOver. The second click of a
  /// double click began on the screen before (the cards lie where the phone cards were).
  public static func answersQuestion(mouseClicks: Int?) -> Bool { (mouseClicks ?? 1) <= 1 }

  /// The agent is in place: fetch Talos for it, as for a new one.
  public mutating func startRestored(hasServer: Bool) -> [Effect] {
    restored = true
    together = false
    needsInviteChoice = false
    choseLocalSetup = !hasServer
    step = .ready
    download = .running(pct: 0)
    return [.startDownload]
  }

  /// Talos runs, and this Mac's window is connected or stays without a server. Without an invite the chat opens now; else the phone is next, or
  /// what came back.
  private mutating func afterStart() -> [Effect] {
    if !restored, choseLocalSetup { return finishSetup() }
    step = restored ? .broughtBack : .phone
    return []
  }

  private mutating func finishSetup() -> [Effect] {
    step = .hello
    start = .idle  // whatever start led here is over
    return [.finish]
  }

  private mutating func backToStart() -> [Effect] {
    startedOnce = true  // the person came back to look: nothing starts under their hands
    step = .readiness
    start = .idle
    claude = .checking
    return [.checkReadiness]
  }

  /// Joined: the agent restarts onto the new server and the readiness screen goes on from Starting.
  private mutating func enterStart(restart: Bool = false) -> [Effect] {
    step = .readiness
    start = .starting
    return restart ? [.restartAgent, .startAgent] : [.startAgent]
  }

  /// The download stopped. Its page takes the place of the one on screen, but never in the middle of a sign-in: then it comes after it.
  private mutating func stopped(_ d: Download) -> [Effect] {
    guard step == .ready || step == .appleTools || loading else { return [] }
    let behind = loading
    download = d
    if behind { return showHeld() }
    step = .ready
    return []
  }

  /// What waited for the end of the sign-in: a stopped download first, then an invite that needs the person.
  private mutating func showHeld() -> [Effect] {
    guard signIn != .waiting else { return [] }
    switch download {
    case .offline, .failed:
      if loading { (stoppedAt, step) = (step, .ready) }
    case .done:
      if joinHeld, step == .readiness {
        joinHeld = false
        invitePending = false
        step = .join
      }
    case .running: break
    }
    return []
  }

  private mutating func backToStoppedPage() {
    if let page = stoppedAt { step = page }
    stoppedAt = nil
  }

  /// Claude is there while Talos's code still loads: the sign-in opens, unless a sign-in is saved.
  private mutating func claudeCameIn() -> [Effect] {
    guard loading, step == .readiness, claudeIn, signIn == .idle, savedSignIn == false else { return [] }
    claude = .signIn
    return openSignIn()
  }

  /// The sign-in opens by itself, once; after that it is the button's.
  private mutating func openSignIn() -> [Effect] {
    guard together, !signInOpened, signIn == .idle else { return [] }
    signInOpened = true
    signIn = .waiting
    return [.startSignIn]
  }

  private mutating func advanceFromReady() -> [Effect] {
    if needsInviteChoice, !invitePending {
      step = .join
      return []
    }
    step = .readiness
    signIn = .idle
    start = .idle
    claude = .checking
    readFailed = false
    return loading ? claudeCameIn() : [.checkReadiness]
  }

  /// Start asks the server to put this Mac in the old one's place first.
  private var takesOver: Bool { restored && !choseLocalSetup && !joinedDuringSetup }

  /// A saved sign-in that nobody could check, right before the old Mac is cut off: Start waits, and the person signs in again or goes on anyway.
  public var signInDoubt: Bool { step == .readiness && claude == .ready && !signInProven && takesOver }

  /// A sign-in is saved, and Claude's server has not confirmed it yet.
  public var accountUnproven: Bool { step == .readiness && claude == .ready && !signInProven && start == .idle }

  /// The first looks at the account, and all of them without internet. No new sign-in is offered meanwhile; Start is lit, except before an
  /// old Mac is cut off.
  public var checksAccount: Bool { accountUnproven && (accountOffline || (!takesOver && uncheckedLooks < 3)) }

  public var offersSignInAgain: Bool { accountUnproven && !checksAccount }

  /// "Use another Claude account": a new sign-in, although one is saved.
  public var offersOtherAccount: Bool { claude == .attention && needsPaidPlan }

  /// Start is lit only when the Claude row is Ready, and before an old Mac is cut off its sign-in confirmed (and it has not been pressed already).
  public var startEnabled: Bool {
    step == .readiness && claude.allowsStart && !signInDoubt && !loading && !needsInviteChoice && start == .idle
  }

  /// Talos may start without a press: Claude's server confirmed the sign-in, and there is no choice left on the page. Never when this Mac takes
  /// an old one's place: that press cuts the old Mac off.
  public var startsByItself: Bool { startEnabled && signInProven && !restored && !startedOnce }

  public enum RowTone: Equatable, Sendable { case ok, warn, bad, idle }
  public struct ReadinessRow: Equatable, Sendable {
    public var label: String
    public var tone: RowTone
    public var detail: String
  }

  /// "Set up without a server" is offered: Connect this Mac failed, or Talos started but cannot reach its server (the wait ended with
  /// `startNoServer`), which no Try again cures when the server is gone.
  public var offersSetUpWithoutServer: Bool {
    if step == .thisMac, case .failed = mac { return true }
    if step == .takeOver, case .failed = takeOver { return true }
    if step == .readiness, case .failed(let why) = start, why == OnboardingCopy.startNoServer { return true }
    return false
  }

  /// What the start does now, and once it runs long, what the person can do.
  public var startLine: String {
    switch startStage {
    case .server: return OnboardingCopy.startServer
    case .agent: return OnboardingCopy.startAgent
    case .window: return OnboardingCopy.startWindow
    }
  }
  public var startLongLine: String? {
    guard startLong else { return nil }
    switch startStage {
    case .server: return OnboardingCopy.startServerLong
    case .agent: return OnboardingCopy.startAgentLong
    case .window: return OnboardingCopy.startWindowLong
    }
  }

  /// The one row of the readiness screen. Red only for something that went wrong: a Claude still to be installed or signed in to is
  /// simply the next step.
  public var claudeRow: ReadinessRow {
    let l = OnboardingCopy.rowClaude
    switch claude {
    case .checking where readFailed: return .init(label: l, tone: .bad, detail: OnboardingCopy.rowUnreadable)
    case .checking where loading && !claudeIn: return .init(label: l, tone: .idle, detail: claudeLine ?? OnboardingCopy.rowGettingClaude)
    case .checking where loading && savedSignIn == true: return .init(label: l, tone: .idle, detail: OnboardingCopy.rowSignedInWaits)
    case .checking: return .init(label: l, tone: .idle, detail: OnboardingCopy.rowChecking)
    case .installing: return .init(label: l, tone: .warn, detail: OnboardingCopy.rowInstalling)
    case .install: return .init(label: l, tone: .idle, detail: OnboardingCopy.rowInstall)
    case .update: return .init(label: l, tone: .idle, detail: OnboardingCopy.rowUpdate)
    case .signIn:
      if case .failed = signIn { return .init(label: l, tone: .bad, detail: OnboardingCopy.rowSignIn) }
      return .init(label: l, tone: .idle, detail: signInAgain && needsPaidPlan ? OnboardingCopy.rowOtherAccount : OnboardingCopy.rowSignIn)
    case .attention where needsPaidPlan: return .init(label: l, tone: .warn, detail: OnboardingCopy.rowAttention)
    case .attention: return .init(label: l, tone: .warn, detail: problem ?? OnboardingCopy.rowAttention)
    case .ready where checksAccount:
      return .init(label: l, tone: .idle, detail: accountOffline ? OnboardingCopy.rowAccountOffline : OnboardingCopy.rowAccountCheck)
    case .ready where signInDoubt: return .init(label: l, tone: .warn, detail: OnboardingCopy.rowSignInDoubt)
    case .ready where offersSignInAgain: return .init(label: l, tone: .warn, detail: OnboardingCopy.rowNotConfirmed)
    case .ready:
      return .init(label: l, tone: .ok, detail: planLabel.map { OnboardingCopy.rowReadyPlan($0) } ?? OnboardingCopy.rowReady)
    }
  }
}
