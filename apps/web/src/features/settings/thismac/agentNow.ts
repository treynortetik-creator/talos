// What the Mac app says about "My agent now" (`mac_agent_now`). Memory only, and always "not stopped" in a browser or on a phone.
import { MAC_AGENT_NOW_ROOM } from '@talos-app/protocol'
import { createStore, useStore } from 'zustand'

type AgentNow = { stopped: boolean; height: number }
const state = createStore<AgentNow>(() => ({ stopped: false, height: MAC_AGENT_NOW_ROOM.max }))

export const takeMacAgentNow = (stopped: boolean, height: number = MAC_AGENT_NOW_ROOM.max) =>
  state.setState({ stopped, height })
/** The person's own Stop keeps the agent of this Mac off. */
export const useStoppedOnThisMac = () => useStore(state, (s) => s.stopped)
/** The room the Mac's part needs at the top of the Agent tab. */
export const useAgentNowHeight = () => useStore(state, (s) => s.height)
