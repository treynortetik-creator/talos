---
name: talos-theme
description: Make a color theme for the app. Use when the owner wants the app to look different.
---
Call `config_propose` with path `theme` and the whole theme as value, in the thread the owner asked in. Talos turns it on at once if the owner asked for it, or shows a preview card with Apply and Keep current; say it is on only when the card says Saved. Hard to read? "Reset the theme" (`talos-app theme reset`), or Settings, Default theme.

{ "name": "sunset", "light": { colors }, "dark": { colors } }

The name is lowercase letters, digits and dashes, 32 at most. A theme changes colors only; fonts, sizes and the logo stay. Every color in both modes, as #rrggbb: --bg --surface --surface-2 --line --text --text-2 --accent --on-accent --accent-text --glow --tint --ok --warn --danger --info --focus --meander-ink --wave --figure-bg --chrome --on-chrome --on-chrome-2 --chrome-line --chrome-hover --chrome-active --chrome-accent-text --figure-text --figure-text-2 --figure-accent-text --frieze-warn --figure-surface --figure-surface-2 --figure-line --figure-ok --figure-danger --figure-info --figure-wave --figure-focus --figure-meander-ink

Text needs a contrast of 4.5 to 1 against its background, focus rings and waves 3 to 1. If something doesn't fit, the answer lists it: fix it and send it again.
