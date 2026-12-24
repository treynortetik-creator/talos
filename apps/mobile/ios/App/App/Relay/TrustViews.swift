import BridgeGuard
import Foundation
import UIKit

/// The plain words for each trust state (BYOR phase 4b, docs/specs/BYOR-phase4-frame.md section 5). Pure, so the wording is tested.
enum TrustWords {
    /// "3 hours ago", or "never" when no attest ever passed.
    static func lastConfirmed(_ date: Date?, now: Date) -> String {
        guard let date, date <= now else { return "never" }
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .full
        f.locale = Locale(identifier: "en_US")
        return f.localizedString(for: date, relativeTo: now)
    }

    static func why(_ reason: UnverifiedReason, host: String) -> String {
        switch reason {
        case .checking: return "Checking…"
        case .network: return "\(host) did not answer."
        case .macOffline: return "Your Mac is not connected to the Talos server."
        case .unsupported: return "Your Mac's Talos is too old to be checked: update Talos on your Mac."
        case .macTimeout: return "Your Mac did not answer in time."
        case .rateLimited: return "The Talos server is busy."
        case .badAnswer: return "The Talos server gave an answer Talos does not understand."
        case .keyChanged: return "Your Mac's key changed and you have not accepted the new one."
        case .saveFailed: return "Talos could not save your Mac's new key on this phone."
        }
    }

    /// The banner over the read-only page: what is true, with no host and nothing to be afraid of. The rest is under Details.
    static let banner = "Can't reach your Mac right now. Sharing is paused until it answers."

    /// The first line of the banner. Only a Mac that gave no answer is "can't reach"; a key the owner did not accept, a key that could
    /// not be saved, an old Mac and a check in progress each keep their own words, because the relay did answer.
    static func bannerLine(for reason: UnverifiedReason) -> String {
        switch reason {
        case .network, .macOffline, .macTimeout, .rateLimited, .badAnswer: return banner
        case .keyChanged, .saveFailed, .unsupported, .checking: return why(reason, host: "")
        }
    }

    /// Under the banner's Details: why, the server address (once), and when the Mac last answered. A reason that is already the banner's
    /// first line is not said twice.
    static func details(lastVerified: Date?, reason: UnverifiedReason, host: String, now: Date) -> String {
        let last = "Last confirmed \(lastConfirmed(lastVerified, now: now))."
        switch reason {
        case .network: return "\(why(reason, host: host))\n\(last)"   // "<host> did not answer." already names the server
        case .macOffline, .macTimeout, .rateLimited, .badAnswer: return "\(why(reason, host: host))\n\(host)\n\(last)"
        case .keyChanged, .saveFailed, .unsupported, .checking: return "\(host)\n\(last)"
        }
    }

    /// Removing a Mac here tells that Mac nothing.
    static let stillNotifies = "That Mac may still send this phone notifications until you remove the phone on that Mac."
    static let removeTitle = "Remove this Talos server?"
    static let removeMessage = "You'll need to pair this phone again. " + stillNotifies

    static let failTitle = "This is not your Mac"
    static func failBody(host: String) -> String {
        "\(host) answered with a key that is not the one your Mac gave you when you paired. Talos loaded nothing from it. "
            + "Remove this Talos server and pair again, only if you trust the address."
    }

    static let blockTitle = "Can't confirm your Mac"
    static func blockBody(lastVerified: Date?, host: String, now: Date) -> String {
        "Your Mac has not answered through \(host) for over 24 hours (last confirmed \(lastConfirmed(lastVerified, now: now))), "
            + "so Talos is closed until it does. Try again, or remove this Talos server and pair again."
    }

    static func repinTitle(host: String) -> String { "Your Mac's key changed" }
    static func repinMessage(host: String) -> String {
        "The Mac behind \(host) now uses a new security key. If you changed it yourself, continue. "
            + "If you didn't, or you're not sure, remove this Talos server."
    }
}

private let ink = UIColor(red: 0xF3 / 255, green: 0xE6 / 255, blue: 0xCF / 255, alpha: 1)
private let brand = UIColor(red: 0x14 / 255, green: 0x11 / 255, blue: 0x10 / 255, alpha: 1)

private func makeButton(_ title: String, id: String, primary: Bool, _ action: @escaping () -> Void) -> UIButton {
    var config: UIButton.Configuration = primary ? .filled() : .gray()
    config.title = title
    config.cornerStyle = .large
    if primary { config.baseBackgroundColor = ink; config.baseForegroundColor = brand }
    let b = UIButton(configuration: config, primaryAction: UIAction { _ in action() })
    b.accessibilityIdentifier = id
    return b
}

/// "Switch Mac" on the banner and the full screen, which are dark in light mode too: light words, or they can't be read.
private func makeSwitchMac(_ action: @escaping () -> Void) -> UIButton {
    let b = makeButton("Switch Mac", id: "trust.switch", primary: false, action)
    b.overrideUserInterfaceStyle = .dark
    return b
}

/// Over the top of the read-only page: what is off, with Retry and Details. Details shows the reason, the server address, when the Mac
/// was last confirmed, "Switch Mac" and "Remove this Talos server", so Remove cannot be hit by accident. Native, so the page cannot touch it.
final class TrustBannerView: UIView {
    let message = UILabel()
    let detailsLabel = UILabel()
    private(set) var retry: UIButton!
    private(set) var details: UIButton!
    private(set) var switchMac: UIButton!
    private(set) var remove: UIButton!
    private(set) var detailsShown = false
    /// "Switch Mac" is only offered with more than one Mac on the phone.
    private let severalMacs: Bool

    /// `onRemove` only reports the tap: the one who owns the banner asks the owner first.
    init(onRetry: @escaping () -> Void, onSwitch: @escaping () -> Void, onRemove: @escaping () -> Void, severalMacs: Bool = true) {
        self.severalMacs = severalMacs
        super.init(frame: .zero)
        backgroundColor = UIColor(red: 0x4A / 255, green: 0x2A / 255, blue: 0x12 / 255, alpha: 1)
        accessibilityIdentifier = "trust.banner"
        message.numberOfLines = 0
        message.textColor = ink
        message.adjustsFontForContentSizeCategory = true
        message.font = .preferredFont(forTextStyle: .footnote)
        message.accessibilityIdentifier = "trust.banner.text"
        detailsLabel.numberOfLines = 0
        detailsLabel.textColor = ink
        detailsLabel.adjustsFontForContentSizeCategory = true
        detailsLabel.font = .preferredFont(forTextStyle: .footnote)
        detailsLabel.accessibilityIdentifier = "trust.banner.details"
        detailsLabel.isAccessibilityElement = true
        detailsLabel.isHidden = true
        retry = makeButton("Retry", id: "trust.retry", primary: true, onRetry)
        retry.accessibilityLabel = "Retry"
        retry.accessibilityHint = "Checks again whether your Mac answers."
        details = makeButton("Details", id: "trust.details", primary: false) { [weak self] in self?.toggleDetails() }
        details.accessibilityLabel = "Details"
        details.accessibilityHint = "Shows why and when your Mac last answered."
        details.accessibilityValue = "Hidden"
        switchMac = makeSwitchMac(onSwitch)
        switchMac.isHidden = true
        remove = makeButton("Remove this Talos server", id: "trust.remove", primary: false, onRemove)
        remove.role = .destructive
        remove.configuration?.baseForegroundColor = .systemRed
        remove.accessibilityLabel = "Remove this Talos server"
        remove.accessibilityHint = "Asks first. You will need to pair this phone again."
        remove.isHidden = true
        let buttons = UIStackView(arrangedSubviews: [retry, details])
        buttons.axis = .horizontal
        buttons.spacing = 12
        buttons.distribution = .fillEqually
        let stack = UIStackView(arrangedSubviews: [message, buttons, detailsLabel, switchMac, remove])
        stack.axis = .vertical
        stack.spacing = 8
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
            stack.topAnchor.constraint(equalTo: safeAreaLayoutGuide.topAnchor, constant: 8),
            stack.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -10),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not built from a storyboard") }

    /// The words under Details (kept while Details is shown or hidden).
    func setDetails(_ text: String) { detailsLabel.text = text }

    private func toggleDetails() {
        detailsShown.toggle()
        detailsLabel.isHidden = !detailsShown
        switchMac.isHidden = !detailsShown || !severalMacs
        remove.isHidden = !detailsShown
        details.accessibilityValue = detailsShown ? "Shown" : "Hidden"
        setNeedsLayout()
        superview?.setNeedsLayout()
    }
}

/// "Switch Mac" in a strip of its own at the top, for a page that shows no way to the list of Macs itself (sign-in, setup, the offline
/// page, a page older than the list). The strip has its own room (`height` is added to the page's top safe area), so it lies on nothing.
/// It ends where the phone's own safe area begins: the clock stays as it was.
final class MacBarView: UIView {
    private(set) var button: UIButton!

    init(onSwitch: @escaping () -> Void) {
        super.init(frame: .zero)
        backgroundColor = UIColor { $0.userInterfaceStyle == .dark ? brand : UIColor(red: 0xFA / 255, green: 0xF3 / 255, blue: 0xE6 / 255, alpha: 1) }
        accessibilityIdentifier = "macs.bar"
        // Very large text would take the screen from the page under it.
        maximumContentSizeCategory = .accessibilityMedium
        button = makeButton("Switch Mac", id: "macs.bar.switch", primary: false, onSwitch)
        button.accessibilityHint = "Shows the Macs on this phone."
        button.translatesAutoresizingMaskIntoConstraints = false
        addSubview(button)
        NSLayoutConstraint.activate([
            button.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor, constant: 16),
            button.centerYAnchor.constraint(equalTo: centerYAnchor),
            button.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not built from a storyboard") }

    /// The button at the text size it has now, with 4 points above and below.
    var height: CGFloat { max(44, button.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize).height).rounded(.up) + 8 }
}

/// The question before a Talos server is removed from the banner.
enum RemoveConfirm {
    static func alert(onRemove: @escaping () -> Void) -> UIAlertController {
        alert(title: TrustWords.removeTitle, message: TrustWords.removeMessage, onRemove: onRemove)
    }

    /// The same question about one Mac picked in the list.
    static func alert(mac label: String, onRemove: @escaping () -> Void) -> UIAlertController {
        alert(
            title: "Remove \(label)?",
            message: "Unsent messages to it are lost. To stop its notifications, also remove this phone on that Mac.",
            onRemove: onRemove)
    }

    static func failed() -> UIAlertController {
        let alert = UIAlertController(
            title: "Couldn't remove this Talos server", message: "Talos could not change this phone's list of Talos servers. Nothing was removed.", preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "OK", style: .default))
        return alert
    }

    private static func alert(title: String, message: String, onRemove: @escaping () -> Void) -> UIAlertController {
        let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
        alert.view.accessibilityIdentifier = "trust.remove.confirm"
        alert.addAction(UIAlertAction(title: "Remove", style: .destructive) { _ in onRemove() })
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        return alert
    }
}

/// The full-screen native screen for `.failed` and `.hardBlock`: it loads no page. A fail offers "Switch Mac" and "Remove this Talos
/// server and pair again"; a hard block also offers Retry.
final class TrustBlockView: UIView {
    let titleLabel = UILabel()
    let body = UILabel()

    init(title: String, text: String, onRetry: (() -> Void)?, onSwitch: @escaping () -> Void, onRemove: @escaping () -> Void, severalMacs: Bool = true) {
        super.init(frame: .zero)
        backgroundColor = brand
        accessibilityIdentifier = onRetry == nil ? "trust.fail" : "trust.block"
        titleLabel.text = title
        titleLabel.textColor = onRetry == nil ? UIColor(red: 1, green: 0.45, blue: 0.4, alpha: 1) : ink
        titleLabel.font = .preferredFont(forTextStyle: .title1)
        titleLabel.adjustsFontForContentSizeCategory = true
        titleLabel.numberOfLines = 0
        titleLabel.textAlignment = .center
        body.text = text
        body.textColor = ink
        body.font = .preferredFont(forTextStyle: .body)
        body.adjustsFontForContentSizeCategory = true
        body.numberOfLines = 0
        body.textAlignment = .center
        var views: [UIView] = [titleLabel, body]
        if let onRetry { views.append(makeButton("Retry", id: "trust.retry", primary: true, onRetry)) }
        if severalMacs { views.append(makeSwitchMac(onSwitch)) }
        views.append(makeButton("Remove this Talos server and pair again", id: "trust.remove", primary: onRetry == nil, onRemove))
        let stack = UIStackView(arrangedSubviews: views)
        stack.axis = .vertical
        stack.spacing = 16
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
            stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 24),
            stack.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -24),
        ])
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not built from a storyboard") }
}

/// The blocking native confirm for a changed Mac key. It shows the host prominently and cannot be dismissed by a tap outside.
@MainActor
final class RepinPrompt {
    private var answer: ((RepinChoice) -> Void)?
    private weak var alert: UIAlertController?
    private(set) var isShowing = false
    /// How long after presenting the alert must be on screen before the ask is called a decline (UIKit presents nothing, with only a
    /// log line, when the presenter is not in a window or is busy).
    private let presentCheckDelay: TimeInterval

    init(presentCheckDelay: TimeInterval = 2) { self.presentCheckDelay = presentCheckDelay }

    func ask(host: String, from presenter: @MainActor () -> UIViewController) async -> RepinChoice {
        await withCheckedContinuation { (c: CheckedContinuation<RepinChoice, Never>) in
            ask(host: host, from: presenter) { c.resume(returning: $0) }
        }
    }

    /// The question, with its answer given to `answer` exactly once. Never two at once: a second ask while one is up is a decline.
    func ask(host: String, from presenter: @MainActor () -> UIViewController, answer: @escaping (RepinChoice) -> Void) {
        guard self.answer == nil else { return answer(.decline) }
        self.answer = answer
        isShowing = true
        let alert = UIAlertController(
            title: "Your Mac's key changed: \(host)", message: TrustWords.repinMessage(host: host), preferredStyle: .alert)
        alert.view.accessibilityIdentifier = "trust.repin"
        alert.addAction(UIAlertAction(title: "Continue", style: .default) { [weak self] _ in self?.finish(.accept) })
        alert.addAction(UIAlertAction(title: "Not now", style: .cancel) { [weak self] _ in self?.finish(.decline) })
        alert.addAction(UIAlertAction(title: "Remove this Talos server", style: .destructive) { [weak self] _ in self?.finish(.remove) })
        self.alert = alert
        presenter().present(alert, animated: true)
        // An alert that never reached the screen is answered "no", so the question cannot hang for ever (or block the next one).
        // The closure holds the alert, so a presenter that showed nothing cannot let it vanish before this look.
        DispatchQueue.main.asyncAfter(deadline: .now() + presentCheckDelay) { [weak self] in
            guard let self, self.alert === alert, self.answer != nil, alert.viewIfLoaded?.window == nil else { return }
            self.finish(.decline)
        }
    }

    /// The controller is going away: the question is answered "no" and taken down.
    func cancel() {
        alert?.dismiss(animated: false)
        finish(.decline)
    }

    /// For tests: answers the question as a tap on one of the three buttons would.
    func choose(_ choice: RepinChoice) {
        alert?.dismiss(animated: false)
        finish(choice)
    }

    private func finish(_ choice: RepinChoice) {
        isShowing = false
        let a = answer
        answer = nil
        a?(choice)
    }
}
