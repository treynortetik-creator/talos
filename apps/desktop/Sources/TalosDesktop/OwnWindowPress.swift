import AppKit
import Combine
import SwiftUI
import TalosDesktopCore
import TalosSupervisor

/// "Connect this Mac", when this app's window has to connect once more: at another server, or at the one inside this app at another address.
/// One real click and nothing to compare. The first time ever needs no click (`OwnServerHost`); what can't go this way takes the four words.
@MainActor
final class OwnWindowPress: NSObject, ObservableObject, NSWindowDelegate {
  static let shared = OwnWindowPress()
  @Published fileprivate(set) var working = false
  @Published fileprivate(set) var failed = false
  private var panel: NSPanel?
  private var signedIn: AnyCancellable?
  private var task: Task<Void, Never>?

  /// The window waits for that click. `.again` goes without one (`OwnServerHost`); a click there is for a window that lost its key.
  static func isDue(home: String) -> Bool {
    let web = WebController.shared, mark = OwnWindowMark.read(home: home)
    return web.relay != nil && !web.signedIn && (mark == .again || mark == .press && PinnedDevices.none(home: home))
  }

  func show(model: SupervisorController) {
    let p = panel ?? make(model)
    panel = p
    signedIn = WebController.shared.$signedIn.sink { [weak self] on in if on { Task { @MainActor in self?.close() } } }
    p.orderFrontRegardless()
  }

  private func make(_ model: SupervisorController) -> NSPanel {
    let p = NSPanel(contentRect: .zero, styleMask: [.titled, .closable, .nonactivatingPanel], backing: .buffered, defer: false)
    p.title = "Talos"
    p.level = .floating  // over setup's window as well
    p.hidesOnDeactivate = false
    p.isReleasedWhenClosed = false
    p.delegate = self
    p.contentView = NSHostingView(rootView: OwnWindowPressView(press: self) { [weak self] in self?.pressed(model, $0, $1) })
    p.setContentSize(p.contentView?.fittingSize ?? NSSize(width: 400, height: 210))
    p.center()
    return p
  }

  private func pressed(_ model: SupervisorController, _ event: NSEvent?, _ button: NSButton) {
    guard task == nil else { return }
    guard NeedsYouPopupView.isRealClick(event, on: button) else {
      SyntheticInput.flight.drop(event.map(SyntheticInputGuard.token(of:)) ?? 0)
      return
    }
    (working, failed) = (true, false)
    task = Task { [weak self] in
      let home = OwnServerHost.home(model)
      // the bridge may still be on its way to the server; a try before that uses nothing up
      for _ in 0..<12 where Self.isDue(home: home) && !Task.isCancelled {
        await OwnServerHost.tryWindow(model: model, pressed: true)
        if Self.isDue(home: home) { try? await Task.sleep(for: .seconds(5)) }
      }
      guard let self, !Task.isCancelled else { return }
      (self.task, self.working) = (nil, false)
      if Self.isDue(home: home) { return self.failed = true }
      self.close()
      if !WebController.shared.signedIn { SignInAction.start(model: model) }  // the four words
    }
  }

  private func close() {
    signedIn = nil
    panel?.close()
  }

  func windowWillClose(_ notification: Notification) {
    task?.cancel()
    (task, working, failed) = (nil, false, false)
    panel = nil  // shown again from a closed panel, the button stays away: the next one is made anew
  }
}

private struct OwnWindowPressView: View {
  @ObservedObject var press: OwnWindowPress
  var pressed: (NSEvent?, NSButton) -> Void

  var body: some View {
    VStack(spacing: 14) {
      Text(OnboardingCopy.macTitle).font(OB.body(20, .semibold))
      Text(press.failed ? OnboardingCopy.macFailed : OnboardingCopy.macOfferBody).font(OB.body(15)).foregroundStyle(OB.muted)
        .multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true)
      if press.working {
        HStack(spacing: 10) {
          OBSpinner(size: 20)
          Text(OnboardingCopy.macWorking).font(OB.body(15, .medium))
        }
        .frame(height: 44)
      } else {
        RealClickPill(title: OnboardingCopy.macConnect, enabled: true, action: pressed).frame(width: 220, height: 44)
      }
    }
    .padding(28)
    .frame(width: 400, height: 210)
    .background(OB.paper)
    .environment(\.colorScheme, .light)
  }
}
