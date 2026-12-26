import AVFoundation
import AppKit
import ApplicationServices
import Contacts
import CoreGraphics
import Photos
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// The onboarding "Permissions" page (DESKTOP-SPEC 4.9). Live checks where macOS has a read-only one; folder and
/// Automation prompts only when the owner presses [Ask now], so they all happen before cutover and never mid-task.
/// Every row is a warning; nothing blocks (D10).
enum PermissionChecks {
  static func check(_ k: PermissionsModel.Kind, asked: Set<PermissionsModel.Kind>) -> PermissionsModel.State {
    switch k {
    case .fullDiskAccess:
      let p = NSHomeDirectory() + "/Library/Messages/chat.db"
      guard FileManager.default.fileExists(atPath: p) else { return .unknown }
      let fd = open(p, O_RDONLY)
      if fd >= 0 { close(fd); return .granted }
      return .missing
    case .accessibility, .screenRecording:
      return .unknown  // the live test of the screen helper decides (ScreenSetupModel), never a tick for a grant alone
    case .microphone: return av(.audio)
    case .camera: return av(.video)
    case .contacts:
      switch CNContactStore.authorizationStatus(for: .contacts) {
      case .authorized: return .granted
      case .denied, .restricted: return .missing
      default: return .askedOnFirstUse
      }
    case .photos:
      switch PHPhotoLibrary.authorizationStatus(for: .readWrite) {
      case .authorized, .limited: return .granted
      case .denied, .restricted: return .missing
      default: return .askedOnFirstUse
      }
    case .desktopFolder, .documentsFolder, .downloadsFolder:
      guard asked.contains(k) else { return .askedOnFirstUse }
      return (try? FileManager.default.contentsOfDirectory(atPath: folder(k))) != nil ? .granted : .missing
    case .automation, .mediaLibrary, .networkVolumes, .fileProvider, .appData:
      return .askedOnFirstUse
    case .notifications:
      return .unknown  // asked of macOS asynchronously by the view (`Notifier.currentPermission`), never here
    }
  }

  /// The rows where macOS tells a refusal apart from "not allowed": its own `denied` for the microphone, camera, contacts and photos.
  /// Restricted (a rule on this Mac), a file that cannot be opened and the screen's two grants do not say who said no.
  static func saidNo(_ k: PermissionsModel.Kind) -> Bool {
    switch k {
    case .microphone: return AVCaptureDevice.authorizationStatus(for: .audio) == .denied
    case .camera: return AVCaptureDevice.authorizationStatus(for: .video) == .denied
    case .contacts: return CNContactStore.authorizationStatus(for: .contacts) == .denied
    case .photos: return PHPhotoLibrary.authorizationStatus(for: .readWrite) == .denied
    default: return false
    }
  }

  static func av(_ m: AVMediaType) -> PermissionsModel.State {
    switch AVCaptureDevice.authorizationStatus(for: m) {
    case .authorized: return .granted
    case .denied, .restricted: return .missing
    default: return .askedOnFirstUse
    }
  }

  static func folder(_ k: PermissionsModel.Kind) -> String {
    switch k {
    case .desktopFolder: return NSHomeDirectory() + "/Desktop"
    case .documentsFolder: return NSHomeDirectory() + "/Documents"
    default: return NSHomeDirectory() + "/Downloads"
    }
  }

  static let automationBundleIds: [String: String] = [
    "Finder": "com.apple.finder", "System Events": "com.apple.systemevents", "Mail": "com.apple.mail",
    "Calendar": "com.apple.iCal", "Messages": "com.apple.MobileSMS", "Notes": "com.apple.Notes",
    "Reminders": "com.apple.reminders", "Terminal": "com.apple.Terminal", "Safari": "com.apple.Safari",
  ]

  /// One harmless "get name" per installed target, so each Automation prompt appears now. May open each app once.
  static func askAutomation() {
    DispatchQueue.global(qos: .userInitiated).async {
      for name in PermissionsModel.automationTargets {
        guard let bid = automationBundleIds[name],
          NSWorkspace.shared.urlForApplication(withBundleIdentifier: bid) != nil
        else { continue }
        _ = ProcessRunner.run(["/usr/bin/osascript", "-e", "tell application id \"\(bid)\" to get name"], timeout: 60)
      }
    }
  }
}

/// The Screen Recording grant, one for the app: Settings → Permissions and the screenshot hotkey press the same one.
@MainActor
enum ScreenSetupShared {
  static let model = ScreenSetupModel(
    permissions: LiveScreenPermissions(), grants: LiveScreenGrants(), test: { await ScreenCore.live().liveTest() },
    serving: { ScreenHelperHost.notServingReason },
    memory: FileScreenGrantMemory(path: SupervisorController.supportDir + "/screen-grant-pressed"),
    isSetUp: { [path = SupervisorController.configPath] in FileManager.default.fileExists(atPath: path) })
}

/// What macOS lets the agent use, in Permissions (`SettingsPermissionsTab.swift`): what is not allowed yet, what has not come up, and what is
/// allowed. Live checks where macOS has a read-only one; folder and Automation prompts only when the owner presses Ask now. Every row is a
/// warning; nothing blocks (D10).
struct PermissionsView: View {
  @ObservedObject var model: SupervisorController
  @Environment(\.settingsShownRow) private var shownRow
  @Environment(\.settingsLook) private var look
  @State private var asked: Set<PermissionsModel.Kind> = []
  @State private var tick = 0
  /// What macOS says about notifications; nil until it has answered (or when there is no app bundle to ask for).
  @State private var notify: NotifyPermission?
  /// The apps list and the screen test, folded under the one "See and use the screen" row until asked for.
  @State private var showApps = false
  /// Screen control (screen helper lane 4): the Allow buttons and the live test of the screen helper itself.
  @State private var screen = ScreenSetupShared.model
  @ObservedObject private var capture = CaptureCoordinator.shared

  /// Every permission, with the two screen ones folded into one "See and use the screen" row (`PermissionsModel.screenState`).
  var rows: [PermissionsModel.Row] {
    _ = tick
    let all = PermissionsModel.rows(
      check: { k in
        switch k {
        case .notifications: return PermissionsModel.state(forNotifications: notify)
        case .accessibility, .screenRecording: return screen.state(k)
        default: return PermissionChecks.check(k, asked: asked)
        }
      }, saidNo: PermissionChecks.saidNo)
    let combined = PermissionsModel.screenState(accessibility: screen.state(.accessibility), screenRecording: screen.state(.screenRecording))
    return all.compactMap { r in
      if r.kind == .accessibility { return nil }
      guard r.kind == .screenRecording else { return r }
      var s = r
      s.title = MacWords.screenRowTitle
      s.why = "Your agent can see, click and type in almost any app on this Mac, unless you limit it under \"\(ScreenAllowedAppsModel.title)\"."
      s.state = combined
      return s
    }
  }

  private var appsCount: Int {
    _ = tick
    return ScreenHelperHost.shared.store.map { ScreenAllowedAppsModel(store: $0).rows.count } ?? 0
  }

  private func retest() {
    Task { @MainActor in
      tick += 1
      await screen.runTest()
      tick += 1
    }
  }

  private var screenStatusLines: [String] {
    _ = tick
    return screen.statusLines
  }

  private func reloadNotify() { Notifier.shared.currentPermission { notify = $0 } }

  private func rows(in g: PermissionsModel.Group) -> [PermissionsModel.Row] { rows.filter { PermissionsModel.group($0.state) == g } }

  var body: some View {
    VStack(alignment: .leading, spacing: 20) { sharedRows }
    .onAppear {
      reloadNotify()
      retest()
      openFold()
    }
    .onChange(of: shownRow) { openFold() }
    // He may have changed Talos in System Settings and come back: look again.
    .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in lookAgain() }
    .onDisappear { RelaunchGuard.shared.disarm() }  // the grant is over: a later Force Quit must not bring Talos back
  }

  private func lookAgain() {
    tick += 1
    reloadNotify()
    retest()
  }

  /// A search result inside "Apps it may use" opens it.
  private func openFold() {
    if let shownRow, [.screenAnyApp, .allowedApps, .screenTest].contains(shownRow) { showApps = true }
  }

  // MARK: the rows of one Settings

  /// What macOS says no to first, then what has not come up, then what is allowed.
  @ViewBuilder private var sharedRows: some View {
    if capture.wantsScreenRecording && !LiveScreenPermissions().screenRecording() {
      SettingsCaption(MacSettingsText.screenshotNeedsScreen, color: SP.orange).accessibilityIdentifier("screenshot-needs-screen")
    }
    let all = PermissionsModel.foldersAsOne(rows)
    let groups: [(String, PermissionsModel.Group)] = [("Not allowed yet", .notAllowed), ("Not asked yet", .notAskedYet), ("Allowed", .allowed)]
    ForEach(groups, id: \.0) { title, group in
      let list = all.filter { PermissionsModel.group($0.state) == group }
      if !list.isEmpty {
        SettingsSection(title: title) {
          SettingsCard {
            ForEach(Array(list.enumerated()), id: \.element.id) { i, r in
              if i > 0 { SettingsDivider() }
              sharedRow(r)
            }
          }
        }
      }
    }
    if showApps { screenSection }
    SettingsCard {
      SettingsMacRow(.checkPermissions) {
        Button("Check") { lookAgain() }.buttonStyle(SettingsPillStyle()).accessibilityLabel("Check again")
      } below: {
        SettingsCaption(PermissionsModel.reopenNote, size: 12)
      }
    }
  }

  private func sharedRow(_ r: PermissionsModel.Row) -> some View {
    SettingsMacRow(MacSettingsNativeRow(r.kind), line: r.kind == .notifications ? r.why : nil) {
      HStack(spacing: 12) {
        if r.state == .granted { Text("Allowed").settingsFont(13).foregroundStyle(SP.muted) }
        buttons(r)
      }
    } below: {
      if r.kind == .screenRecording {
        if r.state != .granted { ForEach(screenStatusLines, id: \.self) { SettingsCaption($0, color: SP.orange, size: 12) } }
      } else if let n = r.stateNote {
        SettingsCaption(n, color: r.state == .missing ? SP.orange : SP.muted, size: 12)
      }
    }
  }

  @ViewBuilder private func buttons(_ r: PermissionsModel.Row) -> some View {
    let wanted = r.state == .missing
    if r.kind == .screenRecording {
      VStack(alignment: .trailing, spacing: 4) {
        if r.state != .granted {
          Button("Allow\u{2026}") {
            RelaunchGuard.shared.arm()  // macOS offers Quit & Reopen after a Screen Recording allow
            if screen.state(.accessibility) != .granted { screen.grant(.accessibility) }
            if screen.state(.screenRecording) != .granted { screen.grant(.screenRecording) }
            retest()
          }
          .buttonStyle(SettingsPillStyle(kind: wanted ? .primary : .outline))
          .accessibilityIdentifier("allow-screen")
        }
        Button(MacWords.appsItMayUse(appsCount)) { showApps.toggle() }
          .buttonStyle(SettingsLinkStyle())
          .accessibilityIdentifier("apps-it-may-use")
      }
    } else {
      switch r.button {
    case .grant(let url):
      VStack(alignment: .trailing, spacing: 4) {
        Button("Allow\u{2026}") {
          RelaunchGuard.shared.arm()  // macOS offers Quit & Reopen after a Screen Recording allow
          screen.grant(r.kind == .screenRecording ? .screenRecording : .accessibility)
          retest()
        }
        .buttonStyle(SettingsPillStyle(kind: wanted ? .primary : .outline))
        Button("Open System Settings") {
          RelaunchGuard.shared.arm()
          if let u = URL(string: url) { NSWorkspace.shared.open(u) }
        }
        .buttonStyle(SettingsLinkStyle(size: 12))
      }
    case .openSettings(let url):
      Button(wanted ? "Allow\u{2026}" : "Open System Settings") {
        RelaunchGuard.shared.arm()  // macOS may offer Quit & Reopen after an allow
        if let u = URL(string: url) { NSWorkspace.shared.open(u) }
      }
      .buttonStyle(SettingsPillStyle(kind: wanted ? .primary : .outline))
    case .triggerPrompt:
      Button("Ask now") {
        RelaunchGuard.shared.arm()
        if r.kind == .automation {
          PermissionChecks.askAutomation()
        } else {
          asked.formUnion(PermissionsModel.folders.contains(r.kind) ? PermissionsModel.folders : [r.kind])
        }
        tick += 1
      }
      .buttonStyle(SettingsPillStyle())
    case .none:
      EmptyView()
    }
    }
  }

  /// "See and use the screen": the apps it may use, the test of the screen helper, and the way to take an app away.
  private var screenSection: some View {
    SettingsSection(title: "Apps and the screen test") {
      SettingsCard {
        VStack(alignment: .leading, spacing: 8) {
          SettingsCaption(ScreenSetupText.header)
          if screen.showStaleEntry {
            SettingsCaption(ScreenSetupText.staleEntry, color: SP.orange, size: 12).accessibilityIdentifier("screen-stale-entry")
          } else if screen.showReopen {
            SettingsCaption(ScreenSetupText.reopen, color: SP.orange, size: 12).accessibilityIdentifier("screen-reopen")
          }
          HStack {
            Button("Test screen control") { retest() }.buttonStyle(SettingsPillStyle()).disabled(screen.testing)
            Spacer()
          }
          .settingsRow(.screenTest)
          SettingsDivider()
          ScreenAllowedAppsSection(model: model)
        }
        .padding(.horizontal, look == nil ? 18 : 0).padding(.vertical, 14)
      }
    }
  }
}
