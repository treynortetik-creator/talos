import Foundation

/// Every word the new first-run screens show. The sentences are the approved mock's (Welcome, Getting Talos ready, An install from
/// Apple, Sign in, Use Talos on your phone, Scan and check the words, Offline, Hello). One word for each idea: the agent, a chat,
/// the connection to your phone; never session, bridge, relay, tmux, Terminal or a launch command (`forbidden`, held by a test).
public enum OnboardingCopy {
  public static let windowTitle = "Set up Talos"

  // 1 Welcome
  public static let welcomeTitle = "Welcome to Talos"
  public static let welcomeBody = welcome(toolsRoute: true)
  /// `toolsRoute`: this setup gets Talos by a route that needs Apple's tools.
  public static func welcome(toolsRoute: Bool) -> String {
    "Talos gives you an agent: a Claude assistant that can do things for you on this Mac, not only chat. You need a paid Claude plan. "
      + "Setup takes about 5 to 10 minutes" + (toolsRoute ? ", longer if your Mac first needs tools from Apple." : ".")
  }
  public static let welcomeSteps = ["Talos gets itself ready", "You sign in to Claude", "You say hello"]
  public static let getStarted = "Get started"
  public static let robotAlt = "Talos, the bronze robot"

  // 2 Getting Talos ready
  public static let readyTitle = "Getting Talos ready"
  public static let readyBody = "This can take several minutes. It goes on by itself: you don\u{2019}t have to quit Talos or do anything."
  /// While that runs, macOS announces the login items and checks what was downloaded: none of it asks the person for anything.
  public static let readyNotes = "macOS may show a few notes about Talos meanwhile. You can close them."
  /// On the page after it: those notes stay at the top right of the screen, over whatever is there, until somebody closes them.
  public static let notesOnTop = "macOS may show three notes about Talos at the top right. You can close them."
  /// The one line under the invite and the sign-in while Talos still loads behind them.
  public static func loading(pct: Int) -> String { "Talos is still loading: \(pct)%. It goes on by itself, so you don\u{2019}t have to quit. You can close the notes macOS shows about it." }
  public static func loadingThenInvite(pct: Int) -> String { "Talos is still loading: \(pct)%. It goes on by itself, so you don\u{2019}t have to quit. Then it uses your invite." }
  public static let inviteNow = "Joining with your invite\u{2026}"
  /// Kept back until the sign-in is over.
  public static let loadingOffline = "The internet is gone. Talos waits for it, then goes on by itself."
  public static let loadingStopped = "Loading has stopped. You see why after the sign-in."
  public static let inviteLater = "Your invite needs a look. That comes after the sign-in."
  /// The three lines, each named for the work that runs while it spins (`OnboardingFlow.readyLines`).
  public static let readyLines = ["Downloading Talos", "Adding the tools it needs", "Setting up your agent"]
  public static let continueButton = "Continue"
  public static func stepLabel(_ n: Int) -> String { "Step \(n) of 3" }

  // The last question for an agent from a copy: keep this Mac awake
  public static func awakeTitle(battery: Bool) -> String { battery ? "Keep this Mac awake while it's plugged in?" : "Keep this Mac awake?" }
  public static let awakeBody = "A sleeping Mac can't answer you."
  public static let awakeYes = "Yes, keep it awake"
  public static let awakeYesBody = "The screen can still turn off."
  public static let awakeNo = "No, let it sleep"
  public static let awakeNoBody = "Messages wait until it wakes."
  /// Only on a Mac with a battery.
  public static let awakeLidNote = "Closing the lid can still put it to sleep. On battery it sleeps as usual."

  // 2b An install from Apple
  public static let appleTitle = "First, an install from Apple"
  public static let appleAsking = "Talos needs a free set of tools from Apple. macOS is showing its own window for it."
  public static let appleClick = "Click Install"
  /// Apple's window asks to Install, then shows its licence with an Agree button: both are named.
  public static let appleClickRest = 
    ", then Agree, in Apple's window. This usually takes 5 to 40 minutes, even if Apple's window says hours or looks stuck. Talos carries on by itself."
  public static let appleNoWindow = "I don't see Apple's window"
  /// Shown instead of the click line when Apple's window is running but could not be brought in front of Talos's own.
  public static let appleBehind = "Apple's window is behind this one: click Install Command Line Developer Tools in the Dock."
  public static let appleInstalling = "macOS is installing Apple's tools. You can leave this window; Talos carries on by itself when it's done."
  public static let appleInstallingLabel = "Installing"
  public static let appleWorking = "This can take up to 40 minutes"
  public static let appleWindowTitle = "Apple's window looks like this"
  public static let appleWindowText =
    "The \u{201C}xcode-select\u{201D} command requires the command line developer tools. Would you like to install the tools now?"
  public static let appleWindowButtons = ["Cancel", "Install"]
  /// Under the sketch: the second thing Apple's window asks.
  public static let appleWindowAgree = "Then Apple shows a license: click Agree."
  public static let appleFooter = "Only on Macs that don't have these tools yet."
  /// Shown when Apple's window was closed or the install did not finish: one button.
  public static let appleClosed = "Apple's window was closed before the install finished. Press Try again, then click Install and Agree."
  public static let tryAgain = "Try again"
  public static let spaceTitle = "Not enough free space yet"
  public static func spaceBody(have: Int64) -> String {
    "Talos needs about \(ToolsSpace.gb(ToolsSpace.requiredBytes)) GB free on this Mac to install Apple's tools. You have \(ToolsSpace.gb(have)) GB free."
  }
  public static let spaceAnyway = "Try anyway"
  public static let spaceHow = "How to free up space"
  public static let spaceFooter = "Talos asks Apple for its tools once there is room. Try anyway lets Apple\u{2019}s own installer decide."
  public static let details = "Details"
  public static let updatingTitle = "Updating your agent folder"
  public static let updatingBody = "Your notes and memory are kept. This takes about a minute."

  // 3 Sign in
  public static let signInTitle = "Sign in to Claude"
  public static let signInBody = "Talos runs on your Claude account. Your browser opens; sign in there and come back. Talos notices by itself."
  public static let signInButton = "Sign in with Claude"
  public static let signInWaiting = "Waiting for you in the browser\u{2026}"
  public static let signInNoBrowser = "The browser didn't open? Open the sign-in page"
  public static let signInFooter = "Already signed in on this Mac? Talos skips this step."
  public static let back = "Back"

  public static let signInNotYet = "Still not signed in. Press Sign in with Claude and finish the page in your browser."
  public static let signInCouldNot = "Talos couldn't start the sign-in. Press Sign in with Claude to try again."
  public static let signInCodeSend = "Send code"

  /// What the sign-in step says when a try did not end signed in. nil: nothing to say (the owner cancelled).
  public static func signInMessage(for o: ClaudeSignInPlan.Outcome) -> String? {
    switch o {
    case .alreadySignedIn, .signedIn, .cancelled: return nil
    case .timedOut, .loginEndedNotSignedIn: return signInNotYet
    case .couldNotRun, .statusUnknown, .noClaude: return signInCouldNot
    }
  }

  // 3 The readiness screen (replaces the separate sign-in and starting steps)
  public static let readinessTitle = "Get Talos going"
  public static let readinessBody = "Talos needs your Claude account."
  public static let readinessStartHint = "Start Talos lights up when Claude is ready."
  public static let rowClaude = "Claude"
  public static let rowChecking = "Checking whether you\u{2019}re signed in to Claude\u{2026}"
  public static let rowGettingClaude = "Getting Claude ready\u{2026}"
  public static let rowSignedInWaits = "You\u{2019}re signed in. Talos checks it as soon as it has loaded."
  public static let rowInstalling = "Installing Claude on this Mac\u{2026}"
  public static let rowInstall = "Claude isn't on this Mac yet."
  public static let rowUpdate = "Claude on this Mac is out of date."
  public static let rowSignIn = "Your browser opens and you sign in there. You need a paid Claude plan."
  /// Under the sign-in row, for someone without a paid plan: the question, then its one answer and the page it names.
  public static let noPlan = "I don't have one yet"
  public static let noPlanAnswer = "Get one on Claude's website, then come back here and sign in."
  public static let noPlanLink = "See Claude's plans"
  public static let noPlanPage = "https://claude.com/pricing"
  public static let rowAttention = "Talos can't use this Claude account. It needs a paid Claude plan."
  public static let rowUnreadable = "Talos couldn't check Claude on this Mac."
  public static let rowReady = "Ready"
  /// A sign-in is saved, but nobody could tell whether it still works: before a start, and before this Mac takes the old one's place.
  public static let rowNotChecked = "Signed in, not checked"
  public static let rowSignInUnknown = "Not checked"
  public static let rowSignInDoubt = "Claude didn\u{2019}t confirm that you are still signed in. Sign in again before this Mac takes over from the old one."
  public static let signInAgainButton = "Sign in again"
  public static let startAnyway = "Go on anyway"
  public static func rowReadyPlan(_ plan: String) -> String { "Ready \u{B7} \(plan)" }
  /// One small line under the row, only when there is a server (without one nobody is promised a phone).
  public static let phoneNext = "You can connect your phone after this."
  public static let installButton = "Install Claude"
  public static let updateButton = "Update Claude"
  public static let startButton = "Start Talos"
  public static let installFailed = "Claude didn't install. Press Install Claude to try again."

  // 3b Starting Talos (the agent starts before any pairing is offered)
  public static let startTitle = "Starting Talos"
  public static let startBody = "Talos is starting your agent on this Mac. This takes a moment."
  public static let startConnecting = "Starting\u{2026}"
  public static let stopStart = "Stop"
  public static let stoppingStart = "Stopping\u{2026}"
  public static let startFailedTitle = "Talos couldn't start"
  public static let startAgain = "Start again"
  public static let copyDetails = "Copy details"
  public static let copiedDetails = "Copied"
  public static let sendThis = "Send this to the person who helps you with Talos."
  public static let startStopped = "Talos stopped before it was ready."
  /// #1393: the button for an install refused because an older kit's helper is in the way.
  public static let replaceHelper = "Fix it and start"
  /// The same button in the Mac settings, where it does not start the agent.
  public static let replaceHelperOnly = "Fix it"
  public static let replacingHelper = "Fixing\u{2026}"
  public static let dismissNotice = "Dismiss"
  public static let startSlow = "Talos is taking too long to start."
  public static let startHeldSeal =
    "Talos won\u{2019}t open this copy, because it was changed or damaged after it was installed. Delete it and download Talos again."
  public static let startHeldSealRunning =
    "The app was replaced while it was open. Quit Talos and open it again."
  public static let startHeldOther =
    "Talos can\u{2019}t check that it is safe to start right now. Quit Talos and open it again. If this keeps happening, download Talos again."
  public static let startNoServer = "Talos started, but it can't reach your Talos server."
  public static let startNoStatus = "Talos started, but it can\u{2019}t tell yet whether it is connected."
  public static let startConnectionStopped = "Talos\u{2019}s connection to Claude stopped while it was starting."
  /// A start that failed for any other reason; the button and "Send this to the person who helps you" are right below it.
  public static let startDidNotStart = "Talos couldn\u{2019}t start your agent. Press Start again. If it keeps happening, press Copy details."
  public static let startKeptStopping = "Talos kept stopping while it was starting, so it was stopped."
  public static let startNotStarted = "Talos couldn't be started."
  public static let startClosed = "Setup was closed before Talos finished starting."

  // 3c This Mac's own chat window
  public static let macTitle = "Connect this Mac"
  public static let macBody = "Talos is signing this Mac's chat window in. " + macWordsHow
  public static let macWordsHow = "Check that the four words in the small Talos window are the same as the ones in the chat window, then press The words match."
  public static let macWorking = "Connecting this Mac\u{2026}"
  public static let macFailed = "Talos couldn't connect this Mac this time. Nothing was connected."
  public static let macOfferBody = "Press once to sign in this Mac's chat window."
  public static let macConnect = "Connect this Mac"
  public static let macNeedsWords = "There's one more step this time."
  public static let macWordsInstead = "Check four words instead"
  public static let macClosedFinish = "Setup was closed. Press Try again to finish."
  /// Offered on the failed screen: the way out that goes on with this Mac alone.
  public static let setUpWithoutServer = "Set up without a server"
  public static let macClosed = "Setup was closed before this Mac was connected."
  public static let macNotSignedIn = "This Mac was confirmed, but its chat window didn't sign in. Try again."

  // 4a Phone
  public static let phoneTitle = "Use Talos on your phone?"
  public static let phoneBody = "Talk to your agent from anywhere, and answer it when it needs you."
  public static let phoneYes = "Yes, on my phone too"
  public static let phoneYesBody = "Next, scan a code with your phone. iPhone or Android."
  public static let phoneNo = "Just this Mac for now"
  public static let phoneNoBody = "You can connect your phone any time: choose \(MacWords.settings) in the Talos menu."

  // 4b Pair
  public static let pairTitle = "Connect your phone"
  public static let pairScanLabel = "Code to scan with your phone's camera"
  public static let pairPoint = "Point your phone's camera here"
  public static let pairPointApp = "Scan it in the Talos app or with your phone's camera"
  /// What can scan this code: the Talos phone app takes only one with the Mac's key fingerprint in it.
  public static func pairHint(link: String) -> String { takesApp(link) ? pairPointApp : pairPoint }
  private static func takesApp(_ link: String) -> Bool { link.contains("&fp=") }
  private static let pairCheckWords = "Check that your phone shows these words:"
  static let pairStepsCamera = [
    "Scan the code with your phone's camera.", "Tap the link that appears. Talos opens on your phone.", pairCheckWords,
  ]
  static let pairStepsApp = [
    "Scan the code in the Talos app, or with your phone's camera.",
    "In the app, check the address and tap Connect. With the camera, tap the link that appears.", pairCheckWords,
  ]
  /// The steps beside the code, for the same ways to scan it as `pairHint`. nil: no code yet.
  public static func pairSteps(link: String?) -> [String] { link.map(takesApp) == true ? pairStepsApp : pairStepsCamera }
  public static let pairMatch = "The words match"
  public static let pairNoMatch = "They don't match"
  public static let pairFooter = "\u{201C}They don't match\u{201D} stops here and makes a new code: nothing is connected."
  public static let pairCopyHint = "Can\u{2019}t scan it? Copy the link and open it on your phone."
  public static let pairMaking = "Making a code for your phone\u{2026}"
  public static let pairConnecting = "Connecting your phone\u{2026}"
  public static let pairNoCode = "No code yet. Try again makes a new one."
  public static let pairNoAgent = "Talos isn't running on this Mac yet, so your phone can't be connected. Start it, then try again."
  public static let pairFailed = "Talos couldn't connect your phone this time. Nothing was connected."

  // Offline
  public static let offlineTitle = "You're offline"
  public static let offlineBody =
    "The internet is gone. Talos waits for it, then goes on by itself."
  public static func offlinePaused(pct: Int) -> String { "Paused at \(pct)%" }
  public static let offlineSafe = "Nothing is lost"
  public static let offlineNote = "Talos checks again every few seconds. You can also try now."
  public static let offlineButton = "Try again now"
  /// A download that stopped for another reason: the one button is the same.
  public static let downloadStopped = "Talos couldn't finish downloading. Nothing is lost; press Try again now."

  // 5 Hello (the greeting after someone closed the first question; its text is in apps/bridge/src/onboarding-hello.ts). No screen here draws these lines.
  public static let helloGreeting = [
    "Hi, I'm Talos, your agent on this Mac.",
    "Let's do one small thing now.",
  ]
  public static let helloOffers = [
    "I can also get to know you better. Any time, in Settings.",
  ]
  public static let helloStatusConnected = "Your phone is connected"
  public static let helloStatusNoPhone = "Phone not connected"
  public static let helloAsk = "What would help?"
  public static let helloChips = ["Write a message", "Plan my day", "Make a checklist"]
  /// Not offered any more: the phone step has just asked.
  public static let helloChipsNoPhone = ["Connect my phone"] + helloChips

  // Advanced and the menu
  public static let menuSetUp = "Set up Talos\u{2026}"
  public static let menuUseFolder = "Use a folder I already have\u{2026}"
  public static let advancedTitle = "Use a folder I already have"

  /// Everything above that a screen can show, for the guard.
  public static var all: [String] {
    var s: [String] = [
      windowTitle, welcomeTitle, welcomeBody, welcome(toolsRoute: false), getStarted, robotAlt, readyTitle, readyBody, readyNotes, notesOnTop,
      loading(pct: 40), loadingThenInvite(pct: 40), inviteNow, loadingOffline, loadingStopped, inviteLater, rowGettingClaude, rowSignedInWaits,
      continueButton, appleTitle, appleAsking, appleClick, appleClickRest, appleNoWindow, appleBehind, appleInstalling,
      appleInstallingLabel, appleWorking, appleWindowTitle, appleWindowText, appleWindowAgree, appleFooter, appleClosed, tryAgain, spaceTitle, spaceBody(have: 19_160_000_000), spaceHow, spaceAnyway, spaceFooter, signInTitle, signInBody,
      details, signInButton, signInNotYet, signInCouldNot, signInCodeSend, signInWaiting, signInNoBrowser, signInFooter, back, phoneTitle, phoneBody, phoneYes, phoneYesBody, phoneNo,
      phoneNoBody, pairTitle, pairScanLabel, pairPoint, pairPointApp, pairMatch, pairNoMatch, pairFooter, pairCopyHint, pairMaking, pairConnecting, pairNoCode, pairNoAgent, pairFailed,
      updatingTitle, updatingBody, offlineTitle, offlineBody, offlineSafe, offlineNote, offlineButton, downloadStopped, helloAsk, menuSetUp, menuUseFolder,
      advancedTitle, stepLabel(1), stepLabel(2), stepLabel(3), offlinePaused(pct: 62),
      startTitle, startBody, startConnecting, stopStart, stoppingStart, startFailedTitle, startAgain, copyDetails, copiedDetails, sendThis, startStopped, startSlow, replaceHelper, replaceHelperOnly, replacingHelper, dismissNotice, startNoServer, startNoStatus,
      startConnectionStopped, startDidNotStart, startKeptStopping, startNotStarted, startClosed, macOfferBody, macConnect, macNeedsWords,
      macWordsInstead, macClosedFinish, macTitle, macBody, macWorking, macFailed, setUpWithoutServer, macClosed, macNotSignedIn,
      MacSettingsText.noRelayYet,
      readinessTitle, readinessBody, readinessStartHint, rowClaude, rowChecking, rowInstalling, rowInstall, rowUpdate,
      rowSignIn, rowAttention, rowUnreadable, rowReady, rowNotChecked, rowSignInUnknown, rowSignInDoubt, signInAgainButton, startAnyway, rowReadyPlan("Claude Max"), phoneNext, noPlan, noPlanAnswer, noPlanLink, installButton, updateButton, startButton, installFailed,
      helloStatusConnected, helloStatusNoPhone,
      awakeTitle(battery: true), awakeTitle(battery: false), awakeBody, awakeYes, awakeYesBody, awakeNo, awakeNoBody, awakeLidNote,
    ]
    s += AgentRestore.all + PastChatsCopy.all
    s += readyLines + welcomeSteps + appleWindowButtons + pairStepsCamera + pairStepsApp + helloGreeting + helloOffers + helloChips + helloChipsNoPhone
    return s
  }

  /// Words the owner never sees on these screens (the one-word table in the plain-words list). Whole words, any case.
  public static let forbidden = ["session", "sessions", "bridge", "relay", "tmux", "terminal", "terminals", "launch command", "worker", "pane"]

  /// The forbidden words found in `text`, whole words only ("sessionless" is not "session").
  public static func forbiddenWords(in text: String) -> [String] {
    forbidden.filter { w in
      text.range(of: "(?<![A-Za-z])" + NSRegularExpression.escapedPattern(for: w) + "(?![A-Za-z])", options: [.regularExpression, .caseInsensitive]) != nil
    }
  }
}
