// One readiness screen: Claude, Phone, Folder, and a Start that is lit only when Claude is ready. It is modelled on T3 Code's WelcomePage
// (apps/web/src/onboarding/welcomePage.logic.ts: one list of what is ready and what needs a look, nothing else on the page).
// Ported from t3code apps/web/src/onboarding/welcomePage.logic.ts, commit a22a4f9b (MIT, Copyright (c) 2026 T3 Tools Inc.; licence text: THIRD_PARTY_NOTICES.md).
import SwiftUI
import TalosDesktopCore

struct ReadinessScreen: View {
  var flow: OnboardingFlow
  var extras: OnboardingExtras
  var actions: OnboardingActions
  @State private var code = ""

  var body: some View {
    OBFrame(flow: flow) {
      VStack(alignment: .leading, spacing: 12) {
        if case .failed(let why) = flow.start {
          Text(OnboardingCopy.startFailedTitle).font(OB.heading(30)).accessibilityAddTraits(.isHeader)
          Text(why).font(OB.body(15)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
          if extras.replacing {
            Text(OnboardingCopy.replacingHelper).font(OB.body(15, .medium))
          } else if extras.replaceHelperOffered {
            Button(OnboardingCopy.replaceHelper, action: actions.replaceHelper).buttonStyle(PillStyle(kind: .outline, padding: 20))
          }
          muted(OnboardingCopy.sendThis, size: 14)
        } else {
          Text(OnboardingCopy.readinessTitle).font(OB.heading(30)).accessibilityAddTraits(.isHeader)
          // the sign-in page and its code box need the room while a sign-in runs
          if flow.signIn != .waiting { muted(OnboardingCopy.readinessBody) }
          VStack(spacing: 8) {
            ForEach(flow.readinessRows, id: \.id) { row in
              rowView(row)
            }
            // gone once Talos starts: a sheet must not sit over the next screen
            if flow.claude == .ready, flow.start == .idle { PastChatsRow(actions: actions) }
          }
          if let note = extras.oldRelayNote {
            Text(note).font(OB.body(14)).foregroundStyle(OB.muted).fixedSize(horizontal: false, vertical: true)
              .accessibilityIdentifier("old-server-note")
          }
          if flow.start == .starting {
            HStack(spacing: 10) {
              OBSpinner(size: 20)
              Text(OnboardingCopy.startConnecting).font(OB.body(15, .medium))
            }
          }
        }
      }
      .padding(.horizontal, 64)
    } footer: {
      // Back is not offered while Talos starts: the start would be left running behind it
      if flow.start != .starting {
        Button(OnboardingCopy.back, action: actions.back).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
      }
      Spacer()
      if case .failed = flow.start {
        Button(extras.detailsCopied ? OnboardingCopy.copiedDetails : OnboardingCopy.copyDetails, action: actions.copyDetails).buttonStyle(PillStyle(kind: .outline, padding: 20))
        if flow.offersSetUpWithoutServer {
          Button(OnboardingCopy.setUpWithoutServer, action: actions.setUpWithoutServer).buttonStyle(PillStyle(kind: .outline, padding: 20))
            .disabled(extras.replacing)
        }
        Button(OnboardingCopy.startAgain, action: actions.startAgain).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
          .disabled(extras.replacing)
      } else {
        if !flow.startEnabled, flow.start == .idle { Text(OnboardingCopy.readinessStartHint).font(OB.body(13)).foregroundStyle(OB.muted) }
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

  @ViewBuilder private func rowView(_ row: OnboardingFlow.ReadinessRow) -> some View {
    let (name, color) = icon(row.tone)
    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .firstTextBaseline, spacing: 12) {
        if row.id == .claude, (flow.claude == .checking && !flow.readFailed) || flow.claude == .installing {
          OBSpinner(size: 18)
        } else {
          Image(systemName: name).foregroundStyle(color).accessibilityHidden(true)
        }
        VStack(alignment: .leading, spacing: 2) {
          Text(row.label).font(OB.body(15, .semibold))
          Text(row.detail).font(OB.body(14)).foregroundStyle(OB.muted).fixedSize(horizontal: false, vertical: true)
        }
        Spacer()
        if row.id == .claude { claudeButton }
      }
      if row.id == .claude { signInDetail }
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
        Button(OnboardingCopy.signInButton, action: actions.signIn).buttonStyle(PillStyle(height: 36, padding: 16, size: 13))
      }
    default: EmptyView()
    }
    }
  }

  /// Under the Claude row: why an install failed, why the last sign-in did not take, or the sign-in page and its code box while one runs.
  @ViewBuilder private var signInDetail: some View {
    if extras.installFailed, flow.claude == .install || flow.claude == .update {
      Text(OnboardingCopy.installFailed).font(OB.body(13)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true)
    }
    if flow.claude == .signIn {
      switch flow.signIn {
      case .waiting:
        HStack(spacing: 10) {
          OBSpinner(size: 16)
          Text(OnboardingCopy.signInWaiting).font(OB.body(14, .medium))
        }
        Button(OnboardingCopy.signInNoBrowser, action: actions.openSignInPage).buttonStyle(LinkStyle())
        if extras.signInWantsCode {
          HStack {
            SecureField(OnboardingText.signInCodeLabel, text: $code).textFieldStyle(.roundedBorder).frame(width: 260)
              .onSubmit { actions.submitCode(code); code = "" }
            Button(OnboardingCopy.signInCodeSend) { actions.submitCode(code); code = "" }
              .buttonStyle(PillStyle(kind: .outline, height: 36, padding: 16, size: 13))
              .disabled(code.trimmingCharacters(in: .whitespaces).isEmpty)
          }
        }
      case .failed(let m):
        Text(m).font(OB.body(13)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true)
      case .idle: EmptyView()
      }
    }
  }
}
