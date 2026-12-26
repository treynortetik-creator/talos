# Memory

The Memory screen (`/memory`, first in the "..." menu) shows the notes in the folders your Mac shares: a list in groups (People,
Projects, Decisions, Days, Other), each note with the notes it is linked to, a search, and the same notes as a graph. The Mac
names each note's group (`apps/bridge/src/memory/note-group.ts`): its `type:` first, then its folder, then a file named after a
day. The agent folder's own files (README, indexes, STATE, HANDOFF and the like) are not shown. Nothing is kept on the phone.

A new agent shares `memory/` and `wiki/` from the start. An agent set up before that gets the same once, as the bridge starts,
if it has no `memory.json` and the app's memory switch is on, but for the Memory screen only (`"pointers": false`): no message
brings up a note until the owner chooses Memory folders in the app or runs `memory on`.

Nyx is a separate memory service. An owner who has connected one finds it in the row at the foot of Memory (`/memory/nyx`): its
address (`memory.nyx_url`, an owner setting the agent cannot change), a search, and which agents may read it. Your Mac keeps the
Nyx sign-in in its Keychain; your phone and the relay don't store it.

The rest of this page is the Mac's side: the shared folders, which the agent's notes lookup and its "Notes that may matter"
pointers read too.

## Turn it on

```
talos-app memory init [--agent-dir <dir>]   # pick folders (y/N each), then subfolders to exclude; writes memory.json
talos-app memory set-root <name> <path>     # share one folder: creates memory.json with only it, or adds/updates that root
talos-app memory show                       # what is shared: notes per folder, the first 20 paths, hidden folders
talos-app memory on | off                   # both switches at once
talos-app memory reindex                    # rebuild the search index
```

The sharing is on only when `memory.json` has `enabled: true` AND the app switch (`config.memory_browser`) is on. You
can turn it on at the Mac (`memory on`), or by choosing Memory folders in the app. `memory.json` lives in `$TALOS_APP_HOME`
(0600) and the search index in `memory-index.sqlite` beside it. Nothing is ever written under the agent folder.

```json
{
  "version": 1,
  "enabled": true,
  "agent_dir": "/abs/path/to/agent",
  "roots": [
    { "id": "notes", "label": "Notes", "path": "notes", "include": ["**/*.md", "**/*.txt"], "exclude": ["drafts/**"] }
  ],
  "max_file_kb": 512
}
```

`agent_dir` may not be `/`, your home folder or the Talos app folder. Each root's real path must stay inside it.

## What is never shown

Config cannot override this. Every path segment, case-insensitive: dotfiles and dot-folders, `node_modules`,
`__pycache__`, `venv`, `*.pem`, `*.key`, `*.p12`, `*.keychain*`, `id_rsa*`, `id_ed25519*`, `*.kdbx`, `*.env`,
`credentials*`, `*.sqlite*`, `*.db`, `.mcp.json`, `settings*.json`, files over 5 MB, binary files, and any folder that
contains a `.talos-private` file (with everything under it). Symlinks show only if their real path stays inside the root.
`max_file_kb` caps how much of a note is read, and a note that is not valid UTF-8 is treated as not text.
Anything out of scope answers `memory_not_found`, so hidden notes cannot be told from missing ones. Links to hidden notes
resolve to nothing, the same as a missing note.

A compromised relay would see the notes you open, in transit, just as it sees chat. The relay never stores them.
