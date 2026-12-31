import AppKit
import SwiftUI
import TalosDesktopCore

/// "Use Talos on your phone": an invite, a server at a host, or this Mac over Tailscale. In `PhoneServerWindow`, from Settings, the menu
/// and the question in the chat.
struct PhoneServerPage: View {
  @ObservedObject var model: PhoneServerModel
  @ObservedObject private var own = OwnServerHost.shared
  var pasteInvite: () -> Void
  /// The page is over: the phone is connected, or not now.
  var done: () -> Void

  var body: some View {
    OBFrame(flow: nil, title: PhoneServerCopy.windowTitle) {
      switch model.stage {
      case .choose: choose
      case .steps(.mac): macSteps
      case .steps(let host): steps(host)
      case .agent: working(model.agentLine, PhoneServerCopy.agentKeepOpen)
      case .moving: working(PhoneServerCopy.checking)
      case .connecting: working(PhoneServerCopy.connecting)
      case .code:
        PairCode(
          title: PhoneServerCopy.codeTitle, pair: model.pair, expires: model.pairExpires, wordsMatch: model.wordsMatch,
          wordsDontMatch: model.wordsDontMatch, tryAgain: model.newCode, notNow: finish)
      case .done:
        VStack(spacing: 12) {
          setupHeading(PhoneServerCopy.done)
          muted(PhoneServerCopy.doneBody)
          if model.updatesByHand { muted(PhoneServerCopy.updates, size: 14).multilineTextAlignment(.center).frame(maxWidth: 460) }
          if model.sharing && !model.moved {
            muted("For alerts on iPhone, add Talos to your Home Screen. Open it there and allow notifications.", size: 14)
              .frame(maxWidth: 460)
          }
        }
      }
    } footer: {
      footer
    }
  }

  private func finish() {
    model.closed()
    done()
  }

  @ViewBuilder private var footer: some View {
    switch model.stage {
    case .choose:
      Spacer()
      Button(PhoneServerCopy.notNow, action: finish).buttonStyle(PillStyle(kind: .outline)).accessibilityIdentifier("phone-server-leave")
    case .steps:
      Button(OnboardingCopy.back, action: model.back).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
      Spacer()
      if model.stage == .steps(.mac), model.sharing {
        PillRealClickButton(title: "Turn off access", width: 155) { model.checkMac(.off) }
          .accessibilityIdentifier("phone-server-mac-off")
      }
      Button(PhoneServerCopy.notNow, action: finish).buttonStyle(PillStyle(kind: .outline))
    case .agent:
      Spacer()
      Button(PhoneServerCopy.agentStop, action: model.stopAgent).buttonStyle(PillStyle(kind: .outline)).accessibilityIdentifier("phone-server-agent-stop")
    case .moving, .connecting: Color.clear.frame(height: 44)
    case .code where model.pair.isConnecting: Color.clear.frame(height: 44)
    case .code:
      Button(PhoneServerCopy.notNow, action: finish).buttonStyle(.plain).font(OB.body(14)).foregroundStyle(OB.muted).frame(minHeight: 44)
      Spacer()
      VStack(alignment: .trailing, spacing: 4) {
        if let problem = model.problem { Text(problem).font(OB.body(14)).foregroundStyle(OB.danger) }
        if case .failed = model.pair {} else { Text(OnboardingCopy.pairFooter).font(OB.body(13)).foregroundStyle(OB.muted) }
      }
    case .done:
      Button(PhoneServerCopy.another, action: model.connectAnother).buttonStyle(PillStyle(kind: .outline)).accessibilityIdentifier("phone-server-another")
      Spacer()
      Button(PhoneServerCopy.doneButton, action: finish).buttonStyle(PillStyle()).keyboardShortcut(.defaultAction)
    }
  }

  private var choose: some View {
    VStack(alignment: .leading, spacing: 20) {
      VStack(alignment: .leading, spacing: 8) {
        setupHeading(PhoneServerCopy.title)
        muted(PhoneServerCopy.intro)
      }
      trouble
      HStack(spacing: 12) {
        Text(PhoneServerCopy.invite).font(OB.body(16, .semibold))
        Spacer()
        Button(PhoneServerCopy.pasteInvite, action: pasteInvite).buttonStyle(PillStyle()).accessibilityIdentifier("phone-server-invite")
      }
      .padding(.leading, 18).padding(.trailing, 10).padding(.vertical, 8)
      .background(RoundedRectangle(cornerRadius: 16).fill(OB.paper))
      .overlay(RoundedRectangle(cornerRadius: 16).stroke(OB.line, lineWidth: 1))
      HStack(spacing: PhoneChoiceLayout.gap) { ForEach(PhoneHost.allCases, id: \.self, content: card) }
      muted(PhoneServerCopy.macNote, size: 13)
    }
    .padding(.horizontal, PhoneChoiceLayout.sidePadding)
  }

  @ViewBuilder private var trouble: some View {
    if own.trouble != nil || own.trying {
      HStack(spacing: 12) {
        Text(own.trying ? OwnServerCopy.trying : own.trouble == .portTaken ? OwnServerCopy.portTaken : OwnServerCopy.phoneNotRunning)
          .font(OB.body(14)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true)
        if !own.trying, let app = SupervisorController.current {
          Button(OwnServerCopy.tryAgain) { own.tryAgain(model: app) }.buttonStyle(LinkStyle())
        }
      }
      .accessibilityIdentifier("own-server-trouble")
    }
  }

  private func card(_ host: PhoneHost) -> some View {
    Button { model.choose(host) } label: {
      HStack(alignment: .center) {
        VStack(alignment: .leading, spacing: 6) {
          Text(host.name).font(OB.body(PhoneChoiceLayout.titleSize, .semibold))
          Text(host.price).font(OB.body(PhoneChoiceLayout.detailSize)).foregroundStyle(OB.muted)
          Text(host == .mac && model.sharing ? "Manage access" : host.minutes).font(OB.body(PhoneChoiceLayout.detailSize)).foregroundStyle(OB.muted)
        }
        Spacer()
        Image(systemName: "chevron.right").foregroundStyle(OB.muted).accessibilityHidden(true)
      }
      .padding(14)
      .frame(maxWidth: .infinity, minHeight: 108)
      .background(RoundedRectangle(cornerRadius: 16).fill(OB.paper))
      .overlay(RoundedRectangle(cornerRadius: 16).stroke(OB.line, lineWidth: 2))
      .contentShape(RoundedRectangle(cornerRadius: 16))
    }
    .buttonStyle(.plain)
    .accessibilityElement(children: .ignore)
    .accessibilityLabel("\(host.name). \(host.price). \(host.minutes).")
    .accessibilityAddTraits(.isButton)
    .accessibilityIdentifier("phone-server-\(host.rawValue)")
  }

  private var macSteps: some View {
    VStack(alignment: .leading, spacing: 12) {
      setupHeading("This Mac with Tailscale", size: 26)
      muted("Keep this Mac awake. Personal use is free for up to 6 people as of Dec 27, 2026.", size: 14)
      step(1, "Tailscale on this Mac", macDetail) {
        VStack(alignment: .trailing, spacing: 4) {
          if model.mac.state == .missing {
            Link("Mac App Store", destination: URL(string: "https://apps.apple.com/us/app/tailscale/id1475387142")!)
            Link("tailscale.com", destination: URL(string: "https://tailscale.com/download/mac")!)
          } else if model.mac.state == .certificates {
            Link("Open DNS settings", destination: URL(string: "https://login.tailscale.com/admin/dns")!)
          }
          if model.mac.state != .checking {
            Button("Check again") { model.checkMac() }.buttonStyle(LinkStyle())
          }
        }
        .font(OB.body(14, .medium)).foregroundStyle(OB.link)
      }
      step(2, "Tailscale on your phone", "Get Tailscale from your app store. Sign in with the same account and turn it on.") { EmptyView() }
      step(3, model.mac.state == .on ? "Phone access is on" : "Allow phone access",
        "Everyone on your Tailscale network can reach Talos. Each new device needs your approval.") {
        if [.ready, .changed, .on].contains(model.mac.state) {
          PillRealClickButton(title: model.mac.state == .on ? "Show code" : "Turn on access", primary: true, width: 156, action: model.allowPhone)
            .accessibilityIdentifier("phone-server-mac-on")
        }
      }
      step(4, "Scan the code with your phone", "Compare the four words. You can turn off access here later.") { EmptyView() }
    }
    .padding(.horizontal, PhoneChoiceLayout.sidePadding)
  }

  private var macDetail: String {
    switch model.mac.state {
    case .checking: return "Checking this Mac…"
    case .missing: return "Get Tailscale, open it and sign in."
    case .login: return "Open Tailscale, sign in and turn it on."
    case .certificates: return "In the admin console, open DNS. Turn on MagicDNS. Under HTTPS Certificates, choose Enable HTTPS once."
    case .changed: return "This Mac’s address changed. Turn on access again and scan a new code."
    case .busy: return "Another app is using this address. Stop sharing it in Tailscale or go back and choose another option."
    case .failed: return "Talos couldn’t check access. Open Tailscale and check again."
    case .ready, .on: return "Signed in. If you rename this Mac, come back for a new code."
    }
  }

  private func steps(_ host: PhoneHost) -> some View {
    VStack(alignment: .leading, spacing: 18) {
      setupHeading(PhoneServerCopy.stepsTitle(host))
      trouble
      bySelf(host)
      if host == .railway {
        HStack(spacing: 12) {
          muted(PhoneServerCopy.agent, size: 14).frame(maxWidth: .infinity, alignment: .leading)
          // a real click only: this press makes a server that costs money
          PillRealClickButton(title: PhoneServerCopy.agentButton, width: 190, action: model.letAgent).accessibilityIdentifier("phone-server-agent")
        }
        .padding(.leading, 40)
      }
      if let problem = model.problem {
        HStack(spacing: 12) {
          Text(problem).font(OB.body(14)).foregroundStyle(OB.danger).fixedSize(horizontal: false, vertical: true)
            .accessibilityIdentifier("phone-server-problem")
          if model.needsClearing { Button(PhoneServerCopy.clear, action: pasteInvite).buttonStyle(LinkStyle()) }
        }
        .padding(.leading, 40)
      }
    }
    .padding(.horizontal, PhoneChoiceLayout.sidePadding)
  }

  @ViewBuilder private func bySelf(_ host: PhoneHost) -> some View {
    let filled = host == .railway  // its page gets the code with the press
    if !filled {
      step(1, PhoneServerCopy.step1, PhoneServerCopy.step1Body(host)) {
        newCode
        Button(model.copied ? PhoneServerCopy.copied : PhoneServerCopy.copyCode, action: model.copyCode)
          .buttonStyle(PillStyle(kind: model.copied ? .outline : .primary, padding: 22)).disabled(model.code == nil).accessibilityIdentifier("phone-server-copy")
      }
    }
    step(filled ? 1 : 2, PhoneServerCopy.step2(host), filled && model.renewed ? PhoneServerCopy.codeInServer : host.choose) {
      VStack(alignment: .trailing, spacing: 4) {
        Button(PhoneServerCopy.open(host)) { model.openHost(host) }
          .buttonStyle(PillStyle(kind: (filled ? !model.renewed : model.copied) ? .primary : .outline, padding: 22)).disabled(filled && model.code == nil).accessibilityIdentifier("phone-server-open")
        if filled {
          newCode
          Button(model.copied ? PhoneServerCopy.copied : PhoneServerCopy.copyCode, action: model.copyCode)
            .buttonStyle(LinkStyle()).disabled(model.code == nil).accessibilityIdentifier("phone-server-copy")
        }
      }
    }
    step(filled ? 2 : 3, PhoneServerCopy.step3, PhoneServerCopy.step3Body(host)) { EmptyView() }
    HStack(spacing: 12) {
      TextField(PhoneServerCopy.addressHint, text: $model.address, prompt: Text(verbatim: "https://talos-1234.\(host.addressEnd)"))
        .textFieldStyle(.roundedBorder).onSubmit { model.connect() }.accessibilityIdentifier("phone-server-address")
      Button(PhoneServerCopy.connect) { model.connect() }.buttonStyle(PillStyle(padding: 22))
        .disabled(model.address.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty).accessibilityIdentifier("phone-server-connect")
    }
    .padding(.leading, 40)
  }

  @ViewBuilder private var newCode: some View {
    if model.problem != nil { Button(PhoneServerCopy.newCode, action: model.makeNewCode).buttonStyle(LinkStyle()).accessibilityIdentifier("phone-server-new-code") }
  }

  private func step<B: View>(_ n: Int, _ title: String, _ detail: String, @ViewBuilder button: () -> B) -> some View {
    HStack(alignment: .top, spacing: 12) {
      Text("\(n)").font(OB.body(15, .semibold)).frame(width: 28, height: 28).background(Circle().fill(OB.track)).accessibilityHidden(true)
      VStack(alignment: .leading, spacing: 4) {
        Text(title).font(OB.body(16, .semibold)).accessibilityLabel("\(n). \(title)")
        muted(detail, size: 14)
      }
      .padding(.top, 3)
      .frame(maxWidth: .infinity, alignment: .leading)
      button()
    }
  }

  private func working(_ line: String, _ under: String = PhoneServerCopy.keepOpen) -> some View {
    VStack(spacing: 8) {
      HStack(spacing: 10) {
        OBSpinner(size: 20)
        Text(line).font(OB.body(16, .medium))
      }
      muted(under, size: 14)
    }
    .accessibilityElement(children: .combine)
  }
}

/// The page in a window of its own.
@MainActor
final class PhoneServerWindow: NSObject, NSWindowDelegate {
  private static let shared = PhoneServerWindow()
  private var window: NSWindow?

  static func show() {
    guard let model = SupervisorController.current else { return }
    PhoneQuestion.answered()  // the person is there: the chat need not ask any more
    PhoneServerModel.shared.opened(.live(model: model))
    shared.front()
  }

  private func front() {
    let w = window ?? NSWindow(contentRect: .zero, styleMask: [.titled, .closable], backing: .buffered, defer: false)
    if window == nil {
      w.title = "Talos"
      w.isReleasedWhenClosed = false
      w.sharingType = .none  // the phone's code and the four words are on it, as on the pairing window
      w.delegate = self
      w.contentView = NSHostingView(
        rootView: PhoneServerPage(
          model: .shared,
          pasteInvite: { [weak self] in
            self?.window?.close()
            WebController.shared.openLocalJoin?()
          },
          done: { [weak self] in self?.window?.close() }
        ).environment(\.colorScheme, .light))
      w.setContentSize(CGSize(width: OB.width, height: OB.height))
      w.center()
      window = w
    }
    NSApp.activate(ignoringOtherApps: true)
    w.makeKeyAndOrderFront(nil)
  }

  func windowWillClose(_ notification: Notification) { PhoneServerModel.shared.closed() }
}
