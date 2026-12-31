import SwiftUI
import TalosDesktopCore

/// The card with an icon beside a heading, as on the other setup screens that say how something stands.
struct IconHeading: View {
  var icon: String
  var color: Color
  var title: String
  var text: String

  var body: some View {
    HStack(spacing: 24) {
      Image(systemName: icon).font(.system(size: 36, weight: .regular)).foregroundStyle(color)
        .frame(width: 84, height: 84).background(RoundedRectangle(cornerRadius: 22).fill(OB.paper))
        .overlay(RoundedRectangle(cornerRadius: 22).stroke(OB.line, lineWidth: 1)).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 8) {
        setupHeading(title, size: 28)
        muted(text)
      }
    }
  }
}

private struct PaperCard<Content: View>: View {
  @ViewBuilder var content: Content
  var body: some View {
    VStack(alignment: .leading, spacing: 0) { content }
      .padding(.horizontal, 18).padding(.vertical, 12).frame(maxWidth: .infinity, alignment: .leading)
      .background(RoundedRectangle(cornerRadius: 12).fill(OB.paper))
      .overlay(RoundedRectangle(cornerRadius: 12).stroke(OB.line, lineWidth: 1))
  }
}

/// The chosen copy: read, shown with its date and what does not come back, and brought back.
struct CopyScreen: View {
  var flow: OnboardingFlow
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: nil) {
      VStack(alignment: .leading, spacing: 20) {
        switch flow.copy {
        case .checking(let pct): working(AgentRestore.checking, AgentRestore.checkingBody, pct)
        case .bringing(_, let pct): working(AgentRestore.bringing, AgentRestore.bringingBody, pct)
        case .found(let f) where !f.kept.isEmpty:
          IconHeading(icon: "folder.badge.minus", color: OB.muted, title: AgentRestore.notMovedTitle, text: AgentRestore.refusedBody(f.kept))
          muted(AgentRestore.refusedWay(f.kept))
        case .found(let f):
          ViewThatFits(in: .vertical) {
            VStack(alignment: .leading, spacing: 20) { found(f) }
            ScrollView { VStack(alignment: .leading, spacing: 20) { found(f) }.padding(.vertical, 12) }
          }
        case .oldSettings:
          IconHeading(icon: "clock.arrow.circlepath", color: OB.muted, title: AgentRestore.title(.oldSettings), text: AgentRestore.words(.oldSettings))
          muted(AgentRestore.putAsideBody)
        case .projectsThere(_, let names):
          IconHeading(
            icon: "folder", color: OB.muted, title: AgentRestore.title(.projectsThere(names)), text: AgentRestore.words(.projectsThere(names)))
          muted(AgentRestore.renameBody(names))
        case .failed(let why):
          IconHeading(icon: "exclamationmark.triangle", color: OB.danger, title: AgentRestore.title(why), text: AgentRestore.words(why))
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 64)
    } footer: {
      if case .bringing = flow.copy {} else {
        Button(OnboardingCopy.back, action: actions.back).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
      }
      Spacer()
      switch flow.copy {
      case .found:
        Button(AgentRestore.chooseAnother, action: actions.chooseCopy).buttonStyle(PillStyle(kind: .outline))
        Button(AgentRestore.bringBack, action: actions.bringBack).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
      // no default key: it takes a press on the button itself
      case .oldSettings: Button(AgentRestore.putAside, action: actions.putAside).buttonStyle(PillStyle())
      case .projectsThere: Button(AgentRestore.rename, action: actions.putAside).buttonStyle(PillStyle())
      case .failed: Button(AgentRestore.chooseAnother, action: actions.chooseCopy).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
      default: EmptyView()
      }
    }
  }

  @ViewBuilder private func working(_ title: String, _ text: String, _ pct: Int) -> some View {
    setupHeading(title)
    muted(text)
    OBBar(pct: pct, label: title)
  }

  @ViewBuilder private func found(_ f: AgentRestore.Found) -> some View {
    IconHeading(icon: "externaldrive.badge.checkmark", color: OB.done, title: AgentRestore.foundTitle, text: AgentRestore.foundBody(f))
    muted(AgentRestore.next, size: 14)
    PaperCard {
      Text(AgentRestore.notBack).font(OB.body(15, .semibold)).padding(.bottom, 4)
      if f.server == nil {
        row("iphone.slash", AgentRestore.phonesTitle, AgentRestore.phonesBody)
        OB.line.frame(height: 1)
      }
      if !f.outside.isEmpty {
        row("folder.badge.questionmark", AgentRestore.outsideTitle, AgentRestore.outsideBody(f.outside))
        OB.line.frame(height: 1)
      }
      row("key.slash", AgentRestore.keysTitle, AgentRestore.keysBody)
      OB.line.frame(height: 1)
      row("link.badge.plus", AgentRestore.hooksTitle, AgentRestore.hooksBody)
    }
  }

  private func row(_ icon: String, _ title: String, _ text: String) -> some View {
    HStack(spacing: 14) {
      Image(systemName: icon).font(.system(size: 18)).foregroundStyle(OB.muted).frame(width: 28).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 2) {
        Text(title).font(OB.body(15, .medium))
        Text(text).font(OB.body(14)).foregroundStyle(OB.muted)
      }
    }
    .padding(.vertical, 9).accessibilityElement(children: .combine)
  }
}

/// The server lets this Mac in: sign in on the page, then the four words on a connected device.
struct TakeOverScreen: View {
  var flow: OnboardingFlow
  var extras: OnboardingExtras
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: flow) {
      VStack(alignment: .leading, spacing: 18) {
        switch flow.takeOver {
        case .failed(let why):
          IconHeading(icon: "exclamationmark.triangle", color: OB.danger, title: AgentRestore.askFailedTitle, text: why)
          if let ask = JoinCopy.forIT(why, host: extras.restored?.server.map(AgentRestore.host)) {
            CopyForIT(ask: ask).buttonStyle(PillStyle(kind: .outline))
          }
        case .starting:
          setupHeading(AgentRestore.askTitle)
          HStack(spacing: 10) {
            OBSpinner(size: 20)
            Text(AgentRestore.askStarting).font(OB.body(15, .medium))
          }
        case .asking(let words):
          setupHeading(AgentRestore.askTitle)
          AskSteps(server: extras.restored?.server ?? "", words: words, note: AgentRestore.askNote, open: actions.openAskPage)
        }
      }
      .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 64)
    } footer: {
      Button(OnboardingCopy.back, action: actions.back).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
      Spacer()
      if case .failed = flow.takeOver {
        Button(OnboardingCopy.setUpWithoutServer, action: actions.setUpWithoutServer).buttonStyle(PillStyle(kind: .outline, padding: 20))
        Button(OnboardingCopy.tryAgain, action: actions.takeOverAgain).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
      }
    }
  }

}

/// Sign in on the server's page, then a yes on a device that shows the same four words.
struct AskSteps: View {
  var server: String
  var words: [String]
  var note: String
  var open: () -> Void

  var body: some View {
    VStack(alignment: .leading, spacing: 18) {
      step(1, AgentRestore.askSignIn(AgentRestore.host(server)))
      Button(AgentRestore.askOpen, action: open).buttonStyle(LinkStyle()).padding(.leading, 40).padding(.top, -14)
      step(2, AgentRestore.askAnswer)
      HStack(spacing: 8) {
        ForEach(Array(words.enumerated()), id: \.offset) { _, w in
          Text(w).font(OB.body(17, .semibold)).lineLimit(1).minimumScaleFactor(0.7).frame(maxWidth: .infinity).padding(.vertical, 14)
            .background(RoundedRectangle(cornerRadius: 10).fill(OB.paper))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(OB.line, lineWidth: 1))
        }
      }
      .padding(.leading, 40)
      muted(note, size: 14).padding(.leading, 40)
    }
  }

  private func step(_ n: Int, _ text: String) -> some View {
    HStack(alignment: .top, spacing: 12) {
      Text("\(n)").font(OB.body(13, .semibold)).frame(width: 28, height: 28).background(Circle().fill(OB.track))
      Text(text).font(OB.body(16)).lineSpacing(4).fixedSize(horizontal: false, vertical: true).padding(.top, 3)
    }
    .accessibilityElement(children: .combine)
  }
}

/// The agent runs again: which devices are still connected, with Remove at each, and that the schedules wait.
struct BroughtBackScreen: View {
  var flow: OnboardingFlow
  var extras: OnboardingExtras
  var actions: OnboardingActions

  var body: some View {
    OBFrame(flow: flow) {
      VStack(alignment: .leading, spacing: 14) {
        setupHeading(AgentRestore.backTitle)
        if !flow.choseLocalSetup {
          if let devices = extras.restored?.devices {
            if !devices.isEmpty {
              muted(AgentRestore.devicesBody)
              PaperCard {
                ScrollView {
                  VStack(spacing: 0) {
                    ForEach(devices) { d in
                      if d != devices.first { OB.line.frame(height: 1) }
                      row(d)
                    }
                  }
                }
                .frame(height: min(CGFloat(devices.count) * 53, room(for: devices.count)))
              }
              if extras.removeFailed { Text(AgentRestore.removeFailed).font(OB.body(14)).foregroundStyle(OB.danger) }
              if lines < 3 { muted(AgentRestore.devicesIphone, size: 14) }  // the room goes to what is said nowhere else
            }
          } else {
            muted(AgentRestore.devicesUnread)
          }
        }
        if let line = AgentRestore.schedules(extras.restored?.schedules ?? 0) { note("pause.circle", line) }
        if let line = AgentRestore.leftOut(extras.restored?.left_out ?? []) { note("folder.badge.questionmark", line) }
        if let aside = extras.restored?.put_aside, let line = AgentRestore.asideLine(aside) { note("archivebox", line, shows: aside) }
        if let renamed = extras.restored?.renamed, let line = AgentRestore.renamedLine(renamed) { note("folder", line, shows: renamed) }
        if let moved = extras.restored?.elsewhere, let line = AgentRestore.elsewhereLine(moved) { note("folder", line, shows: moved) }
      }
      .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 64)
    } footer: {
      Button(OnboardingCopy.continueButton, action: actions.broughtBackSeen).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
    }
  }

  private var lines: Int {
    [extras.restored?.left_out, extras.restored?.put_aside, extras.restored?.renamed, extras.restored?.elsewhere].filter { $0?.isEmpty == false }.count
  }

  /// The list scrolls: each more line below it makes it shorter, and half a row shows that there are more.
  private func room(for devices: Int) -> CGFloat {
    [159, devices > 2 ? 85 : 106, 80, 53][min(lines, 3)]
  }

  private func note(_ icon: String, _ line: String, shows paths: [String]) -> some View {
    HStack(spacing: 12) {
      note(icon, line)
      Spacer(minLength: 8)
      Button(AgentRestore.showAside) { actions.showAside(paths) }.buttonStyle(LinkStyle())
    }
  }

  private func note(_ icon: String, _ line: String) -> some View {
    HStack(spacing: 12) {
      Image(systemName: icon).font(.system(size: 18)).foregroundStyle(OB.muted).frame(width: 24).accessibilityHidden(true)
      Text(line).font(OB.body(15, .medium)).lineLimit(3).fixedSize(horizontal: false, vertical: true)
    }
    .accessibilityElement(children: .combine)
  }

  @ViewBuilder private func row(_ d: AgentRestore.Device) -> some View {
    let name = d.name
    HStack(spacing: 12) {
      Text(extras.askRemove == d.id ? AgentRestore.removeQuestion(name) : name).font(OB.body(15)).lineLimit(2)
      Spacer(minLength: 8)
      if extras.removing == d.id {
        Text(AgentRestore.removing).font(OB.body(14)).foregroundStyle(OB.muted)
      } else if extras.askRemove == d.id {
        Button(AgentRestore.keep) { actions.askRemove(nil) }.buttonStyle(LinkStyle())
        Button(AgentRestore.remove) { actions.removeDevice(d.id) }.buttonStyle(PillStyle(height: 34, padding: 16, size: 14))
      } else {
        Button(AgentRestore.remove) { actions.askRemove(d.id) }.buttonStyle(LinkStyle()).disabled(extras.removing != nil)
          .accessibilityLabel("\(AgentRestore.remove) \(name)")
      }
    }
    .frame(minHeight: 52)
  }
}
