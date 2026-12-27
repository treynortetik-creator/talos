import Foundation

/// The new first-run screens as a state machine: Welcome, Getting Talos ready (with its Apple-tools and offline variants), Sign in,
/// Starting Talos, this Mac's own chat window, Use Talos on your phone, Scan and check the words, Keep this Mac awake, then the app's own hello. Pure: it holds no process and no window. Every event
/// is a fact the app learned or a button the owner pressed; `apply` answers with the things the app must now do (`Effect`), so a test
/// can say "this press starts that and nothing else". The real work (fetching Talos, Claude's sign-in, the phone pairing) is the
/// existing machinery, driven by `OnboardingCoordinator`.
///
/// The agent starts BEFORE any pairing is offered and the flow waits for it (and, with a server, for its connection); then this Mac's own
/// chat window is signed in; only then is the phone offered, and the chat window opens last.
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

  /// "I have a copy of my agent": the chosen file is read, shown, and brought back.
  public enum Copy: Equatable, Sendable {
    case checking(pct: Int)
    case found(AgentRestore.Found)
    case bringing(AgentRestore.Found, pct: Int)
    /// An earlier Talos left schedules, settings, messages or conversations here: only the person's press puts them aside.
    case oldSettings(AgentRestore.Found)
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
    case connecting
    case failed(String)
  }

  public enum Event: Equatable, Sendable {
    case getStarted
    /// A copy was chosen and is being read.
    case copyChosen
    case copyProgress(pct: Int)
    case copyFound(AgentRestore.Found)
    case copyFailed(AgentRestore.Trouble)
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
    case downloadOffline
    case downloadFailed(SetupFailure)
    /// "Update it" on the update card.
    case updateFolderPressed
    case tryAgain
    /// The download and setup finished: the readiness screen shows and Claude is looked at.
    case downloadDone
    /// What `talos-app ready --json` said (nil: it could not be read, which is no data, never ready).
    case readinessFacts(ReadyFacts?)
    /// The check could not run for a long while (no answer at all): the row says so and offers Try again.
    case readinessFailed
    /// "Try again" on that failure.
    case readinessRetry
    /// "Install Claude" / "Update Claude" on the Claude row.
    case installPressed
    /// Start: only when the Claude row is Ready.
    case startPressed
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
    /// The answer to "Keep this Mac awake?": it goes into Settings' own switch, and setup ends.
    case keepAwake(Bool)
    case pairConnected
    /// The phone was paired before and signed in again with this code: connected, with no words to answer.
    case pairSignedInAgain
    case pairFailed(String)
  }

  /// What the app must do now. The coordinator is the only place that does any of it.
  public enum Effect: Equatable, Sendable {
    case startDownload
    case bringBack(putAside: Bool)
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
    /// Restart the agent that already runs, so it connects to the server just joined (it started before there was one).
    case restartAgent
    /// Sign this Mac's own chat window in (its four words are answered in the small Talos window).
    case startMacPairing
    case cancelMacPairing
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
    /// Turn Settings' keep-awake switch on or off.
    case keepAwake(Bool)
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
  public private(set) var mac: Mac = .offer
  /// The try without the words ended: the step says the four words are needed this time.
  public private(set) var macNeedsWords = false
  /// The button was pressed in this setup: it is never offered again.
  private var macPressed = false
  /// The Claude row of the readiness screen.
  public private(set) var claude: ClaudeRowState = .checking
  /// The check could not run for a long while.
  public private(set) var readFailed = false
  /// The Claude account's plan, for the row's detail when it is Ready.
  public private(set) var planLabel: String?
  /// The refused-account sentence, for the row's detail when it needs attention.
  public private(set) var problem: String?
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

  /// `choseLocalSetup`: the owner chose, earlier in this setup, to go on without a server (kept across a relaunch by `OnboardingMarker`).
  public init(needsInviteChoice: Bool = false, choseLocalSetup: Bool = false, restored: Bool = false) {
    self.needsInviteChoice = needsInviteChoice && !restored
    self.restored = restored
    self.choseLocalSetup = choseLocalSetup
  }

  /// The flow of a setup that a restart cut short, at the earliest step that is true now, with what it takes to get there again. Finished
  /// work is not repeated, and Join is never pressed. `configured`: the agent's folder and `desktop.json` are there.
  public static func resumed(_ saved: SetupResume, configured: Bool, choseLocalSetup: Bool, restored: Bool = false) -> (flow: OnboardingFlow, effects: [Effect]) {
    var f = OnboardingFlow(needsInviteChoice: saved.inviteChoice, choseLocalSetup: choseLocalSetup, restored: restored)
    f.joinedDuringSetup = saved.joined
    f.phoneConnected = saved.phoneConnected == true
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
      // only the question was left: it is asked again, and Talos is started behind it (the answer waits for that start)
      if saved.step == .awake {
        f.step = .awake
        f.start = .starting
        return (f, [.startAgent])
      }
      if saved.step == .join, !saved.joined {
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
    switch step {
    case .copy:
      switch copy {
      case .checking, .bringing: return true
      case .found, .oldSettings, .failed: return false
      }
    case .ready: if case .running = download { return true }
    case .appleTools: if case .installing = tools { return true }
    case .readiness: return claude == .installing || start == .starting
    case .awake: return start == .starting
    default: break
    }
    return false
  }

  /// An already set-up Mac (its `desktop.json` exists) never sees the new screens: they are for a Mac with no agent yet.
  public static func isNeeded(configured: Bool) -> Bool { !configured }

  /// Which of the three bars is current (1...3); nil on the welcome and hello screens, which have no progress bar.
  public var stepNumber: Int? {
    switch step {
    case .welcome, .copy, .hello: return nil
    case .ready, .appleTools: return 1
    case .readiness: return 2
    case .join: return needsInviteChoice ? 2 : 3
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
      step = .ready
      download = .running(pct: 0)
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
      if why == .oldSettings, case .bringing(let f, _) = copy { copy = .oldSettings(f) } else { copy = .failed(why) }
      return []

    case .bringBackPressed:
      guard step == .copy, case .found(let f) = copy else { return [] }
      copy = .bringing(f, pct: 0)
      return [.bringBack(putAside: false)]

    case .putAsidePressed:
      guard step == .copy, case .oldSettings(let f) = copy else { return [] }
      copy = .bringing(f, pct: 0)
      return [.bringBack(putAside: true)]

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
      return askAwake()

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
      guard step == .ready || step == .appleTools, case .running(let old) = download else { return [] }
      if step == .appleTools { step = .ready }
      download = .running(pct: max(old, min(100, max(0, pct))))
      return []

    case .downloadOffline:
      guard step == .ready || step == .appleTools else { return [] }
      step = .ready
      download = .offline(pct: pctNow)
      return []

    case .downloadFailed(let failure):
      guard step == .ready || step == .appleTools else { return [] }
      step = .ready
      download = .failed(pct: pctNow, failure: failure)
      return []

    case .updateFolderPressed:
      guard step == .ready, case .failed(let p, let f) = download, f.kind == .folderNeedsUpdate, let dir = f.update?.dir ?? f.dir, !dir.isEmpty
      else { return [] }
      download = .running(pct: p)
      return [.updateFolder(dir: dir)]

    case .tryAgain:
      switch (step, download) {
      case (.ready, .offline(let p)), (.ready, .failed(let p, _)):
        download = .running(pct: p)
        return [.startDownload]
      default: return []
      }

    case .downloadDone:
      guard step == .ready || step == .appleTools else { return [] }
      download = .done
      if toolsShown {
        // Apple's step took the owner's attention while the download ran: show "Getting Talos ready" finished, never skip past it
        toolsShown = false
        step = .ready
        return [.holdReady]
      }
      return advanceFromReady()

    case .continuePressed:
      guard continueLit else { return [] }
      return advanceFromReady()

    case .readinessFacts(let facts):
      guard step == .readiness else { return [] }
      if facts != nil { readFailed = false }
      planLabel = facts?.account?.planLabel
      problem = facts?.account?.problem
      if signIn == .waiting {
        // a login in progress keeps its row (and its code box) through a read that knows nothing or only a problem; only "signed in"
        // says it is over. The facts are asked for again so a read that was already in flight cannot put the row back.
        guard facts?.account?.signedIn == true else { return [] }
        signIn = .idle
        claude = ClaudeReadiness.state(facts)
        return [.cancelSignIn, .checkReadiness]
      }
      claude = ClaudeReadiness.state(facts)
      return []

    case .readinessFailed:
      guard step == .readiness else { return [] }
      readFailed = true
      return []

    case .readinessRetry:
      guard step == .readiness, readFailed else { return [] }
      readFailed = false
      claude = .checking
      return [.checkReadiness]

    case .installPressed:
      guard step == .readiness, claude == .install || claude == .update else { return [] }
      claude = .installing
      return [.installClaude]

    case .signInPressed:
      guard step == .readiness, claude == .signIn, signIn != .waiting else { return [] }
      signIn = .waiting
      return [.startSignIn]

    case .signInEnded(let ok, let message):
      guard step == .readiness else { return [] }
      if ok {
        // the login ended well, but only the facts say Ready: Start stays dark until they do
        signIn = .idle
        return [.checkReadiness]
      } else {
        signIn = .failed(message ?? "Claude isn't signed in yet. Press Sign in with Claude to try again.")
      }
      return []

    case .startPressed:
      guard startEnabled else { return [] }
      if restored, !choseLocalSetup, !joinedDuringSetup {
        step = .takeOver
        takeOver = .starting
        return [.askServer]
      }
      start = .starting
      return [.startAgent]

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
        step = .ready
        download = .done
        return was == .waiting ? [.cancelSignIn] : []
      case .phone:
        return backToStart()
      case .awake:
        if start == .starting { return [] }
        if restored {
          step = .broughtBack
          return []
        }
        // without a server there was no phone step: back to Start
        if choseLocalSetup { return backToStart() }
        step = .phone
        pair = .starting
        return []
      case .pair:
        step = .phone
        pair = .starting
        return [.cancelPairing]
      case .join:
        step = needsInviteChoice ? .ready : .phone
        return []
      default: return []
      }

    case .phoneLinkKnown(let known):
      phoneLinkAvailable = known
      return []

    case .agentUp(let hasServer, let pinned):
      // the start behind the question after a restart: it can be answered now
      if step == .awake, start == .starting {
        start = .idle
        phoneLinkAvailable = hasServer
        return []
      }
      guard step == .readiness, start == .starting else { return [] }
      phoneLinkAvailable = hasServer
      if choseLocalSetup, !hasServer { return afterStart() }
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
      guard step == .readiness || step == .awake, start == .starting else { return [] }
      let asking = step == .awake
      step = .readiness
      start = .failed(message)
      return asking ? [.checkReadiness] : []

    case .agentNeedsSignIn:
      guard step == .readiness || step == .awake, start == .starting else { return [] }
      let asking = step == .awake
      step = .readiness
      start = .idle
      signIn = .idle
      claude = .signIn
      return asking ? [.checkReadiness] : []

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
        // no link to make: nothing is connected here, the agent offers it next (the hello says so)
        return askAwake()
      }
      step = .pair
      pair = .starting
      return [.startPairing]

    case .chooseThisMacOnly:
      guard step == .phone else { return [] }
      return askAwake()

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
      guard step == .join else { return [] }
      joinedDuringSetup = true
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
      guard step == .pair, case .confirm = pair else { return [] }
      pair = .connecting
      return [.confirmWords]

    case .wordsDontMatch:
      guard step == .pair, case .confirm = pair else { return [] }
      // nothing is connected: the old code is cancelled and a new one is made
      pair = .starting
      return [.declineWords, .startPairing]

    case .pairConnected:
      guard step == .pair, pair == .connecting else { return [] }
      phoneConnected = true
      return askAwake()

    case .pairSignedInAgain:
      guard step == .pair else { return [] }
      switch pair {
      case .scan, .confirm, .connecting: break
      default: return []
      }
      phoneConnected = true
      return askAwake()

    case .pairFailed(let message):
      guard step == .pair else { return [] }
      pair = .failed(message)
      return []

    case .keepAwake(let on):
      guard step == .awake, start != .starting else { return [] }
      step = .hello
      return [.keepAwake(on), .finish]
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
    if pair == .connecting { return [.cancelPairing] }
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
    needsInviteChoice = false
    choseLocalSetup = !hasServer
    step = .ready
    download = .running(pct: 0)
    return [.startDownload]
  }

  /// Talos runs, and this Mac's window is connected or stays without a server: the phone is next, or what came back.
  private mutating func afterStart() -> [Effect] {
    if !restored, choseLocalSetup { return askAwake() }
    step = restored ? .broughtBack : .phone
    return []
  }

  /// The last screen, on every way through setup.
  private mutating func askAwake() -> [Effect] {
    step = .awake
    start = .idle  // whatever start led here is over
    return []
  }

  private mutating func backToStart() -> [Effect] {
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

  private mutating func advanceFromReady() -> [Effect] {
    if needsInviteChoice {
      step = .join
      return []
    }
    step = .readiness
    signIn = .idle
    start = .idle
    claude = .checking
    readFailed = false
    return [.checkReadiness]
  }

  /// Start is lit only when the Claude row is Ready (and it has not been pressed already).
  public var startEnabled: Bool {
    guard step == .readiness, claude.allowsStart else { return false }
    if case .starting = start { return false }
    if case .failed = start { return false }
    return true
  }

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

  /// The one row of the readiness screen. Red only for something that went wrong: a Claude still to be installed or signed in to is
  /// simply the next step.
  public var claudeRow: ReadinessRow {
    let l = OnboardingCopy.rowClaude
    switch claude {
    case .checking where readFailed: return .init(label: l, tone: .bad, detail: OnboardingCopy.rowUnreadable)
    case .checking: return .init(label: l, tone: .idle, detail: OnboardingCopy.rowChecking)
    case .installing: return .init(label: l, tone: .warn, detail: OnboardingCopy.rowInstalling)
    case .install: return .init(label: l, tone: .idle, detail: OnboardingCopy.rowInstall)
    case .update: return .init(label: l, tone: .idle, detail: OnboardingCopy.rowUpdate)
    case .signIn:
      if case .failed = signIn { return .init(label: l, tone: .bad, detail: OnboardingCopy.rowSignIn) }
      return .init(label: l, tone: .idle, detail: OnboardingCopy.rowSignIn)
    case .attention: return .init(label: l, tone: .warn, detail: problem ?? OnboardingCopy.rowAttention)
    case .ready:
      return .init(label: l, tone: .ok, detail: planLabel.map { OnboardingCopy.rowReadyPlan($0) } ?? OnboardingCopy.rowReady)
    }
  }
}
