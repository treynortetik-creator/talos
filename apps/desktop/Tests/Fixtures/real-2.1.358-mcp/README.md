# The MCP server question of Claude Code 2.1.358

Its footer reads `enter to confirm · esc to reject`; 2.1.318 and 2.1.319 wrote `Esc to cancel`. 2.1.353, 2.1.354 and 2.1.357 draw the same screen.

- `mcp-2.txt`: the screen an agent in a window was stuck on (`capture-pane -p -J`), the cursor on the last row, as it starts.
- `mcp-2.ansi.txt`, `mcp-1.ansi.txt`, `mcp-0.ansi.txt`: the same question with its colours (`-e`), the cursor on the last, second and first row. Taken signed out in a throwaway home, 120x40, with `/bin/echo` as the server.

Up, Up, Enter there stored the server under `enabledMcpjsonServers`; Enter alone stored it under `disabledMcpjsonServers`.
