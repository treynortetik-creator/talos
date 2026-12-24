import Foundation

/// Every word the new first-run screens show. The sentences are the approved mock's (Welcome, Getting Talos ready, An install from
/// Apple, Sign in, Use Talos on your phone, Scan and check the words, Offline, Hello). One word for each idea: the agent, a chat,
/// the connection to your phone; never session, bridge, relay, tmux, Terminal or a launch command (`forbidden`, held by a test).
public enum OnboardingCopy {
  public static let windowTitle = "Set up Talos"

  // 1 Welcome
  public static let welcomeTitle = "Welcome to Talos"
  public static let welcomeBody = 
    "Your Claude agent, on this Mac. You need a paid Claude plan. Setup takes about 10 minutes, longer if your Mac first needs tools from Apple."
  public static let welcomeSteps = ["Talos gets itself ready", "You sign in to Claude", "You say hello"]
  public static let getStarted = "Get started"
  /// Under the menu on Welcome, for the choice it shows.
  public static func welcomeMode(_ m: PermissionMode) -> String { (m == .auto ? "Recommended. " : "") + m.settingsBlurb }
  public static let robotAlt = "Talos, the bronze robot"

  // 2 Getting Talos ready
  public static let readyTitle = "Getting Talos ready"
  public static let readyBody = "Talos is downloading what it needs. You don't have to do anything."
  public static let readyDownloading = "Downloading Talos's tools"
  public static let readyDownloaded = "100% \u{B7} downloaded"
  public static let readyHome = "Your agent's home is made"
  public static let readyChecking = "Checking everything works"
  public static let readyFooter = "It goes on by itself; Continue lights up when it's done."
  public static let continueButton = "Continue"
  public static func stepLabel(_ n: Int) -> String { "Step \(n) of 3" }

  /// "62% · about 1 minute left"; just the percent when there is no honest estimate yet.
  public static func readyDetail(pct: Int, secondsLeft: Int?) -> String {
    guard let s = secondsLeft else { return "\(pct)%" }
    if s < 45 { return "\(pct)% · less than a minute left" }
    let m = Int((Double(s) / 60).rounded())
    return "\(pct)% · about \(max(1, m)) \(m <= 1 ? "minute" : "minutes") left"
  }

  /// Seconds left from the time spent so far, or nil while a guess would be noise (under 10% or under 5 seconds in).
  public static func secondsLeft(pct: Int, elapsed: TimeInterval) -> Int? {
    guard pct >= 10, pct < 100, elapsed >= 5 else { return nil }
    return Int(elapsed * Double(100 - pct) / Double(pct))
  }

  // 2b An install from Apple
  public static let appleTitle = "First, an install from Apple"
  public static let appleAsking = "Talos needs a free set of tools from Apple. macOS is showing its own window for it."
  public static let appleClick = "Click Install"
  /// Apple's window asks to Install, then shows its licence with an Agree button: both are named.
  public static let appleClickRest = 
    ", then Agree, in Apple's window. This usually takes 5 to 40 minutes, and Apple's window may look stuck. Talos carries on by itself."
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
  public static let readinessBody = "Talos needs your Claude account. Everything else is set up for you."
  public static let readinessStartHint = "Start lights up when Claude is ready."
  public static let rowClaude = "Claude"
  public static let rowPhone = "Phone"
  public static let rowFolder = "Folder"
  public static let rowChecking = "Checking\u{2026}"
  public static let rowInstalling = "Installing Claude on this Mac\u{2026}"
  public static let rowInstall = "Claude isn't on this Mac yet."
  public static let rowUpdate = "Claude on this Mac is out of date."
  public static let rowSignIn = "Sign in with your Claude account."
  public static let rowAttention = "Talos can't use this Claude account. It needs a paid Claude plan."
  public static let rowUnreadable = "Talos couldn't check Claude on this Mac."
  public static let rowReady = "Ready"
  public static func rowReadyPlan(_ plan: String) -> String { "Ready \u{B7} \(plan)" }
  public static let rowPhoneNext = "You connect your phone after Start."
  /// The same row when setup goes on without a server: nobody is promised a phone.
  public static let rowPhoneNoServer = "Needs a Talos server. You can add one later."
  public static let rowFolderAuto = "Your agent's folder is set up for you."
  public static let installButton = "Install Claude"
  public static let updateButton = "Update Claude"
  public static let startButton = "Start Talos"
  public static let installFailed = "Claude didn't install. Press Install Claude to try again."

  // 3b Starting Talos (the agent starts before any pairing is offered)
  public static let startTitle = "Starting Talos"
  public static let startBody = "Talos is starting your agent on this Mac. This takes a moment."
  public static let startConnecting = "Starting up\u{2026}"
  public static let startFailedTitle = "Talos couldn't start"
  public static let startAgain = "Start again"
  public static let copyDetails = "Copy details"
  public static let copiedDetails = "Copied"
  public static let sendThis = "Send this to whoever gave you Talos."
  public static let startStopped = "Talos stopped before it was ready."
  /// #1393: the button for an install refused because an older kit's helper is in the way, and the notice after one was replaced.
  public static let replaceHelper = "Replace the old background helper"
  public static let replacingHelper = "Replacing\u{2026}"
  public static let helperReplaced = SuperviseAgent.replacedLine
  public static let dismissNotice = "Dismiss"
  public static let startSlow = "Talos is taking too long to start."
  public static let startHeldSeal =
    "Talos is held: this copy of the app was changed after it was installed, so Talos won\u{2019}t run it. Delete Talos and download it again, then open the new copy."
  public static let startHeldSealRunning =
    "Talos is held: the app was replaced while it was open. Quit Talos and open it again."
  public static let startHeldOther =
    "Talos is held: it can\u{2019}t check that it is safe to start right now. Quit Talos and open it again. If this keeps happening, download Talos again."
  public static let startNoServer = "Talos started, but it can't reach your Talos server."
  public static let startNoStatus = "Talos started, but it can\u{2019}t tell yet whether it is connected."
  public static let startConnectionStopped = "Talos\u{2019}s connection to Claude stopped while it was starting."
  public static let startDidNotStart = "Talos didn\u{2019}t start."
  public static let startKeptStopping = "Talos kept stopping while it was starting, so it was stopped."
  public static let startNotStarted = "Talos couldn't be started."
  public static let startClosed = "Setup was closed before Talos finished starting."

  // 3c This Mac's own chat window
  public static let macTitle = "Connect this Mac"
  public static let macBody = "Talos is signing this Mac's chat window in. Check that the four words in the small Talos window are the same as the ones in the chat window, then press The words match."
  public static let macWorking = "Connecting this Mac\u{2026}"
  public static let macFailed = "Talos couldn't connect this Mac this time. Nothing was connected."
  /// Offered on the failed screen: the way out that goes on with this Mac alone.
  public static let setUpWithoutServer = "Set up without a server"
  public static let macClosed = "Setup was closed before this Mac was connected."
  public static let macNotSignedIn = "This Mac was confirmed, but its chat window didn't sign in. Try again."

  // 4a Phone
  public static let phoneTitle = "Use Talos on your phone?"
  public static let phoneBody = "Talk to your agent from anywhere, and answer it when it needs you."
  public static let phoneYes = "Yes, on my phone too"
  public static let phoneYesBody = "Your agent will help you connect your phone next. It works with iPhone and Android."
  public static let phoneNo = "Just this Mac for now"
  public static let phoneNoBody = "You can add your phone any time in \(MacSettingsText.phonePath)."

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
    "In the app, check the address and tap Add this Talos server. With the camera, tap the link that appears.", pairCheckWords,
  ]
  /// The steps beside the code, for the same ways to scan it as `pairHint`. nil: no code yet.
  public static func pairSteps(link: String?) -> [String] { link.map(takesApp) == true ? pairStepsApp : pairStepsCamera }
  public static let pairMatch = "The words match"
  public static let pairNoMatch = "They don't match"
  public static let pairFooter = "\u{201C}They don't match\u{201D} stops here and makes a new code: nothing is connected."
  public static let pairMaking = "Making a code for your phone\u{2026}"
  public static let pairConnecting = "Connecting your phone\u{2026}"
  public static let pairNoCode = "No code yet. Try again makes a new one."
  public static let pairNoAgent = "Talos isn't running on this Mac yet, so your phone can't be connected. Start it, then try again."
  public static let pairFailed = "Talos couldn't connect your phone this time. Nothing was connected."

  // Offline
  public static let offlineTitle = "You're offline"
  public static let offlineBody =
    "Talos needs the internet to finish downloading. Check your Wi-Fi; Talos carries on by itself as soon as you're back online."
  public static func offlinePaused(pct: Int) -> String { "Paused at \(pct)%" }
  public static let offlineSafe = "Nothing is lost"
  public static let offlineNote = "Talos checks again every few seconds. You can also try now."
  public static let offlineButton = "Try again now"
  /// A download that stopped for another reason: the one button is the same.
  public static let downloadStopped = "Talos couldn't finish downloading. Nothing is lost; press Try again now."

  // 5 Hello (Main's first message, sent by the agent in the app)
  public static let helloGreeting = [
    "Hi, I'm Talos. I'm running on this Mac, and your phone is connected, so you can reach me from either.",
    "You can start right away: just tell me what you'd like done. Whenever you have a minute, I can also:",
  ]
  public static let helloOffers = [
    "learn a few rules you'd like me to always follow,",
    "get to know how you like things (short answers or detailed ones, your working hours),",
    "ask for a permission only when a task needs it, never all at once.",
  ]
  public static let helloStatusConnected = "Your phone is connected"
  public static let helloStatusNoPhone = "Phone not connected"
  public static let helloAsk = "What should we do first?"
  public static let helloChips = ["Let's set up my rules", "What can you do?", "Later"]
  /// With no phone connected the first suggested reply is the phone.
  public static let helloChipsNoPhone = ["Connect my phone"] + helloChips

  // Advanced and the menu
  public static let menuSetUp = "Set up Talos\u{2026}"
  public static let menuUseFolder = "Use a folder I already have\u{2026}"
  public static let advancedTitle = "Use a folder I already have"

  /// Everything above that a screen can show, for the guard.
  public static var all: [String] {
    var s: [String] = [
      windowTitle, welcomeTitle, welcomeBody, getStarted, robotAlt, readyTitle, readyBody, readyDownloading, readyDownloaded, readyHome, readyChecking,
      readyFooter, continueButton, appleTitle, appleAsking, appleClick, appleClickRest, appleNoWindow, appleBehind, appleInstalling,
      appleInstallingLabel, appleWorking, appleWindowTitle, appleWindowText, appleWindowAgree, appleFooter, appleClosed, tryAgain, spaceTitle, spaceBody(have: 19_160_000_000), spaceHow, spaceAnyway, spaceFooter, signInTitle, signInBody,
      details, signInButton, signInNotYet, signInCouldNot, signInCodeSend, signInWaiting, signInNoBrowser, signInFooter, back, phoneTitle, phoneBody, phoneYes, phoneYesBody, phoneNo,
      phoneNoBody, pairTitle, pairScanLabel, pairPoint, pairPointApp, pairMatch, pairNoMatch, pairFooter, pairMaking, pairConnecting, pairNoCode, pairNoAgent, pairFailed,
      updatingTitle, updatingBody, offlineTitle, offlineBody, offlineSafe, offlineNote, offlineButton, downloadStopped, helloAsk, menuSetUp, menuUseFolder,
      advancedTitle, stepLabel(1), stepLabel(2), stepLabel(3), offlinePaused(pct: 62),
      startTitle, startBody, startConnecting, startFailedTitle, startAgain, copyDetails, copiedDetails, sendThis, startStopped, startSlow, replaceHelper, replacingHelper, helperReplaced, dismissNotice, startNoServer, startNoStatus,
      startConnectionStopped, startDidNotStart, startKeptStopping, startNotStarted, startClosed, macTitle, macBody, macWorking, macFailed, setUpWithoutServer, macClosed, macNotSignedIn,
      MacSettingsText.noRelayYet,
      readinessTitle, readinessBody, readinessStartHint, rowClaude, rowPhone, rowFolder, rowChecking, rowInstalling, rowInstall, rowUpdate,
      rowSignIn, rowAttention, rowUnreadable, rowReady, rowReadyPlan("Claude Max"), rowPhoneNext, rowPhoneNoServer, rowFolderAuto, installButton, updateButton, startButton, installFailed,
      helloStatusConnected, helloStatusNoPhone, readyDetail(pct: 62, secondsLeft: 70), readyDetail(pct: 62, secondsLeft: nil),
    ]
    s += PastChatsCopy.all + PermissionMode.allCases.map(welcomeMode)
    s += welcomeSteps + appleWindowButtons + pairStepsCamera + pairStepsApp + helloGreeting + helloOffers + helloChips + helloChipsNoPhone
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
