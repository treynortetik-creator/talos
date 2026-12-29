import AppKit
import SwiftUI
import TalosDesktopCore

/// Which tab of the Mac's own settings window is showing, so any opener (the menus, the setup checklist, a link on another tab) can land on
/// the matching one. The same five tabs as "This Mac" in the page's Settings.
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
  /// Set by "Add invite link" in the chat window: Settings opens on Setup with the Join a server sheet already up.
  @Published var joinRequested = false
}

/// The settings this app draws. By itself, in a window of its own (opened from the menu; the only Settings while there is no server or the page
/// cannot help): all five tabs. Inside the Talos page (`part`): one tab, where the page left room for it (`MacSettingsPanel`), while General and
/// Agent are the page's. One line per setting and no engineer words outside Setup. Each change is written to `desktop.json` at once through the
/// supervisor (atomic, 0600). Before setup there is no `desktop.json` and a change is held (see `PreSetup`).
struct SettingsView: View {
  @ObservedObject var nav = SettingsNavigator.shared
  @ObservedObject var model: SupervisorController
  @ObservedObject var web = WebController.shared
  @ObservedObject var login = LoginItemController.shared
  @ObservedObject var removal = RemoveTalos.shared
  @ObservedObject var awake = KeepAwake.shared
  @ObservedObject var updates = UpdateController.shared
  @ObservedObject var status = StatusCoordinator.shared
  @ObservedObject var helper = SuperviseAgentHost.shared
  @State var cfg = DesktopConfig.defaults
  @State var loaded = false
  /// `sdk_default` as desktop.json says it, read again on every reload: the config holds no copy of it (`SdkDefault`).
  @State var sdkDefaultOn = false
  /// Text boxes are saved by Return or a button, never per keystroke and never by going away: a half-typed address must not be the live one.
  @ObservedObject var typed: SettingsTyped
  /// Inside the Talos page: the one tab this app draws there. nil: the Mac's own window, with its list of tabs.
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
  @Environment(\.openWindow) var openWindow
  @Environment(\.settingsLook) var look
  @AppStorage("showDockIcon") var showDock = false
  @AppStorage(QuitShortcut.defaultsKey) var quitShortcut = QuitShortcut.hold
  @AppStorage(CompanionController.Key.replyBanners) var replyBanners = false
  /// A test seam: type this into the start-up command box and press Return when the window appears, to look at the error state.
  var typedLaunchLine: String?
  /// A test seam: the state "My agent now" shows, for a picture of a running agent.
  var agentLineForTest: String?

  init(model: SupervisorController, part: MacSettingsSection? = nil, typedLaunchLine: String? = nil) {
    _model = ObservedObject(wrappedValue: model)
    _typed = ObservedObject(wrappedValue: model.typed)
    self.part = part
    _join = StateObject(wrappedValue: JoinServerModel(deps: JoinLive.deps(model: model, connectAfterDismissal: true)))
    self.typedLaunchLine = typedLaunchLine
  }

  var body: some View {
    Group {
      if let part { partTab(part) } else { window }
    }
    .sheet(
      isPresented: $joinOpen,
      onDismiss: {
        // joining set the address behind this window's back: the box follows it
        cfg = model.configNow
        typed.drafts.follow(model.configNow)
        if join.changedServer { OwnServerHost.shared.connect(model: model) }
      }
    ) { joinSheet }
    .onAppear {
      cfg = model.configNow
      sdkDefaultOn = SdkDefault.read(atPath: SupervisorController.configPath)
      typed.open(cfg)
      loadThreads()
      loaded = true
      if part == nil { login.refresh() }
      if let t = typedLaunchLine {
        typed.launchDraft = t
        commitLaunch()
      }
      if part == nil { takeJoinRequest() }
    }
    .onChange(of: nav.joinRequested) { if part == nil { takeJoinRequest() } }
    // what is typed stays typed; a token does not outlive the window (inside the page it goes with the page, `applyMacSettings`)
    .onDisappear { if part == nil { typed.forgetTokens() } }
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

  /// The Mac's own window: the list of tabs, and the one that is chosen.
  private var window: some View {
    VStack(spacing: 0) {
      if !model.configured {
        HStack(spacing: 12) {
          Text(BlockedText.notSetUpLine)
            .settingsFont(13).foregroundStyle(SP.orange)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("settings-not-set-up")
          Button(OnboardingCopy.menuSetUp) {
            model.setAsideIfStale()
            _ = SetupForward.takes(model: model, via: { openWindow(id: $0) })
          }
          .buttonStyle(SettingsPillStyle(kind: .primary))
          .accessibilityIdentifier("settings-set-up")
        }
        .padding(.horizontal).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(SP.cream)
      }
      HStack(spacing: 0) {
        sidebar
        SP.line.frame(width: 1)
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
    .frame(minWidth: 820, idealWidth: SP.width, minHeight: 560, idealHeight: SP.height)
    .background(SP.cream)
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
    guard nav.joinRequested else { return }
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
      ForEach(SettingsNavigator.Tab.allCases.filter { $0 != .setup }, id: \.self) { tabButton($0) }
      Spacer(minLength: 12)
      tabButton(.setup)
    }
    .padding(.horizontal, 12).padding(.vertical, 20)
    .frame(width: SP.sidebarWidth)
    .frame(maxHeight: .infinity)
    .background(SP.nav)
    .accessibilityElement(children: .contain)
    .accessibilityLabel("Settings sections")
  }

  private func tabButton(_ tab: SettingsNavigator.Tab) -> some View {
    let on = nav.selected == tab
    return Button {
      nav.selected = tab
    } label: {
      HStack(spacing: 10) {
        Image(systemName: tab.symbol).frame(width: 18)
        Text(tab.title).settingsFont(tab == .setup ? 13 : 14, on ? .semibold : .regular)
        Spacer(minLength: 0)
      }
      .foregroundStyle(on ? SP.onAccent : (tab == .setup ? SP.muted : SP.ink))
      .padding(.horizontal, 12)
      .frame(minHeight: 40)
      .background(RoundedRectangle(cornerRadius: 10).fill(on ? SP.accent : SP.clear))
      .contentShape(RoundedRectangle(cornerRadius: 10))
    }
    .buttonStyle(.plain)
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

  func loadLaunch() { typed.fillLaunch(model.configNow) }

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

  /// Opens one of the app's own windows. A view inside the Talos page belongs to no SwiftUI scene, so there the app's own opener does it.
  func openScene(_ id: String) {
    if part != nil, let open = SettingsRouter.openWindow { open(id) } else { openWindow(id: id) }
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
