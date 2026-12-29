import { newUlid } from '@talos-app/protocol'

/** A WebSocket stand-in: the frames the client sent are parsed into `sent`; `deliver` plays a frame from the relay. */
export class FakeSocket {
  static readonly OPEN = 1
  static readonly CLOSED = 3
  static made: FakeSocket[] = []
  readyState = FakeSocket.OPEN
  sent: Array<Record<string, unknown>> = []
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onclose: ((ev: { code: number }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.made.push(this)
  }
  send(text: string) {
    this.sent.push(JSON.parse(text))
  }
  close(code = 1000) {
    if (this.readyState === FakeSocket.CLOSED) return
    this.readyState = FakeSocket.CLOSED
    queueMicrotask(() => this.onclose?.({ code }))
  }
  deliver(type: string, fields: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ v: 1, type, id: newUlid(), ts: new Date().toISOString(), ...fields }) })
  }
}
