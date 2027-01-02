import SwiftUI
import TalosDesktopCore

/// One Settings, Permissions: how much the agent asks, and what macOS lets it use. Drawn by this app, also inside the Talos page: neither
/// is ever told to the page.
extension SettingsView {
  var permissionsTab: some View {
    SettingsPage(title: MacSettingsSection.permissions.title) {
      if model.configured {
        modeSection.settingsRow(.permissionMode)
      } else {
        SettingsMacRow(.permissionMode, line: SetupText.launchNeedsSetup) { EmptyView() }
      }
      PermissionsView(model: model)
    }
  }

  // MARK: how much it asks

  var modeSection: some View {
    let reading = PermissionModeSetting.read(cfg.args)
    // the picked card is the mode the agent works in; what is saved, when it differs, stands in `unappliedLine`
    let shown = model.agentIsUp ? runningMode.map { .mode($0.mode) } ?? reading : reading
    // beside each other over the whole window; the page's column is too narrow for three
    let cards = look == nil ? AnyLayout(HStackLayout(alignment: .top, spacing: 10)) : AnyLayout(VStackLayout(spacing: 8))
    return SettingsSection(title: PermissionModeSetting.title) {
      cards {
        ForEach(PermissionMode.allCases, id: \.self) { m in modeCard(m, picked: shown == .mode(m)) }
      }
      .accessibilityElement(children: .contain)
      .accessibilityLabel(PermissionModeSetting.title)
      if shown == .mode(.bypass) || reading == .mode(.bypass) {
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
            Button("Restart") { restartForMode(chosen: false) }.buttonStyle(SettingsLinkStyle()).accessibilityIdentifier("permission-restart").background(PostedOK())
          }
        }
      }
      if !modeNote.isEmpty {
        SettingsCaption(modeNote, size: 12).accessibilityIdentifier("permission-mode-note")
      }
    }
    .background(PressWindowReader(site: .permissionMode))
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
          Text(m.settingsName).settingsFont(15, .semibold).foregroundStyle(SP.ink)
        }
        Text(m.settingsBlurb).settingsFont(13).foregroundStyle(SP.muted)
          .fixedSize(horizontal: false, vertical: true).frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding(14)
      .frame(maxWidth: .infinity, minHeight: look == nil ? 92 : 0, alignment: .topLeading)
      .background(RoundedRectangle(cornerRadius: 14).fill(SP.card))
      .overlay(RoundedRectangle(cornerRadius: 14).stroke(picked ? SP.accent : SP.line, lineWidth: 2))
      .contentShape(RoundedRectangle(cornerRadius: 14))
    }
    .buttonStyle(.plain)
    .keyStop(radius: 14) { chooseMode(m) }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(m.settingsName). \(m.settingsBlurb)")
    .accessibilityValue(Text(picked ? "Selected" : ""))
    .accessibilityAddTraits(picked ? [.isButton, .isSelected] : .isButton)
    .accessibilityIdentifier("mode-\(m.rawValue)")
    // a card that lets the agent ask less takes no posted press; `chooseMode` asks for the person's own press besides
    .background { if !PermissionModeSetting.asksLess(m, saved: PermissionModeSetting.read(cfg.args), running: runningMode?.mode) { PostedOK() } }
  }

  /// A choice among the cards: the mode already in force does nothing; a running agent is restarted for you, and asked about first
  /// only while it is on a turn. The saved mode the running agent does not have yet is not "in force": choosing it again restarts the
  /// agent the same way ("Restart to apply"). One that lets the agent ask less counts only as the person's own press.
  func chooseMode(_ mode: PermissionMode) {
    guard loaded else { return }
    // read inside the press itself; the question about a turn in progress, and the restart, come after it
    if PermissionModeSetting.asksLess(mode, saved: PermissionModeSetting.read(model.configNow.args), running: model.runningMode?.mode),
      !SuperviseAgentHost.shared.isOwnerPress(site: .permissionMode)
    {
      let voiceOver = NSWorkspace.shared.isVoiceOverEnabled
      modeNote = voiceOver ? PermissionModeSetting.voiceOverNote(mode) : PermissionModeSetting.ownPressNote
      if voiceOver {
        NSAccessibility.post(
          element: NSApplication.shared, notification: .announcementRequested,
          userInfo: [.announcement: modeNote, .priority: NSAccessibilityPriorityLevel.high.rawValue])
      }
      return
    }
    if ([PermissionModeSetting.ownPressNote] + PermissionMode.allCases.map(PermissionModeSetting.voiceOverNote)).contains(modeNote) { modeNote = "" }
    if PermissionModeSetting.evaluate(mode, against: model.configNow) == .unchanged {
      // the saved mode the running agent does not have (known to differ, or not known to match after a relaunch): restart to apply
      let running = model.runningMode?.mode
      let differs = running.map { $0 != mode } ?? (!model.mainOnSdkNow && model.status.runningArgs == nil && model.status.launchPending)
      if model.agentIsUp, differs { restartForMode(chosen: true) }
      return
    }
    // a half-typed start-up command would save over the new flag: it is saved or reverted first
    guard typed.launchDraft == typed.launchLoaded else {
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
}

extension MacSettingsNativeRow {
  /// The row a macOS permission stands in. The three folders are one row, and so are the screen's two permissions.
  init(_ kind: PermissionsModel.Kind) {
    switch kind {
    case .notifications: self = .notifications
    case .desktopFolder, .documentsFolder, .downloadsFolder: self = .filesAndFolders
    case .fullDiskAccess: self = .protectedFiles
    case .accessibility, .screenRecording: self = .screen
    case .automation: self = .otherApps
    case .microphone: self = .microphone
    case .camera: self = .camera
    case .contacts: self = .contacts
    case .photos: self = .photos
    case .mediaLibrary: self = .musicLibrary
    case .networkVolumes: self = .networkFolders
    case .fileProvider: self = .cloudFolders
    case .appData: self = .otherAppsData
    }
  }
}
