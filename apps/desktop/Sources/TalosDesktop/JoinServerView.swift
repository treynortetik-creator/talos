import AppKit
import SwiftUI
import TalosDesktopCore

/// What the Join a server screen does after "Joined": first setup goes on to start Talos; settings offers the start or restart of the agent.
struct JoinServerButtons {
  var primaryLabel: String
  var primary: () -> Void
  /// A line under the joined host (settings says whether the agent must be started or restarted).
  var note: String?
  /// After going back to an earlier server the same button: the agent has to connect there too. Setup has only Close: its own steps start it.
  var alsoAfterUndo = false
}

/// The screen: one field, then the host to confirm, the answer, and what to do about it. The look is the setup's (`OB`), in both places.
struct JoinServerContent: View {
  @ObservedObject var model: JoinServerModel
  var joined: JoinServerButtons
  var title = JoinCopy.title
  var intro = JoinCopy.body
  /// First setup: "What is an invite?" stands under the empty field instead of the line for a lost link.
  var explains = false
  var back: (() -> Void)?
  /// Talos's code is there: going back to an earlier server needs it.
  var mayUndo = true
  @FocusState private var fieldFocused: Bool
  @State private var paste = JoinPasteOffer()
  @State private var explaining = false

  private var phase: JoinScreen.Phase { model.screen.phase }
  /// Once joined, the title says so instead of still asking for the link.
  private var shownTitle: String { if case .joined = phase { return JoinCopy.joined } else { return title } }

  var body: some View {
    VStack(spacing: 20) {
      setupHeading(shownTitle).multilineTextAlignment(.center)
      switch phase {
      case .entering: entering
      case .joining(let host): working(JoinCopy.joining, host: host)
      case .undoing: working(JoinCopy.undoing)
      case .askUndo(let to, let from): askUndo(to: to, from: from)
      case .askDiscard(let why): askDiscard(why)
      case .discarding: working(JoinCopy.discarding)
      case .needUndo(let why): needUndo(why)
      case .needRejoin(let why): needRejoin(why)
      case .stuck(let why): stuck(why)
      case .askReplace(let why, _): replace(why)
      case .joined(let host): done(nil, host: host, button: joined.primaryLabel, action: joined.primary, note: joined.note)
      case .undone(let host) where joined.alsoAfterUndo:
        done(JoinCopy.undone(host: host), button: joined.primaryLabel, action: joined.primary, note: joined.note)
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
      HStack(spacing: 8) {
        TextField(JoinCopy.fieldHint, text: Binding(get: { model.screen.text }, set: { model.edit($0) }))
          .textFieldStyle(.roundedBorder).focused($fieldFocused)
          .onSubmit { model.send(.join) }
          .accessibilityLabel(JoinCopy.fieldLabel).accessibilityIdentifier("join-field")
          .onAppear { fieldFocused = true }
        // macOS's own button (it says "Paste" in the Mac's language): the app sees the clipboard only on the press, so macOS asks nothing
        // With no text to paste there is no button, rather than a gray one, and the field takes the whole width
        if paste.shown {
          PasteButton(payloadType: String.self) { texts in
            if let text = texts.first { model.edit(text) }
          }
          .labelStyle(.titleOnly).accessibilityIdentifier("join-paste")
          .id(paste.build)
        }
      }
      .frame(maxWidth: 480)
      .onAppear { paste.look(model.clipboardHasText) }
      // the link is usually copied in another app: look again on the way back
      .onReceive(NotificationCenter.default.publisher(for: NSApplication.didBecomeActiveNotification)) { _ in
        paste.look(model.clipboardHasText)
      }
      VStack(spacing: 2) {
        if explains, model.screen.fieldLine == nil {
          Button(JoinCopy.whatInvite) { explaining = true }.buttonStyle(LinkStyle()).accessibilityIdentifier("join-what")
            .popover(isPresented: $explaining, arrowEdge: .bottom) {
              Text(JoinCopy.whatInviteAnswer).font(OB.body(14)).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
                .frame(width: 320, alignment: .leading).padding(16).foregroundStyle(OB.ink).background(OB.paper)
            }
        } else {
          Text(model.screen.fieldLine ?? JoinCopy.lost).font(OB.body(model.screen.canJoin ? 18 : 14, model.screen.canJoin ? .semibold : .regular))
            .foregroundStyle(model.screen.canJoin ? OB.ink : OB.muted).multilineTextAlignment(.center)
            .fixedSize(horizontal: false, vertical: true).accessibilityIdentifier("join-line")
        }
        if let host = model.screen.fieldHost { address(host) }
      }
      .frame(maxWidth: 480, minHeight: 44)
      Button(JoinCopy.joinButton) { model.send(.join) }.buttonStyle(PillStyle(height: 52, padding: 36, size: 17))
        .keyboardShortcut(.defaultAction).disabled(!model.screen.canJoin).accessibilityIdentifier("join-button")
      if mayUndo, let host = model.undoHost {
        Button(JoinCopy.goBack(host: host)) { model.askUndo() }.buttonStyle(LinkStyle()).accessibilityIdentifier("join-undo")
      }
    }
  }

  /// The server's address, small: never the headline, never left out.
  private func address(_ host: String) -> some View {
    Text(host).font(OB.body(13)).foregroundStyle(OB.muted).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
      .accessibilityIdentifier("join-host")
  }

  private func working(_ line: String, host: String? = nil) -> some View {
    VStack(spacing: 6) {
      HStack(spacing: 10) {
        OBSpinner(size: 20)
        Text(line).font(OB.body(16, .medium))
      }
      if let host { address(host) }
    }
    .accessibilityElement(children: .combine).accessibilityIdentifier("join-working")
  }

  @ViewBuilder private var draftNote: some View {
    if let note = model.draftNote {
      Text(note).font(OB.body(15)).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
    }
  }

  private func replace(_ why: String) -> some View {
    VStack(spacing: 14) {
      sentence(why)
      draftNote
      HStack(spacing: 12) {
        Button(JoinCopy.keepButton) { model.send(.replaceNo) }.buttonStyle(PillStyle(kind: .outline)).accessibilityIdentifier("join-keep")
        Button(JoinCopy.switchButton) { model.send(.replaceYes) }.buttonStyle(PillStyle()).disabled(model.checkingDrafts).accessibilityIdentifier("join-switch")
      }
    }
  }

  private func askUndo(to: String, from: String?) -> some View {
    VStack(spacing: 14) {
      Text(JoinCopy.askUndo(to: to, from: from)).font(OB.body(15)).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: 480).accessibilityIdentifier("join-ask-undo")
      draftNote
      HStack(spacing: 12) {
        Button(JoinCopy.stay(host: from)) { model.send(.undoNo) }.buttonStyle(PillStyle(kind: .outline)).accessibilityIdentifier("join-stay")
        Button(JoinCopy.goBack(host: to)) { model.send(.undoYes) }.buttonStyle(PillStyle()).disabled(model.checkingDrafts).accessibilityIdentifier("join-go-back")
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

  /// `line`: nil when the title already says it. `host`: the address, small under it.
  private func done(_ line: String?, host: String? = nil, button: String, action: @escaping () -> Void, note: String?) -> some View {
    VStack(spacing: 14) {
      HStack(spacing: 10) {
        Image(systemName: "checkmark.circle.fill").foregroundStyle(OB.done).accessibilityHidden(true)
        if let line { Text(line).font(OB.body(20, .semibold)) }
        if let host { address(host) }
      }
      .accessibilityElement(children: .combine).accessibilityIdentifier("join-done")
      if let note { Text(note).font(OB.body(14)).foregroundStyle(OB.muted).multilineTextAlignment(.center).frame(maxWidth: 440) }
      draftNote
      Button(button, action: action).buttonStyle(PillStyle(height: 52, padding: 36, size: 17)).keyboardShortcut(.defaultAction)
        .accessibilityIdentifier("join-continue")
    }
  }

  /// The server of the invite in the field, for the request to the IT team.
  private var invitedHost: String? { if case .ready(let p) = model.screen.reading { return p.host } else { return nil } }

  private func refused(_ why: String) -> some View {
    VStack(spacing: 14) {
      sentence(why)
      HStack(spacing: 12) {
        if let ask = JoinCopy.forIT(why, host: invitedHost) { CopyForIT(ask: ask).buttonStyle(PillStyle(kind: .outline)) }
        Button(JoinCopy.tryAgain) { model.send(.tryAgain) }.buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
          .accessibilityIdentifier("join-try-again")
      }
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
    Text(s).font(OB.body(15)).textSelection(.enabled).foregroundStyle(OB.danger).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
      .frame(maxWidth: 480).accessibilityIdentifier("join-sentence")
  }
}

/// Puts the request for the company's IT team on the clipboard.
struct CopyForIT: View {
  let ask: String
  @State private var copied = false
  var body: some View {
    Button(copied ? JoinCopy.copied : JoinCopy.copyForIT) {
      SignInAction.copy(ask)
      copied = true
    }
    .accessibilityIdentifier("copy-for-it")
  }
}

/// The screen as a sheet over Mac settings.
struct JoinServerSheet: View {
  @ObservedObject var model: JoinServerModel
  @ObservedObject var web = WebController.shared
  var joined: JoinServerButtons
  var close: () -> Void

  var body: some View {
    VStack(spacing: 0) {
      JoinServerContent(model: model, joined: joined, back: close, mayUndo: !web.offersAnotherServer).padding(.vertical, 28)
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
