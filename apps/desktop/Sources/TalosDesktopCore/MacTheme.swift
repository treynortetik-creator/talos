import Foundation

/// The page's built-in themes, for the parts of one Settings this app draws inside it: this app's own copy of the palettes in
/// packages/protocol/themes, held against them by a test. The page only names a theme (`MacSettingsLook`); it never sends a colour, so a
/// server that was taken over cannot paint a button away.
public struct MacTheme: Equatable, Sendable {
  public var bg: UInt32
  public var surface: UInt32
  public var surface2: UInt32
  public var line: UInt32
  public var text: UInt32
  public var text2: UInt32
  public var accent: UInt32
  public var onAccent: UInt32
  public var accentText: UInt32
  public var ok: UInt32
  public var warn: UInt32
  public var danger: UInt32
  public var focus: UInt32

  public static func palette(_ name: MacSettingsLook.ThemeName, _ mode: MacSettingsLook.Mode) -> MacTheme {
    switch (name, mode) {
    case (.night, .light):
      return MacTheme(
        bg: 0xDCDAD6, surface: 0xE9E7E3, surface2: 0xCFCCC7, line: 0xB5B1AA, text: 0x1C1B19,
        text2: 0x4B4842, accent: 0x85480B, onAccent: 0xFFFFFF, accentText: 0x7A3F06, ok: 0x1B5A31,
        warn: 0x694200, danger: 0x931C13, focus: 0x1C1B19)
    case (.night, .dark):
      return MacTheme(
        bg: 0x000000, surface: 0x0E0D0C, surface2: 0x1A1917, line: 0x2F2C29, text: 0xD3CDC3,
        text2: 0x9C958A, accent: 0xD2944A, onAccent: 0x140D04, accentText: 0xDC9F52, ok: 0x6FB58A,
        warn: 0xDCAE55, danger: 0xF0776B, focus: 0xD3CDC3)
    case (.talos, .light):
      return MacTheme(
        bg: 0xF3E6CF, surface: 0xFBF4E6, surface2: 0xE8D6B6, line: 0xD3BF9C, text: 0x141110,
        text2: 0x5A4A3C, accent: 0xD9692B, onAccent: 0x141110, accentText: 0x9A3F12, ok: 0x2E6A3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x141110)
    case (.talos, .dark):
      return MacTheme(
        bg: 0x141110, surface: 0x1C1815, surface2: 0x272119, line: 0x3A3128, text: 0xF3E6CF,
        text2: 0xB8A68E, accent: 0xD9692B, onAccent: 0x141110, accentText: 0xD9692B, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF6B5E, focus: 0xF3E6CF)
    case (.villa, .light):
      return MacTheme(
        bg: 0xF8F3EE, surface: 0xFFFFFF, surface2: 0xE9E3DC, line: 0xD3CAC0, text: 0x14272F,
        text2: 0x4B5D64, accent: 0xB1482A, onAccent: 0xFFFFFF, accentText: 0x9A3C1E, ok: 0x1F6B3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x14272F)
    case (.villa, .dark):
      return MacTheme(
        bg: 0x0F2630, surface: 0x16313D, surface2: 0x1F3D4A, line: 0x34545F, text: 0xF2EBE2,
        text2: 0xADC0C6, accent: 0xE88660, onAccent: 0x0F2630, accentText: 0xF59F7A, ok: 0x7CCD9D,
        warn: 0xE9B44C, danger: 0xFF8F83, focus: 0xF2EBE2)
    case (.paper, .light):
      return MacTheme(
        bg: 0xF7F7F5, surface: 0xFFFFFF, surface2: 0xEBEBE6, line: 0xD4D4CC, text: 0x1B1B1B,
        text2: 0x52524C, accent: 0x3F5FD0, onAccent: 0xFFFFFF, accentText: 0x2D4BB8, ok: 0x1F6B3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x1B1B1B)
    case (.paper, .dark):
      return MacTheme(
        bg: 0x101216, surface: 0x181B21, surface2: 0x22262E, line: 0x343944, text: 0xECEEF2,
        text2: 0xA9AFBC, accent: 0x3F5FD0, onAccent: 0xFFFFFF, accentText: 0x8EA6FF, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF6B5E, focus: 0xECEEF2)
    case (.ink, .light):
      return MacTheme(
        bg: 0xE4E9F2, surface: 0xF7F9FD, surface2: 0xD3DBE9, line: 0xB5C1D6, text: 0x121C33,
        text2: 0x45526D, accent: 0x26437A, onAccent: 0xFFFFFF, accentText: 0x24457F, ok: 0x1C6236,
        warn: 0x704800, danger: 0x9C2118, focus: 0x121C33)
    case (.ink, .dark):
      return MacTheme(
        bg: 0x111A2D, surface: 0x18233A, surface2: 0x212E49, line: 0x33425F, text: 0xE6EBF5,
        text2: 0xA9B5CC, accent: 0xE7D79D, onAccent: 0x111A2D, accentText: 0xE7D79D, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF8579, focus: 0xE6EBF5)
    case (.hearth, .light):
      return MacTheme(
        bg: 0xEEF2E8, surface: 0xF8FAF4, surface2: 0xDFE6D3, line: 0xC2CDB0, text: 0x14201A,
        text2: 0x44523F, accent: 0x2F7A4D, onAccent: 0xFFFFFF, accentText: 0x1F6038, ok: 0x2E6A3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x14201A)
    case (.hearth, .dark):
      return MacTheme(
        bg: 0x0F1712, surface: 0x162019, surface2: 0x1F2B23, line: 0x33443A, text: 0xE6EFE4,
        text2: 0xA6B8A6, accent: 0x2F7A4D, onAccent: 0xFFFFFF, accentText: 0x7FCF9D, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF6B5E, focus: 0xE6EFE4)
    case (.olive, .light):
      return MacTheme(
        bg: 0xE8E5D4, surface: 0xF5F3E7, surface2: 0xDAD6BF, line: 0xC0BB9E, text: 0x22220F,
        text2: 0x54533A, accent: 0x626A1C, onAccent: 0xFFFFFF, accentText: 0x535A12, ok: 0x22643A,
        warn: 0x744800, danger: 0x9C2118, focus: 0x22220F)
    case (.olive, .dark):
      return MacTheme(
        bg: 0x1B1B12, surface: 0x242418, surface2: 0x2F2F20, line: 0x45452F, text: 0xECEAD8,
        text2: 0xB8B69C, accent: 0xB9BD62, onAccent: 0x1B1B12, accentText: 0xC5C86F, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF7E71, focus: 0xECEAD8)
    case (.iris, .light):
      return MacTheme(
        bg: 0xF4EEFB, surface: 0xFFFFFF, surface2: 0xE8DFF4, line: 0xD6C9E8, text: 0x1F1730,
        text2: 0x594A72, accent: 0x7D3FC0, onAccent: 0xFFFFFF, accentText: 0x6B2FB0, ok: 0x1F6B3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x1F1730)
    case (.iris, .dark):
      return MacTheme(
        bg: 0x130D1C, surface: 0x1C1428, surface2: 0x281D38, line: 0x3D2E55, text: 0xF0EAF8,
        text2: 0xB3A5C9, accent: 0x7D3FC0, onAccent: 0xFFFFFF, accentText: 0xC39CF0, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF6B5E, focus: 0xF0EAF8)
    case (.rose, .light):
      return MacTheme(
        bg: 0xF3E4E1, surface: 0xFCF4F2, surface2: 0xE8D3CF, line: 0xD6B9B5, text: 0x2D191D,
        text2: 0x694C50, accent: 0x994056, onAccent: 0xFFFFFF, accentText: 0x8D3449, ok: 0x22643A,
        warn: 0x714700, danger: 0x9A1C14, focus: 0x2D191D)
    case (.rose, .dark):
      return MacTheme(
        bg: 0x20161A, surface: 0x2A1E22, surface2: 0x36282D, line: 0x503C42, text: 0xF4E8E6,
        text2: 0xC6ADAE, accent: 0xDC929C, onAccent: 0x20161A, accentText: 0xEBA6AE, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF7F72, focus: 0xF4E8E6)
    case (.harbor, .light):
      return MacTheme(
        bg: 0xF2F6F6, surface: 0xFFFFFF, surface2: 0xE3ECEC, line: 0xC8D6D6, text: 0x12201F,
        text2: 0x4A5E5E, accent: 0x0F7480, onAccent: 0xFFFFFF, accentText: 0x0B626D, ok: 0x1F6B3A,
        warn: 0x7A4F00, danger: 0xA3241A, focus: 0x12201F)
    case (.harbor, .dark):
      return MacTheme(
        bg: 0x0D1517, surface: 0x141E21, surface2: 0x1D2A2E, line: 0x2E4247, text: 0xE9F1F2,
        text2: 0xA2B4B8, accent: 0x0F7480, onAccent: 0xFFFFFF, accentText: 0x6FD0DA, ok: 0x6CC08E,
        warn: 0xE9B44C, danger: 0xFF6B5E, focus: 0xE9F1F2)
    case (.clear, .light):
      return MacTheme(
        bg: 0xFFFFFF, surface: 0xFFFFFF, surface2: 0xEEEEEE, line: 0x6B6B6B, text: 0x000000,
        text2: 0x2E2E2E, accent: 0x0037B3, onAccent: 0xFFFFFF, accentText: 0x00309C, ok: 0x00491F,
        warn: 0x573600, danger: 0x850000, focus: 0x000000)
    case (.clear, .dark):
      return MacTheme(
        bg: 0x000000, surface: 0x101010, surface2: 0x1F1F1F, line: 0x8C8C8C, text: 0xFFFFFF,
        text2: 0xE0E0E0, accent: 0xFFE14D, onAccent: 0x000000, accentText: 0xFFE14D, ok: 0x7EE2A2,
        warn: 0xFFD34D, danger: 0xFFB0A7, focus: 0xFFFFFF)
    }
  }
}

extension MacSettingsLook.TextSize {
  /// `TEXT_SIZE_PERCENT` (apps/web/src/lib/theme.ts): one rem of the page is 16 px times this.
  public var scale: Double {
    switch self {
    case .standard: return 1
    case .large: return 1.15
    case .larger: return 1.3
    case .largest: return 1.5
    }
  }
}
