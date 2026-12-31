import Foundation

/// A setup without an invite ends in the chat and says nothing of the phone. The chat asks about it, once, after the agent's first answer
/// (apps/web/src/features/start/PhoneCard.tsx); this keeps that it still has to, also over a restart, until the person answers or opens the
/// phone page some other way.
enum PhoneQuestion {
  private static let key = "phoneQuestionOpen"
  static var isOpen: Bool { UserDefaults.standard.bool(forKey: key) }
  static func ask() { UserDefaults.standard.set(true, forKey: key) }
  static func answered() { UserDefaults.standard.removeObject(forKey: key) }
}
