import SwiftUI
import TalosDesktopCore

/// One Settings, Accounts: the Claude account the agent uses, and whether this Mac is connected so a phone can reach the agent through it.
/// Drawn by this app, also inside the Talos page: nothing here is told to the page. The rows and their words are the shared list's
/// (`MacSettingsNativeRow`); one that does not apply on this Mac says why.
extension SettingsView {
  var accountsTab: some View {
    SettingsPage(title: MacSettingsSection.accounts.title) {
      SettingsCard {
        SettingsMacRow(.claudeAccount) {
          Button("Switch account\u{2026}") { model.showSignIn(startNow: true) }
            .buttonStyle(SettingsPillStyle())
            .accessibilityIdentifier("switch-account").background(PostedOK())
        }
        SettingsDivider()
        SettingsMacRow(.connectThisMac, line: macDetail) {
          connectButtons
        } below: {
          if web.onRailway { SettingsCaption(PhoneServerCopy.updates, size: 12) }
        }
        SettingsDivider()
        SettingsMacRow(.signOutWindow, line: web.pageState == .signedIn ? nil : "The Talos window isn't signed in.") {
          Button("Sign out\u{2026}") { SignOutAction.run(web: web) }
            .buttonStyle(SettingsPillStyle())
            .disabled(web.pageState != .signedIn)
            .accessibilityIdentifier("sign-out-window").background(PostedOK())
        }
        SettingsDivider()
        SettingsMacRow(.disconnectThisMac, line: !web.hasRelay ? "This Mac hasn't joined a Talos server." : web.onOwnServer ? OwnServerCopy.disconnect : nil) {
          Button("Disconnect\u{2026}") {
            commitDrafts()
            web.forgetThisMac(config: model.configNow)
          }
          .buttonStyle(SettingsPillStyle(kind: .danger))
          .disabled(!web.hasRelay || web.onOwnServer)
          .accessibilityIdentifier("disconnect-this-mac").background(PostedOK())
        }
        // not in the shared list: the page's Account & devices sends people to this button
        if let phone = SignInAction.phoneTitle(model: model) {
          SettingsDivider()
          SettingsRow(title: "Your phone") {
            Button(phone) { SignInAction.startPhone(model: model) }
              .buttonStyle(SettingsPillStyle())
              .accessibilityIdentifier("connect-phone").background(PostedOK())
          }
        }
      }
      AgentCopyCard(model: model)
    }
  }

  @ViewBuilder private var connectButtons: some View {
    switch offer {
    case .signedIn: EmptyView()
    case .button:
      Button("Connect\u{2026}") {
        commitDrafts()
        SignInAction.start(model: model)
      }
      .buttonStyle(SettingsPillStyle(kind: .primary))
      .accessibilityIdentifier("connect-this-mac").background(PostedOK())
    case .unreachable: Button("Try now") { web.retryNow() }.buttonStyle(SettingsPillStyle()).background(PostedOK())
    case .needsRelay:
      Button(JoinCopy.settingsButton) { openJoin() }
        .buttonStyle(SettingsPillStyle(kind: .primary))
        .accessibilityIdentifier("phone-join-open")
    case .connecting: ProgressView().controlSize(.small)
    }
  }
  private var offer: SignInHelp.Offer { SignInHelp.offer(hasRelay: web.hasRelay, page: web.pageState, devicePinned: web.devicePinned) }

  private var macDetail: String {
    switch offer {
    case .signedIn: return web.onOwnServer ? "The Talos window is connected to your agent." : phoneLine
    case .connecting: return "Talos is reaching your Talos server."
    case .unreachable: return PageState.unreachableLine
    case .needsRelay: return MacWords.phoneNeedsServer
    case .button where web.onOwnServer: return "Connect the Talos window to your agent. Talos shows four words to check."
    case .button: return "Connect this Mac so your phone can reach your agent through it. Talos shows four words to check."
    }
  }

  /// Whether a phone can reach the agent through this Mac is a different fact from the window being signed in: it is the menu's
  /// "Your Mac:" word (Talos on this Mac, carrying messages to the Talos server).
  private var phoneLine: String {
    switch status.summary.macConnection {
    case "connected": return "Your Mac is connected, so your phone can reach your agent through it."
    case "checking": return "Checking whether your phone can reach your agent through this Mac\u{2026}"
    default: return "Your Mac is not connected right now, so your phone can't reach your agent through it. Your agent may not be running."
    }
  }
}
