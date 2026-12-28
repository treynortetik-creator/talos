// The streaming input of one SDK session: an AsyncIterable of user messages the runner pushes into. `end()` finishes it (the child
// then ends after its turn); `return()` from the consumer ends it too. Messages pushed after the end are dropped.
import { randomUUID } from 'node:crypto'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { NextMessage } from './next-message.ts'

export type SdkInput = {
  nextMessage?: NextMessage
  iterable: AsyncIterable<SDKUserMessage>
  push(m: SDKUserMessage): boolean
  end(): void
  readonly ended: boolean
  readonly pushed: number
}

/** One plain text user message: the pointer line is sent as one of these (with a uuid, so a result names it: steer.ts). */
export const userText = (text: string, uuid: string = randomUUID()): SDKUserMessage =>
  ({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, uuid }) as SDKUserMessage

export function sdkInput(nextMessage?: NextMessage): SdkInput {
  const queue: SDKUserMessage[] = []
  let waiter: ((r: IteratorResult<SDKUserMessage>) => void) | null = null
  let ended = false
  let pushed = 0
  const finish = () => {
    ended = true
    queue.length = 0
    if (waiter) {
      const w = waiter
      waiter = null
      w({ value: undefined, done: true })
    }
  }
  return {
    ...(nextMessage ? { nextMessage } : {}),
    iterable: {
      [Symbol.asyncIterator]() {
        return {
          next() {
            const m = queue.shift()
            if (m) return Promise.resolve({ value: m, done: false })
            if (ended) return Promise.resolve({ value: undefined, done: true })
            return new Promise((resolve) => {
              waiter = resolve
            })
          },
          async return() {
            finish()
            return { value: undefined, done: true }
          },
        } as AsyncIterator<SDKUserMessage>
      },
    },
    push(m) {
      if (ended) return false
      nextMessage?.start(m.uuid, m.message.content)
      pushed++
      if (waiter) {
        const w = waiter
        waiter = null
        w({ value: m, done: false })
      } else queue.push(m)
      return true
    },
    end: finish,
    get ended() {
      return ended
    },
    get pushed() {
      return pushed
    },
  }
}
