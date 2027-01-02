import AppKit
import Foundation
import TalosDesktopCore
import TalosSupervisor
import WebKit

/// The Talos web app in a normal window (DESKTOP-SPEC 5.1). The view is never torn down: closing the window orders it out,
/// so the page keeps its socket and its notifications. Thin by design: every screen is the web app; this file is glue.
@MainActor
final class WebController: NSObject, ObservableObject, WKNavigationDelegate, WKUIDelegate, NSWindowDelegate, NativeBridgeDelegate {
  static let shared = WebController()

  @Published private(set) var relay: RelayOrigin?
  @Published var offersAnotherServer = false {
    didSet {
      if offersAnotherServer != oldValue {
        updateFailureOverlay()
        tellAgentNow()
      }
    }
  }
  @Published private(set) var signedIn = false {
    didSet {
      if signedIn { refreshDevicePinned() }
      if !signedIn { companionGone(); PdfWindow.closeAll(); macSettings.pageGone(); overlays.end(.signedOut) }
      applyTerminal()
      applyShellPane()
    }
  }
  /// Whether this window's device is pinned on this Mac (`WebWindowPinned.swift`); nil: not known.
  @Published var devicePinned: Bool?
  @Published private(set) var needsYou = 0
  /// Every write that makes this false (a new document committing, a crashed or replaced web view, the watchdog) also drops
  /// the companion feed, so the pet never shows the last frame of a page that is gone.
  @Published private(set) var pageReady = false {
    didSet {
      if !pageReady {
        pageFeatures = []
        deliveringDrafts = nil
        failPendingAcks()
        onPageGone?()
        companionGone()
        // The room the page asked for belonged to the document that is gone; a new document asks again.
        terminalRect = nil; modalRect = nil; modalIsComposer = false; controlRects = []; applyModal()
        terminal.close()
        stopTerminalSessions()
        forgetShellPaneSlot(); macSettings.pageGone(); agentNowTold = nil
      }
    }
  }
  /// Remembered here too: the page says it only once it is ready, and a notification can come before that.
  @Published private(set) var hidePrivateDetails = UserDefaults.standard.bool(forKey: "hidePrivateDetails") {
    didSet {
      UserDefaults.standard.set(hidePrivateDetails, forKey: "hidePrivateDetails")
      if hidePrivateDetails != oldValue {
        shellPane.hidePrivateDetails = hidePrivateDetails
        TerminalWindowController.shared.privacyChanged()
      }
    }
  }
  @Published private(set) var threads: [WebToNative.Thread] = []
  /// What the page said it can do at `ready` (`companion/1` and the rest). Empty until the page is ready.
  private(set) var pageFeatures: [String] = []
  /// The companion's feed (DESKTOP-COMPANION-SPEC 7.1). A plain property and a callback, not `@Published`: `TalosApp` observes
  /// this controller, and a published feed would rebuild the menu bar scene on every frame. nil when the page is gone, signed
  /// out, silent for 90 s, a wake from sleep happened, a frame failed decoding, or the page does not have `companion/1`.
  var companionFeed: CompanionFeed? { companionGate.feed }
  /// Called on every change of `companionFeed`, including to nil. An equal frame does not call it.
  var onCompanionFeed: ((CompanionFeed?) -> Void)?
  /// The Talos window is the key window (Done must not fire while the owner is looking at the page).
  var windowIsKey: Bool { window?.isKeyWindow == true }
  /// The thread the window shows right now, by the page's own routing (`companion_state.viewing`; a card page counts as its
  /// thread), while the window is on screen. nil otherwise. Whether anyone is reading it is `windowIsKey`.
  var viewedThread: String? {
    guard let w = window, w.isVisible, w.isKeyWindow || w.occlusionState.contains(.visible) else { return nil }
    return companionFeed?.viewing
  }
  /// What the status list needs to know about the page (spec 4.2): down (not loaded or not signed in), an older page without
  /// `companion/1`, or ready for the feed.
  var companionPageStatus: CompanionPageStatus {
    guard pageReady, signedIn else { return .down }
    return pageFeatures.contains("companion/1") ? .ready : .noFeed
  }
  private var companionGate = CompanionFeedGate()
  private var staleTimer: Timer?
  private var wakeObserver: NSObjectProtocol?
  private var activeObserver: NSObjectProtocol?
  private var replyTracker = LastReplyTracker()
  private var replyDone: (@MainActor (LastReplyTracker.Outcome) -> Void)?
  /// The page's answer to a screenshot handed to it (`capture_ack`), and the document going away before it could answer.
  var onCaptureAck: ((_ req: String, _ ok: Bool, _ reason: String?) -> Void)?
  var onPageGone: (() -> Void)?
  var onPageReplaced: (() -> Void)?  // `ready` again after `replaceWebView`: the new page's sessionStorage, so its reply numbers, start over
  private var replaced = false  // `replaceWebView` ran and that `ready` has not come yet
  var onNotify: ((_ title: String, _ body: String, _ navigate: String, _ tag: String?) -> Void)?  // a native notification request from the page

  /// The agent terminal laid over the page's Terminal screen (`terminal_view`), and the room the page last asked for. The
  /// terminal shows only while the window is on screen and the page is signed in; the room is kept across a hidden window.
  let terminal = EmbeddedTerminal()

  private(set) var terminalRect: TerminalViewRect?
  var onModalKeepOut: ((CGRect?, Bool, [CGRect]) -> Void)?  // the page's open sheet on the screen, or nil, and its controls (WebWindowModal.swift)
  var modalRect: TerminalViewRect?; var modalIsComposer = false; var controlRects: [TerminalViewRect] = []  // the page's sheet, or (composer) its message box; its buttons and links
  /// The owner's own shell laid over the page's Terminal pane slot (`shell_pane`, WebWindowShellPane.swift), and the slot the
  /// page last asked for. The page places it; it cannot type into it, read it, or choose what it runs.
  private(set) lazy var shellPane: OwnerShellPane = {
    let pane = OwnerShellPane()
    pane.hidePrivateDetails = hidePrivateDetails
    return pane
  }()
  /// The one road for a pane Run into that shell (ShellRunChannel.swift, made in WebWindowShellPane.swift).
  private(set) lazy var runChannel = makeRunChannel()
  private(set) lazy var macSettings = makeMacSettingsDesk()  // one Settings: what the page asks of this Mac (MacSettingsBridge.swift)
  var agentNowHeight: Int? { didSet { if agentNowHeight != oldValue { tellAgentNow() } } }  // what "My agent now" needs in the page
  var agentNowTold: NativeToWeb?  // the last `mac_agent_now` this page got
  private(set) var offersMacSettings = false  // `WebPolicy.macSettings` is in the user agent of the page that is up
  var connectingThisMac = false  // the page connected this Mac and was not replaced since (`followAgentPlace`)
  let macPanel = MacSettingsPanel()  // the part of Settings this app draws over the page (MacSettingsPanel.swift)
  /// What this app lays over the whole window (MacOverlay.swift).
  private(set) lazy var overlays: MacOverlays = {
    let overlays = MacOverlays()
    overlays.onChange = { [weak self] in
      self?.applyTerminal()
      self?.applyShellPane()
      self?.applyModal()
    }
    return overlays
  }()
  var shellPaneSlot: (thread: String, rect: TerminalViewRect)?
  /// Set while this Mac is signing out or being forgotten, until the next document loads: the page that is on its way out is
  /// still alive and may say it is signed in and ask for a pane, and no shell may start for it.
  var shellPaneBarred = false
  /// What the Terminal screen's tabs read: the Terminals window's list, and what Resume does. Tests hand in their own.
  struct TerminalSessionSource {
    var snapshot: () -> (entries: [SwitcherEntry], workers: WorkersFile?)?
    var resume: (String) -> TerminalSessions.ResumeOutcome
    @MainActor static let live = TerminalSessionSource(
      snapshot: { TerminalWindowController.shared.switcherSnapshot() },
      resume: { SessionList.resumeOutcome(TerminalWindowController.shared.requestResume($0)) })
  }
  var terminalSessionSource = TerminalSessionSource.live
  /// The page tells us about its tabs only when it said it can read them (`terminal-tabs/1` in `ready`).
  static let tabsFeature = "terminal-tabs/1"
  var sessionsTimer: Timer?
  /// Choose… for a thread's folder: the Mac's open panel (replaced in tests, which show none) and whether one is up (WebWindowFolder.swift).
  var folderPanel: (FolderPanelSpec) -> String? = { WebController.runOpenPanel($0) }
  var pickingFolder = false
  var lastSessionsSent: [TerminalSessions.Item]?

  var window: NSWindow?
  var lookWatch: [NSKeyValueObservation] = []  // the page's colour and the Mac's look, for the title bar (WebWindowLook.swift)
  private(set) var webView: WKWebView?
  private var bridge: NativeBridge?
  private var activity: NSObjectProtocol?
  private let microphoneSleep = MicrophoneSleep()
  private var captureWatch: NSKeyValueObservation?
  /// Apart from `activity`, which only keeps a signed-in app out of App Nap. Idle display sleep alone is held off: the
  /// lid, the lock and putting the display to sleep by hand work as before.
  private let displayHold = DisplayHold {
    let held = ProcessInfo.processInfo.beginActivity(options: .idleDisplaySleepDisabled, reason: "Talos is listening")
    return { ProcessInfo.processInfo.endActivity(held) }
  }
  private var queued: [NativeToWeb] = []
  private var config: WKWebViewConfiguration?
  /// The last load failed (relay down at launch, network not up yet, web process gone): the window sits hidden for days,
  /// so it retries by itself and `show()` reloads at once.
  @Published private(set) var loadFailed = false {
    didSet { if loadFailed != oldValue { updateFailureOverlay(); applyMacSettings() } }
  }
  /// The server inside this app began anew and this window is on its way back in by itself (`OwnServerHost.windowComesBack`).
  /// It covers the page then, but never for long: a way in must not stay hidden when this one hangs.
  var mending = false {
    didSet {
      guard mending != oldValue else { return }
      updateFailureOverlay()
      mendingEnd?.cancel()
      mendingEnd = !mending ? nil : Task { [weak self] in
        try? await Task.sleep(for: .seconds(60))
        if !Task.isCancelled { self?.mending = false }
      }
    }
  }
  private var mendingEnd: Task<Void, Never>?
  private var failureOverlay: NSView?
  private var retryAttempt = 0
  private var retryTimer: Timer?
  private var watchdog: Timer?
  static let retryDelays: [TimeInterval] = [2, 5, 15, 30, 60]

  static let version: String = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "dev"
  /// The build number (`CFBundleVersion`), nil when the bundle has none (`swift run`).
  static let build: String? = Bundle.main.infoDictionary?["CFBundleVersion"] as? String

  /// Opens a link in the default browser. Tests replace it with a spy.
  var openExternal: (URL) -> Void = { NSWorkspace.shared.open($0) }

  // MARK: attachments (audit D13)

  /// Where a link that leaves the window goes. An attachment on the relay (`/media/:id`, a published page's `/p/<id>/download`) used to go to the default browser,
  /// which has no session and got a raw 401. The app downloads it itself, with the window's own sign-in, behind a save panel.
  /// Agent pages (`/media/:id/page`) and every other link still go to the browser.
  func routeExternal(_ u: URL) {
    // only what `ExternalURL` allows ever reaches the browser (the page's open_external is parsed there, but this is the one door)
    guard ExternalURL.parse(u.absoluteString) != nil else { return }
    guard let relay, let wv = webView,
      WebPolicy.isMediaFile(u, relay: relay) || WebPolicy.isPageDownload(u, relay: relay)
    else { return openExternal(u) }
    wv.startDownload(using: URLRequest(url: u)) { [weak self] d in d.delegate = self }
  }

  /// Asks where to save. Tests replace it with a fixed folder.
  var chooseDestination: (_ filename: String, _ done: @escaping @MainActor (URL?) -> Void) -> Void = { name, done in
    let p = NSSavePanel()
    p.nameFieldStringValue = name
    p.canCreateDirectories = true
    NSApp.activate(ignoringOtherApps: true)
    p.begin { r in
      let url = r == .OK ? p.url : nil
      Task { @MainActor in done(url) }
    }
  }
  /// A file that could not be saved is said out loud, never silent.
  var downloadProblem: (String) -> Void = { text in
    NSApp.activate(ignoringOtherApps: true)
    let a = NSAlert()
    a.messageText = "Couldn't save the file"
    a.informativeText = text
    a.runModal()
  }
  var downloadSaved: (URL) -> Void = { NSWorkspace.shared.activateFileViewerSelecting([$0]) }
  private var downloadTargets: [ObjectIdentifier: (part: URL, final: URL)] = [:]
  private var downloadDeclined: Set<ObjectIdentifier> = []

  var startLocalTalos: (() -> Void)?, openLocalSettings: (() -> Void)?, openLocalJoin: (() -> Void)?, signInToClaude: (() -> Void)?, openSetup: (() -> Void)?
  var claudeSignedOut: (() -> Bool)?
  var localChat: LocalChatWindow?
  var refreshRelay: (() -> RelayOrigin?)?
  /// The app itself brings the whole app back now, with no press: then its window never comes in front of another program.
  var swapsUnasked = false

  func configure(relay r: RelayOrigin?) {
    guard r != relay else { return }
    overlays.end(.serverChanged)
    let shownIn = SettingsCover.shared.view.window ?? macPanel.view.window ?? localChat?.window, chat = localChat, quiet = swapsUnasked && !NSApp.isActive
    let reveal = localChat?.window?.isVisible == true
    let chatWindow = chat?.window  // a chat window opened while a sheet is still up is a new one, and stays
    if r != nil, let words = localChat?.unsentWords() {
      Task {
        if let words = await words.value { carried = words }
        handOverWords()
      }
    }
    PdfWindow.closeAll(); macSettings.pageGone()
    if relay != nil, signedIn { setSignedIn(false) }  // the page there now is another server's: whoever waits for a sign-in waits for the new one
    offersAnotherServer = false
    relay = r
    devicePinned = nil
    if r == nil { displayHold.pageGone() }
    if let wv = webView, let r { wv.load(URLRequest(url: r.url)) }
    else if r != nil { prepare() }  // set after launch (Settings): the page must start loading now, not at the next Show Talos
    if let r { bridge?.relay = r }
    // The old window goes and the new one comes now, or, with a sheet open there (Join a server), once the sheet is gone.
    SettingsCover.shared.whenFree(shownIn) { [weak self] in
      guard let self else { return }
      let closeOldChat = { @MainActor in if let chatWindow, chat?.window === chatWindow { chatWindow.close() } }
      if !hasRelay {
        window?.orderOut(nil)
      } else if reveal {
        if quiet { prepare(); window?.orderBack(nil) } else { showUnlessSettingUp() }
      }
      SettingsCover.shared.follow()  // before the chat window goes: Settings over it moves to the new one
      if hasRelay { closeOldChat(); applyMacSettings() }
    }
  }

  /// Typed in the small chat and not sent: into the page's box once it is signed in. `taken` means they lie in its stored drafts; a page
  /// that goes before that leaves them here for the next one.
  private var carried: NativeToWeb?
  var deliveringDrafts: UUID?
  private func handOverWords() {
    guard let words = carried, pageReady, signedIn else { return }
    sendAcknowledged(words) { [weak self] in if $0 == .taken, self?.carried == words { self?.carried = nil } }
  }

  var hasRelay: Bool { relay != nil }

  /// The one Talos window there is now: the old Mac's note after a move, the window with the page, or the chat window without a server.
  var settingsWindow: NSWindow? { MovedAwayController.shared.window ?? (hasRelay ? window : localChat?.window) }

  var pageState: PageState { PageState.resolve(pageReady: pageReady, signedIn: signedIn, loadFailed: loadFailed) }

  /// Try now: reload at once instead of waiting for the next retry.
  func retryNow() {
    retryAttempt = 0
    reload()
  }

  /// A failed load used to leave a grey, blank window. The overlay says what is happening and offers Try now (audit D46).
  private func updateFailureOverlay() {
    failureOverlay?.removeFromSuperview()
    failureOverlay = nil
    guard loadFailed || mending, let host = webView else { return }
    let label = NSTextField(labelWithString: onOwnServer ? OwnServerCopy.mending : PageState.unreachableLine)
    label.font = .systemFont(ofSize: 15, weight: .medium)
    let button = NSButton(title: "Try now", target: self, action: #selector(retryNowClicked))
    button.isHidden = !loadFailed
    // Help cannot load from a server that is down, so the fixes that need no server are written here (PageState.outageHelp).
    let help = NSTextField(wrappingLabelWithString: onOwnServer ? "" : PageState.outageHelp.joined(separator: "\n\n"))
    help.font = .systemFont(ofSize: 13)
    help.textColor = .secondaryLabelColor
    help.isSelectable = true
    help.preferredMaxLayoutWidth = 420
    help.identifier = NSUserInterfaceItemIdentifier("outage-help")
    let stack = NSStackView(views: offersAnotherServer && loadFailed ? [serverHelp(), button] : [label, button, help])
    stack.orientation = .vertical
    stack.spacing = 12
    stack.translatesAutoresizingMaskIntoConstraints = false
    let box = NSVisualEffectView()
    box.material = .windowBackground
    box.blendingMode = .withinWindow
    box.state = .active
    box.translatesAutoresizingMaskIntoConstraints = false
    box.addSubview(stack)
    host.addSubview(box)
    NSLayoutConstraint.activate([
      box.leadingAnchor.constraint(equalTo: host.leadingAnchor), box.trailingAnchor.constraint(equalTo: host.trailingAnchor),
      box.topAnchor.constraint(equalTo: host.topAnchor), box.bottomAnchor.constraint(equalTo: host.bottomAnchor),
      stack.centerXAnchor.constraint(equalTo: box.centerXAnchor), stack.centerYAnchor.constraint(equalTo: box.centerYAnchor),
    ])
    failureOverlay = box
  }

  @objc private func retryNowClicked() { retryNow() }

  /// Tests: what the watchdog does to a page that stopped answering.
  func replaceWebViewForTest() { replaceWebView() }

  // MARK: window

  /// Builds the window and starts loading, without showing it, so the page's socket is up before anyone opens it.
  func prepare() {
    guard let relay, window == nil else { return }
    build(relay)
  }

  /// `behind` (Talos came back after a crash): behind the app in front, and no key the owner types lands here.
  func show(behind: Bool = false) {
    if MovedAwayController.shared.show() { return }
    guard let relay else { return showLocalChat() }
    if window == nil { build(relay) }
    if loadFailed { reload() }
    UserDefaults.standard.set(true, forKey: LaunchWindowGate.openKey)
    if behind {
      window?.orderBehindFrontApp()
      ActivationPolicyController.shared.refresh(activate: false)
    } else {
      NSApp.activate(ignoringOtherApps: true)
      window?.makeKeyAndOrderFront(nil)
    }
    displayHold.look()  // the page lived on while the window was hidden
    applyTerminal()
    applyShellPane()
    applyModal()  // the page keeps its DOM while hidden: a sheet still open there is still in the way
  }

  private func build(_ relay: RelayOrigin) {
    let cfg = WKWebViewConfiguration()
    cfg.websiteDataStore = .default()
    cfg.preferences.inactiveSchedulingPolicy = .none  // keep the socket and notifications alive while hidden
    offersMacSettings = MacSettingsBridge.agentRunsHere()
    cfg.applicationNameForUserAgent = WebPolicy.userAgentApplicationName(version: Self.version, agentRunsHere: offersMacSettings)
    let bridge = NativeBridge(relay: relay)
    bridge.delegate = self
    self.bridge = bridge
    cfg.userContentController.addScriptMessageHandler(bridge, contentWorld: .page, name: "talos")
    SyntheticInputGuard.install(in: cfg)
    FileCopy.install(in: cfg, gate: bridge) { [weak self] view, _ in
      self?.signedIn == true && self?.isCurrentView(view) == true
    }

    config = cfg
    let wv = makeWebView()
    webView = wv

    let w = WebNSWindow(
      contentRect: NSRect(x: 0, y: 0, width: 1120, height: 780),
      styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    w.title = "Talos"
    w.contentView = TalosContentView(page: wv)
    w.makeFirstResponder(wv)  // the container takes no keys: the page has the keyboard from the start
    w.isReleasedWhenClosed = false
    w.delegate = self
    w.intercept = { [weak self] e in self?.interceptKey(e) ?? false }
    wireInputStamps(w)
    w.tabbed = { [weak self] e in self?.overlays.tab(e) == true || self?.macPanel.tab(e) == true }
    macPanel.onLeave = { [weak self] e in self?.leaveMacPart(e) }
    w.center()
    w.setFrameAutosaveName("TalosWebWindow")
    w.contentMinSize = NSSize(width: 380, height: 400)  // the phone layout fits
    growToSmallestSize(w)
    window = w
    wv.load(URLRequest(url: relay.url))
    startWatchdog()
    // Timers don't count sleep, and a page that slept may have missed frames: after a wake the feed is gone until the next
    // frame. The notification posts on the workspace's center; on `NotificationCenter.default` it never arrives.
    wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
      forName: NSWorkspace.didWakeNotification, object: nil, queue: .main
    ) { [weak self] _ in
      Task { @MainActor in self?.companionGone() }
    }
    // He may have changed Talos in System Settings > Notifications and come back: tell the page again.
    activeObserver = NotificationCenter.default.addObserver(
      forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main
    ) { [weak self] _ in
      Task { @MainActor in self?.pushNotifyPermission() }
    }
    observeAppVisibilityForModal()
    watchSleep()
    displayHold.isActive = { [weak self] in self?.webView?.microphoneCaptureState == .active }
  }

  private func watchSleep() {
    microphoneSleep.isOpen = { [weak self] in self?.webView.map { $0.microphoneCaptureState != .none } ?? false }
    // Also with nothing open: the same call ends a permission question that is still on the screen.
    microphoneSleep.close = { [weak self] done in
      guard let wv = self?.webView else { return done() }
      wv.setMicrophoneCaptureState(.none) { done() }
    }
    microphoneSleep.replace = { [weak self] in
      self?.pageReady = false
      self?.replaceWebView()
    }
    microphoneSleep.watch(
      NSWorkspace.shared.notificationCenter,
      sleeps: [NSWorkspace.screensDidSleepNotification, NSWorkspace.willSleepNotification],
      wakes: [NSWorkspace.screensDidWakeNotification, NSWorkspace.didWakeNotification])
  }

  /// `contentMinSize` holds only while somebody drags: a window remembered smaller grows here, and stays whole on its screen.
  private func growToSmallestSize(_ w: NSWindow) {
    let least = w.frameRect(forContentRect: NSRect(origin: .zero, size: w.contentMinSize)).size
    let size = NSSize(width: max(w.frame.width, least.width), height: max(w.frame.height, least.height))
    guard size != w.frame.size else { return }
    var origin = NSPoint(x: w.frame.minX, y: w.frame.maxY - size.height)
    if let screen = w.screen ?? NSScreen.main { origin = CompanionPlacement.clamp(origin, size: size, in: screen.visibleFrame) }
    w.setFrame(NSRect(origin: origin, size: size), display: false)
  }

  /// Tells the page what macOS says about notifications (Settings > Notifications). Only to a page that has said `ready`.
  func pushNotifyPermission() {
    guard pageReady else { return }
    Notifier.shared.currentPermission { [weak self] p in
      guard let self, self.pageReady, let p else { return }
      self.deliver(.notifyPermission(p))
    }
  }

  private func makeWebView() -> WKWebView {
    let wv = TalosPageView(frame: .zero, configuration: config ?? WKWebViewConfiguration())
    wv.navigationDelegate = self
    wv.uiDelegate = self
    wv.allowsBackForwardNavigationGestures = true
    wv.setValue(false, forKey: "drawsBackground")
    captureWatch = wv.observe(\.microphoneCaptureState) { [weak self] view, _ in
      MainActor.assumeIsolated {
        self?.microphoneSleep.changed()
        self?.displayHold.microphone(active: view.microphoneCaptureState == .active)
      }
    }
    followLook(of: wv)
    return wv
  }

  /// A web process that stopped answering can't be reloaded in place (OBSERVED: the load never starts), so the view is
  /// replaced: a new view on the same configuration and data store gets a fresh web process, and the old view is retired
  /// (#1868: a released view's process can linger for good, holding hundreds of MB beside the new one).
  private func replaceWebView(at address: URL? = nil) {
    guard let relay, let w = window else { return }
    let fresh = makeWebView()
    displayHold.pageGone()
    overlays.end(.navigated)
    if let container = w.contentView as? TalosContentView { container.page = fresh } else { w.contentView = fresh }
    if let old = webView { retireWebView(old) }
    webView = fresh
    pageReady = false
    replaced = true
    failureOverlay = nil
    updateFailureOverlay()
    fresh.load(URLRequest(url: address ?? relay.url))
  }

  /// A new view whose user agent offers the settings of this Mac, or no longer does (`followAgentPlace`).
  func offerMacSettings(_ on: Bool) {
    guard let config, window != nil else { return }
    offersMacSettings = on
    config.applicationNameForUserAgent = WebPolicy.userAgentApplicationName(version: Self.version, agentRunsHere: on)
    replaceWebView(at: webView?.url.flatMap { u in relay.flatMap { WebPolicy.decide(u, relay: $0) == .allow ? u : nil } })
  }

  /// Ends a replaced view: its page, its delegates and its web process. Tests swap it for a recorder.
  var retireWebView: (WKWebView) -> Void = { $0.retire() }
  /// The clock the hang check waits on; tests make it instant.
  var hangSleep: @MainActor (Duration) async -> Void = { try? await Task.sleep(for: $0) }

  /// A web-content crash while the window is hidden can go unannounced (OBSERVED: no delegate call reaches us, and a
  /// pending script never answers). So every 1.5 s, when nothing is loading and no check is running, the app starts a hang
  /// check (`PageHangJudge`: two probes 8 s apart, so a busy page that answers late is left alone). A healthy page answers
  /// in milliseconds and frees the next tick; only a page silent for 18 s is replaced, so a dead one goes in about 19.5 s
  /// (28 s while nobody is at Talos: it is asked every 10 s then).
  private func startWatchdog() {
    watchdog?.invalidate()
    watchdog = Timer.paced(every: 1.5, idle: 10, mode: .default) { [weak self] in self?.heartbeat() }
  }

  private var beatInFlight = false

  private func heartbeat() {
    guard let wv = webView, !wv.isLoading, !beatInFlight else { return }
    beatInFlight = true
    Task { @MainActor [weak self] in await self?.judgeHang(of: wv) }
  }

  private func judgeHang(of wv: WKWebView) async {
    let hung = await PageHangJudge.isHung(
      send: { answered in wv.evaluateJavaScript("1") { _, _ in MainActor.assumeIsolated { answered() } } },
      sleep: hangSleep)
    beatInFlight = false
    guard hung, webView === wv else { return }  // a view replaced meanwhile is not judged by the old answer
    pageReady = false
    loadFailed = Self.noted("page did not answer", first: !loadFailed)
    overlays.end(.died)
    replaceWebView()
  }

  func isCurrentView(_ v: WKWebView?) -> Bool { v != nil && v === webView }  // a retired page must not set pageReady/signedIn
  func heartbeatForTest() async { if let wv = webView { await judgeHang(of: wv) } }

  /// Closing only hides the window; the page keeps running.
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    terminal.close()  // a hidden window keeps no tmux viewer; `show()` brings it back
    shellPane.hide()  // the shells keep running; `show()` lays the pane back
    displayHold.pageGone()
    sender.orderOut(nil)
    overlays.end(.hidden)
    UserDefaults.standard.set(false, forKey: LaunchWindowGate.openKey)
    // willClose never posts for a window that only hides, so the Dock icon is told here (a hidden window does not count).
    ActivationPolicyController.shared.refresh(excluding: sender)
    applyModal()
    return false
  }

  // MARK: agent terminal

  /// Tests: a web view that is in no window, and whether the window counts as on screen.
  var windowVisibleForTest: Bool?
  func useWebViewForTest(_ wv: WKWebView, windowVisible: Bool, window w: NSWindow? = nil) {
    webView = wv
    windowVisibleForTest = windowVisible
    if let w { window = w }
    (window as? WebNSWindow)?.intercept = { [weak self] e in self?.interceptKey(e) ?? false }
    if let w = window as? WebNSWindow { wireInputStamps(w) }
  }

  /// Lays the terminal over the room the page asked for, or takes it away: nothing asked, the window is hidden, the page is
  /// not signed in, or what is left of the room inside the window is too small.
  func applyTerminal() {
    if !signedIn { stopTerminalSessions() }
    guard !macPanel.isShown, !overlays.isShown, let wv = webView,
      let frame = TerminalViewRect.placement(
        asked: terminalRect, pageReady: pageReady, signedIn: signedIn,
        windowVisible: windowVisibleForTest ?? (window?.isVisible == true), in: wv.bounds.size, flipped: wv.isFlipped,
        minimum: EmbeddedTerminal.minimumSize)
    else { return terminal.close() }
    terminal.show(in: wv, frame: frame)
  }

  // MARK: native -> page

  /// Sends now when the page has said `ready`; otherwise holds the message and sends it once, when the page is ready.
  func sendWhenReady(_ m: NativeToWeb, reveal: Bool = true) {
    if case .navigate = m {  // the person asked for a page
      MacAskPanel.shared.end()
      SettingsCover.shared.leave()
    }
    if pageReady { deliver(m) } else { queued.append(m) }
    if reveal { show() }
  }

  /// Whether he delivers replies himself (`companion_replies`): kept here so every new document hears it after its `ready`.
  private(set) var companionReplies = false
  private var companionRepliesEpoch = 0
  func setCompanionReplies(_ on: Bool, shown: [HeldReply] = [], epoch: Int = 0) {
    guard on != companionReplies || !shown.isEmpty || (on && epoch != companionRepliesEpoch) else { return }
    companionReplies = on
    companionRepliesEpoch = epoch
    if pageReady { deliver(.companionReplies(on: on, shown: shown, epoch: on ? epoch : nil)) }
  }

  /// Tests: also records what the page sent after the gate.
  var testHook: ((WebToNative) -> Void)?

  /// What the page said to a message that was handed to it.
  /// - taken: the page accepted it (and, for a page that does work first, finished it).
  /// - notTaken: the page refused it, threw, has no receiver, or answered anything but a real `true`. Nothing was kept.
  /// - lost: the page went away before it answered. It may or may not have kept the message.
  enum AckOutcome: Equatable { case taken, notTaken, lost }

  /// Hands a message to the page now and reports what it answered. No queueing: a page that isn't ready, or a message the page's
  /// own rules refuse (not signed in), is `.notTaken`. The page is asked through `receiveAck` when it has it; an older page has
  /// only `receive`, a plain boolean.
  func sendAcknowledged(_ m: NativeToWeb, completion: @escaping @MainActor (AckOutcome) -> Void) {
    guard pageReady, let wv = webView, let js = m.acknowledgedJavascript() else { return completion(.notTaken) }
    let id = UUID()
    pendingAcks[id] = completion
    wv.callAsyncJavaScript(js, arguments: [:], in: nil, in: .page) { [weak self] outcome in
      let answer = Self.ackOutcome(outcome)
      Task { @MainActor in self?.finishAck(id, answer) }
    }
  }

  /// What a script's answer means. `as? Bool` also accepts the number 1; only a real JavaScript `true` is the page saying it took
  /// the message. An error from WebKit that says the page is gone is `lost` (the message may have been saved), any other is not
  /// taken. The controller also ends pending acks as `lost` when it learns the page went away (`failPendingAcks`); this is the
  /// other route, for an error WebKit raises on the script itself. Without it that error would read as `notTaken`.
  nonisolated static func ackOutcome(_ outcome: Result<Any, Error>) -> AckOutcome {
    switch outcome {
    case .success(let result):
      if let n = result as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID(), n.boolValue { return .taken }
      return .notTaken
    case .failure(let error):
      return pageWentAway(error) ? .lost : .notTaken
    }
  }

  /// WebKit's own errors for a script that can never answer because its page is gone.
  private nonisolated static func pageWentAway(_ error: Error) -> Bool {
    let e = error as NSError
    guard e.domain == WKError.errorDomain else { return false }
    return [WKError.Code.webContentProcessTerminated.rawValue, WKError.Code.webViewInvalidated.rawValue].contains(e.code)
  }

  private var pendingAcks: [UUID: @MainActor (AckOutcome) -> Void] = [:]
  var waitsForPage: Bool { !pendingAcks.isEmpty }

  private func finishAck(_ id: UUID, _ answer: AckOutcome) {
    pendingAcks.removeValue(forKey: id)?(answer)
  }

  private func failPendingAcks() {
    let all = pendingAcks
    pendingAcks = [:]
    for done in all.values { done(.lost) }
  }

  /// Tests: every message handed to the page, as the page would receive it.
  var deliveredForTest: ((NativeToWeb) -> Void)?

  /// False when nothing was handed over: the message fails the page's own rules, or there is no page.
  @discardableResult
  func deliver(_ m: NativeToWeb) -> Bool {
    guard let js = m.javascript(), let wv = webView else { return false }
    deliveredForTest?(m)
    wv.evaluateJavaScript(js, completionHandler: nil)  // main frame only: a frame never sees talosNative
    return true
  }

  // MARK: page -> native

  /// Only the isolated click handler calls this. The one-time link stays between Chronos and the default browser.
  func openScheduleControl(_ message: WKScriptMessage) {
    guard let opening = schedules(["open"], for: message) else { return }
    Task {
      if !(await opening.value), let window {
        let alert = NSAlert()
        alert.messageText = "Couldn’t open the control page."
        alert.informativeText = "If you installed Chronos yourself, open its page the way you always do."
        _ = await alert.beginSheetModal(for: window)
      }
    }
  }

  /// Run now, Pause or Resume of a job that runs a command: the isolated click handler calls this with a press the window has just spent.
  func scheduledJob(_ job: ScheduledJobPress, _ message: WKScriptMessage, done: @escaping @MainActor @Sendable (Bool) -> Void) {
    guard let doing = schedules([job.act.rawValue, job.id], for: message) else { return done(false) }
    Task { done(await doing.value) }
  }

  /// `talos-app schedules …` for a press on the Schedules page of this window. Nil: not that page, or this Mac runs no agent.
  private func schedules(_ arguments: [String], for message: WKScriptMessage) -> Task<Bool, Never>? {
    guard isCurrentView(message.webView), bridge?.accept(message.frameInfo, mainFrameURL: webView?.url) == true,
      let path = webView?.url?.path, path == "/schedules" || path.hasPrefix("/schedules/"), pageHasMacSettings, !shellPaneBarred, windowIsKey,
      let model = SupervisorController.current, model.configured else { return nil }
    let config = model.configNow, home = model.workersHome
    return Task.detached {
      guard let cli = TalosAppCLI.resolve(config: config) else { return false }
      return SuperviseAgentRunner.run(arguments: ["schedules"] + arguments, command: cli.command, env: cli.env, home: home, timeout: 25).ok
    }
  }

  func nativeMessage(_ m: WebToNative) {
    testHook?(m)
    switch m {
    case .ready(let signedIn, let features):
      pageFeatures = features
      hidePrivateDetails = features.contains("hide-private-details/1")
      if pageReady, self.signedIn == signedIn {
        offerServerDrafts()
        break
      }
      pageReady = true
      if replaced { replaced = false; onPageReplaced?() }
      setSignedIn(signedIn)  // also lays the terminal out
      handOverWords()
      if followAgentPlace(atStart: true) { break }  // what waits for the page waits for the new one
      offerServerDrafts()
      if terminalRect != nil { startTerminalSessions() }
      let pending = queued
      queued = []
      for q in pending { deliver(q) }
      pushNotifyPermission()
      agentNowTold = nil
      tellAgentNow()
      applyLook()
      if companionReplies { deliver(.companionReplies(on: true, shown: [], epoch: companionRepliesEpoch)) }  // a reloaded page starts at off: tell it again
    case .badge(let n): needsYou = n
    case .macJoinSheet:
      guard pageHasMacSettings, !shellPaneBarred, windowIsKey, offersAnotherServer,
        pageFeatures.contains(MacSettingsGate.serverFeature), (window as? WebNSWindow)?.takeJoinPress() == true  // a person's own press on that button
      else { return }
      openLocalJoin?()
    case .threads(let t): threads = t
    case .openExternal(let u): routeExternal(u)
    case .notify(let title, let body, let navigate, let tag):
      if window?.isKeyWindow != true { onNotify?(title, body, navigate, tag) }
    case .haptic, .pairStatus: break
    case .companionState(let f):
      // Only a signed-in page that advertised `companion/1` feeds the pet; anything else is ignored. `pageFeatures` is empty
      // until the page's `ready` and again as soon as a new document commits, so this also drops a frame that arrives
      // before `ready` or from the document that was just replaced.
      guard signedIn, pageFeatures.contains("companion/1") else { break }
      if companionGate.accept(f, at: .now) { onCompanionFeed?(f) }
      armCompanionStale()
    case .companionInvalid: companionGone()
    case .companionReply(let r):
      if let outcome = replyTracker.accept(r) { completeReply(outcome) }  // not the current request: dropped
    case .terminalView(let r, let session):
      terminalRect = r
      terminal.select(session)
      // A null room is "no terminal to show now" (a panel stands there, or a dialog is open): the screen is still open and its
      // list must keep following the sessions. Only `terminal_leave` stops the timer.
      startTerminalSessions()
      applyTerminal()
    case .terminalLeave: pauseTerminalSessions()
    case .modalView(let r, let composer): modalRect = r; modalIsComposer = composer; applyModal()
    case .shellPane(let thread, let rect): shellPaneAsked(thread: thread, rect: rect)
    case .shellPaneClose(let thread):
      guard signedIn, !shellPaneBarred else { break }  // like `companionState`: a signed-out page, or one past a sign-out, closes nothing
      shellPaneClosed(thread: thread)
    case .runWitness(let thread, let id, let sha):
      guard signedIn, !shellPaneBarred else { break }
      runChannel.witness(threadId: thread, clientMsgId: id, scriptSha256: sha)
    case .terminalResume(let id): terminalResume(id)
    case .pickFolder(let req, let start): pickFolder(req: req, start: start)
    case .droppedFolder(let req): droppedFolder(req: req)
    case .captureAck(let req, let ok, let reason): onCaptureAck?(req, ok, reason)
    case .newPairCode: newPairCodeAsked()
    case .phoneQuestion(let connect): phoneQuestionAnswered(connect: connect)
    case .controlsView(let rects): controlRects = rects; applyModal()
    case .macSettingsGet:
      SettingsRouter.pageShowed()
      macSettingsAsked()
    case .macSettingsSet(let req, let key, let value): macSettings.set(req: req, key: key, value: value)
    case .macSettingsOpen(let section, let rect, let look, let row, let enter):
      if rect != nil { SettingsRouter.pageShowed() }
      macSettings.open(section, rect: rect, look: look, row: row, enter: enter)
    }
  }

  // MARK: companion feed

  /// Drops the feed, the stale timer and any reply request in flight. Safe to call at any time.
  func companionGone() {
    staleTimer?.invalidate()
    staleTimer = nil
    if companionGate.clear() { onCompanionFeed?(nil) }
    if replyTracker.cancel() != nil { completeReply(.unavailable) }
  }

  /// One timer, re-armed by each frame: the feed goes after 90 s of silence. `at` is a test seam.
  private func armCompanionStale() {
    staleTimer?.invalidate()
    staleTimer = nil
    guard let left = companionGate.untilStale(at: .now) else { return }
    let seconds = Double(left.components.seconds) + Double(left.components.attoseconds) / 1e18
    staleTimer = Timer.scheduledTimer(withTimeInterval: max(0.05, seconds), repeats: false) { [weak self] _ in
      Task { @MainActor in self?.checkCompanionStale() }
    }
  }

  func checkCompanionStale(at now: ContinuousClock.Instant = .now) {
    if companionGate.expireIfStale(at: now) {
      staleTimer?.invalidate()
      staleTimer = nil
      onCompanionFeed?(nil)
    } else {
      armCompanionStale()
    }
  }

  /// Asks the page for the newest agent reply in a thread, as plain text. Called on a click only. The outcome comes once:
  /// the text, nothing to show, no answer in 3 s, the page can't be asked (not ready, not signed in, no `companion/1`,
  /// refused, or it went away), or a newer click replaced this one.
  func requestLastReply(thread: String, completion: @escaping @MainActor (LastReplyTracker.Outcome) -> Void) {
    // A thread id the page would refuse never leaves: `NativeToWeb.validated` makes no script for it, so `sendAcknowledged`
    // answers false and the request ends as unavailable.
    guard pageReady, signedIn, pageFeatures.contains("companion/1") else { return completion(.unavailable) }
    let (req, old) = replyTracker.begin(thread: thread)
    if old != nil { completeReply(.superseded) }
    replyDone = completion
    sendAcknowledged(.companionReplyRequest(req: req, threadId: thread)) { [weak self] ack in
      if ack != .taken { self?.finishReply(req: req, .unavailable) }
    }
    Task { @MainActor [weak self] in
      try? await Task.sleep(for: LastReplyTracker.timeout)
      self?.finishReply(req: req, .timedOut)
    }
  }

  /// The reply card closed: nobody is waiting for this answer any more.
  func cancelLastReply() {
    if replyTracker.cancel() != nil { completeReply(.superseded) }
  }

  private func finishReply(req: String, _ outcome: LastReplyTracker.Outcome) {
    if replyTracker.expire(req: req) { completeReply(outcome) }
  }

  private func completeReply(_ outcome: LastReplyTracker.Outcome) {
    let done = replyDone
    replyDone = nil
    done?(outcome)
  }

  private func setSignedIn(_ v: Bool) {
    signedIn = v
    mending = !v && onOwnServer && OwnServerHost.shared.windowComesBack
    // Signed in: keep the app out of idle App Nap so the socket and notifications stay live.
    if v, activity == nil {
      activity = ProcessInfo.processInfo.beginActivity(options: [.userInitiatedAllowingIdleSystemSleep], reason: "Talos is signed in")
    } else if !v, let a = activity {
      ProcessInfo.processInfo.endActivity(a)
      activity = nil
    }
  }

  // MARK: navigation policy

  func webView(
    _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
  ) {
    guard let relay, let url = navigationAction.request.url else { return decisionHandler(.cancel) }
    let main = navigationAction.targetFrame?.isMainFrame ?? true
    // inside a frame another host is never opened by a navigation WebKit cannot show to be the owner's own click (no public flag says so)
    let d = main ? WebPolicy.decide(url, relay: relay) : WebPolicy.decideSubframe(url, relay: relay)
    switch d {
    case .allow: decisionHandler(.allow)
    case .openExternally(let u):
      routeExternal(u)
      decisionHandler(.cancel)
    case .deny: decisionHandler(.cancel)
    }
  }

  /// A relay that is down still answers through its host's edge (Railway: 502/503), and WebKit commits that error page as a
  /// normal load, so no failure was ever reported and the window sat on "Connecting" (audit D46). A main-frame 5xx is a
  /// failed load: cancel it and take the same retry path as a refused connection. An empty answer (204) would be committed as a blank
  /// page that never says `ready`: cancelled too. A page that is up stays; without one, or during a retry, it is a failed load.
  func webView(
    _ webView: WKWebView, decidePolicyFor navigationResponse: WKNavigationResponse,
    decisionHandler: @escaping @MainActor @Sendable (WKNavigationResponsePolicy) -> Void
  ) {
    let status = navigationResponse.isForMainFrame ? (navigationResponse.response as? HTTPURLResponse)?.statusCode : nil
    let empty = PageState.isEmptyAnswer(status: status)
    let missing = status == 404 && navigationResponse.response.url == relay?.url
    if missing || PageState.isServerDown(status: status) || (empty && (!pageReady || loadFailed)) { noteServerDown(status) }
    decisionHandler(missing || empty || PageState.isServerDown(status: status) ? .cancel : .allow)
  }

  private func noteServerDown(_ status: Int?) { retryAfterFailure("HTTP \(status ?? -1)") }

  private func retryAfterFailure(_ cause: String) {
    loadFailed = Self.noted(cause, first: retryAttempt == 0)
    let delay = Self.retryDelays[min(retryAttempt, Self.retryDelays.count - 1)]
    retryAttempt += 1
    scheduleRetry(after: delay)
  }

  /// A new document has not said `ready` yet. Cleared only once the new document commits: a navigation that never commits
  /// (a cancelled 204, a dropped connection) leaves the old page up and ready, and must not strand the next message.
  func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
    pageReady = false
    overlays.end(.navigated)
    shellPaneBarred = false  // a new document: the page that was signed out is gone
    loadFailed = false
    retryAttempt = 0
    retryTimer?.invalidate()
  }

  func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    loadFailed = false
    retryAttempt = 0
  }

  func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    noteLoadFailure(error)
  }

  func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    noteLoadFailure(error)
  }

  /// WebKit reloads a crashed page only while the view is visible; a hidden window would stay blank until someone opened it.
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    displayHold.pageGone()
    pageReady = false
    overlays.end(.died)
    loadFailed = Self.noted("page process ended", first: !loadFailed)
    scheduleRetry(after: 1)
  }

  private func noteLoadFailure(_ error: Error) {
    let e = error as NSError
    if e.code == NSURLErrorCancelled { return }  // our own policy cancelled it (an external link), not a failure
    if e.domain == "WebKitErrorDomain", e.code == 102 { return }  // frame load interrupted by a policy change
    retryAfterFailure("\(e.domain) \(e.code)")
  }

  private func scheduleRetry(after delay: TimeInterval) {
    retryTimer?.invalidate()
    retryTimer = Timer.scheduledTimer(withTimeInterval: delay, repeats: false) { [weak self] _ in
      Task { @MainActor in self?.reload() }
    }
  }

  /// A reload the owner asked for replaces the retry schedule (View > Reload, `WebWindowReload.swift`).
  func cancelRetries() {
    retryTimer?.invalidate()
    retryAttempt = 0
  }

  private func reload() {
    guard let relay, let wv = webView else { return }
    retryTimer?.invalidate()
    wv.load(URLRequest(url: relay.url))
  }

  /// target=_blank / window.open: a PDF opens in its own window (`PdfWindow`); any other link goes through the same policy, in the browser.
  func webView(
    _ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    if let relay, let url = navigationAction.request.url, !PdfWindow.takes(url, relay: relay, owner: self) {
      switch WebPolicy.decide(url, relay: relay) {
      case .allow: webView.load(navigationAction.request)
      case .openExternally(let u): routeExternal(u)
      case .deny: break
      }
    }
    return nil
  }

  /// Only the main Hands-free document can ask the owner for the microphone. Never grant it silently.
  func webView(
    _ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo,
    type: WKMediaCaptureType, decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void
  ) {
    guard type == .microphone, frame.isMainFrame, isCurrentView(webView), let relay, let url = webView.url,
      relay.contains(url), url.path(percentEncoded: true) == "/hands-free",
      relay.matches(scheme: origin.protocol, host: origin.host, port: origin.port == 0 ? nil : origin.port),
      bridge?.accept(frame, mainFrameURL: url) == true
    else { return decisionHandler(.deny) }
    microphoneSleep.asked()
    decisionHandler(.prompt)
  }

  /// File attachments in the composer.
  func webView(
    _ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable ([URL]?) -> Void
  ) {
    let (several, folders) = (parameters.allowsMultipleSelection, parameters.allowsDirectories)
    overlays.whenClear { clear in
      guard clear else { return completionHandler(nil) }
      let p = NSOpenPanel()
      p.allowsMultipleSelection = several
      p.canChooseDirectories = folders
      p.begin { r in completionHandler(r == .OK ? p.urls : nil) }
    }
  }

  func webView(
    _ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable (Bool) -> Void
  ) {
    if overlays.isShown { return completionHandler(false) }
    let a = NSAlert()
    a.messageText = String(message.prefix(500))
    a.addButton(withTitle: "OK")
    a.addButton(withTitle: "Cancel")
    completionHandler(a.runModal() == .alertFirstButtonReturn)
  }

  func webView(
    _ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo,
    completionHandler: @escaping @MainActor @Sendable () -> Void
  ) {
    if overlays.isShown { return completionHandler() }
    let a = NSAlert()
    a.messageText = String(message.prefix(500))
    a.runModal()
    completionHandler()
  }

  // MARK: sign out / forget

  /// Sign out keeps the device key (IndexedDB): the next sign-in needs a new setup code but no re-pair (5.2 step 5).
  func signOut() async {
    guard let relay, let wv = webView else { return }
    // The terminal goes first: it sits over the page, and nothing of the session may stay on screen while the logout runs.
    // Signed out at once as well, or a `terminal_view` the page sends during the logout would open it again.
    terminalRect = nil
    endShellPanes()  // the owner signed this Mac out: the shells end with the session, and none starts until the next page
    setSignedIn(false)
    // End the session on the relay first (through the page, which carries the cookie and the CSRF rules), so the session
    // row doesn't live on until its TTL and an in-flight response can't put the cookie back; the local delete is the fallback.
    // The page then empties what it kept of the chats and takes its mark away (session.ts). A page that is replaced in the middle of that
    // can leave a write open in WebKit that nothing gets past until the app is quit, so the new one waits for it, up to a limit.
    let logout = """
      const owed = 'talos-app:wipe-pending'
      try { localStorage.setItem(owed, 'all') } catch (e) {}
      const mark = () => { try { return localStorage.getItem(owed) } catch (e) { return null } }
      const limit = new Promise((r) => setTimeout(r, 10000))
      const leave = (async () => {
        try { await fetch('/api/auth/logout', { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json', 'x-talos-csrf': '1' }, body: '{}' }) } catch (e) {}
        for (let i = 0; up && mark() && i < 50; i++) await new Promise((r) => setTimeout(r, 100))
      })()
      await Promise.race([leave, limit])
      return true
      """
    _ = try? await wv.callAsyncJavaScript(logout, arguments: ["up": pageReady], contentWorld: .page)
    let store = wv.configuration.websiteDataStore
    let cookies = await store.httpCookieStore.allCookies()
    for c in cookies where Self.cookie(c, belongsTo: relay) { await store.httpCookieStore.deleteCookie(c) }
    endShellPanes()  // again: whatever the outgoing page did while the logout ran
    setSignedIn(false)
    wv.load(URLRequest(url: relay.url))
  }

  /// The device id this web view signed in as, from the relay's own `/api/me` (the same-origin page already holds the
  /// cookie). nil when signed out or the page can't say.
  func thisDeviceId() async -> String? {
    guard let wv = webView else { return nil }
    let js = "try { const r = await fetch('/api/me', { credentials: 'include' }); if (!r.ok) return null; const j = await r.json(); return typeof j.device_id === 'string' ? j.device_id : null } catch (e) { return null }"
    guard let id = (try? await wv.callAsyncJavaScript(js, contentWorld: .page)) as? String, DevicesList.isDeviceId(id) else { return nil }
    return id
  }

  /// Whether the server lists this device as connected, asked by the signed-in page. false: not yet, or no answer (the server can't be
  /// reached, the page reloads or hangs). nil only when the server says this window is signed out, so its answer says nothing.
  func serverHasPinned(_ id: String) async -> Bool? {
    let js = """
      try {
        const r = await fetch('/api/devices', { credentials: 'include', signal: AbortSignal.timeout(5000) })
        if (r.status === 401 || r.status === 403) return null
        return r.ok && (await r.json()).some((d) => d.id === id && d.pinned === true && !d.revoked)
      } catch (e) { return false }
      """
    guard let wv = webView else { return false }
    let (answers, answer) = AsyncStream.makeStream(of: Bool?.self)
    Task { @MainActor in
      do { answer.yield(try await wv.callAsyncJavaScript(js, arguments: ["id": id], contentWorld: .page) as? Bool) } catch { answer.yield(false) }
    }
    // a page that hangs never answers, and the script's own limit hangs with it
    let limit = Task {
      try? await Task.sleep(nanoseconds: 8_000_000_000)
      answer.yield(false)
    }
    defer { limit.cancel() }
    for await a in answers { return a }
    return false
  }

  /// Wipes every kind of site data for the relay host, cookies and IndexedDB included.
  func wipeSiteData() async {
    deliveringDrafts = nil
    if let home = localChat?.home { await ServerDraftFile.store.clear(home: home) }
    guard let relay, let wv = webView else { return }
    let store = wv.configuration.websiteDataStore
    let types = WKWebsiteDataStore.allWebsiteDataTypes()
    let records = await store.dataRecords(ofTypes: types)
    let mine = records.filter { r in
      let d = r.displayName.lowercased()
      return d == relay.host || relay.host.hasSuffix("." + d) || d.hasSuffix("." + relay.host)
    }
    await store.removeData(ofTypes: types, for: mine)
    endShellPanes()  // this Mac was forgotten: the shells end with its sign-in
    setSignedIn(false)
    wv.load(URLRequest(url: relay.url))
  }

  static func cookie(_ c: HTTPCookie, belongsTo relay: RelayOrigin) -> Bool {
    let d = c.domain.hasPrefix(".") ? String(c.domain.dropFirst()) : c.domain
    return d.lowercased() == relay.host
  }
}

extension WebController {
  /// "Forget this Mac" (DESKTOP-SPEC 5.2 step 5): revoke the device THIS window signed in as, by its id, with the Mac's own
  /// CLI, then wipe the relay's site data (cookies, IndexedDB, the device key). The name "Mac app" is device-supplied text
  /// and several devices can share it (a dev build beside the installed app), so it is never the key; if the page can't
  /// say which device it is, the owner is asked before every pinned "Mac app" is revoked. The wipe happens only after the
  /// revoke worked, and the result says what really happened.
  func forgetThisMac(config: DesktopConfig) {
    guard RemoveTalos.alert(MacWords.disconnectTitle, MacWords.disconnectBody, [MacWords.disconnectButton, "Cancel"]).runModal() == .alertFirstButtonReturn
    else { return }
    Task {
      let id = await self.thisDeviceId()
      let outcome = await Task.detached { Self.revoke(config: config, id: id) }.value
      var note = outcome.note
      var failed = outcome.kind == .failed
      var wipe = outcome.ok
      if outcome.kind == .needsName {
        let ask = RemoveTalos.alert(MacWords.disconnectAllTitle, MacWords.disconnectAllBody, [MacWords.disconnectAllButton, "Cancel"])
        if ask.runModal() == .alertFirstButtonReturn {
          let byName = await Task.detached { Self.revokeByName(config: config) }.value
          note = byName.note
          failed = byName.kind == .failed
          wipe = byName.wipe
        } else {
          note = "Nothing was disconnected and nothing was deleted."
          wipe = false
        }
      }
      if wipe { await self.wipeSiteData() }
      let done = NSAlert()
      done.messageText = wipe ? "This Mac is disconnected" : "This Mac is still connected"
      done.informativeText = note
      if failed && offersAnotherServer {
        done.informativeText = note.replacingOccurrences(of: " Try again.", with: "") + "\n\n" + ServerHelp.next
        done.addButton(withTitle: "OK")
        done.addButton(withTitle: JoinCopy.settingsButton)
      }
      if done.runModal() == .alertSecondButtonReturn { openLocalJoin?() }
    }
  }

  struct RevokeOutcome: Sendable {
    enum Kind: Sendable { case revoked, needsName, failed }
    var kind: Kind
    var note: String
    /// Revoked by name: this window's device may be among the ones that were revoked, even when another revoke failed.
    var revokedSome = false
    var ok: Bool { kind == .revoked }
    /// Whether the window's sign-in and device key go. A key the bridge now refuses must not stay looking signed in.
    var wipe: Bool { ok || revokedSome }
  }

  nonisolated static func revoke(config: DesktopConfig, id: String?) -> RevokeOutcome {
    guard let r = TalosAppCLI.resolve(config: config) else {
      return .couldNot("talos-app was not found", nothingDeleted: true)
    }
    guard let id else { return RevokeOutcome(kind: .needsName, note: "") }
    guard let out = TalosAppCLI.run(r, ["devices", "revoke", id]) else {
      return .couldNot("talos-app gave no answer to the revoke")
    }
    if out.status == 0 { return RevokeOutcome(kind: .revoked, note: "This Mac is no longer one of your approved devices.") }
    return .couldNot("revoke exit \(out.status): \(PlainFailure.lastLine(out.text))")
  }

  nonisolated static func revokeByName(config: DesktopConfig) -> RevokeOutcome {
    guard let r = TalosAppCLI.resolve(config: config), let list = TalosAppCLI.run(r, ["devices"]) else {
      return .couldNot("talos-app was not found, or its device list gave no answer", nothingDeleted: true)
    }
    if list.status != 0 {
      return .couldNot("device list exit \(list.status): \(PlainFailure.lastLine(list.text))", nothingDeleted: true)
    }
    let ids = DevicesList.macAppIds(DevicesList.parse(list.text))
    if ids.isEmpty { return RevokeOutcome(kind: .failed, note: "No approved device named \u{201C}Mac app\u{201D} was found, so nothing was deleted.") }
    var failed = 0
    for id in ids where !RevokeOutcome.revokedOne(TalosAppCLI.run(r, ["devices", "revoke", id])) { failed += 1 }
    return byNameOutcome(found: ids.count, failed: failed)
  }

  /// What revoking every "Mac app" device came to. A revoke that worked stays done whatever the next one did, and which of them
  /// is this window's is not known here, so once any worked the sign-in is deleted and the count of each is said.
  nonisolated static func byNameOutcome(found: Int, failed: Int) -> RevokeOutcome {
    let revoked = found - failed
    if failed == 0 { return RevokeOutcome(kind: .revoked, note: found == 1 ? "Disconnected 1 device." : "Disconnected \(found) devices.") }
    if revoked == 0 {
      return RevokeOutcome(kind: .failed, note: "Talos couldn't disconnect \(failed == 1 ? "the device" : "any of the \(failed) devices"), so nothing was deleted. Try again. \(PlainFailure.whereLine)")
    }
    return RevokeOutcome(
      kind: .failed,
      note: "Disconnected \(revoked) of \(found) devices; \(failed) couldn't be disconnected. This window may be one of the disconnected, "
        + "so its sign-in and saved key were deleted. Choose Disconnect this Mac in \(MacSettingsText.accountsPath) to disconnect the rest.",
      revokedSome: true)
  }
}


extension WebController: WKDownloadDelegate {
  func download(
    _ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
    completionHandler: @escaping @MainActor @Sendable (URL?) -> Void
  ) {
    let id = ObjectIdentifier(download)
    switch DownloadRules.verdict(status: (response as? HTTPURLResponse)?.statusCode, suggestedFilename: suggestedFilename) {
    case .fail(let why):
      downloadDeclined.insert(id)
      downloadProblem(why)
      completionHandler(nil)
    case .save(let name):
      chooseDestination(name) { [weak self] url in
        guard let self else { return completionHandler(nil) }
        guard let url else {
          self.downloadDeclined.insert(id)  // the owner pressed Cancel: not an error
          return completionHandler(nil)
        }
        // Download beside the target and swap it in when the bytes are all there: the old file survives a dropped download.
        // (The save panel already asked about replacing it.)
        let part = url.deletingLastPathComponent().appendingPathComponent(".talos-\(UUID().uuidString.prefix(8)).part")
        self.downloadTargets[id] = (part, url)
        completionHandler(part)
      }
    }
  }

  func downloadDidFinish(_ download: WKDownload) {
    let id = ObjectIdentifier(download)
    guard let t = downloadTargets.removeValue(forKey: id) else { return }
    do {
      if FileManager.default.fileExists(atPath: t.final.path) {
        _ = try FileManager.default.replaceItemAt(t.final, withItemAt: t.part)
      } else {
        try FileManager.default.moveItem(at: t.part, to: t.final)
      }
      downloadSaved(t.final)
    } catch {
      try? FileManager.default.removeItem(at: t.part)
      PlainFailure.log("download", "putting the file in place: \(PlainFailure.codes(error))")
      downloadProblem(WebController.notSaved)
    }
  }

  func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
    let id = ObjectIdentifier(download)
    if let t = downloadTargets.removeValue(forKey: id) { try? FileManager.default.removeItem(at: t.part) }
    if downloadDeclined.remove(id) != nil { return }  // already said, or the owner's Cancel
    if (error as NSError).code == NSURLErrorCancelled { return }
    PlainFailure.log("download", PlainFailure.codes(error))
    downloadProblem(WebController.notSaved)
  }
}
