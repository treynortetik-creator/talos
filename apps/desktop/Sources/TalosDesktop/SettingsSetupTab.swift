import AppKit
import SwiftUI
import TalosDesktopCore

// One Settings, Setup: how the agent is started and where it lives, the Talos server, the shortcuts, and the logs and files. Drawn by this
// app, also inside the Talos page: these values are never told to the page. This is the only one of these tabs
// where an engineer's words (relay, bridge, tmux, session, Terminal, launch command) may appear.
extension SettingsView {
  var setupTab: some View {
    SettingsPage(title: MacSettingsSection.setup.title, subtitle: "Choose how your agent starts or join a Talos server.") {
      setupNow
      SettingsSection(title: "How my agent starts") {
        SettingsCard {
          startCommandRow
          SettingsDivider()
          importRow
          SettingsDivider()
          takeOverRow
          SettingsDivider()
          folderRow
          SettingsDivider()
          whereItRunsRow
          SettingsDivider()
          SettingsMacRow(.autoConfirmRestart, line: onlyInAWindow(MacSettingsText.autoConfirmHelp)) {
            Toggle(MacSettingsNativeRow.autoConfirmRestart.title, isOn: bind(\.autoConfirmRestart)).toggleStyle(SettingsSwitchStyle()).labelsHidden()
              .accessibilityLabel(MacSettingsNativeRow.autoConfirmRestart.title).background(PostedOK())
          }
        }
      }
      .background(PressWindowReader(site: .startCommand))
      SettingsSection(title: "Talos server") { serverRows }
      SettingsSection(title: "Shortcuts") {
        SettingsCard {
          ShortcutCard(model: model, row: .quickMessageShortcut, hot: .shared, save: { model.saveComposeHotkey($0) })
          SettingsDivider()
          ShortcutCard(model: model, row: .screenshotShortcut, hot: .capture, save: { model.saveCaptureHotkey($0) })
        }
      }
      SettingsSection(title: "Logs and files") { fileRows }
      SettingsSection(title: "Remove Talos") {
        SettingsCard {
          SettingsMacRow(.removeTalos, line: removal.isRunning ? MacWords.removeRunning : nil) {
            Button("Remove\u{2026}") { removal.run(model: model) }.buttonStyle(SettingsPillStyle()).disabled(removal.isRunning)
              .accessibilityLabel(MacSettingsNativeRow.removeTalos.title).background(PostedOK())
          }
        }
      }
    }
  }

  // MARK: what it is doing, where that needs its words or ends something (the rest is "My agent now")

  @ViewBuilder private var setupNow: some View {
    if model.configured {
      let blockers: [TakeoverCheck.Blocker] = { if case .blocked(let b) = model.status.phase { return b } else { return [] } }()
      SettingsCard {
        VStack(alignment: .leading, spacing: 8) {
          Text(setupFace ?? model.statusLine).settingsFont(15).foregroundStyle(SP.ink).fixedSize(horizontal: false, vertical: true)
          let hint = web.offersAnotherServer ? ServerHelp.next : nil
          ForEach(Array((StatusMenuModel.noticeLines(card: hint, liveNotice: BlockedText.notice(setupNotice, whileBlocked: !blockers.isEmpty))
            + (model.threadNotice.isEmpty ? [] : [model.threadNotice]) + BlockedText.lines(blockers)).enumerated()), id: \.offset) { _, line in
            SettingsCaption(line, color: SP.orange).blur(radius: web.hidePrivateDetails && line == model.threadNotice ? 7 : 0)
          }
          setupBlocked(blockers)
          if !helper.quitStopping { setupButtons(blocked: !blockers.isEmpty) }
          applyCaption
          ForEach(Array(helperLines.enumerated()), id: \.offset) { _, line in SettingsCaption(line, size: 12) }
          SettingsDetails(title: OnboardingCopy.details) {
            SettingsCaption(detailLines.joined(separator: "\n"), size: 12)
              .textSelection(.enabled).frame(maxWidth: .infinity, alignment: .leading)
          }
          .settingsFont(12).accessibilityIdentifier("setup-now-details").background(PostedOK())
          if SuperviseAgent.menuOffersReplace(helper.state, problem: helper.lastProblem) {
            Button(OnboardingCopy.replaceHelperOnly) { Task { await model.retrySuperviseAgent() } }.buttonStyle(SettingsPillStyle()).background(PostedOK())
          }
        }
        .padding(.horizontal, look == nil ? 18 : 0).padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("setup-now")
      }
    }
  }

  private var setupNotice: String {
    if web.offersAnotherServer, case .relayUnreachable? = model.status.needsYou, model.notice == model.needsYouEventNotice { return "" }
    return model.liveNotice
  }

  @ViewBuilder private func setupBlocked(_ blockers: [TakeoverCheck.Blocker]) -> some View {
    if BlockedText.offersStopIt(blockers) {
      HStack(spacing: 8) {
        Button(BlockedText.stopItButton) { model.stopOthersAndContinue() }.background(PostedOK())
        Button(BlockedText.cancelButton) { model.cancelBlocked() }.background(PostedOK())
      }
      .buttonStyle(SettingsPillStyle())
    }
    if BlockedText.offersStartAnyway(blockers) {
      SettingsCaption(BlockedText.startAnywayWarning(blockers), size: 12)
      Button(BlockedText.startAnywayButton) { model.startAnyway() }.buttonStyle(SettingsPillStyle()).background(PostedOK())
    }
  }

  @ViewBuilder private func setupButtons(blocked: Bool) -> some View {
    FlowButtons {
      if !blocked, let card = model.notRunningCard, let action = card.action, action != .start, let title = card.button {
        Button(title) { model.perform(action) }.background(PostedOK())
      } else if blocked, case .blocked(let b) = model.status.phase, BlockedText.menuOffer(b) == nil, let card = model.notRunningCard,
        let action = card.action, let title = card.button
      {
        Button(title) { model.perform(action) }.background(PostedOK())
      }
      if model.failedStop, model.notRunningCard?.action != .startNewConversation { Button("Start a new conversation") { model.startNewConversation() }.background(PostedOK()) }
      if StatusMenuModel.offersQuitAndStop(keepsAgent: model.hostKind == .tmux, onSdk: model.mainOnSdk) {
        // the menu's Quit leaves such an agent running; this ends it. A thread that runs without a window may keep running.
        Button(MacWords.quitAndStopMyAgent) { model.stopThenQuit() }
          .disabled(model.sessionIsUp && !model.supervisor.holdsSessionLock)
          .accessibilityIdentifier("agent-quit-and-stop").background(PostedOK())
      }
    }
  }

  /// The sentence for an agent that runs; nil for every other state, whose own line says what is wrong or under way.
  private var setupFace: String? {
    if case .running = model.status.phase { return MainRuntimeChoice.plainLine(.cli) }
    return model.sdkMainRunningNow && model.status.phase == .idle ? MainRuntimeChoice.plainLine(.sdk) : nil
  }

  private var helperLines: [String] {
    var lines = SuperviseAgent.cardLines(helper.state, problem: helper.lastProblem, runtime: nil)
    if model.status.mainRuntime != nil {
      if let next = model.status.mainRuntimeChange { lines.append(MainRuntimeChoice.changeLine(to: next)) }
      if model.status.mainWaitsOnSdkHost { lines.append(MainRuntimeChoice.waitsOnSdkHostLine) }
    }
    return lines
  }

  /// The same in an engineer's words.
  private var detailLines: [String] {
    (setupFace == nil ? [] : [model.statusLine]) + (model.status.mainRuntime.map { [MainRuntimeChoice.menuLine($0, advanced: true)] } ?? [])
      + [SuperviseAgent.advancedLine(helper.state)] + (model.workers?.leavesOutKey() == true ? [MacSettingsText.keyLeftOut] : [])
  }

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
        .accessibilityIdentifier("restart-to-apply").background(PostedOK())
      }
    }
  }

  // MARK: how it starts

  /// Import, take-over and the start-up question do nothing for an agent that runs without a window.
  private func onlyInAWindow(_ line: String? = nil) -> String? {
    model.mainOnSdkNow ? MacSettingsText.onlyInAWindow : line
  }
  private var windowThreadsOnly: String? { model.mainOnSdkNow ? "Used by agents that run in a window." : nil }

  /// Both rows can turn every question off, as the cards under Permissions do. The first command, before there is an agent, is free.
  private var pressedByHand: Bool { !model.configured || SuperviseAgentHost.shared.isOwnerPress(site: .startCommand) }

  private func saveLaunch() {
    guard pressedByHand else {
      typed.launchError = PermissionModeSetting.ownPressCommandNote
      return
    }
    commitLaunch()
  }

  private var startCommandRow: some View {
    SettingsMacRow(.startCommand, line: model.configured ? windowThreadsOnly : SetupText.launchNeedsSetup) {
      EmptyView()
    } below: {
      if model.configured {
        TextField("claude --permission-mode auto \u{2026}", text: $typed.launchDraft)
          .settingsField()
          .font(.system(.body, design: .monospaced))
          .onSubmit { saveLaunch() }
          .accessibilityLabel(MacSettingsNativeRow.startCommand.title)
        HStack(spacing: 8) {
          Button("Save") { saveLaunch() }.disabled(typed.launchDraft == typed.launchLoaded)
          Button("Revert") { typed.fillLaunch(model.configNow) }.disabled(typed.launchDraft == typed.launchLoaded && typed.launchError == nil).background(PostedOK())
        }
        .buttonStyle(SettingsPillStyle())
        SettingsCaption(
          "\u{201C}\(PermissionModeSetting.title)\u{201D} fills this in; edit it only if you know you need to. " + LaunchEdit.envLine(cfg), size: 12)
        if let e = typed.launchError { SettingsCaption(e, color: SP.danger, size: 12).accessibilityIdentifier("launch-error") }
        if typed.launchSaved { SettingsCaption(LaunchEdit.coldNote, size: 12).accessibilityIdentifier("launch-saved") }
      }
    }
  }

  private var importRow: some View {
    SettingsMacRow(.importCommand, line: onlyInAWindow("cd <folder> && [VAR=value \u{2026}] claude <args\u{2026}>. Talos runs it without a shell.")) {
      EmptyView()
    } below: {
      TextField("cd ~/agent && claude --dangerously-skip-permissions \u{2026}", text: $typed.importDraft)
        .settingsField()
        .accessibilityLabel(MacSettingsNativeRow.importCommand.title)
      Button("Import") {
        typed.importError = pressedByHand ? model.importCommand(typed.importDraft, thenStart: true) : PermissionModeSetting.ownPressCommandNote
      }
        .buttonStyle(SettingsPillStyle()).disabled(typed.importDraft.isEmpty)
      if let e = typed.importError {
        SettingsCaption(e, color: SP.danger, size: 12)
      } else if !model.importNote.isEmpty {
        SettingsCaption(model.importNote, color: SP.done, size: 12).accessibilityIdentifier("import-saved")
      }
    }
  }

  /// The found agent's own start command takes the place of this one, so it is the same choice as an import.
  private func takeOver() {
    if pressedByHand { model.continueAdopt() } else { model.adoptNote = PermissionModeSetting.ownPressCommandNote }
  }

  private var takeOverRow: some View {
    SettingsMacRow(.takeOver, line: onlyInAWindow()) {
      Button("Look for one") { model.findSessionToAdopt() }
        .buttonStyle(SettingsPillStyle())
        .disabled(model.adoptLooking)
        .accessibilityIdentifier("take-over").background(PostedOK())
    } below: {
      if let plan = model.adopt {
        SettingsCaption("Found one (pid \(plan.pid)), folder: \(plan.agentDir)", size: 12)
        SettingsCaption("Args: \(plan.args.joined(separator: " "))", size: 12).lineLimit(3)
        SettingsCaption("Session: \(plan.sessionId ?? "none found")", size: 12)
      }
      if !model.adoptNote.isEmpty { SettingsCaption(model.adoptNote, size: 12) }
      if model.adopt != nil { Button("Continue") { takeOver() }.buttonStyle(SettingsPillStyle()) }
    }
  }

  private var folderRow: some View {
    let check = AgentFolderCheck.check(typed.drafts.dir, home: NSHomeDirectory())
    return SettingsMacRow(.agentFolder, line: check.text, warns: check.isProblem) {
      Button("Change\u{2026}") { chooseFolder() }.buttonStyle(SettingsPillStyle())
        .accessibilityLabel("Change agent folder").background(PostedOK())
    } below: {
      // picked with the button, never typed or pasted
      Text(typed.drafts.dir).font(.system(size: 12, design: .monospaced)).foregroundStyle(SP.ink).lineLimit(1).truncationMode(.middle)
        .textSelection(.enabled)
        .accessibilityLabel("Agent folder")
        .blur(radius: web.hidePrivateDetails ? 7 : 0)
      Button(OnboardingCopy.menuUseFolder) { openScene("advanced-setup") }.buttonStyle(SettingsLinkStyle()).background(PostedOK())
    }
  }

  private var whereItRunsRow: some View {
    let canChange = HostChoice.canChange(sessionUp: model.sessionIsUp, workersRunning: model.workersRunning)
    return SettingsMacRow(.agentHost, line: windowThreadsOnly) {
      EmptyView()
    } below: {
      Picker(MacSettingsNativeRow.agentHost.title, selection: Binding(get: { cfg.host }, set: { v in save { $0.host = v } })) {
        ForEach(HostChoice.all, id: \.self) { Text(HostChoice.label($0)).tag($0) }
      }
      .labelsHidden()
      .accessibilityLabel(MacSettingsNativeRow.agentHost.title)
      .pickerStyle(.menu)
      .frame(maxWidth: 330, alignment: .leading)
      .disabled(!canChange).background(PostedOK())
      if !canChange { SettingsCaption(HostChoice.lockedNote, color: SP.orange, size: 12) }
      SettingsCaption(HostChoice.runningLine(tmux: model.hostKind == .tmux, onSdk: model.mainOnSdk), size: 12)
      if let c = HostChoice.caveat(choice: cfg.host, tmuxUsable: model.tmuxUsable) { SettingsCaption(c, color: SP.orange, size: 12) }
      if let pending = HostChoice.startBlock(saved: cfg.host, runningTmux: model.hostKind == .tmux, tmuxUsable: model.tmuxUsable, onSdk: model.mainOnSdkNow) {
        SettingsCaption(pending, color: SP.orange, size: 12).accessibilityIdentifier("host-change-pending")
      } else {
        SettingsCaption(HostChoice.appliesNote, size: 12)
      }
    }
  }

  // MARK: the Talos server and the talos-app command

  private var serverRows: some View {
    SettingsCard {
      let why = MacSettingsText.connectionNotice(model.liveNotice, hasRelay: web.hasRelay)
      SettingsMacRow(.serverAddress, line: why.isEmpty ? MacSettingsText.relayUsing(web.relay?.url.absoluteString) : why, warns: !why.isEmpty) {
        EmptyView()
      } below: {
        TextField(MacSettingsText.relayHint, text: $typed.drafts.relay).settingsField().onSubmit { commitDrafts() }
          .accessibilityLabel(MacSettingsNativeRow.serverAddress.title)
        if typed.drafts.pending(against: model.configNow).relay != nil { SettingsCaption(MacSettingsText.pressReturn, color: SP.orange, size: 12) }
      }
      .blur(radius: web.hidePrivateDetails ? 7 : 0)
      SettingsDivider()
      SettingsMacRow(.joinServer, line: web.offersAnotherServer && !model.configured ? ServerHelp.next : nil) {
        Button(JoinCopy.settingsButton) { openJoin() }.buttonStyle(SettingsPillStyle()).accessibilityIdentifier("join-open")
      }
      SettingsDivider()
      SettingsMacRow(
        .talosAppCommand,
        line: "Leave it empty unless Connect can't find it, then enter e.g. bun run /path/to/talos-app/apps/bridge/src/cli.ts"
      ) {
        EmptyView()
      } below: {
        TextField("auto (PATH, then the agent folder's .mcp.json)", text: $typed.drafts.cli).settingsField()
          .onSubmit { commitDrafts() }
          .accessibilityLabel(MacSettingsNativeRow.talosAppCommand.title)
          .blur(radius: web.hidePrivateDetails ? 7 : 0)
        if typed.drafts.pending(against: model.configNow).cli != nil { SettingsCaption(MacSettingsText.pressReturn, color: SP.orange, size: 12) }
      }
      SettingsDivider()
      SettingsMacRow(.connectByCommand) {
        EmptyView()
      } below: {
        SignInPanel(model: model, showButton: false)
      }
      SettingsDivider()
      SlackBotsSection(configPath: model.workersHome + "/config.json", config: cfg, typed: typed)
    }
  }

  // MARK: the logs and files

  private var fileRows: some View {
    VStack(alignment: .leading, spacing: 10) {
      SettingsCard {
        fileRow(.agentScreen) {
          // always the window, whatever runs the agent: a thread's own screen is in it, and that is where the phone's directions lead
          TerminalWindowController.shared.attach(model: model)
          TerminalWindowController.shared.show()
        }
        SettingsDivider()
        fileRow(.problemReport) { TalosApp.openLog(model: model) }
        SettingsDivider()
        fileRow(.settingsFile) { reveal(SupervisorController.configPath, what: "desktop.json", madeBy: MacAbout.configMissing) }
        SettingsDivider()
        fileRow(.appLog) { reveal(SupervisorController.auditPath, what: "Mac app log", madeBy: MacAbout.logMissing) }
        SettingsDivider()
        fileRow(.copyTerminalCommand, "Copy", off: model.configured ? nil : SetupText.launchNeedsSetup) { model.copyTerminalCommand() }
        SettingsDivider()
        fileRow(
          .copyJoinCommand, "Copy",
          off: model.mainOnSdkNow
            ? "Your agent runs without a window, so there is nothing to join."
            : model.hostKind == .tmux ? nil : "Only for an agent that runs in tmux."
        ) { model.copyAttachCommand() }
        SettingsDivider()
        SettingsMacRow(.version, line: MacAbout.versionLine(version: WebController.version, build: WebController.build)) { EmptyView() }
      }
      if !generalNote.isEmpty {
        SettingsCaption(generalNote, color: SP.orange, size: 12).accessibilityIdentifier("general-note")
      }
    }
  }

  /// `off`: why the button does nothing on this Mac.
  private func fileRow(_ row: MacSettingsNativeRow, _ button: String = "Show", off: String? = nil, _ press: @escaping () -> Void) -> some View {
    SettingsMacRow(row, line: off) {
      Button(button, action: press).buttonStyle(SettingsPillStyle()).disabled(off != nil).accessibilityLabel("\(button): \(row.title)").background(PostedOK())
    }
  }
  // MARK: joining, and showing a file

  /// The Join a server sheet, the same one from Accounts, Setup and the chat window's "Add invite link". The window puts it up
  /// (`SettingsView.body`), so it does not depend on which tab shows.
  var joinSheet: some View {
    let up = model.sessionIsUp || model.status.sdkMainUp
    let reconnected = status.connectedBridgeStart.map { $0 >= (join.moveStarted ?? .distantFuture) } ?? false
    let automatic = (join.bridgeWillConnect && model.status.sdkMainUp) || (up && reconnected)
    return JoinServerSheet(
      model: join,
      joined: JoinServerButtons(
        primaryLabel: automatic ? JoinCopy.closeButton : (up ? JoinCopy.restartButton : JoinCopy.startButton),
        primary: {
          joinOpen = false
          if automatic { return }
          if up { model.restartToApply() } else { _ = model.start() }
        },
        note: automatic ? nil : (up ? JoinCopy.restartNote : JoinCopy.startedNote), alsoAfterUndo: true),
      close: { joinOpen = false })
  }

  func reveal(_ path: String, what: String, madeBy: String) {
    switch MacAbout.reveal(path: path, exists: FileManager.default.fileExists(atPath: path), what: what, madeBy: madeBy) {
    case .show(let p):
      generalNote = ""
      NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: p)])
    case .missing(let m):
      generalNote = m
    }
  }
}

/// Pill buttons that wrap onto the next line when the window is narrow.
struct FlowButtons<Content: View>: View {
  @ViewBuilder var content: Content
  var body: some View {
    WrapLayout(spacing: 8) { content }
      .buttonStyle(SettingsPillStyle())
      .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// Lays its children out left to right and starts a new line when one no longer fits.
struct WrapLayout: Layout {
  var spacing: CGFloat = 8

  func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
    let width = proposal.width ?? .infinity
    return place(subviews, in: width).size
  }

  func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
    let laid = place(subviews, in: bounds.width)
    for (i, f) in laid.frames.enumerated() {
      subviews[i].place(at: CGPoint(x: bounds.minX + f.minX, y: bounds.minY + f.minY), proposal: ProposedViewSize(f.size))
    }
  }

  private func place(_ subviews: Subviews, in width: CGFloat) -> (frames: [CGRect], size: CGSize) {
    var frames: [CGRect] = []
    var x: CGFloat = 0
    var y: CGFloat = 0
    var rowHeight: CGFloat = 0
    var maxX: CGFloat = 0
    for s in subviews {
      let size = s.sizeThatFits(.unspecified)
      if x > 0, x + size.width > width {
        x = 0
        y += rowHeight + spacing
        rowHeight = 0
      }
      frames.append(CGRect(origin: CGPoint(x: x, y: y), size: size))
      x += size.width + spacing
      rowHeight = max(rowHeight, size.height)
      maxX = max(maxX, x - spacing)
    }
    return (frames, CGSize(width: maxX, height: y + rowHeight))
  }
}
