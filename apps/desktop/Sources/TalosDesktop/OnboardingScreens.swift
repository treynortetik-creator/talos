import AppKit
import CoreImage
import SwiftUI
import TalosDesktopCore

/// What the screens show besides the flow's own state: facts the app knows (the sign-in page's link, a code box).
struct OnboardingExtras: Equatable {
  /// How much the agent asks, when this setup or an earlier one was already told; nil: not yet, so Auto. Welcome doesn't ask.
  var savedPermissionMode: PermissionMode?
  var signInLink: String?
  var signInWantsCode = false
  /// `talos-app claude install` ended without Claude being there: the Claude row says so under its button.
  var installFailed = false
  /// The agent folder is being updated ("Update it" was pressed): the ready screen says so.
  var updatingFolder = false
  var failureDetail: String?
  /// Copy details was pressed on the failed screen showing now.
  var detailsCopied = false
  /// #1393: the failed Start screen offers "Fix it and start" (the helper's refusal names an older kit's helper).
  var replaceHelperOffered = false
  /// #1393: "Fix it and start" is running (up to two minutes): the screen says so and Start again waits.
  var replacing = false
  /// Stop was pressed while Talos started, and was not taken.
  var stopFailed = false
  /// The last question's words differ on a Mac without a battery.
  var hasBattery = true
  /// The invite screen: what going on without an invite would set aside (nil: nothing would move).
  var oldRelayWarning: String?
  /// The screen after "Continue without an invite": what was moved, or the problem.
  var oldRelayNote: String?
  /// The server under Connect this Mac; nil: the button cannot be pressed yet.
  var macServer: String?
  /// The agent that came back from a copy.
  var restored: RestoredAgent?
  /// The device whose Remove was pressed (it is asked once more), the one being removed, and that the last try failed.
  var askRemove: String?
  var removing: String?
  var removeFailed = false
}

/// The buttons and links of every screen, handed in by the coordinator (a screenshot passes empty ones).
struct OnboardingActions {
  var getStarted: (PermissionMode) -> Void = { _ in }
  /// "I have a copy of my agent".
  var haveCopy: (PermissionMode) -> Void = { _ in }
  var chooseCopy: () -> Void = {}
  var bringBack: () -> Void = {}
  var putAside: () -> Void = {}
  var openAskPage: () -> Void = {}
  var takeOverAgain: () -> Void = {}
  var askRemove: (String?) -> Void = { _ in }
  var removeDevice: (String) -> Void = { _ in }
  /// Folders put aside, by their names from the home folder: shown in Finder, hidden ones too.
  var showAside: ([String]) -> Void = { _ in }
  var broughtBackSeen: () -> Void = {}
  var tryAgain: () -> Void = {}
  var continuePressed: () -> Void = {}
  var signIn: () -> Void = {}
  /// "Install Claude" / "Update Claude" on the Claude row.
  var installClaude: () -> Void = {}
  /// "Try again" when Talos could not check Claude.
  var retryReadiness: () -> Void = {}
  /// This Mac's recent Claude chats (folders and times; nil: they could not be looked for), and copying the ticked ones in (nil: it failed).
  var listPastChats: @MainActor () async -> [PastChat]? = { [] }
  var addPastChats: @MainActor ([String]) async -> PastChatsAdded? = { _ in nil }
  /// Start, lit only when the Claude row is Ready.
  var startTalos: () -> Void = {}
  /// Stop, while Talos starts.
  var stopStart: () -> Void = {}
  var startAnyway: () -> Void = {}
  var openSignInPage: () -> Void = {}
  var submitCode: (String) -> Void = { _ in }
  var back: () -> Void = {}
  var choosePhone: () -> Void = {}
  var chooseThisMacOnly: () -> Void = {}
  var chooseJoin: () -> Void = {}
  var joinBack: () -> Void = {}
  /// "Start Talos" after a server was joined.
  var joinDone: () -> Void = {}
  var withoutInvite: () -> Void = {}
  var wordsMatch: (NSEvent?, NSButton) -> Void = { _, _ in }
  var wordsDontMatch: () -> Void = {}
  /// The answer to "Keep this Mac awake?".
  var keepAwake: (Bool) -> Void = { _ in }
  var retryPairing: () -> Void = {}
  /// A start that failed: try again, or copy the details.
  var startAgain: () -> Void = {}
  /// "Fix it and start" on a failed start whose cause is an older kit's helper.
  var replaceHelper: () -> Void = {}
  var macTryAgain: () -> Void = {}
  /// Connect this Mac, with the event and the button so the click can be checked.
  var connectMac: (NSEvent?, NSButton) -> Void = { _, _ in }
  var wordsInstead: () -> Void = {}
  var setUpWithoutServer: () -> Void = {}
  var copyDetails: () -> Void = {}
  var showAppleWindow: () -> Void = {}
  /// Not enough free space for Apple's install: look again.
  var recheckSpace: () -> Void = {}
  /// Opens System Settings at General > Storage.
  var openStorage: () -> Void = {}
  /// Asks Apple's installer without the space check (Apple's own installer has the final say).
  var tryAnyway: () -> Void = {}
  /// The update card's primary button.
  var updateFolder: () -> Void = {}
  /// Opens the folder picker; the setup goes on with the folder chosen.
  var chooseAnotherFolder: () -> Void = {}
  /// The answers about a copy of Talos that setup found.
  var useFoundCopy: () -> Void = {}
  var getFreshCopy: () -> Void = {}
  var reportBug: () -> Void = {}
}

/// The setup window's one view: the screen for the flow's step. Pure of any process; `OnboardingCoordinator` feeds it.
struct OnboardingRootView: View {
  var flow: OnboardingFlow
  var extras = OnboardingExtras()
  var actions = OnboardingActions()
  /// The Join a server screen's model; nil in a screenshot of the other steps.
  var join: JoinServerModel?

  var body: some View {
    Group {
      switch flow.step {
      case .welcome: WelcomeScreen(saved: extras.savedPermissionMode, actions: actions)
      case .copy: CopyScreen(flow: flow, actions: actions)
      case .takeOver: TakeOverScreen(flow: flow, extras: extras, actions: actions)
      case .broughtBack: BroughtBackScreen(flow: flow, extras: extras, actions: actions)
      case .ready:
        switch flow.download {
        case .offline: OfflineScreen(flow: flow, pct: flow.shownPct, extras: extras, actions: actions)
        case .failed(_, let failure): StoppedScreen(flow: flow, failure: failure, actions: actions)
        default: ReadyScreen(flow: flow, extras: extras, actions: actions)
        }
      case .appleTools: AppleToolsScreen(flow: flow, actions: actions)
      case .readiness: ReadinessScreen(flow: flow, extras: extras, actions: actions)
      case .thisMac: ThisMacScreen(flow: flow, extras: extras, actions: actions)
      case .phone where flow.ownServer:
        PhoneServerPage(
          model: .shared, flow: flow, pasteInvite: actions.chooseJoin, done: actions.chooseThisMacOnly, leave: OnboardingCopy.phoneNo)
          .onAppear { if let m = SupervisorController.current { PhoneServerModel.shared.opened(.live(model: m)) } }
          .onDisappear { PhoneServerModel.shared.closed() }
      case .phone: PhoneScreen(flow: flow, actions: actions)
      case .pair: PairScreen(flow: flow, actions: actions)
      case .awake: AwakeScreen(flow: flow, battery: extras.hasBattery, actions: actions)
      case .join:
        if let join { JoinStepScreen(flow: flow, warning: extras.oldRelayWarning, model: join, actions: actions) }
      case .hello:
        Color.clear  // the Talos window takes over; nothing of the setup is left on screen
      }
    }
    .frame(width: OB.width, height: OB.height)
    .environment(\.colorScheme, .light)  // the setup window is cream either way: some of its parts have fixed light colours
  }
}

private struct Robot: View {
  var size: CGFloat
  var decorative = false
  var body: some View {
    Group {
      if let img = OnboardingFonts.robot() {
        Image(nsImage: img).resizable().interpolation(.high).scaledToFit()
      } else {
        Image(systemName: "figure.stand").resizable().scaledToFit().foregroundStyle(OB.muted)
      }
    }
    .frame(width: size, height: size)
    .accessibilityLabel(decorative ? "" : OnboardingCopy.robotAlt)
    .accessibilityHidden(decorative)
  }
}

@MainActor func muted(_ s: String, size: CGFloat = 16) -> some View {
  Text(s).font(OB.body(size)).foregroundStyle(OB.muted).lineSpacing(size * 0.5 - 4).fixedSize(horizontal: false, vertical: true)
}

// MARK: 1 Welcome

private struct WelcomeScreen: View {
  /// What an earlier choice was: it stays. Without one it is Auto, and Settings changes it.
  var saved: PermissionMode?
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: nil) {
      HStack(spacing: 40) {
        Robot(size: 200)
        VStack(alignment: .leading, spacing: 16) {
          setupHeading(OnboardingCopy.welcomeTitle, size: 36)  // one line beside the robot: 40 was wider than its column
          muted(
            OnboardingCopy.welcome(
              toolsRoute: SourceRoute.decide(expectedSourceSHA256: Bundle.main.object(forInfoDictionaryKey: "TalosSourceSHA256") as? String, safeGit: nil)
                .needsDeveloperTools), size: 17)
          VStack(alignment: .leading, spacing: 10) {
            ForEach(Array(OnboardingCopy.welcomeSteps.enumerated()), id: \.offset) { i, t in
              HStack(spacing: 12) {
                Text("\(i + 1)").font(OB.body(13, .semibold)).frame(width: 28, height: 28).background(Circle().fill(OB.track))
                Text(t).font(OB.body(15))
              }
              .accessibilityElement(children: .combine)
            }
          }
          .padding(.top, 8)
        }
      }
      .padding(.horizontal, 64)
    } footer: {
      Button(AgentRestore.haveCopy) { actions.haveCopy(saved ?? .auto) }.buttonStyle(LinkStyle())
      Spacer()
      Button(OnboardingCopy.getStarted) { actions.getStarted(saved ?? .auto) }.buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
    }
  }
}

// MARK: 2 Getting Talos ready

private struct ReadyScreen: View {
  var flow: OnboardingFlow
  var extras: OnboardingExtras
  var actions: OnboardingActions

  private var pct: Int { if case .running(let p) = flow.download { return p } else { return 100 } }

  var body: some View {
    OBFrame(flow: flow) {
      VStack(alignment: .leading, spacing: 24) {
        HStack(spacing: 24) {
          Robot(size: 96, decorative: true)
          VStack(alignment: .leading, spacing: 8) {
            setupHeading(extras.updatingFolder ? OnboardingCopy.updatingTitle : OnboardingCopy.readyTitle)
            muted(extras.updatingFolder ? OnboardingCopy.updatingBody : OnboardingCopy.readyBody)
            muted(OnboardingCopy.readyNotes, size: 14).padding(.top, 4)
          }
        }
        // one bar for the whole step, and a time only for Claude's download: the rest comes in jumps, so any guess at it was wrong
        VStack(alignment: .leading, spacing: 8) {
          OBBar(pct: flow.shownPct, label: "Setup progress")
          if let line = flow.claudeLine { muted(line, size: 14).accessibilityIdentifier("setup-claude-load") }
        }
        VStack(alignment: .leading, spacing: 10) {
          ForEach(Array(OnboardingFlow.readyLines(pct: pct, done: flow.download == .done).enumerated()), id: \.offset) { i, state in
            HStack(spacing: 12) {
              switch state {
              case .done:
                Image(systemName: "checkmark").font(.system(size: 14, weight: .bold)).foregroundStyle(OB.done).frame(width: 22, height: 22)
              case .active: OBSpinner()
              case .waiting: Circle().fill(OB.dot).frame(width: 8, height: 8).frame(width: 22, height: 22)
              }
              Text(OnboardingCopy.readyLines[i]).font(OB.body(15, state == .active ? .medium : .regular)).foregroundStyle(state == .waiting ? OB.muted : OB.ink)
            }
            .accessibilityElement(children: .combine)
            .accessibilityValue(state == .done ? "done" : (state == .active ? "in progress" : "waiting"))
          }
        }
      }
      .padding(.horizontal, 64)
    } footer: {
      Button(OnboardingCopy.continueButton, action: actions.continuePressed).buttonStyle(PillStyle()).disabled(!flow.continueLit)
    }
  }
}

// MARK: 2b An install from Apple

private struct AppleToolsScreen: View {
  var flow: OnboardingFlow
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: flow) {
      HStack(spacing: 40) {
        VStack(alignment: .leading, spacing: 14) {
          setupHeading(flow.tools.isNeedSpace ? OnboardingCopy.spaceTitle : OnboardingCopy.appleTitle, size: 28)
          switch flow.tools {
          case .asking:
            if flow.appleBehind {
              Text(OnboardingCopy.appleBehind).font(OB.body(16)).lineSpacing(4).fixedSize(horizontal: false, vertical: true)
            } else {
              muted(OnboardingCopy.appleAsking)
              (Text(OnboardingCopy.appleClick).bold() + Text(OnboardingCopy.appleClickRest)).font(OB.body(16)).lineSpacing(4)
                .fixedSize(horizontal: false, vertical: true)
            }
            Button(OnboardingCopy.appleNoWindow, action: actions.showAppleWindow).buttonStyle(LinkStyle())
          case .needSpace(let have):
            muted(OnboardingCopy.spaceBody(have: have))
            Button(OnboardingCopy.tryAgain, action: actions.recheckSpace).buttonStyle(PillStyle())
            HStack(spacing: 20) {
              Button(OnboardingCopy.spaceAnyway, action: actions.tryAnyway).buttonStyle(LinkStyle())
              Button(OnboardingCopy.spaceHow, action: actions.openStorage).buttonStyle(LinkStyle())
            }
          case .installing(let pct):
            muted(OnboardingCopy.appleInstalling)
            HStack {
              Text(OnboardingCopy.appleInstallingLabel).font(OB.body(14, .medium))
              Spacer()
              Text(OnboardingCopy.appleWorking)
                .font(OB.body(14)).foregroundStyle(OB.muted)
            }
            OBBar(pct: pct, label: "Apple's tools, installing")
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        if !flow.tools.isNeedSpace && !flow.appleBehind {
          AppleWindowSketch().opacity({ if case .installing = flow.tools { return 0.45 } else { return 1 } }()).accessibilityHidden(true)
        }
      }
      .padding(.horizontal, 64)
    } footer: {
      Text(flow.tools.isNeedSpace ? OnboardingCopy.spaceFooter : OnboardingCopy.appleFooter).font(OB.body(13)).foregroundStyle(OB.muted).frame(maxWidth: .infinity, alignment: .leading)
      Button(OnboardingCopy.continueButton, action: {}).buttonStyle(PillStyle()).disabled(true)
    }
  }
}

/// A drawing of Apple's own window, so the owner knows which button to press (the mock's right-hand card).
private struct AppleWindowSketch: View {
  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(OnboardingCopy.appleWindowTitle).font(OB.body(13, .semibold)).foregroundStyle(OB.ink)
      Text(OnboardingCopy.appleWindowText).font(OB.body(12)).foregroundStyle(Color(hex: 0x333333)).lineSpacing(2)
        .fixedSize(horizontal: false, vertical: true)
      HStack(spacing: 6) {
        Spacer()
        ForEach(Array(OnboardingCopy.appleWindowButtons.enumerated()), id: \.offset) { i, t in
          let install = i == OnboardingCopy.appleWindowButtons.count - 1
          Text(t).font(OB.body(12, install ? .semibold : .regular)).foregroundStyle(install ? OB.ink : Color(hex: 0x333333)).lineLimit(1).fixedSize()
            .padding(.horizontal, 10).padding(.vertical, 5)
            .background(RoundedRectangle(cornerRadius: 6).fill(install ? OB.accent : Color(hex: 0xEEEEEE)))
            .overlay { if install { RoundedRectangle(cornerRadius: 8).stroke(OB.accent, lineWidth: 3).padding(-5) } }
        }
      }
      .padding(.top, 4)
      Text(OnboardingCopy.appleWindowAgree).font(OB.body(12)).foregroundStyle(Color(hex: 0x555555)).fixedSize(horizontal: false, vertical: true)
    }
    .padding(18)
    .frame(width: 250)
    .background(RoundedRectangle(cornerRadius: 12).fill(Color.white))
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(OB.line, lineWidth: 1))
    .shadow(color: OB.ink.opacity(0.12), radius: 12, y: 8)
  }
}

// MARK: Offline (the one stop that goes on by itself)

private struct OfflineScreen: View {
  var flow: OnboardingFlow
  var pct: Int
  var extras: OnboardingExtras
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: flow) {
      VStack(alignment: .leading, spacing: 24) {
        HStack(spacing: 24) {
          Image(systemName: "wifi.slash").font(.system(size: 40, weight: .regular)).foregroundStyle(OB.danger)
            .frame(width: 96, height: 96).background(RoundedRectangle(cornerRadius: 24).fill(OB.paper))
            .overlay(RoundedRectangle(cornerRadius: 24).stroke(OB.line, lineWidth: 1)).accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 8) {
            setupHeading(OnboardingCopy.offlineTitle)
            muted(OnboardingCopy.offlineBody)
          }
        }
        VStack(alignment: .leading, spacing: 10) {
          HStack {
            Text(OnboardingCopy.offlinePaused(pct: pct)).font(OB.body(14, .medium))
            Spacer()
            Text(OnboardingCopy.offlineSafe).font(OB.body(14)).foregroundStyle(OB.muted)
          }
          OBBar(pct: pct, color: OB.paused, label: "Download progress, paused")
        }
        HStack(spacing: 12) {
          Image(systemName: "info.circle").font(.system(size: 18)).foregroundStyle(OB.muted).accessibilityHidden(true)
          Text(OnboardingCopy.offlineNote).font(OB.body(14)).foregroundStyle(OB.muted)
          Spacer(minLength: 0)
        }
        .padding(.horizontal, 16).padding(.vertical, 14)
        .background(RoundedRectangle(cornerRadius: 12).fill(OB.paper))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(OB.line, lineWidth: 1))
      }
      .padding(.horizontal, 64)
    } footer: {
      Button(OnboardingCopy.offlineButton, action: actions.tryAgain).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
    }
  }
}

// MARK: A stop that needs the owner (never says "checks again", never retries by itself)

private struct StoppedScreen: View {
  var flow: OnboardingFlow
  var failure: SetupFailure
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: flow) {
      VStack(alignment: .leading, spacing: 20) {
        HStack(spacing: 24) {
          Image(systemName: "exclamationmark.triangle").font(.system(size: 36, weight: .regular)).foregroundStyle(OB.danger)
            .frame(width: 96, height: 96).background(RoundedRectangle(cornerRadius: 24).fill(OB.paper))
            .overlay(RoundedRectangle(cornerRadius: 24).stroke(OB.line, lineWidth: 1)).accessibilityHidden(true)
          VStack(alignment: .leading, spacing: 8) {
            setupHeading(failure.heading)
            muted(failure.sentence)
          }
        }
        if !failure.lines.isEmpty {
          VStack(alignment: .leading, spacing: 6) {
            ForEach(failure.lines, id: \.self) { Text($0).font(OB.body(14)).foregroundStyle(OB.muted) }
          }
          .padding(.horizontal, 16).padding(.vertical, 14).frame(maxWidth: .infinity, alignment: .leading)
          .background(RoundedRectangle(cornerRadius: 12).fill(OB.paper))
          .overlay(RoundedRectangle(cornerRadius: 12).stroke(OB.line, lineWidth: 1))
        }
      }
      .padding(.horizontal, 64)
    } footer: {
      HStack(spacing: 12) {
        if let label = failure.primaryLabel {
          Button(label, action: failure.primary == .updateIt ? actions.updateFolder : failure.primary == .getFresh ? actions.getFreshCopy : actions.tryAgain)
            .buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
        }
        if failure.kind == .copyFound { PillRealClickButton(title: SetupFailure.useCopyLabel, width: 150, action: actions.useFoundCopy) }
        if failure.offersAnotherFolder {
          Button(SetupFailure.chooseAnotherFolderLabel, action: actions.chooseAnotherFolder)
            .buttonStyle(PillStyle(kind: failure.primary == nil ? .primary : .outline))
        }
        Button(SetupFailure.reportBugLabel, action: actions.reportBug).buttonStyle(LinkStyle())
      }
    }
  }
}

// MARK: 3c This Mac's own chat window

private struct ThisMacScreen: View {
  var flow: OnboardingFlow
  var extras: OnboardingExtras
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: flow) {
      VStack(alignment: .leading, spacing: 20) {
        setupHeading(OnboardingCopy.macTitle)
        if case .failed(let why) = flow.mac {
          Text(why).font(OB.body(15)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true)
          muted(OnboardingCopy.sendThis, size: 14)
        } else if flow.mac == .offer {
          muted(OnboardingCopy.macOfferBody)
          VStack(alignment: .leading, spacing: 8) {
            // a real click only: this press pairs the window with no words to check
            RealClickPill(title: OnboardingCopy.macConnect, enabled: extras.macServer != nil, action: actions.connectMac)
              .frame(width: 220, height: 44)
            if let server = extras.macServer { muted(server, size: 14) } else { OBSpinner(size: 20) }
          }
          Button(OnboardingCopy.macWordsInstead, action: actions.wordsInstead)
            .buttonStyle(PillStyle(kind: .outline, padding: 20))
        } else {
          if flow.mac == .working, flow.macNeedsWords { Text(OnboardingCopy.macNeedsWords).font(OB.body(15, .medium)) }
          if flow.mac == .working { muted(flow.macNeedsWords ? OnboardingCopy.macWordsHow : OnboardingCopy.macBody) }
          HStack(spacing: 10) {
            OBSpinner(size: 20)
            Text(OnboardingCopy.macWorking).font(OB.body(15, .medium))
          }
        }
      }
      .padding(.horizontal, 64)
    } footer: {
      if case .failed = flow.mac {
        Button(extras.detailsCopied ? OnboardingCopy.copiedDetails : OnboardingCopy.copyDetails, action: actions.copyDetails).buttonStyle(PillStyle(kind: .outline, padding: 20))
        Button(OnboardingCopy.setUpWithoutServer, action: actions.setUpWithoutServer).buttonStyle(PillStyle(kind: .outline, padding: 20))
        Button(OnboardingCopy.tryAgain, action: actions.macTryAgain).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
      }
    }
  }
}

// MARK: 4a Use Talos on your phone

private struct PhoneScreen: View {
  var flow: OnboardingFlow
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: flow) {
      VStack(alignment: .leading, spacing: 24) {
        VStack(alignment: .leading, spacing: 8) {
          setupHeading(OnboardingCopy.phoneTitle)
          muted(OnboardingCopy.phoneBody)
        }
        HStack(spacing: PhoneChoiceLayout.gap) {
          let c = PhoneChoiceLayout.cards
          choice(c[0].icon, c[0].title, c[0].detail, strong: true, action: actions.choosePhone)
          choice(c[1].icon, c[1].title, c[1].detail, strong: false, action: actions.chooseThisMacOnly)
          if flow.offersJoinChoice { choice(c[2].icon, c[2].title, c[2].detail, strong: false, action: actions.chooseJoin) }
        }
      }
      .padding(.horizontal, PhoneChoiceLayout.sidePadding)
    } footer: {
      Button(OnboardingCopy.back, action: actions.back).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
      Spacer()
    }
  }

  private var cardHeight: CGFloat { PhoneChoiceLayout.cardHeight(count: flow.offersJoinChoice ? 3 : 2) }

  private func choice(_ icon: String, _ title: String, _ detail: String, strong: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      VStack(alignment: .leading, spacing: 12) {
        Image(systemName: icon).font(.system(size: 34, weight: .regular)).foregroundStyle(OB.ink).frame(height: 40).accessibilityHidden(true)
        Text(title).font(OB.body(PhoneChoiceLayout.titleSize, .semibold)).fixedSize(horizontal: false, vertical: true)
        Text(detail).font(OB.body(PhoneChoiceLayout.detailSize)).foregroundStyle(OB.muted).lineSpacing(PhoneChoiceLayout.lineSpacing)
          .fixedSize(horizontal: false, vertical: true)
      }
      .padding(PhoneChoiceLayout.inner)
      .frame(maxWidth: .infinity, minHeight: cardHeight, maxHeight: cardHeight, alignment: .topLeading)
      .background(RoundedRectangle(cornerRadius: 16).fill(OB.paper))
      .overlay(RoundedRectangle(cornerRadius: 16).stroke(strong ? OB.accent : OB.line, lineWidth: 2))
      .contentShape(RoundedRectangle(cornerRadius: 16))
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(title). \(detail)")
    .accessibilityAddTraits(.isButton)
  }
}

// MARK: The last question: keep this Mac awake

private struct AwakeScreen: View {
  var flow: OnboardingFlow
  var battery: Bool
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: flow) {
      VStack(alignment: .leading, spacing: 24) {
        VStack(alignment: .leading, spacing: 8) {
          setupHeading(OnboardingCopy.awakeTitle(battery: battery))
          muted(OnboardingCopy.awakeBody)
        }
        HStack(spacing: PhoneChoiceLayout.gap) {
          // the orange frame is the recommendation, not a choice already made: no fill, no check mark, and Return presses neither
          choice(OnboardingCopy.awakeYes, OnboardingCopy.awakeYesBody, strong: true) { actions.keepAwake(true) }
          choice(OnboardingCopy.awakeNo, OnboardingCopy.awakeNoBody, strong: false) { actions.keepAwake(false) }
        }
        .fixedSize(horizontal: false, vertical: true)
        .disabled(flow.start == .starting)  // after a restart: Talos is still starting
        if battery { muted(OnboardingCopy.awakeLidNote, size: 14) }
      }
      .padding(.horizontal, 64)
    } footer: {
      Button(OnboardingCopy.back, action: actions.back).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
      Spacer()
    }
  }

  private func choice(_ title: String, _ detail: String, strong: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      VStack(alignment: .leading, spacing: 8) {
        Text(title).font(OB.body(17, .semibold)).fixedSize(horizontal: false, vertical: true)
        Text(detail).font(OB.body(14)).foregroundStyle(OB.muted).fixedSize(horizontal: false, vertical: true)
      }
      .padding(20)
      .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
      .background(RoundedRectangle(cornerRadius: 16).fill(OB.paper))
      .overlay(RoundedRectangle(cornerRadius: 16).stroke(strong ? OB.accent : OB.line, lineWidth: 2))
      .contentShape(RoundedRectangle(cornerRadius: 16))
    }
    .buttonStyle(.plain)
  }
}

// MARK: 4c Join a server

struct JoinStepScreen: View {
  var flow: OnboardingFlow
  /// Shown above the buttons on the invite screen when going on without an invite would set an earlier server setup aside.
  var warning: String?
  @ObservedObject var model: JoinServerModel
  var actions: OnboardingActions

  private var mayGoBack: Bool {
    if flow.needsInviteChoice, flow.together { return false }  // the first page after Welcome
    if flow.needsInviteChoice, case .joined = model.screen.phase { return false }
    return true
  }

  /// The invite page offers to go on without one: while the field waits, and at once when an invite was refused.
  private var mayGoOn: Bool {
    guard flow.needsInviteChoice else { return false }
    switch model.screen.phase {
    case .entering, .refused: return true
    default: return false
    }
  }
  private var title: String {
    guard flow.needsInviteChoice else { return JoinCopy.title }
    if case .refused = model.screen.phase { return JoinCopy.refusedTitle }
    return mayGoOn ? JoinCopy.firstRunTitle : JoinCopy.title
  }

  /// What Close does on the screen after going back to an earlier server: leaves the join screen, as Back does.
  static func close(_ actions: OnboardingActions) -> (() -> Void)? { actions.joinBack }

  var body: some View {
    OBFrame(flow: flow) {
      VStack(spacing: 12) {
        JoinServerContent(
          model: model,
          joined: JoinServerButtons(primaryLabel: flow.needsInviteChoice ? OnboardingCopy.continueButton : JoinCopy.startButton, primary: actions.joinDone, note: nil),
          title: title, intro: flow.needsInviteChoice ? JoinCopy.firstRunBody : JoinCopy.body, explains: flow.needsInviteChoice, back: Self.close(actions),
          mayUndo: !flow.loading)
        if let warning, mayGoOn {
          Text(warning).font(OB.body(14)).foregroundStyle(OB.muted).fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, 64).accessibilityIdentifier("old-server-warning")
        }
      }
      // the wide heading a little lower, below macOS's notes on a small screen too; the warning needs that room itself
      .padding(.top, flow.needsInviteChoice && warning == nil ? 36 : 0)
    } footer: {
      if mayGoBack {
        Button(JoinCopy.back, action: actions.joinBack).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
          .disabled(model.screen.busy).accessibilityIdentifier("join-back")
      }
      Spacer()
      if mayGoOn {
        if model.screen.text.isEmpty {
          Button(JoinCopy.goOn, action: actions.withoutInvite).buttonStyle(PillStyle()).accessibilityIdentifier("join-without")
        } else {
          Button(JoinCopy.withoutInvite, action: actions.withoutInvite).buttonStyle(LinkStyle()).accessibilityIdentifier("join-without")
        }
      }
    }
  }
}

// MARK: 4b Scan, then check the four words

private struct PairScreen: View {
  var flow: OnboardingFlow
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: flow) {
      PairCode(
        pair: flow.pair, expires: flow.pairExpires, wordsMatch: actions.wordsMatch, wordsDontMatch: actions.wordsDontMatch,
        tryAgain: actions.retryPairing, notNow: actions.chooseThisMacOnly)
    } footer: {
      Button(OnboardingCopy.back, action: actions.back).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
      Spacer()
      // the hint is about a button that is not shown while the last try failed
      if case .failed = flow.pair {} else { Text(OnboardingCopy.pairFooter).font(OB.body(13)).foregroundStyle(OB.muted) }
    }
  }
}

/// A phone's code, the steps and the four words: in setup, and on the phone page after the move to a server (PhoneServerPage.swift).
struct PairCode: View {
  var title = OnboardingCopy.pairTitle
  var pair: OnboardingFlow.Pair
  var expires: Date?
  var wordsMatch: (NSEvent?, NSButton) -> Void
  var wordsDontMatch: () -> Void
  var tryAgain: () -> Void
  var notNow: () -> Void

  private var link: String? {
    switch pair {
    case .scan(let l), .confirm(let l, _): return l
    default: return nil
    }
  }
  private var failedPair: Bool { if case .failed = pair { return true } else { return false } }
  private var words: [String]? { if case .confirm(_, let w) = pair { return w } else { return nil } }

  var body: some View {
      HStack(spacing: 48) {
        VStack(spacing: 12) {
          QRBox(link: link, failed: failedPair).accessibilityLabel(OnboardingCopy.pairScanLabel)
          Text(failedPair ? OnboardingCopy.pairNoCode : (link.map(OnboardingCopy.pairHint(link:)) ?? OnboardingCopy.pairMaking)).font(OB.body(13)).foregroundStyle(OB.muted)
          if case .scan = pair, let at = expires {
            TimelineView(.periodic(from: .now, by: 1)) { t in
              Text(PairingExpiry.label(until: at, now: t.date)).font(OB.body(13)).foregroundStyle(OB.muted)
            }
          }
        }
        VStack(alignment: .leading, spacing: 16) {
          setupHeading(title, size: 28)
          VStack(alignment: .leading, spacing: 6) {
            ForEach(Array(OnboardingCopy.pairSteps(link: link).enumerated()), id: \.offset) { i, t in
              HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text("\(i + 1).").font(OB.body(15)).foregroundStyle(OB.muted)
                Text(t).font(OB.body(15)).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
              }
            }
          }
          HStack(spacing: 8) {
            ForEach(0..<4, id: \.self) { i in
              Text(words?[i] ?? (failedPair ? "" : "\u{2026}")).font(OB.body(15, .semibold)).foregroundStyle(words == nil ? OB.muted : OB.ink)
                .lineLimit(1).minimumScaleFactor(0.7).padding(.horizontal, 8)
                .frame(maxWidth: .infinity).padding(.vertical, 10)
                .background(RoundedRectangle(cornerRadius: 10).fill(OB.paper))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(OB.line, lineWidth: 1))
                .accessibilityLabel(words?[i] ?? "waiting for your phone")
            }
          }
          bottom
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
      .padding(.horizontal, 64)
  }

  @ViewBuilder private var bottom: some View {
    switch pair {
    case .failed(let m):
      Text(m).font(OB.body(14)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true)
      HStack(spacing: 12) {
        Button(OnboardingCopy.tryAgain, action: tryAgain).buttonStyle(PillStyle(padding: 24))
        Button(OnboardingCopy.phoneNo, action: notNow).buttonStyle(PillStyle(kind: .outline, padding: 20))
      }
    case .connecting:
      HStack(spacing: 10) {
        OBSpinner(size: 20)
        Text(OnboardingCopy.pairConnecting).font(OB.body(15, .medium))
      }
    default:
      HStack(spacing: 12) {
        // a real click only: the four words are answered by the owner's own hand (PairingController.approve)
        RealClickPill(title: OnboardingCopy.pairMatch, enabled: words != nil, action: wordsMatch)
          .frame(width: 168, height: 44)
        Button(OnboardingCopy.pairNoMatch, action: wordsDontMatch).buttonStyle(PillStyle(kind: .outline, padding: 20))
          .disabled(words == nil)
      }
    }
  }
}

/// The QR of a link, drawn crisp (no smoothing) on a white card as in the mock. No link yet: an empty card with a spinner.
private struct QRBox: View {
  var link: String?
  var failed = false
  var body: some View {
    ZStack {
      RoundedRectangle(cornerRadius: 16).fill(failed ? OB.paper : Color.white)
      if let link, let img = Self.image(for: link) {
        Image(nsImage: img).resizable().interpolation(.none).scaledToFit().padding(16).accessibilityHidden(true)
      } else if !failed {
        OBSpinner(size: 28)  // only while a code is being made, never after a failure
      }
    }
    .frame(width: 200, height: 200)
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(OB.line, lineWidth: 1))
    .accessibilityElement(children: .ignore)
  }

  static func image(for text: String) -> NSImage? { QRImage.make(for: text) }
}

/// An orange pill that is a real `NSButton`, so the click can be checked: only the owner's own mouse presses it.
struct RealClickPill: NSViewRepresentable {
  var title: String
  var enabled: Bool
  var action: (NSEvent?, NSButton) -> Void

  func makeNSView(context: Context) -> FirstMouseButton {
    let b = FirstMouseButton(title: title, target: context.coordinator, action: #selector(Coordinator.pressed(_:)))
    b.isBordered = false
    b.wantsLayer = true
    b.keyEquivalent = ""
    b.setAccessibilityLabel(title)
    return b
  }

  func updateNSView(_ b: FirstMouseButton, context: Context) {
    context.coordinator.action = action
    b.isEnabled = enabled
    let color = enabled ? NSColor(srgbRed: 0x14 / 255, green: 0x11 / 255, blue: 0x10 / 255, alpha: 1) : NSColor(srgbRed: 0x5A / 255, green: 0x4A / 255, blue: 0x3C / 255, alpha: 1)
    b.attributedTitle = NSAttributedString(
      string: title,
      attributes: [
        .font: NSFont.systemFont(ofSize: 15, weight: .semibold), .foregroundColor: color,
      ])
    b.layer?.backgroundColor = (enabled ? NSColor(srgbRed: 0xD9 / 255, green: 0x69 / 255, blue: 0x2B / 255, alpha: 1) : NSColor(srgbRed: 0xE8 / 255, green: 0xD6 / 255, blue: 0xB6 / 255, alpha: 1)).cgColor
    b.layer?.cornerRadius = 22
  }

  func makeCoordinator() -> Coordinator { Coordinator(action: action) }

  final class Coordinator: NSObject {
    var action: (NSEvent?, NSButton) -> Void
    init(action: @escaping (NSEvent?, NSButton) -> Void) { self.action = action }
    @objc func pressed(_ sender: NSButton) { action(NSApp.currentEvent, sender) }
  }
}

/// The setup window's content: the coordinator's flow, drawn. Shown only when this Mac needs setup (`OnboardingMarker.isNeeded`).
struct OnboardingWindowView: View {
  @ObservedObject var model: SupervisorController
  @ObservedObject private var coordinator: OnboardingCoordinator
  @Environment(\.dismissWindow) private var dismissWindow

  init(model: SupervisorController) {
    _model = ObservedObject(wrappedValue: model)
    // one setup per app run: opening the window again reattaches to the download that is running
    _coordinator = ObservedObject(wrappedValue: OnboardingShared.get(model: model))
  }

  var body: some View {
    OnboardingRootView(flow: coordinator.flow, extras: coordinator.extras, actions: coordinator.actions, join: coordinator.join)
      .background(PressWindowReader(site: .setup))
      .background(
        SetupWindowWatch(
          // a close at the last question is not kept as the owner's "not now": the next start asks again
          home: NSHomeDirectory(), finished: { [.awake, .hello].contains(coordinator.flow.step) }, needed: { needed },
          closed: { coordinator.windowClosed() }, reopened: { appeared() })
      )
      .onAppear { appeared() }
  }

  private var needed: Bool {
    OnboardingMarker.isNeeded(configured: model.configured, pending: OnboardingMarker.isPending(home: NSHomeDirectory()))
  }

  private func appeared() {
    OnboardingDismissal.clear(home: NSHomeDirectory())  // opened again (the menu or a launch): the earlier close is forgotten
    coordinator.windowOpened()
    coordinator.setCloseWindow { dismissWindow(id: "onboarding") }
    // A Mac that is already set up never sees the new screens (an existing install, or this one finished).
    if !needed, coordinator.flow.step == .welcome { dismissWindow(id: "onboarding") }
  }
}
