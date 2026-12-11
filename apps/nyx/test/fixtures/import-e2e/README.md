# import-e2e fixture (invented content, example.com only)

Built into a zip by `scripts/import-e2e-zip.ts` (README.md itself is not part of the zip).

- `Home.md`: frontmatter (title, aliases, created/updated dates, tags), links to two notes, one unresolved link `Open house plan`.
- `Kiln notes.md`: dated frontmatter; links back to Home.
- `Studio/Glaze/Celadon.md`: aliases and dates; a section "Studio / Glaze"; links to Kiln notes and Firing log.
- `Studio/Firing/Firing log.md` and `Archive/Firing log.md`: a same-title pair in two folders (links to "Firing log" are ambiguous).
- `Studio/Shopping.txt`: a plain .txt note without frontmatter.
- `.obsidian/app.json`: a hidden file (skipped, `hidden`).
- `img.png`: a 1x1 valid PNG (skipped, `not_a_note`).
- `Wifi.md`: refused (a fake password line), fixed by blanking.
- `Deploy sk-QQQ...0123.md`: refused, kind "secret in the file name" (never released).
- `Noisy log.md`: about 2 KB, 200 fake password lines. Normally the blanker takes the secrets out and it can be released (kind "password line"). With `NYX_IMPORT_BLANK_BUDGET_MS=1` (honoured only with NYX_DEV=1 or in tests, never in production) the blanker is allowed 50 questions to the detector, gives up on this note every time, and it stays refused with kind "still looks secret after blanking". The e2e run sets that variable; `Wifi.md` (a few lines) is still blanked under it.
