# Talos brand assets (web copies)

Never edit these by hand.

- `talos-icon-*.png`, `talos-icon-maskable-512.png`, `apple-touch-icon.png`, `favicon.ico`: the app icon set, written here by
  `assets/brand/make-icons.sh`.
- `meander.svg`: the running Greek key, one 16 px tile, used as a CSS mask (`--pattern-meander`), so a token inks it.
- `../mascot/talos-*.{webm,mov}`: the animated clips, copied from `assets/mascot/web/` (VP9 alpha `.webm`, HEVC alpha `.mov` for Apple
  WebKit). The `.png` beside each is a frame of the same clip, the poster and the reduced-motion still. `<Mascot>` (`src/ui/Mascot.tsx`) reads these.
