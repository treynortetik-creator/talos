import AppKit
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// "My agent now": what the agent is doing, Start or Stop, Restart, and what Talos has to say about it. It stands at the top of the Agent tab
/// and is drawn by this app also inside the Talos page, because no web message may lift the person's own Stop. What needs more words, or ends
/// something else, is in Setup.
struct MacAgentNow: View {
  @ObservedObject var model: SupervisorController
  @ObservedObject var web = WebController.shared
  @ObservedObject var status = StatusCoordinator.shared
  @ObservedObject var helper = SuperviseAgentHost.shared
  @Environment(\.settingsLook) private var look
  @State private var asksToStop = false
  @State private var fixedHeight: CGFloat = 0
  @State private var moreHeight: CGFloat = 0
  var body: some View {
    Group {
      if let look { inThePage(look) } else { alone }
    }
    .background(PressWindowReader(site: .agentNow))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("agent-now")
  }

  /// The state and the buttons are always in sight and the rest scrolls. Where those two do not fit neither is there, so Start never
  /// stands there without the state; a sentence asks for a bigger window.
  private func inThePage(_ look: MacSettingsLook) -> some View {
    let rem = 16 * look.textSize.scale
    return ViewThatFits(in: .vertical) {
      VStack(alignment: .leading, spacing: 8) {
        VStack(alignment: .leading, spacing: 8) { fixed }
          .onGeometryChange(for: CGFloat.self, of: \.size.height) { fixedHeight = $0; askForRoom() }
        ScrollView {
          more.frame(maxWidth: .infinity, alignment: .leading).background(ThinScroller())
            .onGeometryChange(for: CGFloat.self, of: \.size.height) { moreHeight = $0; askForRoom() }
        }
        .frame(minHeight: 0, idealHeight: 0, maxHeight: .infinity)
      }
      .onAppear { askForRoom() }  // back after it did not fit: the heights are known and are not told again
      // larger text than a moment ago: all the room there is, and then again only what it needs
      MacPartTooSmall(section: .agentNow).onAppear { web.agentNowHeight = MacSettingsPlace.agentNowHeights.upperBound }
    }
    .padding(.horizontal, rem).padding(.vertical, 8)
    .frame(maxWidth: 42 * rem, maxHeight: .infinity)
    .frame(maxWidth: .infinity)
    .background(SP.cream)
  }

  /// The page leaves as much room as this needs: 8 above and below, and 8 between the buttons and the rest.
  private func askForRoom() {
    guard fixedHeight > 0 else { return }
    web.agentNowHeight = MacSettingsPlace.agentNowHeight(fixed: fixedHeight + 16, more: moreHeight + 8)
  }

  private var alone: some View {
    SettingsCard {
      VStack(alignment: .leading, spacing: 10) {
        fixed
        more
      }
      .padding(.horizontal, 18).padding(.vertical, 12)
    }
  }

  @ViewBuilder private var fixed: some View {
    Text(line).settingsFont(15, .semibold).foregroundStyle(SP.ink).fixedSize(horizontal: false, vertical: true)
      .accessibilityAddTraits(.isHeader)
      .accessibilityIdentifier("agent-now-state")
    HStack(spacing: 8) {
      switch offered {
      case .start:
        Button(MacAgentNowText.start) { model.startFromAgentNow() }
          .buttonStyle(SettingsPillStyle(kind: startWaits == nil ? .primary : .outline)).disabled(startWaits != nil)
          .accessibilityIdentifier("agent-now-start").background(PostedOK())
      case .stop:
        // one button for both, so the keyboard stays on it: a second press of the same finger or key stops nothing
        Button(asksToStop ? "Cancel" : MacAgentNowText.stop) { asksToStop.toggle() }
          .buttonStyle(SettingsPillStyle()).accessibilityIdentifier(asksToStop ? "agent-now-stop-no" : "agent-now-stop").background(PostedOK())
      case nil: EmptyView()
      }
      if asksToStop, offered == .stop {
        Button(MacAgentNowText.stopMyAgent) {
          asksToStop = false
          model.stopFromAgentNow()
        }
        .buttonStyle(SettingsPillStyle(kind: .danger))
        .accessibilityIdentifier("agent-now-stop-yes").background(PostedOK())
      } else {
        Button(MacAgentNowText.restart) { model.restartFromPress(site: .agentNow, asked: true) }
          .buttonStyle(SettingsPillStyle())
          .disabled(!mayRestart)
          .accessibilityLabel(MacWords.restartMyAgent)
          .accessibilityIdentifier("agent-now-restart").background(PostedOK())
      }
    }
    if let startWaits { SettingsCaption(startWaits, color: SP.ink).accessibilityIdentifier("agent-now-start-waits") }
  }

  /// Why Start would do nothing, beside the button and never behind "and 1 more".
  private var startWaits: String? { offered == .start ? model.startBlock : nil }

  @ViewBuilder private var more: some View {
    VStack(alignment: .leading, spacing: 6) {
      if asksToStop, offered == .stop {
        // by the setting, not by what runs: how long the Stop lasts is up to the side the agent would start on
        SettingsCaption(MacAgentNowText.stopQuestion(onSdk: model.mainOnSdkNow), color: SP.ink)
      } else {
        let notices = MacAgentNotices.now(model, helper).filter { $0.text != startWaits }
        if let first = notices.first { MacAgentNotice(notice: first) }
        if notices.count > 1 {
          Button(MacAgentNowText.more(notices.count - 1)) { MacAgentMoreWindow.show(model: model) }.buttonStyle(SettingsLinkStyle()).background(PostedOK())
        }
        if !status.sdk.rows.isEmpty {
          Button(MacAgentNowText.threadSessions(status.sdk.rows.count)) { MacAgentMoreWindow.show(model: model) }
            .buttonStyle(SettingsLinkStyle())
            .accessibilityIdentifier("agent-now-threads").background(PostedOK())
        }
      }
    }
  }

  /// The menu's own first line, so the two never disagree.
  private var line: String {
    StatusMenuModel.status(model.menuFacts(web: web, status: status, helper: helper)).line
  }

  private var offered: MacAgentNowText.Button? {
    // a card whose button needs its words or ends something (start anyway, a new conversation, a reset) is Setup's
    let card = model.notRunningCard
    let plain = card.map { $0.action == .start || $0.action == .tryAgain } ?? !model.retryCannotWork
    let place = model.agentPlace
    // set to run without a window but stopped in one: the helper may not have heard of the Stop yet, and Start is there all the same
    let stoppedHere = model.notRunningState == .stoppedByOwner && !place.isUp
    return MacAgentNowText.button(
      startOffered: model.configured && (place.onSdk ? model.sdkStartOffered || stoppedHere : !place.isUp && plain),
      up: place.isUp, mayStop: place.onSdk ? !model.sdkHelperStoppedNow : model.supervisor.holdsSessionLock,
      stopping: helper.quitStopping || helper.stopping)
  }

  private var mayRestart: Bool {
    let place = model.agentPlace
    return place.isUp && !place.moveWaits && !helper.quitStopping && !helper.stopping
      && RestartAgentMenu.enabled(
        configured: model.configured, onSdk: place.onSdk, sdkMainRunning: model.sdkMainRunningNow, helperStopped: model.sdkHelperStoppedNow,
        sessionIsUp: model.sessionIsUp, holdsSessionLock: model.supervisor.holdsSessionLock)
  }
}

/// One thing Talos has to say about the agent, and how it is put away where it can be.
struct MacAgentNotices {
  var text: String
  var dismiss: (@MainActor () -> Void)?
  /// What the company's IT team is to be asked, when the line says so.
  var forIT: String?
  /// It names a thread: covered while private details are hidden.
  var named = false

  /// The reason it is not running and Talos's own notice first, then what a thread waits for, then the background helper.
  @MainActor static func now(_ model: SupervisorController, _ helper: SuperviseAgentHost) -> [MacAgentNotices] {
    // "Quit and stop" under way: nothing here contradicts it. Without a window the card, which speaks of a window, is wrong for the first seconds.
    // Nor is a Stop on file news about an agent that runs, whichever side it runs on.
    let runsAgain = model.notRunningState == .stoppedByOwner && model.agentPlace.isUp
    var card = helper.quitStopping || model.mainOnSdkNow || runsAgain ? nil : model.notRunningCard
    if !helper.quitStopping, model.sdkStartOffered, MainAppPane.sdkRecovery(FileManager.default.contents(atPath: SupervisorController.configPath)),
      let stop = SdkMainStop.read(FileManager.default.contents(atPath: model.workersHome + "/" + SdkMainStop.statusFile), reasons: SdkMainSwitchCheck.giveUpReasons),
      stop.sdkRecoveryFailed {
      card = NotRunningCard.make(.failed(sentence: Supervisor.StopReason.startFailed("").plainSentence, retryCannotWork: false))
    }
    let blocked: Bool = { if case .blocked = model.status.phase { return true } else { return false } }()
    let lines = StatusMenuModel.noticeLines(card: card?.reason, liveNotice: BlockedText.notice(model.liveNotice, whileBlocked: blocked))
    var out: [MacAgentNotices] = lines.map { line in
      let ask = JoinCopy.forIT(line).flatMap { _ in
        JoinCopy.forIT(line, host: JoinUndo.currentHost(bridgeEnv: JoinLive.bridgeEnv(model.configNow, home: nil)))  // the file is read only then
      }
      guard line == model.liveNotice, StatusMenuModel.canDismiss(line) else { return MacAgentNotices(text: line, forIT: ask) }
      return MacAgentNotices(text: line, dismiss: { model.dismissNotice() }, forIT: ask)
    }
    if !model.threadNotice.isEmpty {
      var waiting = MacAgentNotices(text: model.threadNotice, named: true)
      if model.canDismissThreadNotice { waiting.dismiss = { model.dismissThreadNotice() } }
      out.append(waiting)
    }
    if model.configured {
      out += SuperviseAgent.cardLines(helper.state, problem: helper.lastProblem, runtime: nil).map { MacAgentNotices(text: $0) }
    }
    return out
  }
}

struct MacAgentNotice: View {
  let notice: MacAgentNotices
  @ObservedObject private var web = WebController.shared
  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      SettingsCaption(notice.text).blur(radius: notice.named && web.hidePrivateDetails ? 7 : 0)
      if let ask = notice.forIT { CopyForIT(ask: ask).buttonStyle(SettingsLinkStyle(size: 12)).background(PostedOK()) }
      if let dismiss = notice.dismiss { Button(OnboardingCopy.dismissNotice) { dismiss() }.buttonStyle(SettingsLinkStyle(size: 12)).background(PostedOK()) }
    }
  }
}

/// The small window behind "and 2 more" and "3 thread sessions": every notice, and each thread's own screen. A window and not a sheet: on a
/// sheet Talos drops the clicks of somebody who shares this Mac's screen.
@MainActor
enum MacAgentMoreWindow {
  private static var window: NSWindow?

  static func show(model: SupervisorController) {
    let w = window ?? NSWindow(contentRect: NSRect(x: 0, y: 0, width: 420, height: 360), styleMask: [.titled, .closable, .resizable], backing: .buffered, defer: false)
    if window == nil {
      w.title = MacAgentNowText.moreTitle
      w.isReleasedWhenClosed = false
      w.contentMinSize = NSSize(width: 320, height: 200)
      w.center()
      window = w
    }
    w.contentView = NSHostingView(rootView: MacAgentMore(model: model))
    w.makeKeyAndOrderFront(nil)
  }
}

struct MacAgentMore: View {
  @ObservedObject var model: SupervisorController
  @ObservedObject var status = StatusCoordinator.shared
  @ObservedObject var helper = SuperviseAgentHost.shared
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 20) {
        let notices = MacAgentNotices.now(model, helper)
        if !notices.isEmpty {
          VStack(alignment: .leading, spacing: 12) {
            ForEach(Array(notices.enumerated()), id: \.offset) { MacAgentNotice(notice: $0.element) }
          }
        }
        if !status.sdk.rows.isEmpty {
          SettingsSection(title: "Thread sessions") {
            SettingsCard {
              ForEach(Array(status.sdk.rows.enumerated()), id: \.element.id) { i, row in
                if i > 0 { SettingsDivider() }
                SettingsRow(title: row.title, size: 14) {
                  Button("Open its screen") { SdkTerminalAction.open(row.id, model: model) }
                    .buttonStyle(SettingsLinkStyle()).disabled(!row.canOpenTerminal)
                }
              }
            }
          }
          if let note = status.sdk.note { SettingsCaption(note, size: 12) }
        }
        if notices.isEmpty, status.sdk.rows.isEmpty { SettingsCaption("Nothing to tell right now.") }
      }
      .padding(20)
      .frame(maxWidth: .infinity, alignment: .leading)
    }
    .background(SP.cream)
  }
}
