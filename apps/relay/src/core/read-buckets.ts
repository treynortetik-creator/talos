// Per-socket rate buckets and timeouts for the relay's signed reads. Other reads use the default memory bucket and timeout.
import {
  FILES_FOLDER_ANSWER_MS,
  FILES_PUT_ANSWER_MS,
  MCP_SIGN_IN_ANSWER_MS,
  READINESS_ANSWER_MS,
} from '@talos-app/protocol'

export const READ_ANSWER_MS: Partial<Record<string, number>> = {
  'files.put': FILES_PUT_ANSWER_MS,
  'files.folder': FILES_FOLDER_ANSWER_MS,
  'readiness.request': READINESS_ANSWER_MS,
  mcp_sign_in_start: MCP_SIGN_IN_ANSWER_MS,
  mcp_sign_in_complete: MCP_SIGN_IN_ANSWER_MS,
}

export const READ_BUCKETS: Partial<Record<string, string>> = {
  'search.query': 'search',
  'files.sent': 'search', // a query over the Mac's history, like search
  'speak.request': 'speak',
  'voice.local': 'speak', // a status poll every couple of seconds while a download runs
  handsfree: 'speak', // one waiting ask at a time, and one more for each piece of news
  'agent.signin': 'speak', // the same, while a sign-in waits
  'fs.list': 'folders',
  'files.list': 'files',
  'files.read': 'files',
  'agents_md.read': 'files',
  'agents_md.write': 'files',
  'files.put': 'files',
  'files.folder': 'files',
  'bug.context': 'bug_context',
  mcp_sign_in_start: 'mcp_sign_in', // a few a minute at most: each one reaches the owner's own computer
  mcp_sign_in_complete: 'mcp_sign_in',
  'thread.trace.request': 'trace', // polled every couple of seconds while the sheet is open
}
