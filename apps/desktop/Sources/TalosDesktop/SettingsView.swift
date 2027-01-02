import AppKit
import SwiftUI
import TalosDesktopCore

/// Which tab of this app's own Settings is showing, so any opener (the menus, the setup checklist, a link on another tab) can land on the
/// matching one. The same five tabs as "This Mac" in the page's Settings.
@MainActor
final class SettingsNavigator: ObservableObject {
  static let shared = SettingsNavigator()
  enum Tab: String, CaseIterable {
    case general, agent, accounts, permissions, setup
    var title: String {
      switch self {
      case .general: return MacWords.tabGeneral
      case .agent: return MacWords.tabAgent
      case .accounts: return MacSettingsSection.accounts.title
      case .permissions: return MacSettingsSection.permissions.title
      case .setup: return MacSettingsSection.setup.title
      }
    }
    var symbol: String {
      switch self {
      case .general: return "gearshape"
      case .agent: return "cpu"
      case .accounts: return "person.crop.circle"
      case .permissions: return "lock.shield"
      case .setup: return "slider.horizontal.3"
      }
    }
  }
  @Published var selected: Tab = .general
  /// Set by "Add invite link" and "Use another server": Settings opens on Setup with the Join a server sheet already up.
  @Published var joinRequested = false
  /// Counts each time the part inside the page is laid again.
  @Published var partLaid = 0
}

/// The settings this app draws. By itself, over the whole Talos window (`SettingsCover`): all five tabs. Inside the Talos page (`part`): one
/// tab, where the page left room for it (`MacSettingsPanel`), while General and Agent are the page's. One line per setting and no engineer
/// words outside Setup. Each change is written to `desktop.json` at once through the supervisor (atomic, 0600). Before setup there is no
/// `desktop.json` and a change is held (see `PreSetup`).
struct SettingsView: View {
  @ObservedObject var nav = SettingsNavigator.shared
  @ObservedObject var model: SupervisorController
  @ObservedObject var web = WebController.shared
  @ObservedObject var login = LoginItemController.shared
  @ObservedObject var removal = RemoveTalos.shared
  @ObservedObject var awake = KeepAwake.shared
  @ObservedObject var status = StatusCoordinator.shared
  @ObservedObject var helper = SuperviseAgentHost.shared
  @State var cfg = DesktopConfig.defaults
  @State var loaded = false
  /// `sdk_default` as desktop.json says it, read again on every reload: the config holds no copy of it (`SdkDefault`).
  @State var sdkDefaultOn = false
  /// Text boxes are saved by Return or a button, never per keystroke and never by going away: a half-typed address must not be the live one.
  @ObservedObject var typed: SettingsTyped
  /// Inside the Talos page: the one tab this app draws there. nil: over the whole window, with the list of tabs.
  var part: MacSettingsSection?
  @State var pendingMode: PermissionMode?
  @State var confirmRestart = false
  /// The restart being asked about follows a choice among the mode cards (`restartForMode`).
  @State var chosenAgain = false
  @State var modeNote = ""
  @State var runningMode: MainSdkLive.Mode?
  @State var threads = ThreadChoices.Listing.unreadable
  @State var generalNote = ""
  @State var joinOpen = false
  @StateObject var join: JoinServerModel
  @Environment(\.settingsLook) var look
  @AppStorage("showDockIcon") var showDock = false
  @AppStorage(QuitShortcut.defaultsKey) var quitShortcut = QuitShortcut.hold
  @AppStorage(CompanionController.Key.replyBanners) var replyBanners = false

  init(model: SupervisorController, part: MacSettingsSection? = nil) {
    _model = ObservedObject(wrappedValue: model)
    _typed = ObservedObject(wrappedValue: model.typed)
    self.part = part
    _join = StateObject(wrappedValue: JoinServerModel(deps: JoinLive.deps(model: model, connectAfterDismissal: true)))
  }

  var body: some View {
    Group {
      if let part { partTab(part) } else { cover }
    }
    .sheet(
      isPresented: $joinOpen,
      onDismiss: {
        // joining set the address behind this window's back: the box follows it
        cfg = model.configNow
        typed.drafts.follow(model.configNow)
        if join.changedServer {
          OwnServerHost.shared.connect(model: model)
          if part == nil, web.hasRelay { SettingsCover.shared.close() }  // joined: the new window shows the page
        }
      }
    ) { joinSheet }
    .onAppear {
      cfg = model.configNow
      sdkDefaultOn = SdkDefault.read(atPath: SupervisorController.configPath)
      typed.open(cfg)
      loadThreads()
      loaded = true
      if part == nil { login.refresh() }
      takeJoinRequest()
    }
    .onChange(of: nav.joinRequested) { takeJoinRequest() }
    .onChange(of: part) { takeJoinRequest() }
    .onChange(of: nav.partLaid) { takeJoinRequest() }
    // Import and Adopt rewrite desktop.json while this window is open; the boxes follow (unless he is typing in one).
    .onChange(of: model.configRevision) {
      cfg = model.configNow
      sdkDefaultOn = SdkDefault.read(atPath: SupervisorController.configPath)
      typed.follow(cfg)
    }
    .onChange(of: nav.selected) { if nav.selected == .agent { loadThreads() } }
    .alert(PermissionModeSetting.askFirstTitle, isPresented: $confirmRestart) {
      Button(MacSettingsText.restartNow) { model.restartForMode(chosen: chosenAgain, asked: true) }
      Button("Cancel", role: .cancel) {}
    } message: {
      Text(PermissionModeSetting.askFirstBody)
    }
  }

  /// Over the whole window: what this is and the way back, then the tabs and the one that is chosen. The tabs stand at the left, or on top
  /// where the window is narrow.
  private var cover: some View {
    VStack(spacing: 0) {
      head
      if !model.configured {
        HStack(spacing: 12) {
          Text(BlockedText.notSetUpLine)
            .settingsFont(13).foregroundStyle(SP.orange)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("settings-not-set-up")
          Button(OnboardingCopy.menuSetUp) {
            model.setAsideIfStale()
            _ = SetupForward.takes(model: model, via: { SettingsRouter.openWindow?($0) })
          }
          .buttonStyle(SettingsPillStyle(kind: .primary))
          .background(PostedOK())
          .accessibilityIdentifier("settings-set-up")
        }
        .padding(.horizontal).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      SP.line.frame(height: 1)
      GeometryReader { room in
        let narrow = room.size.width < 720
        let layout = narrow ? AnyLayout(VStackLayout(spacing: 0)) : AnyLayout(HStackLayout(spacing: 0))
        layout {
          if narrow {
            WrapLayout(spacing: 4) { ForEach(SettingsNavigator.Tab.allCases, id: \.self) { tabButton($0, wide: false) } }
              .padding(8).frame(maxWidth: .infinity, alignment: .leading).background(SP.nav)
          } else {
            sidebar
            SP.line.frame(width: 1)
          }
          Group {
            switch nav.selected {
            case .general: generalTab
            case .agent: agentTab
            case .accounts: accountsTab
            case .permissions: permissionsTab
            case .setup: setupTab
            }
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
      }
    }
    .background(SP.cream)
  }

  private var head: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 10) {
        Text(MacSettingsText.title).settingsFont(18, .semibold).foregroundStyle(SP.ink).accessibilityAddTraits(.isHeader)
        Spacer(minLength: 0)
        if web.pageState == .signedIn, !web.pageHasMacSettings, MovedAwayController.shared.moved == nil, web.hasRelay {
          Button(MacSettingsText.restOfSettings) {
            SettingsCover.shared.close(byPerson: true)
            web.sendWhenReady(.navigate(path: SettingsDoor.path), reveal: false)
          }
          .buttonStyle(SettingsPillStyle()).background(PostedOK()).accessibilityIdentifier("settings-rest")
        }
        // with no server and no agent set up there is nothing behind to go back to
        let nothing = !model.configured && !web.hasRelay
        Button(nothing ? MacSettingsText.closeWindow : MacSettingsText.back) {
          if nothing { SettingsCover.shared.view.window?.close() } else { SettingsCover.shared.close(byPerson: true) }
        }
        .buttonStyle(SettingsPillStyle()).background(PostedOK()).accessibilityIdentifier("settings-back")
      }
      SettingsCaption(SettingsCover.shared.line(web)).accessibilityIdentifier("settings-line")
    }
    .padding(.horizontal, 16).padding(.vertical, 10)
  }

  @ViewBuilder private func partTab(_ part: MacSettingsSection) -> some View {
    switch part {
    case .accounts: accountsTab
    case .permissions: permissionsTab
    case .setup: setupTab
    case .agentNow: EmptyView()  // `MacAgentNow`, a view of its own
    }
  }

  /// A press of "Add invite link" asked for the Join a server sheet: put it up once, with the field empty.
  private func takeJoinRequest() {
    // one view takes it: the one over the window, or Setup while it is on screen inside the page
    guard nav.joinRequested, part == nil || part == .setup && web.macPanel.isShown else { return }
    nav.joinRequested = false
    openJoin()
  }

  /// Puts the Join a server sheet up with the field empty.
  func openJoin() {
    join.reset()
    joinOpen = true
  }

  /// The left list, under the name the page gives these tabs too. Setup sits apart at the bottom, quieter: nothing in it is needed to use Talos.
  private var sidebar: some View {
    VStack(alignment: .leading, spacing: 4) {
      Text(MacWords.thisMac).settingsFont(13, .semibold).foregroundStyle(SP.muted).padding(.horizontal, 12).padding(.bottom, 4)
        .accessibilityAddTraits(.isHeader)
      ForEach(SettingsNavigator.Tab.allCases.filter { $0 != .setup }, id: \.self) { tabButton($0, wide: true) }
      Spacer(minLength: 12)
      tabButton(.setup, wide: true)
    }
    .padding(.horizontal, 12).padding(.vertical, 20)
    .frame(width: SP.sidebarWidth)
    .frame(maxHeight: .infinity)
    .background(SP.nav)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Settings sections")
  }

  private func tabButton(_ tab: SettingsNavigator.Tab, wide: Bool) -> some View {
    let on = nav.selected == tab
    return Button {
      nav.selected = tab
    } label: {
      HStack(spacing: 10) {
        Image(systemName: tab.symbol).frame(width: 18)
        Text(tab.title).settingsFont(tab == .setup ? 13 : 14, on ? .semibold : .regular)
        if wide { Spacer(minLength: 0) }
      }
      .foregroundStyle(on ? SP.onAccent : (tab == .setup ? SP.muted : SP.ink))
      .padding(.horizontal, 12)
      .frame(minHeight: 40)
      .background(RoundedRectangle(cornerRadius: 10).fill(on ? SP.accent : SP.clear))
      .contentShape(RoundedRectangle(cornerRadius: 10))
    }
    .buttonStyle(.plain)
    .keyStop(radius: 10) { nav.selected = tab }
    .background(PostedOK())
    .accessibilityLabel(tab.title)
    .accessibilityAddTraits(on ? [.isButton, .isSelected] : .isButton)
    .accessibilityIdentifier("settings-tab-\(tab.rawValue)")
  }

  // MARK: saving

  func save(_ edit: @escaping @Sendable (inout DesktopConfig) -> Void) {
    guard loaded else { return }
    model.saveSetting(edit)
    cfg = model.configNow  // the save does not wait for the supervisor: this is the config with the edit laid on
  }

  /// Saves the server address and the talos-app command: Return in one of them, and a button that uses them. The folder is never typed.
  func commitDrafts() {
    guard loaded else { return }
    // Against the live config, not this window's copy: an Adopt or Import since the box was typed in must not be undone.
    let p = typed.drafts.pending(against: model.configNow)
    if let c = p.cli { save { $0.talosAppCommand = c } }
    if let r = p.relay {
      save { $0.relayUrl = r }
      web.configure(relayUrl: r, configEnv: model.configNow.env)
      web.refreshDevicePinned()  // shows Connect this Mac when the window is signed in as an unpinned device; starts nothing
    }
    typed.drafts.saved(model.configNow)
  }

  func bind<T: Sendable>(_ kp: WritableKeyPath<DesktopConfig, T> & Sendable) -> Binding<T> {
    Binding(get: { cfg[keyPath: kp] }, set: { v in save { $0[keyPath: kp] = v } })
  }

  func loadThreads() {
    let c = model.configNow
    let path = ThreadChoices.configPath(
      configEnv: c.env, processEnv: ProcessInfo.processInfo.environment, home: NSHomeDirectory())
    threads = ThreadChoices.read(FileManager.default.contents(atPath: path))
  }

  func commitLaunch() {
    guard loaded else { return }
    switch model.editLaunchLine(typed.launchDraft) {
    case .unchanged:
      typed.launchError = nil
      typed.launchSaved = false
    case .updated:
      typed.launchError = nil
      typed.launchSaved = true
      cfg = model.configNow
      typed.launchLoaded = LaunchEdit.line(for: cfg)
      typed.launchDraft = typed.launchLoaded
    case .refused(let why):
      // The old value stays saved and on screen's source of truth; the box keeps what was typed so it can be fixed.
      typed.launchError = why
      typed.launchSaved = false
    }
  }

  /// Opens one of the app's own windows. This view is hosted by hand and belongs to no SwiftUI scene, so the app's own opener does it.
  func openScene(_ id: String) {
    SettingsRouter.openWindow?(id)
    NSApp.activate(ignoringOtherApps: true)
  }

  func chooseFolder() {
    guard let chosen = FolderPicker.choose(startingAt: typed.drafts.dir) else { return }
    typed.drafts.dir = chosen
    // only the folder: an address that is typed and not confirmed stays typed
    save { $0.agentDir = chosen }
    typed.drafts.follow(model.configNow)
  }
}
