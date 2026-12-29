// The tools Talos's own MCP server (`talos-app`) registers, by the name the bridge gives them (the names that get a plain-words
// permission card are in talos-tool-words.ts). `talos-app` itself is reserved in McpAddedName (a tool the owner adds can never
// take that prefix).

/** The prefix Claude Code puts on every tool of the `talos-app` server. */
export const TALOS_TOOL_PREFIX = 'mcp__talos-app__'
