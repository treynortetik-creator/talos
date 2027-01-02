import AppKit
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// Sign this Mac in: one action for the menu, Settings and the setup screen.
@MainActor
enum SignInAction {
  static func start(model: SupervisorController) {
    guard !OwnWindowGate.active, !MovedAwayController.shared.show() else { return }  // before the sign-out below
    if OwnWindowPress.isDue(home: OwnServerHost.home(model)) { return OwnWindowPress.shared.show(model: model) }
    wire(model: model)
    let web = WebController.shared
    // a window signed in as a device this Mac has not pinned has no pairing to do: it signs out first, then connects (#1362)
    guard ConnectOffer.signsOutFirst(page: web.pageState, devicePinned: web.devicePinned) else {
      PairingController.shared.start(config: model.supervisor.currentConfig(), web: web)
      return
    }
    Task {
      await web.signOut()
      PairingController.shared.start(config: model.supervisor.currentConfig(), web: web)
    }
  }

  /// The page's Start again: the old try (if one is still waiting) is ended, and this Mac's own window gets a fresh code.
  static func restart(model: SupervisorController) {
    restart(
      controller: .shared, config: model.supervisor.currentConfig(), web: .shared, setupMacActive: OnboardingShared.thisMacStepActive,
      wire: { wire(model: model) })
  }

  /// The page's Start again, on its parts so a test drives the real controller: the gate first (`acceptPageRestart`), then the wiring, then the new code.
  static func restart(controller: PairingController, config: DesktopConfig, web: WebController, setupMacActive: Bool, wire: () -> Void) {
    guard !OwnWindowGate.active, controller.acceptPageRestart(setupMacActive: setupMacActive) else { return }
    wire()
    controller.restart(config: config, web: web)
  }

  /// No phone reaches this Mac yet: it has no Talos server, or the one inside this app.
  static var phoneNeedsServer: Bool { !WebController.shared.hasRelay || WebController.shared.onOwnServer }

  /// What the menu and Settings call the way to a phone; nil: none before setup is done.
  static func phoneTitle(model: SupervisorController) -> String? {
    phoneNeedsServer ? PhoneServerCopy.button : StatusMenuModel.connectPhoneTitle(setupDone: model.configured)
  }

  /// The status menu's "Connect a phone…": the same phone pairing as the setup screen's phone step, in its own window.
  static func startPhone(model: SupervisorController) {
    guard !OwnWindowGate.active else { return }
    if phoneNeedsServer || PhoneServerModel.shared.showsPhone { return PhoneServerWindow.show() }
    wire(model: model)
    PairingController.shared.start(config: model.supervisor.currentConfig(), web: WebController.shared, purpose: .phone, ownWindow: true)
  }

  /// What the pairing window asks of the app: the details pane, whether the agent is running (the pane phase, or Main up on the SDK) and the Start button.
  static func wire(model: SupervisorController) {
    TerminalWindowController.shared.attach(model: model)
    let sup = model.supervisor
    // read here, on the main actor: the state itself is also asked for off it
    let onSdk = model.mainOnSdk || model.mainOnSdkNow
    let statusFile = model.workersHome + "/" + SdkMainStop.statusFile
    // The pane stays idle while the background agent starts.
    PairingController.shared.sdkStarting = {
      onSdk && sup.status.phase == .idle && !SdkMainStop.helperNotRunning(FileManager.default.contents(atPath: statusFile))
    }
    PairingController.shared.agentState = {
      let status = sup.status
      var signedOut = onSdk && SdkMainStop.signInNeeded(FileManager.default.contents(atPath: statusFile))
      if case .dialog(let label)? = status.needsYou, Supervisor.isSignIn(label: label) { signedOut = true }
      return status.pairingState.behindSignIn(signedOut)
    }
    PairingController.shared.signInToClaude = { [weak model] in model?.showSignIn(startNow: true) }
    PairingController.shared.startAgent = { [weak model] asOwner in _ = model?.startFromPress(asOwner: asOwner) }
  }

  /// Puts text on a pasteboard (the general one unless a test hands in its own).
  static func copy(_ text: String, to pb: NSPasteboard = .general) {
    pb.clearContents()
    pb.setString(text, forType: .string)
  }
}

/// "Sign this device in": the button when it can do the job, and the exact command with a Copy button when it can't, or
/// when the owner would rather type it. Shown on the setup screen and in Settings.
struct SignInPanel: View {
  @ObservedObject var model: SupervisorController
  /// Setup keeps only the run-it-yourself command: signing in has one button, in Accounts ("Connect this Mac").
  var showButton = true
  @ObservedObject private var web = WebController.shared
  @State private var command = SignInHelp.command(resolved: nil)
  @State private var copied = false

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      if showButton {
        Text("Sign this device in").font(.headline)
        // Sign in is offered only when the page itself said the owner is signed out (audit D46): a relay that is down or a page
        // still loading must not look like a signed-out Mac, and a second enroll would mint a code for a device already pinned.
        switch SignInHelp.offer(hasRelay: web.hasRelay, page: web.pageState, devicePinned: web.devicePinned) {
          case .needsRelay:
            HStack {
              Button("Sign in\u{2026}") {}.disabled(true)
              Text(MacWords.needsServerAddress).settingsFont(alone: .caption, page: 12).foregroundStyle(.secondary)
            }
          case .signedIn: Text("This Mac is signed in.").foregroundStyle(.secondary)
          case .connecting: Text("Connecting to Talos\u{2026}").foregroundStyle(.secondary)
          case .unreachable:
            HStack {
              Text(PageState.unreachableLine).foregroundStyle(.secondary)
              Button("Try now") { web.retryNow() }
            }
          case .button:
            Button("Sign in\u{2026}") {
              SignInAction.start(model: model)
            }
            Text("Talos runs the sign-in for you. It shows four words in a small Sign this Mac in window: press The words match when they are the same as the Talos window.")
              .settingsFont(alone: .caption, page: 12).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
        }
      }
      DisclosureGroup(OnboardingCopy.details) {
        Text("Copy the sign-in command below.").settingsFont(alone: .caption, page: 12).foregroundStyle(.secondary)
        HStack(alignment: .firstTextBaseline) {
          Text(command).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
            .blur(radius: web.hidePrivateDetails ? 7 : 0)
            .fixedSize(horizontal: false, vertical: true)
          Spacer()
          Button(copied ? "Copied" : "Copy") {
            SignInAction.copy(command)
            copied = true
          }
        }
        Text(SignInHelp.how).settingsFont(alone: .caption, page: 12).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      }
      .background(PostedOK())
    }
    .task {
      let cfg = model.supervisor.currentConfig()
      let resolved = await Task.detached { TalosAppCLI.resolve(config: cfg)?.command }.value
      command = SignInHelp.command(resolved: resolved, env: cfg.env)
    }
  }
}
