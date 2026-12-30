# Customizing Talos

Where to change a theme token, a setting, a card kind and an agent tool. Paths are from the repo root. The files in
[`protected-paths.txt`](protected-paths.txt) hold signing, enrollment, device keys, the approval and card ledger paths and
the wrapper for untrusted content; `docs/SECURITY.md` says what they protect. "Protected" means change only with an owner's review.
Nothing enforces the list yet, so it is on you to check it. The file is one path per line with no comment syntax, so one
exception lives here: `apps/bridge/src/handshake.ts` is listed, but adding a feature flag to its `bridgeFeatures()` list is
an ordinary edit. Anything else in that file needs the owner. Start with [`AGENT-GUIDE.md`](AGENT-GUIDE.md) for the rules every change follows.

## A theme token (color, font, radius, spacing)

- Edit `apps/web/src/theme/tokens.css`. Components use `var(--...)` only.
- Colors have three blocks: `:root[data-brand="talos"][data-theme="light"]`, the `prefers-color-scheme: dark` block, and
  `[data-theme="dark"]`. Change a color in the dark pair together, and check both themes at phone width.
- tokens.css is not the only place that holds the brand color. The brand black `#141110` is also in `apps/web/index.html`
  (the `theme-color` meta tag and the launch screen), in `apps/web/src/features/launch/BootScreen.tsx` (the same launch screen,
  drawn by the app; both match the iPhone's `LaunchScreen.storyboard`), in the fallback in `apps/web/src/lib/theme.ts` (`applyTheme`), and in
  `apps/mobile/capacitor.config.ts` (`backgroundColor`), `apps/web/public/manifest.webmanifest`, `apps/mobile/www/offline.html`
  and `apps/web/src/ui/threadIcons.ts`.
- Theme and text-size choice (light, dark, system) live in `apps/web/src/lib/theme.ts`; the picker is in
  `apps/web/src/features/settings/sections.tsx`.
- The stock theme (one of `STOCK_THEME_IDS`, `packages/protocol/src/theme.ts`) is the `theme` setting in the owner's config, so every device follows it. The picker
  is `ThemePicker.tsx`, the sync is `ThemeSync.tsx`, and the stock files are `packages/protocol/themes`. Owner bubbles, the
  phone top band and the frieze warning read the `--figure-*` tokens (text, surfaces, line, status colors, focus ring, wave)
  and `--frieze-warn`, which every stock theme sets. `?theme=default` in the address always gets back to talos.
  The agent can propose a whole custom theme (skill `talos-theme`): `config_propose` path `theme`, checked by the same
  `validateTheme`, shown on a preview card (`ThemePreview.tsx`), written to `theme` only when the owner taps Apply.
  A theme changes colors only: fonts, text sizes, corner radii and the logo are always `tokens.css`'s own.
  `talos-app theme reset` removes it, typed on the computer or run by the agent when you ask it to ("reset the theme").

## A setting

- The shape of the owner's settings file: `AgentConfig` in `packages/protocol/src/config.ts`. Add the field there first, with a
  default, so old files still parse.

## A card kind

- The one table: `CARD_KIND_TABLE` in `packages/protocol/src/models.ts`. A kind is one entry with every fact the rules
  need: who mints it (`'agent'` or `'bridge'`), its label and glyph, its icon key, whether the body is editable, whether it
  may have no destination, whether a notification may approve it, whether trust mode keeps it high risk, and whether
  the bridge handles the decision itself. Leave a field out and `pnpm typecheck` fails. `AGENT_CARD_KINDS`,
  the `Card.kind` enum, the agent tool's schema (`apps/bridge/src/tools/card.ts`),
  `isBodyEditable`, `validateCard`, `riskForTrust`, `NATIVE_APPROVABLE_KINDS` and the ledger's handled set all read it.
- Rendering: `KIND_LABEL` (`apps/web/src/features/cards/logic.ts`) and `KIND_ICON` (`KindIcon.tsx`) are read from the table.
  A new icon key needs a drawing in `ICON_BY_KEY` in `KindIcon.tsx`, or `pnpm typecheck` fails (`pnpm build` does not check this).
  `DONE_VERB` and `FAIL_VERB` in `logic.ts` are the wording for a finished or failed card; add the kind to them too.
- Destination, risk and notification approval are table fields (`destinationOptional`, `highRiskUnderTrust`,
  `nativeApprovable`). `validateCard` (`packages/protocol/src/card-edits.ts`) refuses a card with no destination unless the
  kind is optional. A new kind that moves money must set `highRiskUnderTrust` or trust mode mints it low risk.
  `apps/bridge/src/permission/ask-rules.ts` is about which tool calls reach the phone, not card risk.
- The test that pins the kinds on purpose and must be updated with the change: the "agent card kinds" case in
  `packages/protocol/test/cc-permission.test.ts`.
- Rollout: update the relay and the app before the agent uses a new kind. An old relay refuses the card (the agent is told to update it), and an
  app from before the "needs an update" note drops it with no error, so the owner never sees it.

## An agent tool

One table, `TOOL_RECORDS` in `apps/bridge/src/tools/table.ts`, holds one record per tool. Everything else follows it.

- The record (`ToolRecord`, `apps/bridge/src/tools/define.ts`) holds the tool whole: `name`, `description`, `inputSchema` and
  `handler` (what the MCP server lists and runs), `instructions` (the words the agent is told about it, or `null`), `told`
  (which sessions are told them: `main`, `worker`, or neither for `null`), and its membership: `group` (`core` is the 12 tools of spec 4.4,
  so a new tool takes another group), `headless` (scheduled `claude -p`
  jobs get it; leave it false unless it is safe unattended), `worker` (a thread's own session gets it) and `locked` (a worker
  may only use it on its own thread). A record missing `group`, `headless`, `worker` or `locked` fails typecheck; `instructions` and `told` may be left out when the tool has no words.
- A tool that posts into a thread (`thread: 'post'`) must be `locked: true` when workers get it. The type refuses anything
  else. `thread: 'read'` skips the lock, so only the tools in `READ_THREAD_TOOLS` (today `read_thread` and `search_messages`) may carry it: the bridge
  refuses to start on any other (`tableProblems`) and a test fails. `apps/bridge/test/agent-tool-table.test.ts` also checks the
  record against the tool's schema.
- To add a tool: write its record in a file in `apps/bridge/src/tools` and add it to the array in `table.ts`. That is the whole
  change: it is listed, run, given to headless jobs and workers by its flags, and its words reach the agent (after its
  description, `listedTools` in `tools/common.ts`) with no edit to any other file. A duplicate name, or words told to a session
  that has none, is reported by name when the bridge starts (`server.ts` calls `toolTableProblems` right after the logger
  exists, writes the message to `bridge.log` and stderr, and exits 1).
- What the agent is told: `instructions.ts` holds the start text, under 4,000 characters (Claude Code hands on 4,096); the owner
  approved it line by line, so nothing is added there. How to use a tool is in its `description`, and in its record's `instructions`
  (`workerInstructions` for a thread's own session) where the two sessions differ.
  `apps/bridge/test/tool-lists.test.ts` pins which tools each list holds.
- The Talos mod loads only when Claude Code starts with `--plugin-dir <repo>/plugins/talos-app-mod`; `./install.sh` writes that into `<agent folder>/start-talos.sh` (no managed marketplace).
