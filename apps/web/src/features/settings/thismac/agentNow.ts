// What the Mac app says about "My agent now" (`mac_agent_now`). Memory only, and always "not stopped" in a browser or on a phone.
import { MAC_AGENT_NOW_ROOM, type NativeToWebT } from '@talos-app/protocol'
import { createStore, useStore } from 'zustand'

export type NetworkAsk = NonNullable<Extract<NativeToWebT, { type: 'mac_agent_now' }>['network']>
type AgentNow = { stopped: boolean; height: number; network?: NetworkAsk | undefined; offersAnotherServer: boolean }
const state = createStore<AgentNow>(() => ({
  stopped: false,
  height: MAC_AGENT_NOW_ROOM.max,
  offersAnotherServer: false,
}))

export const takeMacAgentNow = (
  stopped: boolean,
  height: number = MAC_AGENT_NOW_ROOM.max,
  network?: NetworkAsk,
  offersAnotherServer = false,
) => state.setState({ stopped, height, network, offersAnotherServer })
export const useOffersAnotherServer = () => useStore(state, (s) => s.offersAnotherServer)
/** The company's network keeps the agent of this Mac off the server: why, and what to ask its IT team. */
export const useNetworkAsk = () => useStore(state, (s) => s.network)
/** The person's own Stop keeps the agent of this Mac off. */
export const useStoppedOnThisMac = () => useStore(state, (s) => s.stopped)
/** The room the Mac's part needs at the top of the Agent tab. */
export const useAgentNowHeight = () => useStore(state, (s) => s.height)
