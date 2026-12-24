import AppKit
import SwiftUI
import TalosDesktopCore

/// What the Join a server screen does after "Joined": first setup goes on to start Talos; settings offers the start or restart of the agent.
struct JoinServerButtons {
  var primaryLabel: String
  var primary: () -> Void
  /// A line under the joined host (settings says whether the agent must be started or restarted).
  var note: String?
}

/// The screen: one field, then the host to confirm, the answer, and what to do about it. The look is the setup's (`OB`), in both places.
struct JoinServerContent: View {
  @ObservedObject var model: JoinServerModel
  var joined: JoinServerButtons
  var title = JoinCopy.title
  var intro = JoinCopy.body
  var back: (() -> Void)?
  @FocusState private var fieldFocused: Bool

  private var phase: JoinScreen.Phase { model.screen.phase }

  var body: some View {
    VStack(spacing: 20) {
      Image(systemName: "link").font(.system(size: 30, weight: .regular)).foregroundStyle(OB.ink)
        .frame(width: 72, height: 72).background(RoundedRectangle(cornerRadius: 20).fill(OB.paper))
        .overlay(RoundedRectangle(cornerRadius: 20).stroke(OB.line, lineWidth: 1)).accessibilityHidden(true)
      Text(title).font(OB.heading(30)).accessibilityAddTraits(.isHeader)
      switch phase {
      case .entering: entering
      case .joining(let host): working(JoinCopy.joining(host: host))
      case .undoing: working(JoinCopy.undoing)
      case .askUndo(let to, let from): askUndo(to: to, from: from)
      case .askDiscard(let why): askDiscard(why)
      case .discarding: working(JoinCopy.discarding)
      case .needUndo(let why): needUndo(why)
      case .needRejoin(let why): needRejoin(why)
      case .stuck(let why): stuck(why)
      case .askReplace(let why, _): replace(why)
      case .joined(let host): done(JoinCopy.joined(host: host), button: joined.primaryLabel, action: joined.primary, note: joined.note)
      case .undone(let host): done(JoinCopy.undone(host: host), button: JoinCopy.closeButton, action: { back?() }, note: nil)
      case .refused(let why): refused(why)
      case .trouble(let t): trouble(JoinCopy.trouble(t))
      }
    }
    .padding(.horizontal, 64)
    .frame(maxWidth: .infinity)
  }

  private var entering: some View {
    VStack(spacing: 14) {
      Text(intro).font(OB.body(16)).foregroundStyle(OB.muted).multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true).frame(maxWidth: 480)
      TextField(JoinCopy.fieldHint, text: Binding(get: { model.screen.text }, set: { model.edit($0) }))
        .textFieldStyle(.roundedBorder).frame(maxWidth: 480).focused($fieldFocused)
        .onSubmit { model.send(.join) }
        .accessibilityLabel(JoinCopy.fieldLabel).accessibilityIdentifier("join-field")
        .onAppear { fieldFocused = true }
      Text(model.screen.fieldLine ?? " ").font(OB.body(model.screen.canJoin ? 18 : 14, model.screen.canJoin ? .semibold : .regular))
        .foregroundStyle(model.screen.canJoin ? OB.ink : OB.muted).multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true).frame(maxWidth: 480, minHeight: 44)
        .accessibilityIdentifier("join-line")
      Button(JoinCopy.joinButton) { model.send(.join) }.buttonStyle(PillStyle(height: 52, padding: 36, size: 17))
        .keyboardShortcut(.defaultAction).disabled(!model.screen.canJoin).accessibilityIdentifier("join-button")
      if let host = model.undoHost {
        Button(JoinCopy.goBack(host: host)) { model.askUndo() }.buttonStyle(LinkStyle()).accessibilityIdentifier("join-undo")
      }
    }
  }

  private func working(_ line: String) -> some View {
    HStack(spacing: 10) {
      OBSpinner(size: 20)
      Text(line).font(OB.body(16, .medium))
    }
    .accessibilityElement(children: .combine).accessibilityIdentifier("join-working")
  }

  private func replace(_ why: String) -> some View {
    VStack(spacing: 14) {
      sentence(why)
      HStack(spacing: 12) {
        Button(JoinCopy.keepButton) { model.send(.replaceNo) }.buttonStyle(PillStyle(kind: .outline)).accessibilityIdentifier("join-keep")
        Button(JoinCopy.switchButton) { model.send(.replaceYes) }.buttonStyle(PillStyle()).accessibilityIdentifier("join-switch")
      }
    }
  }

  private func askUndo(to: String, from: String?) -> some View {
    VStack(spacing: 14) {
      Text(JoinCopy.askUndo(to: to, from: from)).font(OB.body(15)).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: 480).accessibilityIdentifier("join-ask-undo")
      HStack(spacing: 12) {
        Button(JoinCopy.stay(host: from)) { model.send(.undoNo) }.buttonStyle(PillStyle(kind: .outline)).accessibilityIdentifier("join-stay")
        Button(JoinCopy.goBack(host: to)) { model.send(.undoYes) }.buttonStyle(PillStyle()).accessibilityIdentifier("join-go-back")
      }
    }
  }

  private func askDiscard(_ why: String) -> some View {
    VStack(spacing: 14) {
      sentence(JoinCopy.askDiscard(why: why)).accessibilityIdentifier("join-ask-discard")
      HStack(spacing: 12) {
        Button(JoinCopy.notNow) { model.send(.notNow) }.buttonStyle(PillStyle(kind: .outline)).accessibilityIdentifier("join-not-now")
        Button(JoinCopy.discardButton) { model.send(.discardYes) }.buttonStyle(PillStyle()).accessibilityIdentifier("join-discard")
      }
    }
  }

  private func needUndo(_ why: String) -> some View {
    VStack(spacing: 14) {
      sentence(why)
      HStack(spacing: 12) {
        Button(JoinCopy.notNow) { model.send(.notNow) }.buttonStyle(PillStyle(kind: .outline)).accessibilityIdentifier("join-not-now")
        Button(JoinCopy.undoNeededButton) { model.send(.undoNeeded) }.buttonStyle(PillStyle()).accessibilityIdentifier("join-undo-needed")
      }
    }
  }

  private func needRejoin(_ why: String) -> some View {
    VStack(spacing: 14) {
      sentence(why)
      Button(JoinCopy.rejoinButton) { model.send(.rejoin) }.buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
        .accessibilityIdentifier("join-rejoin")
    }
  }

  private func stuck(_ why: String) -> some View {
    VStack(spacing: 14) {
      sentence(why)
      Button(JoinCopy.closeButton) { if let back { back() } else { model.send(.tryAgain) } }.buttonStyle(PillStyle())
        .keyboardShortcut(.defaultAction).accessibilityIdentifier("join-stuck-close")
    }
  }

  private func done(_ line: String, button: String, action: @escaping () -> Void, note: String?) -> some View {
    VStack(spacing: 14) {
      HStack(spacing: 10) {
        Image(systemName: "checkmark.circle.fill").foregroundStyle(OB.done).accessibilityHidden(true)
        Text(line).font(OB.body(20, .semibold))
      }
      .accessibilityElement(children: .combine).accessibilityIdentifier("join-done")
      if let note { Text(note).font(OB.body(14)).foregroundStyle(OB.muted).multilineTextAlignment(.center).frame(maxWidth: 440) }
      Button(button, action: action).buttonStyle(PillStyle(height: 52, padding: 36, size: 17)).keyboardShortcut(.defaultAction)
        .accessibilityIdentifier("join-continue")
    }
  }

  private func refused(_ why: String) -> some View {
    VStack(spacing: 14) {
      sentence(why)
      Button(JoinCopy.tryAgain) { model.send(.tryAgain) }.buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
        .accessibilityIdentifier("join-try-again")
    }
  }

  private func trouble(_ line: String) -> some View {
    VStack(spacing: 14) {
      sentence(line)
      HStack(spacing: 12) {
        Button(model.copied ? JoinCopy.copied : JoinCopy.copyDetails) { model.copyDetails() }
          .buttonStyle(PillStyle(kind: .outline)).accessibilityIdentifier("join-copy")
        Button(JoinCopy.tryAgain) { model.send(.tryAgain) }.buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
          .accessibilityIdentifier("join-try-again")
      }
    }
  }

  private func sentence(_ s: String) -> some View {
    Text(s).font(OB.body(15)).foregroundStyle(OB.danger).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: 480).accessibilityIdentifier("join-sentence")
  }
}

/// The screen as a sheet over Mac settings.
struct JoinServerSheet: View {
  @ObservedObject var model: JoinServerModel
  var joined: JoinServerButtons
  var close: () -> Void

  var body: some View {
    VStack(spacing: 0) {
      JoinServerContent(model: model, joined: joined, back: close).padding(.vertical, 28)
      HStack {
        Spacer()
        Button(JoinCopy.closeButton, action: close).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
          .disabled(model.screen.busy).accessibilityIdentifier("join-close")
      }
      .padding(.horizontal, 28).padding(.bottom, 12)
    }
    .frame(width: 560).background(OB.cream).foregroundStyle(OB.ink)
  }
}
