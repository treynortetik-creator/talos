import AppKit
import TalosDesktopCore

enum ServerHelp {
  static let title = "Your Talos server doesn't answer."
  static let payment = "If it runs at Railway, sign in there and check your plan and payment."
  static let body = "\(payment) Is it gone for good? You can move to another server. Your messages, threads and schedules stay on this Mac."
  static let next = "\(title) \(payment) If it's gone for good, choose Join a server."
}

extension WebController {
  var onRailway: Bool { relay?.host.hasSuffix("." + PhoneHost.railway.addressEnd) == true }

  /// The page's Settings require a signed-in session. The same native controls work on the failed load screen.
  func serverHelp() -> NSStackView {
    let title = NSTextField(labelWithString: ServerHelp.title)
    title.font = .boldSystemFont(ofSize: 13)
    let note = NSTextField(wrappingLabelWithString: ServerHelp.body)
    note.preferredMaxLayoutWidth = 350
    note.alignment = .center
    let button = NSButton(title: "Use another server…", target: self, action: #selector(chooseServer))
    let stack = NSStackView(views: [title, note, button])
    stack.orientation = .vertical
    stack.spacing = 6
    stack.edgeInsets = NSEdgeInsets(top: 8, left: 12, bottom: 8, right: 12)
    return stack
  }

  @objc private func chooseServer() { openLocalJoin?() }
}
