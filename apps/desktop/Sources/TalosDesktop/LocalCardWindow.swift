import AppKit
import TalosDesktopCore

/// On a Mac without a Talos server there is no page with cards: this small window asks for the yes to a scheduled job, and to a call of the
/// agent that needs a permission. It is the needs-you popup's panel (never key, eats every key, out of screenshots, drops an agent's clicks)
/// and takes the same real click, nothing else. A word in the chat, a file, a link or another program's press answers nothing. It also tells
/// of a new message while the chat is not in front.
@MainActor
final class LocalCardController {
  static let shared = LocalCardController()
  private let signer = LocalChatSigner.app
  private var watch: Task<Void, Never>?
  private var home = ""
  private var chatInFront: () -> Bool = { false }
  private var news = LocalNews()

  private(set) var panel: NeedsYouPanel?
  private var card: LocalCard?
  private var shownAt = 0.0
  private var sending = false
  /// Cards closed with the ✕: not again until Talos is opened anew. Nothing is decided by it.
  private var hidden: Set<String> = []

  /// Looks every two seconds, only while there is no server.
  func start(home: String, hasRelay: @escaping @MainActor () -> Bool, chatInFront: @escaping @MainActor () -> Bool) {
    stop()
    self.home = home
    self.chatInFront = chatInFront
    watch = Task { [weak self] in
      while !Task.isCancelled {
        if hasRelay() { self?.show(nil) } else { await self?.look(home) }
        try? await Task.sleep(for: .seconds(2))
      }
    }
  }

  func stop() {
    watch?.cancel()
    watch = nil
    show(nil)
    news = LocalNews()
  }

  private static func request(_ home: String, _ route: LocalChatRequest.Route) async -> String? {
    await Task.detached { try? LocalChatRequest.read(home: home, route: route) }.value
  }

  private func look(_ home: String) async {
    let next = await Self.request(home, .card)
    let history = await Self.request(home, .history)
    guard !Task.isCancelled, !sending else { return }
    // no answer (the agent starts again): what stands there stays, and a press on it says so if it cannot be taken
    if let next {
      let c = LocalCard.read(next).flatMap { hidden.contains($0.id) ? nil : $0 }
      show(c.flatMap { $0.fromChat || $0.isPermission || StatusCoordinator.shared.quietNow != true ? $0 : nil })
    }
    if let history, news.isNew(history), !chatInFront() {
      Notifier.shared.show(NotificationPolicy.localMessage(agent: StatusCoordinator.shared.agentName, quiet: StatusCoordinator.shared.quietNow == true))
    }
  }

  private func show(_ c: LocalCard?, note: String? = nil) {
    guard c != card || note != nil else { return }
    panel?.orderOut(nil)
    panel = nil
    card = c
    guard let c else { return }
    let p = NeedsYouPanel(size: .zero)
    let area = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
    let view = LocalCardView(card: c, note: note, maxHeight: area.height - 40, onAnswer: { [weak self] yes in self?.answer(c, yes: yes) },
      onClose: { [weak self] in
        self?.hidden.insert(c.id)
        self?.show(nil)
      })
    p.setContentSize(view.frame.size)
    p.contentView = view
    p.setFrameOrigin(NSPoint(x: area.midX - view.frame.width / 2, y: area.midY - view.frame.height / 2))
    panel = p
    shownAt = ProcessInfo.processInfo.systemUptime
    p.orderFrontRegardless()
  }

  /// Called only by the view, after it judged the click to be the person's own.
  private func answer(_ c: LocalCard, yes: Bool) {
    guard c == card, LocalCard.takesClick(shownFor: ProcessInfo.processInfo.systemUptime - shownAt, sending: sending) else { return }
    sending = true
    let home = self.home
    Task {
      let frame = try? signer.answer(home: home, card: c, yes: yes)
      let ok = if let frame { await Self.request(home, .answer(frame)) != nil } else { false }
      sending = false
      if ok {
        hidden.insert(c.id)
        show(nil)
      } else {
        show(c, note: c.isPermission ? LocalCard.permissionFailed : LocalCard.failed)
      }
    }
  }
}

final class LocalCardView: NSView {
  private static let width: CGFloat = 420
  private let onAnswer: (Bool) -> Void
  private let onClose: () -> Void
  private let closeIsNo: Bool
  let scroll = NSScrollView()
  let text = NSTextView(usingTextLayoutManager: false)
  /// Under the text while its end has not been seen; nil when all of it fits.
  private(set) var more: NSTextField?

  init(card: LocalCard, note: String?, maxHeight: CGFloat, onAnswer: @escaping (Bool) -> Void, onClose: @escaping () -> Void) {
    self.onAnswer = onAnswer
    self.onClose = onClose
    closeIsNo = card.isPermission
    super.init(frame: .zero)
    let inner = Self.width - 32
    func label(_ text: String, _ size: CGFloat, _ weight: NSFont.Weight = .regular, alpha: CGFloat = 1) -> NSTextField {
      let t = NSTextField(wrappingLabelWithString: text)
      t.font = .systemFont(ofSize: size, weight: weight)
      t.textColor = CompanionColors.cream.withAlphaComponent(alpha)
      t.preferredMaxLayoutWidth = inner
      t.isSelectable = false
      return t
    }
    let close = FirstMouseButton(title: "✕", target: self, action: #selector(closeClicked(_:)))
    close.isBordered = false
    close.keyEquivalent = ""
    close.attributedTitle = NSAttributedString(
      string: "✕", attributes: [.font: NSFont.systemFont(ofSize: 12), .foregroundColor: CompanionColors.cream.withAlphaComponent(0.75)])
    close.setAccessibilityLabel(card.isPermission ? "Close, which is a no" : "Close without an answer")
    close.setContentHuggingPriority(.required, for: .horizontal)
    let head = NSStackView(views: [label(LocalCard.header, 12, .medium, alpha: 0.75), close])
    head.distribution = .fill

    text.string = card.details
    text.font = .systemFont(ofSize: 12)
    text.textColor = CompanionColors.cream
    text.baseWritingDirection = .leftToRight  // right-to-left words never move the start of a line
    text.drawsBackground = false
    text.isEditable = false
    text.isSelectable = false
    text.isVerticallyResizable = true
    text.isHorizontallyResizable = false
    text.minSize = .zero
    text.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: .greatestFiniteMagnitude)
    text.textContainerInset = NSSize(width: 6, height: 6)
    text.textContainer?.widthTracksTextView = true
    scroll.hasVerticalScroller = true
    scroll.scrollerStyle = .legacy  // always seen: there is more below
    scroll.scrollerKnobStyle = .light
    scroll.frame = NSRect(x: 0, y: 0, width: inner, height: 40)
    scroll.documentView = text
    fitText()
    scroll.drawsBackground = false
    scroll.wantsLayer = true
    scroll.layer?.backgroundColor = CompanionColors.cream.withAlphaComponent(0.08).cgColor
    scroll.layer?.cornerRadius = 6
    scroll.translatesAutoresizingMaskIntoConstraints = false
    scroll.setAccessibilityLabel(card.isPermission ? "Everything about this question" : "Everything about this job")

    var views: [NSView] = [head, label(card.title, 16, .semibold), label(card.facts, 13)]
    for w in [card.warning].compactMap({ $0 }) + card.seen { views.append(label(w, 12, .medium)) }
    views.append(scroll)
    let hint = label(LocalCard.more, 12, .medium)
    views.append(hint)
    if let note { views.append(label(note, 13, .medium)) }
    for (tag, words) in [(1, card.yes), (0, card.no)] {
      let b = PopupAnswerButton(text: words, width: inner, tag: tag, enabled: true)
      b.target = self
      b.action = #selector(answerClicked(_:))
      views.append(b)
    }
    let stack = NSStackView(views: views)
    stack.orientation = .vertical
    stack.alignment = .leading
    stack.spacing = 10
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    let height = scroll.heightAnchor.constraint(equalToConstant: 0)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 16), stack.topAnchor.constraint(equalTo: topAnchor, constant: 14),
      stack.widthAnchor.constraint(equalToConstant: inner), head.widthAnchor.constraint(equalToConstant: inner),
      scroll.widthAnchor.constraint(equalToConstant: inner), height,
    ])
    // as high as the text, where the screen has room; else what is left of the screen, with the line that says there is more
    func rest() -> CGFloat { ceil(stack.fittingSize.height) + 28 }
    hint.isHidden = true
    let whole = ceil(text.frame.height)
    if rest() + whole <= maxHeight {
      height.constant = whole
    } else {
      hint.isHidden = false
      more = hint
      height.constant = max(100, maxHeight - rest())
      scroll.contentView.postsBoundsChangedNotifications = true
      NotificationCenter.default.addObserver(self, selector: #selector(scrolled), name: NSView.boundsDidChangeNotification, object: scroll.contentView)
    }
    layoutSubtreeIfNeeded()
    setFrameSize(NSSize(width: Self.width, height: ceil(stack.fittingSize.height) + 28))
  }
  required init?(coder: NSCoder) { fatalError("not used") }

  /// The text is as wide as the visible part, never wider: a longer line, or a word without a space, wraps.
  private func fitText() {
    guard let box = text.textContainer else { return }
    text.setFrameSize(NSSize(width: scroll.contentSize.width, height: text.frame.height))
    text.layoutManager?.ensureLayout(for: box)
    text.sizeToFit()
  }
  override func layout() {
    super.layout()
    if text.frame.width != scroll.contentSize.width { fitText() }
  }
  /// The line goes once the end was seen. It keeps its place, so no button moves under the pointer.
  @objc private func scrolled() {
    if scroll.documentVisibleRect.maxY >= text.frame.height - text.textContainerInset.height { more?.stringValue = " " }
  }

  @objc private func answerClicked(_ sender: NSButton) {
    let e = NSApp.currentEvent
    guard NeedsYouPopupView.isRealClick(e, on: sender) else {
      SyntheticInput.flight.drop(e.map(SyntheticInputGuard.token(of:)) ?? 0)
      return
    }
    onAnswer(sender.tag == 1)
  }
  /// A permission closed without an answer would leave the agent waiting with nothing to see, so there the ✕ is a no, by the same real click.
  @objc private func closeClicked(_ sender: NSButton) { closeIsNo ? answerClicked(sender) : onClose() }

  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
  override var mouseDownCanMoveWindow: Bool { false }
  override func draw(_ dirtyRect: NSRect) { Self.paintGround(bounds) }

  /// The popup's black ground with its faint cream line, shared with `NeedsYouPopupView`.
  static func paintGround(_ r: NSRect) {
    let path = NSBezierPath(roundedRect: r.insetBy(dx: 1, dy: 1), xRadius: 12, yRadius: 12)
    CompanionColors.ground.setFill()
    path.fill()
    CompanionColors.cream.withAlphaComponent(0.4).setStroke()
    path.stroke()
  }
}
