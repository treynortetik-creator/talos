import AppKit
import SwiftUI
import TalosDesktopCore

/// Mac settings, Your agent (mock "Settings: Your agent"): how it is doing, how much it asks before it acts, and the four things
/// most people want to set. Everything about how it is launched, where it lives and how Talos looks after it is in Advanced.
extension SettingsView {
  var agentTab: some View {
    SettingsPage(
      title: MacWords.tabAgent, icon: OnboardingFonts.robot(),
      status: model.configured ? ((headlineForTest ?? status.summary.headline).text, (headlineForTest ?? status.summary.headline).ok) : nil,
      trailing: AnyView(
        Button("Restart") { model.restartFromPress(site: .settings) }
          .background(PressWindowReader(site: .settings))
          .buttonStyle(SettingsPillStyle(height: 40))
          .disabled(!model.configured || (model.sessionIsUp && !model.supervisor.holdsSessionLock))
          .accessibilityLabel(MacWords.restartAgent)
          .accessibilityIdentifier("agent-restart"))
    ) {
      agentNowCard
      modeSection
      SettingsCard {
        SettingsSwitchRow(title: MacSettingsText.startOnOpenTitle, isOn: bind(\.startSessionOnLaunch))
        SettingsDivider()
        SettingsSwitchRow(title: MacSettingsText.keepWorkingTitle, isOn: keepWorkingBinding)
          .disabled(keepWorkingLock != nil)
        SettingsDivider()
        SettingsSwitchRow(title: MacSettingsText.restartIfStopsTitle, isOn: bind(\.autoRestart))
        SettingsDivider()
        problemsRow
      }
      if let why = keepWorkingLock {
        SettingsCaption(why, color: SP.orange, size: 12).accessibilityIdentifier("keep-working-locked")
      }
      if let pending = HostChoice.startBlock(saved: cfg.host, runningTmux: model.hostKind == .tmux, tmuxUsable: model.tmuxUsable) {
        SettingsCaption(pending, color: SP.orange, size: 12).accessibilityIdentifier("host-change-pending")
      }
      applyCaption
    }
  }

  // MARK: what it is doing now (the menu says it in one line; the whole of it, and the buttons that need their words, are here)

  @ViewBuilder private var agentNowCard: some View {
    let card = helper.quitStopping ? nil : model.notRunningCard  // #1865: "Quit and stop" under way: nothing here contradicts it
    let blocked: Bool = { if case .blocked = model.status.phase { return true } else { return false } }()
    let notices = StatusMenuModel.noticeLines(card: card?.reason, liveNotice: BlockedText.notice(model.liveNotice, whileBlocked: blocked))
    if model.configured || !notices.isEmpty {
      SettingsCard {
        VStack(alignment: .leading, spacing: 8) {
          ForEach(Array(notices.enumerated()), id: \.offset) { _, line in agentNowLine(line) }
          if StatusMenuModel.canDismiss(model.liveNotice) {
            Button(OnboardingCopy.dismissNotice) { model.dismissNotice() }.buttonStyle(SettingsLinkStyle())
              .accessibilityIdentifier("agent-notice-dismiss")
          }
          if !model.threadNotice.isEmpty {
            agentNowLine(model.threadNotice)
            if model.canDismissThreadNotice {
              Button(OnboardingCopy.dismissNotice) { model.dismissThreadNotice() }.buttonStyle(SettingsLinkStyle())
                .accessibilityIdentifier("agent-thread-notice-dismiss")
            }
          }
          if model.configured {
            // #1393: an install replaced an older helper; a notice only, until the owner dismisses it
            if !helper.notice.isEmpty {
              agentNowLine(helper.notice)
              Button(OnboardingCopy.dismissNotice) { helper.dismissNotice() }.buttonStyle(SettingsLinkStyle())
            }
            ForEach(Array(SuperviseAgent.menuLines(helper.state, problem: helper.lastProblem).enumerated()), id: \.offset) { _, line in
              agentNowLine(line)
            }
            if SuperviseAgent.menuOffersReplace(helper.state, problem: helper.lastProblem) {
              Button(OnboardingCopy.replaceHelper) { Task { await model.retrySuperviseAgent() } }.buttonStyle(SettingsPillStyle())
            }
            if let runtime = model.status.mainRuntime {
              agentNowLine(MainRuntimeChoice.menuLine(runtime, advanced: false))
              if let next = model.status.mainRuntimeChange { agentNowLine(MainRuntimeChoice.changeLine(to: next)) }
              if model.status.mainWaitsOnSdkHost { agentNowLine(MainRuntimeChoice.waitsOnSdkHostLine) }
            }
            if !helper.quitStopping { agentButtons(card: card, blocked: blocked) }
          }
        }
        .padding(.horizontal, 18).padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("agent-now")
      }
    }
  }

  private func agentNowLine(_ text: String) -> some View {
    Text(text).font(OB.body(13)).foregroundStyle(SP.ink).fixedSize(horizontal: false, vertical: true)
  }

  /// Start and Stop, by the rules the menu had. A blocked start is answered on Advanced, beside the list of what blocks it; a
  /// card's button stands under the card's whole reason.
  @ViewBuilder private func agentButtons(card: NotRunningCard?, blocked: Bool) -> some View {
    HStack(spacing: 8) {
      if blocked {
        Button("See what blocks it") { nav.selected = .advanced }.accessibilityIdentifier("agent-blocked")
        // Advanced offers Stop it or Start anyway; where neither applies, the card's Try again is the only way on
        if case .blocked(let b) = model.status.phase, BlockedText.menuOffer(b) == nil, let action = card?.action, let title = card?.button {
          Button(title) { model.perform(action) }
        }
      } else if let card {
        if let action = card.action, let title = card.button { Button(title) { model.perform(action) } }
      } else if model.mainOnSdk {
        // the bridge runs Main: there is no pane to stop from here
        if model.sdkStartOffered { Button(MacWords.startAgent) { model.startSdkMainFromMenu() } }
      } else if model.sessionIsUp {
        Button(MacWords.stopAgent) { model.stop() }.disabled(!model.supervisor.holdsSessionLock)
      } else {
        if !model.retryCannotWork { Button(model.failedStop ? "Try again" : MacWords.startAgent) { model.start() } }
        if model.failedStop { Button("Start a new conversation") { model.startNewConversation() } }
      }
    }
    .buttonStyle(SettingsPillStyle())
    if StatusMenuModel.offersQuitAndStop(keepsAgent: model.hostKind == .tmux, onSdk: model.mainOnSdk) {
      // the menu's Quit leaves such an agent running; this ends it. A thread that runs without a window may keep running.
      Button(MacWords.quitAndStopMyAgent) { model.stopThenQuit() }
        .disabled(model.sessionIsUp && !model.supervisor.holdsSessionLock)
        .buttonStyle(SettingsPillStyle())
        .accessibilityIdentifier("agent-quit-and-stop")
    }
  }

  // MARK: how much it asks

  private var modeSection: some View {
    let reading = PermissionModeSetting.read(cfg.args)
    return SettingsSection(title: PermissionModeSetting.title) {
      if model.configured {
        HStack(alignment: .top, spacing: 10) {
          ForEach(PermissionMode.allCases, id: \.self) { m in modeCard(m, picked: reading == .mode(m)) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(PermissionModeSetting.title)
        if reading == .mode(.bypass) {
          SettingsCaption(PermissionModeSetting.bypassLine, color: SP.orange, size: 12)
            .accessibilityIdentifier("permission-bypass-line")
        }
        if reading == .custom {
          SettingsCaption(PermissionModeSetting.customLine, size: 12)
        }
        if let line = unappliedLine {
          HStack(spacing: 6) {
            SettingsCaption(line, color: keptFromChat ? SP.muted : SP.orange, size: 12).accessibilityIdentifier("permission-unapplied-line")
            if !keptFromChat {
              Button("Restart") { restartForMode(chosen: false) }.buttonStyle(SettingsLinkStyle()).accessibilityIdentifier("permission-restart")
            }
          }
        }
        if !modeNote.isEmpty {
          SettingsCaption(modeNote, size: 12).accessibilityIdentifier("permission-mode-note")
        }
      } else {
        SettingsCaption(SetupText.launchNeedsSetup, size: 12)
      }
    }
    // the agent's own file and process say what runs, and nothing announces a change there: looked at while the page is open
    .task {
      while !Task.isCancelled {
        runningMode = model.runningMode
        if modeNote == PermissionModeSetting.restartingNote, case .mode(let saved) = PermissionModeSetting.read(cfg.args), runningMode?.mode == saved { modeNote = "" }
        try? await Task.sleep(nanoseconds: 2_000_000_000)
      }
    }
    .alert(
      PermissionModeSetting.askFirstTitle, isPresented: Binding(get: { pendingMode != nil }, set: { if !$0 { pendingMode = nil } }),
      presenting: pendingMode
    ) { m in
      Button(MacSettingsText.restartNow) { applyMode(m, restart: true, asked: true) }
      Button("Save, restart later") { applyMode(m, restart: false) }
      Button("Cancel", role: .cancel) {}
    } message: { _ in
      Text(PermissionModeSetting.askFirstBody)
    }
  }

  /// The saved mode the running agent does not have yet: named with the running mode when it is known, else without it (a launch the
  /// app attached to after a relaunch). Nil when the agent is not up or has what is saved.
  private var unappliedLine: String? {
    guard model.agentIsUp, case .mode(let saved) = PermissionModeSetting.read(cfg.args) else { return nil }
    if let r = runningMode {
      if r.mode == saved { return nil }
      return keptFromChat ? PermissionModeSetting.chosenInChatLine(r.mode) : PermissionModeSetting.unappliedLine(saved: saved, running: r.mode)
    }
    return !model.mainOnSdkNow && model.status.runningArgs == nil && model.status.launchPending ? PermissionModeSetting.unappliedUnknownLine(saved: saved) : nil
  }

  /// A card in the chat made the agent ask more than what is saved here: a restart keeps that, so none is offered.
  private var keptFromChat: Bool {
    guard let r = runningMode, r.fromChat, case .mode(let saved) = PermissionModeSetting.read(cfg.args) else { return false }
    return r.mode.freedom < saved.freedom
  }

  private func restartForMode(chosen: Bool) {
    switch model.permissionModeFollowUp {
    case .askFirst: chosenAgain = chosen; confirmRestart = true
    case .restartNow:
      model.restartForMode(chosen: chosen)
      modeNote = PermissionModeSetting.restartingNote
    case .saveOnly: break
    }
  }

  private func modeCard(_ m: PermissionMode, picked: Bool) -> some View {
    Button {
      chooseMode(m)
    } label: {
      VStack(alignment: .leading, spacing: 6) {
        HStack(spacing: 8) {
          Image(systemName: picked ? "largecircle.fill.circle" : "circle").foregroundStyle(SP.accent)
          Text(m.settingsName).font(OB.body(15, .semibold)).foregroundStyle(SP.ink)
        }
        Text(m.settingsBlurb).font(OB.body(13)).foregroundStyle(SP.muted)
          .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding(14)
      .frame(maxWidth: .infinity, minHeight: 92, alignment: .topLeading)
      .background(RoundedRectangle(cornerRadius: 14).fill(SP.card))
      .overlay(RoundedRectangle(cornerRadius: 14).stroke(picked ? SP.accent : SP.line, lineWidth: 2))
      .contentShape(RoundedRectangle(cornerRadius: 14))
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(m.settingsName). \(m.settingsBlurb)")
    .accessibilityValue(Text(picked ? "Selected" : ""))
    .accessibilityAddTraits(picked ? [.isButton, .isSelected] : .isButton)
    .accessibilityIdentifier("mode-\(m.rawValue)")
  }

  /// A choice among the cards: the mode already in force does nothing; a running agent is restarted for you, and asked about first
  /// only while it is on a turn. The saved mode the running agent does not have yet is not "in force": choosing it again restarts the
  /// agent the same way ("Restart to apply").
  func chooseMode(_ mode: PermissionMode) {
    guard loaded else { return }
    if PermissionModeSetting.evaluate(mode, against: model.configNow) == .unchanged {
      // the saved mode the running agent does not have (known to differ, or not known to match after a relaunch): restart to apply
      let running = model.runningMode?.mode
      let differs = running.map { $0 != mode } ?? (!model.mainOnSdkNow && model.status.runningArgs == nil && model.status.launchPending)
      if model.agentIsUp, differs { restartForMode(chosen: true) }
      return
    }
    // a half-typed start-up command would save over the new flag: it is saved or reverted first
    guard launchDraft == launchLoaded else {
      modeNote = PermissionModeSetting.unsavedNote
      return
    }
    switch model.permissionModeFollowUp {
    case .askFirst: pendingMode = mode
    case .restartNow: applyMode(mode, restart: true)
    case .saveOnly: applyMode(mode, restart: false)
    }
  }

  func applyMode(_ mode: PermissionMode, restart: Bool, asked: Bool = false) {
    pendingMode = nil
    model.setPermissionMode(mode, restart: restart, asked: asked)
    cfg = model.configNow
    runningMode = model.runningMode
    modeNote =
      restart
      ? PermissionModeSetting.restartingNote
      : (model.agentIsUp ? (unappliedLine == nil ? MacSettingsText.changesApply : "") : PermissionModeSetting.savedNotRunning)
  }

  // MARK: the four rows

  private var keepWorkingLock: String? {
    KeepWorking.lockNote(sessionUp: model.sessionIsUp, workersRunning: model.workersRunning, helperAvailable: model.tmuxUsable)
  }

  private var keepWorkingBinding: Binding<Bool> {
    Binding(
      get: { KeepWorking.isOn(choice: cfg.host, tmuxUsable: model.tmuxUsable) },
      set: { on in save { $0.host = KeepWorking.choice(turningOn: on) } })
  }

  private var problemsRow: some View {
    VStack(alignment: .leading, spacing: 6) {
      SettingsRow(title: MacSettingsText.problemsInTitle) {
        Picker(
          MacSettingsText.problemsInTitle,
          selection: Binding<String>(
            get: { cfg.notifyThread ?? "" },
            set: { v in
              let pick = ThreadChoices.stored(v)
              save { $0.notifyThread = pick }
            })
        ) {
          ForEach(ThreadChoices.options(threads, current: cfg.notifyThread)) { o in Text(o.label).tag(o.value ?? "") }
        }
        .labelsHidden()
        .pickerStyle(.menu)
        .frame(width: 170)
        .accessibilityLabel(MacSettingsText.problemsInTitle)
      }
      if !threads.readable {
        SettingsCaption(ThreadChoices.note(threads), color: SP.orange, size: 12).padding(.horizontal, 18).padding(.bottom, 10)
      }
    }
  }

  // MARK: the one caption

  /// Changes apply the next time your agent starts. A saved change the running agent does not have yet says so with one button
  /// that restarts it (asked first while it is on a turn); never left unapplied without a word.
  private var applyCaption: some View {
    HStack(spacing: 6) {
      SettingsCaption(MacSettingsText.changesApply)
      if model.configured {
        Button(MacSettingsText.restartNow) {
          if model.sessionIsUp, model.status.launchPending {
            switch model.permissionModeFollowUp {
            case .askFirst: chosenAgain = false; confirmRestart = true
            default: model.restartToApply()
            }
          } else {
            model.restart()
          }
        }
        .disabled(model.sessionIsUp && !model.supervisor.holdsSessionLock)
        .buttonStyle(SettingsLinkStyle())
        .accessibilityIdentifier("restart-to-apply")
      }
    }
    .alert(PermissionModeSetting.askFirstTitle, isPresented: $confirmRestart) {
      Button(MacSettingsText.restartNow) { model.restartForMode(chosen: chosenAgain, asked: true) }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(PermissionModeSetting.askFirstBody)
    }
  }
}
