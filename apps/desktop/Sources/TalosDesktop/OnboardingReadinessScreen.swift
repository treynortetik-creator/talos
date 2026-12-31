// One readiness screen: Claude, and a Start that is lit only when Claude is ready. It is modelled on T3 Code's WelcomePage
// (apps/web/src/onboarding/welcomePage.logic.ts: one list of what is ready and what needs a look, nothing else on the page).
// Ported from t3code apps/web/src/onboarding/welcomePage.logic.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
import SwiftUI
import TalosDesktopCore

struct ReadinessScreen: View {
  var flow: OnboardingFlow
  var extras: OnboardingExtras
  var actions: OnboardingActions
  @State private var code = ""
  /// "I don't have one yet" was pressed: its answer shows.
  @State private var noPlanShown = false
  private var closedByPerson: Bool { flow.start == .failed(OnboardingCopy.startClosed) }

  var body: some View {
    OBFrame(flow: flow) {
      VStack(alignment: .leading, spacing: 12) {
        if closedByPerson {
          setupHeading(OnboardingCopy.startClosedTitle)
          muted(OnboardingCopy.startClosed + " " + OnboardingCopy.startClosedNext)
        } else if case .failed(let why) = flow.start {
          setupHeading(OnboardingCopy.startFailedTitle)
          Text(SuperviseAgent.shown(why)).font(OB.body(15)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
          if extras.replacing {
            Text(OnboardingCopy.replacingHelper).font(OB.body(15, .medium))
          } else if extras.replaceHelperOffered {
            Button(OnboardingCopy.replaceHelper, action: actions.replaceHelper).buttonStyle(PillStyle(kind: .outline, padding: 20))
          }
          muted(OnboardingCopy.sendThis, size: 14)
        } else {
          setupHeading(OnboardingCopy.readinessTitle)
          // the sign-in page and its code box need the room while a sign-in runs
          if flow.signIn != .waiting { muted(OnboardingCopy.readinessBody) }
          VStack(spacing: 8) {
            rowView(flow.claudeRow)
            // gone once Talos starts: a sheet must not sit over the next screen
            if flow.claude == .ready, flow.start == .idle { PastChatsRow(actions: actions) }
          }
          if !flow.choseLocalSetup, !flow.restored, flow.start == .idle, !(flow.together && flow.signIn == .waiting) { muted(OnboardingCopy.phoneNext, size: 14) }
          if let note = extras.oldRelayNote {
            Text(note).font(OB.body(14)).foregroundStyle(OB.muted).fixedSize(horizontal: false, vertical: true)
              .accessibilityIdentifier("old-server-note")
          }
          if flow.start == .starting {
            HStack(spacing: 10) {
              OBSpinner(size: 20)
              Text(flow.stopping ? OnboardingCopy.stoppingStart : flow.startLine).font(OB.body(15, .medium)).accessibilityIdentifier("start-stage")
            }
            if !flow.stopping, let line = flow.startLongLine { muted(line, size: 14).accessibilityIdentifier("start-long") }
            if extras.stopFailed { Text(MacAgentNowText.stopFailed).font(OB.body(14)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true) }
          }
        }
      }
      .padding(.horizontal, 64)
      // from the top, never centred: a row that changes height must not move the heading above it
      .padding(.top, 24)
      .frame(maxHeight: .infinity, alignment: .top)
    } footer: {
      // Back is not offered while Talos starts: the start would be left running behind it. Stop ends it.
      if flow.start == .starting {
        Button(OnboardingCopy.stopStart, action: actions.stopStart).buttonStyle(PillStyle(kind: .outline, padding: 20)).disabled(flow.stopping)
          .accessibilityIdentifier("stop-start")
      } else {
        Button(OnboardingCopy.back, action: actions.back).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
      }
      Spacer()
      if case .failed(let why) = flow.start {
        if !closedByPerson { Button(extras.detailsCopied ? OnboardingCopy.copiedDetails : OnboardingCopy.copyDetails, action: actions.copyDetails).buttonStyle(PillStyle(kind: .outline, padding: 20)) }
        if flow.offersSetUpWithoutServer {
          Button(OnboardingCopy.setUpWithoutServer, action: actions.setUpWithoutServer).buttonStyle(PillStyle(kind: .outline, padding: 20))
            .disabled(extras.replacing)
        }
        if !extras.replaceHelperOffered && ![OnboardingCopy.startHeldSeal, OnboardingCopy.startHeldSealRunning].contains(why) {
          Button(OnboardingCopy.startAgain, action: actions.startAgain).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
            .disabled(extras.replacing)
        }
      } else {
        if !flow.startEnabled, flow.start == .idle, flow.loadingLine == nil { Text(OnboardingCopy.readinessStartHint).font(OB.body(13)).foregroundStyle(OB.muted) }
        // no default key: it takes a press on the button itself
        if flow.signInDoubt { Button(OnboardingCopy.startAnyway, action: actions.startAnyway).buttonStyle(PillStyle(kind: .outline, padding: 20)) }
        Button(OnboardingCopy.startButton, action: actions.startTalos)
          .buttonStyle(PillStyle()).keyboardShortcut(.defaultAction).disabled(!flow.startEnabled)
      }
    }
  }

  private func icon(_ t: OnboardingFlow.RowTone) -> (String, Color) {
    switch t {
    case .ok: return ("checkmark.circle.fill", OB.done)
    case .warn: return ("exclamationmark.circle.fill", OB.accent)
    case .bad: return ("exclamationmark.circle.fill", OB.danger)
    case .idle: return ("circle", OB.muted)
    }
  }

  /// The row's name and two lines under it.
  private static let rowHeight: CGFloat = 56
  /// The height of the "I don't have one yet" link, kept free until there is something to put there.
  private var underRow: some View { Color.clear.frame(height: 44).accessibilityHidden(true) }

  @ViewBuilder private func rowView(_ row: OnboardingFlow.ReadinessRow) -> some View {
    let (name, color) = icon(row.tone)
    VStack(alignment: .leading, spacing: 8) {
      // the spinner, the mark and the button each have a fixed box, so nothing shifts when one takes another's place
      HStack(alignment: .top, spacing: 12) {
        Group {
          if (flow.claude == .checking && !flow.readFailed) || flow.claude == .installing || flow.checksAccount {
            OBSpinner(size: 20)
          } else {
            Image(systemName: name).foregroundStyle(color).accessibilityHidden(true)
          }
        }
        .frame(width: 20, height: 20)
        VStack(alignment: .leading, spacing: 2) {
          Text(row.label).font(OB.body(15, .semibold))
          Text(row.detail).font(OB.body(14)).foregroundStyle(OB.muted).fixedSize(horizontal: false, vertical: true)
        }
        Spacer()
        claudeButton.frame(height: Self.rowHeight)
      }
      .frame(minHeight: Self.rowHeight, alignment: .top)
      signInDetail
    }
    .padding(12)
    .background(RoundedRectangle(cornerRadius: 14).fill(OB.paper))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(OB.line, lineWidth: 1))
    .accessibilityElement(children: .contain)
  }

  @ViewBuilder private var claudeButton: some View {
    if flow.readFailed, flow.claude == .checking {
      HStack {
        Button(SetupFailure.reportBugLabel, action: actions.reportBug).buttonStyle(LinkStyle())
        Button(OnboardingCopy.tryAgain, action: actions.retryReadiness).buttonStyle(PillStyle(kind: .outline, height: 36, padding: 16, size: 13))
      }
    } else {
    switch flow.claude {
    case .install: Button(OnboardingCopy.installButton, action: actions.installClaude).buttonStyle(PillStyle(kind: .outline, height: 36, padding: 16, size: 13))
    case .update: Button(OnboardingCopy.updateButton, action: actions.installClaude).buttonStyle(PillStyle(kind: .outline, height: 36, padding: 16, size: 13))
    case .signIn:
      if flow.signIn != .waiting {
        Button(flow.signIn == .idle ? OnboardingCopy.signInButton : OnboardingCopy.signInRetry, action: actions.signIn).buttonStyle(PillStyle(height: 36, padding: 16, size: 13))
      }
    case .attention where flow.offersOtherAccount:
      Button(OnboardingCopy.otherAccountButton, action: actions.signIn).buttonStyle(PillStyle(height: 36, padding: 16, size: 13))
    case .ready where flow.checksAccount:
      Button(OnboardingCopy.tryAgain, action: actions.retryReadiness).buttonStyle(PillStyle(kind: .outline, height: 36, padding: 16, size: 13))
    case .ready where flow.offersSignInAgain:
      Button(OnboardingCopy.signInAgainButton, action: actions.signIn)
        .buttonStyle(PillStyle(kind: flow.signInDoubt ? .primary : .outline, height: 36, padding: 16, size: 13))
    default: EmptyView()
    }
    }
  }

  /// "I don't have one yet": the one answer, in place of the question.
  @ViewBuilder private var noPlan: some View {
    if noPlanShown {
      VStack(alignment: .leading, spacing: 0) {
        Text(OnboardingCopy.noPlanAnswer).font(OB.body(14)).fixedSize(horizontal: false, vertical: true)
        if let page = URL(string: OnboardingCopy.noPlanPage) { Link(OnboardingCopy.noPlanLink, destination: page).buttonStyle(LinkStyle()) }
      }
    } else {
      Button(OnboardingCopy.noPlan) { noPlanShown = true }.buttonStyle(LinkStyle()).accessibilityIdentifier("no-claude-plan")
    }
  }

  /// Under the Claude row: why an install failed, why the last sign-in did not take, or the sign-in page and its code box while one runs.
  @ViewBuilder private var signInDetail: some View {
    if extras.installFailed, flow.claude == .install || flow.claude == .update {
      Text(OnboardingCopy.installFailed).font(OB.body(13)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true)
    }
    if [.checking, .installing, .install, .update].contains(flow.claude) { underRow }
    if flow.offersOtherAccount { noPlan }
    if flow.claude == .signIn {
      switch flow.signIn {
      case .waiting:
        HStack(spacing: 10) {
          OBSpinner(size: 16)
          Text(OnboardingCopy.signInWaiting).font(OB.body(14, .medium))
        }
        if extras.signInLink != nil { Button(OnboardingCopy.signInNoBrowser, action: actions.openSignInPage).buttonStyle(LinkStyle()) }
        if extras.signInWantsCode {
          HStack {
            SecureField(OnboardingText.signInCodeLabel, text: $code).textFieldStyle(.roundedBorder).frame(width: 260)
              .onSubmit { actions.submitCode(code); code = "" }
            Button(OnboardingCopy.signInCodeSend) { actions.submitCode(code); code = "" }
              .buttonStyle(PillStyle(kind: .outline, height: 36, padding: 16, size: 13))
              .disabled(code.trimmingCharacters(in: .whitespaces).isEmpty)
          }
        }
        // the page opened by itself: the way out for somebody without a plan stands here too
        if flow.together { noPlan }
      case .failed(let m):
        Text(m).font(OB.body(13)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true)
        noPlan
      case .idle: noPlan
      }
    }
  }
}
