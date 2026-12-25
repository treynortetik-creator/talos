# UNINSTALL — when you are done with the agent

What to remove, in order. Nothing here happens automatically; that is on purpose.

1. **The scheduler pieces Talos added.** From the clone you installed from:

   ```
   ./uninstall.sh --agent-dir ~/talos-agent
   ```

   That unregisters the `talos-*` jobs from Chronos (their entries and prompt folders), removes the
   Chronos session hook from the agent's `.claude/settings.json`, and deletes **only the files the kit
   itself wrote** in `~/.config/talos`: `agent-dir`, `chronos-dir`, `chronos-not-added.json` and `.log` (what a new install leaves when the scheduler could not be added), `chronos-refresh-pending`, `vault-dir`, `notify/` (the wrappers),
   and the legacy files `notify.env`, `notify.env.example`, `telegram.json` and `telegram-mirror.on` that older
   kit versions wrote. (An old `notify.env` can hold a bot token; this deletes it, and you should revoke that bot.)
   Everything else in that folder is kept and printed as `kept <name> (not the kit's)`: the Talos app's data
   (`app/`, `action-rules.yaml`, `brand.json`), and anything you or another tool put there (`secrets/`,
   `browser/`, `voice/`, notes). Delete those by hand when you are sure.
   `chronos-dir` says where Chronos is, so it stays while Chronos is still installed; the next command removes it with Chronos.
   That also works when you have moved or deleted the clone Chronos was set up from: run the command from the clone's new
   place, or from your agent folder. With the clone gone, `--purge-chronos` in the agent folder removes the launchd agents
   and names the data to delete by hand.
   `--purge-app` also deletes the app's data (`app/`, `action-rules.yaml`, `brand.json`). It asks first, before
   anything else changes: type `purge-app` on a real terminal (piped input and `--yes` are refused, and a wrong
   answer leaves everything untouched). It still never deletes entries it does not know; it lists them for you.

   Before you use `--purge-app`, turn off "Open Talos when I log in" (Mac Permissions & Startup > General), quit Talos.app and stop the agent. It first stops and removes the login jobs Talos made for
   that data: the background helper (`com.talos.supervise`) and, if you ran one, a relay on this Mac (`com.talos.relay-local`).
   If one of them will not stop, the app's data is kept, the command that turns the job off is printed, and you can run this again.
   A job that serves another Talos folder is left alone. Opening Talos.app sets the helper up again, so delete the app
   (`~/Applications/Talos.app`) if you are done with it. If it was still set to open at login, that is not removed for you: delete
   `~/Library/LaunchAgents/app.talos.desktop.plist` if it is there (`--purge-app` names it), and remove Talos in
   System Settings > General > Login Items if it is listed. To turn the jobs off yourself, for example when you delete `app/` by hand:

   ```
   talos-app supervise launchd off
   talos-app relay-local off
   ```

   (The second one only if you ran a relay on this Mac; it also takes its address off your Tailscale network, which
   `--purge-app` leaves to you.)

   Check: `launchctl print gui/$(id -u)/com.talos.supervise` should say it could not find the service.

   **The Keychain.** Talos keeps sign-ins, tokens and keys in your login Keychain: `talos-app.direct` (sign-ins and settings of
   connected servers), `com.talos.app.peer`, `com.talos.app.railway`, `talos-slack-bot` and `talos-app.nyx` (one set for each Talos
   folder, with 16 letters and digits added to the name), and the Mac app's own `com.talos.app.launch-seal`,
   `com.talos.app.draft-copy`, `com.talos.app.accepted-clone` and `com.talos.app.screen-allowed-apps`. Uninstalling does not
   delete them, because another Talos folder on the same Mac may use them. `--purge-app` ends by printing one command that
   deletes exactly these. By hand: open Keychain Access, choose the login keychain, search for `talos`, and delete the items
   with these names.

   If you want Chronos gone as well: `./uninstall.sh --remove-chronos` (unloads its two launchd agents
   and keeps your data), or `--purge-chronos` (also deletes `~/.chronos` and `~/.config/chronos`,
   **including jobs that are not Talos's**). A Chronos you set up yourself, from a folder Talos does not know, is left
   alone; the command then says which folder it runs from. One it cannot tell apart: a checkout of your own in Desktop,
   Documents or Downloads runs from the copy in `~/.local/share/chronos`, as Talos's does, so it can be removed too.

   An older kit cloned Chronos to `~/.local/share/talos/chronos`. The uninstaller deletes that clone once nothing uses it, but
   only when it is as Talos installed it. If you changed it (an edited or new file, a commit, a stash, a linked git worktree), or it could not be
   checked, it stays, and the uninstaller prints where it is and why. Delete it by hand when you are sure.

   Check: `launchctl list | grep -i chronos` should print nothing, and `ls ~/Library/LaunchAgents | grep -i chronos`
   should print nothing.

   It also removes the block the optional `--global-pointer` flag added to your global `~/.claude/CLAUDE.md`
   (exactly that block, nothing else; a one-time backup `CLAUDE.md.bak-before-talos` stays beside it).
   Opt-in extras that live outside the agent folder are removed on request:
   `./uninstall.sh --remove-memory-search` deletes the semantic-search model and the optional reranker
   (`~/.local/share/talos/models/fastembed` and `/models/bge-reranker-v2-m3-int8`) and the shared venv
   (`~/.local/share/talos/venv`), except that the venv stays when the voice or yt-fetch uses it too. The voice and diarization models
   are kept; the voice environments `venv-qwen` and `venv-stt` in `~/.local/share/talos/` and your own voice clip in
   `~/.config/talos/voice/` are kept by uninstall and removed by hand (see `setup/local-models.md`, "Removing things"). Hook state (channel-debt records, kill
   switches) is in `~/.local/state/talos/`; it is safe to delete.
2. **Saved approvals.** Approvals you gave in ordinary sessions live in `.claude/settings.local.json`
   inside the agent folder and leave with it. If you changed Chronos's `claude_args` to an allow-list,
   that went with Chronos's config.
3. **Connected tools.** `/mcp` inside a session shows the MCP servers Claude Code knows about. Remove the ones you
   added for the agent with `claude mcp remove <name>`. (Do not run `claude mcp list` for this while a
   channel session is open: its health check starts a second copy of the channel server.) Connectors from a claude.ai account are
   disconnected at `claude.ai/customize/connectors`.
4. **The agent folder** (`~/talos-agent`, or wherever you put it). This is the wiki, the memory, and the git
   history of both. **If anyone else should keep the knowledge, hand the folder over before deleting it.**
   The personal vault is not in it and must never be.
5. **The personal vault** (`~/private-agent-vault/`, if you made one). Yours to keep or delete. If you keep
   the agent and drop the vault, remove the "Personal vault" block from the agent's `CLAUDE.md`.
6. **Session transcripts.** Claude Code caches transcripts in plaintext under
   `~/.claude/projects/<folder-slug>/`. The sessions Talos starts keep them for good; Claude Code on its own deletes them
   after 30 days (`cleanupPeriodDays`). Delete the slug folder for the agent. Its `memory/` subfolder is Claude Code's built-in auto memory; this kit turns that off,
   but delete it too if it exists. Chronos keeps its own run logs and reports in `~/.chronos/logs` and
   `~/.chronos/state/reports`; `--purge-chronos` removes them, otherwise delete them by hand.
7. **Copies of files you sent.** Files you sent to a thread that has its own session were copied to the hidden folder
   `~/.talos-inbox` in your home folder. The uninstaller does not touch it. Delete it if it is there.
8. **What is on your Talos server.** Your server keeps messages and files for 7 days and bug reports for 90 days. Web pages your agent
   published stay there, and the app can't delete them yet. If you run it on Railway, delete the project there. If someone else runs it, ask them.
9. **What you cannot delete from here.** Whatever the agent already sent to Anthropic is governed by your
   agreement with them and their retention terms, not by anything on this machine. If that matters for
   your data, find out before, not after.

Done when `ls ~/.claude/projects | grep -i <your agent folder name>` prints nothing and
`ls ~/.config/talos 2>&1` lists only things you chose to keep (or says there is no such directory).
