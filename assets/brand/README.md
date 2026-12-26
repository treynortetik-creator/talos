# Talos brand assets

- Mascot: "Little Talos", a round bronze robot in Greek black-figure style, Pleased expression. Beaming = success state. Worried = error/offline.
- App icon: the head of Little Talos on plain orange. `talos-icon.svg` is the master, drawn in the coordinates of `talos-pleased-source.png`. `talos-icon-32.svg` and `talos-icon-16.svg` have fewer, heavier lines for the small sizes.
- Every PNG of the icon is made from those three, never by hand. On a Mac with Google Chrome:
  - `bash assets/brand/make-icons.sh --preview <folder>` writes pictures of the old icon beside the new one and changes nothing here.
  - `bash assets/brand/make-icons.sh` makes and checks all sizes, then puts them in place: here, `apps/web/public/brand/talos/`, the iPhone app icon and its launch picture, and the Mac icon.
- Sizes: `talos-icon-1024.png`, 512, 192, 32, 16 (rounded, clear corners), `apple-touch-icon.png` (180, square), `talos-icon-maskable-512.png` (square, the head inside the middle 80%), `favicon.ico` (16, 32, 48).
- `*-source.png`: the original Codex renders (OpenAI image generation, 2026-10-28).
- Palette: terracotta `#D9692B`, black-figure `#141110`, cream line `#F3E6CF`, ichor glow `#FFB15C`. The icon uses the shades of the render: cream `#F8F1E4`, eyes `#FDA138`.
- `thread-icons/`: black-figure thread icons (projects, work, errands, reading, inbox, general), 512 px PNG with alpha, Codex renders 2026-10-28. They replace emoji in the thread list and tabs; keep them readable at 28 px. The app shows the 64 and 128 px copies in `apps/web/public/brand/thread-icons/`.
