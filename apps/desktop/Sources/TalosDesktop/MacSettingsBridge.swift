import AppKit
import Foundation
import TalosDesktopCore
import TalosSupervisor

/// One Settings on the Mac: this Mac's side of the page's `mac_settings_*` messages. `MacSettingsDesk` has the order of the answers and
/// `MacSettingsGate` the rules; here is only where each value lives and how it is changed, by the same code the settings this app draws use.
@MainActor
enum MacSettingsBridge {
  /// Whether this app offered the page these settings, as the page's user agent says it. While it did not, nothing is answered and nothing is
  /// changed, whatever a page says it can do. The one place to ask.
  static var isListed: () -> Bool = { WebController.shared.offersMacSettings }

  /// Whether the agent runs on this Mac: Talos is set up here. What the next page is offered (`WebController.followAgentPlace`).
  static var agentRunsHere: () -> Bool = { SupervisorController.current?.configured == true }

  static func facts(changing key: MacSettingKey?, model: SupervisorController?, companion: CompanionController = .shared, defaults: UserDefaults = .standard)
    -> MacSettingsGate.Facts?
  {
    guard let model else { return nil }
    var f = MacSettingsGate.Facts()
    f.config = model.configNow
    f.configured = model.configured
    f.sdkDefault = SdkDefault.read(atPath: SupervisorController.configPath)
    let guards = FileManager.default.contents(atPath: GuardsSettings.path(talosHome: model.workersHome))
    f.fullGuards = guards != nil && !GuardsRefresh.isOwnCheck(settings: guards)
    f.extraLock = model.extraLockOn
    f.loginItem = LoginItemController.shared.isOn
    f.loginPending = LoginItemController.shared.isPending
    f.dockIcon = defaults.bool(forKey: "showDockIcon")
    f.quitShortcut = QuitShortcut.saved(in: defaults)
    switch KeepAwake.shared.status {
    case .off, .holding: f.awake = .fine
    case .waitingForPower: f.awake = .onBattery
    case .failed: f.awake = .refused
    }
    f.character = companion.isEnabled
    f.wander = companion.momentsOn
    f.mini = companion.isMini
    f.replies = companion.replyBubblesOn
    f.seasonal = companion.seasonalOn
    f.replyBanners = companion.replyBannersOn
    f.snoozed = companion.isEnabled && companion.snoozedUntil != nil
    f.noArt = companion.isEnabled && companion.hasNoArt
    // `micLine` stands only while he is on and looks at the mic; its words are never sent
    f.micUnknown = companion.micLine != nil && companion.system.micUnavailable
    f.micStuck = companion.micLine != nil && companion.system.micStuck
    f.onSdk = model.mainOnSdk
    f.sessionUp = model.sessionIsUp
    f.threadAgentsRun = model.workersRunning
    f.tmuxUsable = model.tmuxUsable
    f.runningTmux = model.hostKind == .tmux
    if key == .notifyThread {
      let path = ThreadChoices.configPath(
        configEnv: f.config.env, processEnv: ProcessInfo.processInfo.environment, home: NSHomeDirectory())
      f.threads = ThreadChoices.read(FileManager.default.contents(atPath: path))
    }
    return f
  }

  /// Changes one setting. `MacSettingsGate` has said it may; `then` is told once whether it was kept. `pressed`: the person pressed the row or
  /// said yes in the box. Without that (an older page has no mark on the keep-awake row) only the sleep changes there, never the login item.
  static func apply(
    _ key: MacSettingKey, _ value: MacSettingValue, model: SupervisorController?, companion: CompanionController = .shared,
    defaults: UserDefaults = .standard, pressed: Bool = false, then: @escaping @MainActor @Sendable (Bool) -> Void
  ) {
    guard let model else { return then(false) }
    /// A field of desktop.json; settings this app is drawing read it again.
    func save(_ edit: @escaping @Sendable (inout DesktopConfig) -> Void) {
      model.saveSetting(edit) { [weak model] kept in
        if kept { model?.configRevision += 1 }
        then(kept)
      }
    }
    func flip(_ key: DesktopHandoff.Key, _ on: Bool) {
      model.setSwitch(key, on) { [weak model] kept in
        if kept { model?.configRevision += 1 }
        then(kept)
      }
    }
    func awake(_ mode: DesktopConfig.AwakeMode) {
      model.setAwakeMode(mode, login: pressed) { [weak model] kept in
        if kept { model?.configRevision += 1 }
        then(kept)
      }
    }
    func keep(_ value: Any, _ name: String) {
      defaults.set(value, forKey: name)
      then(true)
    }
    switch (key, value) {
    case (.openAtLogin, .on(let on)): then(LoginItemController.shared.set(on))
    case (.openWindowAtLaunch, .on(let on)): save { $0.openWindowAtLaunch = on }
    case (.showInDock, .on(let on)):
      defaults.set(on, forKey: "showDockIcon")
      ActivationPolicyController.shared.refresh()
      then(true)
    case (.quitShortcut, .quit(let choice)): keep(choice.rawValue, QuitShortcut.defaultsKey)
    case (.keepAwakeOnAC, .on(let on)): awake(on ? .pluggedIn : .never)
    case (.keepAwakeOnAC, .whileWorking): awake(.working)
    case (.autoUpdate, .on(let on)):
      let was = model.configNow.autoUpdate
      model.setSwitch(.autoUpdate, on) { [weak model] kept in
        if kept {
          model?.configRevision += 1
          if let n = NotificationPolicy.pageChanged(key, was: was, now: on) { Notifier.shared.show(n, asks: false) }
        }
        then(kept)
      }
    case (.characterShow, .on(let on)):
      companion.isEnabled = on
      if on, companion.snoozedUntil != nil { companion.endSnooze() }  // "Bring it back"
      then(true)
    case (.characterWander, .on(let on)): keep(on, CompanionController.Key.moments)
    case (.characterSize, .size(let size)): keep(size, CompanionController.Key.size)
    case (.characterReplies, .on(let on)): keep(on, CompanionController.Key.replyBubbles)
    case (.characterSeasonal, .on(let on)): keep(on, CompanionController.Key.seasonal)
    case (.startSessionOnLaunch, .on(let on)): save { $0.startSessionOnLaunch = on }
    case (.autoRestart, .on(let on)): save { $0.autoRestart = on }
    case (.keepWorking, .on(let on)): save { $0.host = KeepWorking.choice(turningOn: on) }
    case (.notifyThread, .thread(let id)): save { $0.notifyThread = id }
    case (.replyBanners, .on(let on)): keep(on, CompanionController.Key.replyBanners)
    case (.openTerminalOnDialog, .on(let on)): save { $0.openTerminalOnDialog = on }
    case (.unstickMain, .on(let on)): flip(.unstickMain, on)
    case (.sdkDefault, .on(let on)): flip(.sdkDefault, on)
    case (.ownCheck, .on(let on)): model.setOwnCheck(on, then: then)
    default: then(false)  // a value of another key's kind: the decoder lets none through
    }
  }
}

extension WebController {
  /// Who may ask: only the signed-in page of this window (`NativeBridge` has already dropped another view, frame or server), and not while
  /// this Mac is signing out or being forgotten.
  func makeMacSettingsDesk() -> MacSettingsDesk {
    MacSettingsDesk(
      deps: .init(
        answers: { [weak self] in
          guard let self, MacSettingsBridge.isListed() else { return false }
          return MacSettingsGate.answers(pageReady: pageReady, signedIn: signedIn, barred: shellPaneBarred, pageFeatures: pageFeatures)
        },
        facts: { MacSettingsBridge.facts(changing: $0, model: .current) },
        windowIsKey: { [weak self] in self?.windowIsKey == true },
        takePress: { [weak self] in (self?.window as? WebNSWindow)?.takeSettingPress($0) == true },
        apply: { MacSettingsBridge.apply($0, $1, model: .current, pressed: $2, then: $3) },
        ask: { [weak self] in self?.askMac($0, $1, $2) ?? .noPress },
        send: { [weak self] in self?.deliver($0) },
        after: { seconds, run in
          Task { @MainActor in
            try? await Task.sleep(for: .seconds(seconds))
            run()
          }
        },
        partChanged: { [weak self] in self?.applyMacSettings() }))
  }

  /// A row that got a click which is no press (`takeAsked`): the box asks. Every word is the app's own (`MacAskWords`).
  private func askMac(_ key: MacSettingKey, _ value: MacSettingValue, _ yes: @escaping @MainActor () -> Void) -> MacSettingsDesk.Asked {
    guard (window as? WebNSWindow)?.takeAsked(key) == true,
      let words = MacAskWords.of(key, value, onSdk: SupervisorController.current?.agentPlace.onSdk == true)
    else { return .noPress }
    return askInWindow(words, fromPage: true) { if $0 { yes() } } ? .box : .notNow
  }

  /// `MacAskPanel` over this window; false when it cannot come up now.
  func askInWindow(_ text: MacAskText, fromPage: Bool, done: @escaping @MainActor (Bool) -> Void) -> Bool {
    guard let container = window?.contentView as? TalosContentView else { return false }
    return MacAskPanel.shared.ask(
      text, over: container, overlays: overlays, fromPage: fromPage, look: macSettings.part?.look,
      window: { [weak self] in self?.asSeenByTheBox }, done: done)
  }

  private var asSeenByTheBox: MacAskRules.Window {
    .init(
      signedIn: pageReady && signedIn && !shellPaneBarred, key: windowIsKey, visible: window?.isVisible == true,
      minimised: window?.isMiniaturized == true, sheetOrModal: window?.attachedSheet != nil || NSApp.modalWindow != nil,
      pageSheet: modalRect != nil && !modalIsComposer, coverUp: overlays.isShown)
  }

  /// The page opened General or Agent. The login item can be changed in System Settings, so it is read again first.
  func macSettingsAsked() {
    if MacSettingsBridge.isListed(), signedIn { LoginItemController.shared.refresh() }
    macSettings.get()
  }
  /// The page's notices follow "My agent now": told after `ready`, and once a second if it changed.
  func tellAgentNow() {
    guard pageHasMacSettings, let model = SupervisorController.current else { return }
    let now = NativeToWeb.macAgentNow(
      stopped: model.stoppedByPerson, height: agentNowHeight,
      network: pageFeatures.contains(MacSettingsGate.networkFeature) ? StatusCoordinator.shared.network : nil,
      offersAnotherServer: offersAnotherServer && pageFeatures.contains(MacSettingsGate.serverFeature),
      asksAboutPhone: PhoneQuestion.isOpen && onOwnServer && pageFeatures.contains(MacSettingsGate.phoneFeature))
    guard now != agentNowTold, deliver(now) else { return }
    agentNowTold = now
  }
  /// The person answered the chat's question about the phone. Only while it is open, so a page can bring the phone page up once at most.
  func phoneQuestionAnswered(connect: Bool) {
    guard pageHasMacSettings, !shellPaneBarred, PhoneQuestion.isOpen, let model = SupervisorController.current else { return }
    if connect { SignInAction.startPhone(model: model) } else { PhoneQuestion.answered() }
    tellAgentNow()
  }
  /// The page's Settings has "This Mac", and it can show it now.
  var pageHasMacSettings: Bool {
    hasRelay && pageState == .signedIn && MacSettingsBridge.isListed() && pageFeatures.contains(MacSettingsGate.pageFeature)
  }

  /// The page reads what this app offers from its user agent, which is fixed when the view is made. The agent can come to this Mac later (setup
  /// is finished) or leave it: then the page gets a new view, on the same address, at the page's next start or at a look (once a second).
  /// Never while the page connects this Mac: what it waits for would be gone. After that a look may do it with the window in front too, once
  /// nobody is in the middle of anything there; any other look only while another window is in front. A look also leaves a page alone that
  /// holds something half done. True: replaced now.
  @discardableResult
  func followAgentPlace(atStart: Bool = false) -> Bool {
    guard placeChanged else {
      connectingThisMac = false  // the page was replaced, or it is signed out: the connecting is over
      return false
    }
    if webView?.url?.path == "/enroll" {
      connectingThisMac = true
      return false
    }
    if atStart {
      offerMacSettings(!offersMacSettings)
      return true
    }
    guard nobodyIsAtIt, !holdsSomethingOpen, let wv = webView else { return false }
    wv.evaluateJavaScript(Self.halfDone) { [weak self] answer, _ in
      // asked again: the page may have moved on while it answered
      guard let self, answer as? Bool == false, self.isCurrentView(wv), self.placeChanged, wv.url?.path != "/enroll",
        self.nobodyIsAtIt, !self.holdsSomethingOpen
      else { return }
      self.offerMacSettings(!self.offersMacSettings)
    }
    return false
  }

  /// Another window is in front. Or the page has just connected this Mac, no terminal is open in it, and no key, click or scroll came for 3 s.
  private var nobodyIsAtIt: Bool {
    guard windowIsKey else { return true }
    guard connectingThisMac, terminalRect == nil, shellPaneSlot == nil, let any = CGEventType(rawValue: ~0) else { return false }
    return CGEventSource.secondsSinceLastEventType(.combinedSessionState, eventType: any) >= 3
  }

  private var placeChanged: Bool { MacSettingsBridge.agentRunsHere() != offersMacSettings && pageReady && signedIn }

  /// A sheet of the page, a question or file panel of this app, or a message on its way into the page.
  private var holdsSomethingOpen: Bool {
    (modalRect != nil && !modalIsComposer) || waitsForPage || NSApp.modalWindow != nil
      || NSApp.windows.contains { $0 is NSSavePanel && $0.isVisible }
  }

  /// Words or files not sent yet, a card with a choice made or its answer on the way, a setting being saved.
  private static let halfDone = """
    !!document.querySelector('.composer-chips, [aria-busy="true"], [data-card-primary]:disabled, article input:checked:enabled')
      || [...document.querySelectorAll('textarea, input, [contenteditable="true"]')].some((e) => !e.readOnly && !e.disabled &&
        !['checkbox', 'radio', 'range', 'hidden', 'button', 'submit'].includes(e.type) && (e.value ?? e.textContent).trim() !== '')
    """
}
