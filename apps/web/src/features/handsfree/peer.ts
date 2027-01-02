// Negotiate without opening the microphone. Only the mounted orange sign may add the track.
export type PeerEvent = {
  type: string
  item_id?: string
  transcript?: string
  delta?: string
  response_id?: string
  item?: { type: string }
  response?: {
    id?: string
    metadata?: { delivery?: string; more?: string }
    status?: string
    output?: { type: string }[]
  }
}
/** Why an iPhone conversation pauses: a call or Siri, a lost headset, or the microphone closed under the page. */
export type Hold = 'interrupted' | 'route' | 'closed'
export class Peer {
  private pc = new RTCPeerConnection()
  private sender = this.pc.addTransceiver('audio', { direction: 'sendrecv' }).sender
  private channel = this.pc.createDataChannel('oai-events')
  private player = new Audio()
  private track?: MediaStreamTrack
  private muted = false
  private abort = new AbortController()
  private responding = false
  private playing = false
  constructor(
    event: (e: PeerEvent) => void,
    private lost: () => void,
    /** Given in the two apps: there an ended microphone pauses, and is never opened again by itself. */
    private hold?: (why: Hold) => void,
    /** The iPhone app: a silenced microphone and a lost headset pause too. */
    private phone = false,
  ) {
    const pc = this.pc
    pc.ontrack = ({ track }) => {
      this.player.srcObject = new MediaStream([track])
      // Safari only plays sound by itself once the microphone is open: open() tries again.
      void this.player.play().catch(() => {})
    }
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' || pc.connectionState === 'disconnected') lost()
    }
    this.channel.onclose = lost
    this.channel.onmessage = ({ data }) => {
      if (this.abort.signal.aborted) return
      const e: PeerEvent = JSON.parse(data)
      if (e.type === 'response.created') this.responding = true
      if (e.type === 'response.done') this.responding = false
      if (e.type === 'output_audio_buffer.started') this.playing = true
      if (e.type === 'output_audio_buffer.cleared' || e.type === 'output_audio_buffer.stopped') this.playing = false
      event(e)
    }
  }

  async connect(pass: string) {
    const offer = await this.pc.createOffer()
    await this.pc.setLocalDescription(offer)
    const r = await fetch('https://api.openai.com/v1/realtime/calls', {
      method: 'POST',
      signal: this.abort.signal,
      redirect: 'error',
      headers: { Authorization: `Bearer ${pass}`, 'Content-Type': 'application/sdp' },
      body: offer.sdp,
    })
    const id = r.headers.get('Location')?.split('/').pop()
    if (!r.ok || !id || !/^rtc_[\w-]{1,120}$/.test(id)) throw new Error('call')
    await this.pc.setRemoteDescription({ type: 'answer', sdp: await r.text() })
    return id
  }
  /** `granted`: the person allowed the microphone; called before anything it hears is sent. */
  async open(granted: () => void) {
    if (document.hidden || this.muted) return false
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    })
    if (this.muted || document.hidden) {
      for (const track of stream.getTracks()) track.stop()
      return false
    }
    const track = stream.getAudioTracks()[0]
    if (!track) throw new Error('mic')
    this.track = track
    const hold = this.hold
    track.onended = hold ? () => hold('closed') : this.lost
    // The app may have closed it before anyone listened.
    if (hold && track.readyState === 'ended') hold('closed')
    if (hold && this.phone) {
      // WebKit would take the microphone up again by itself after a call: the track is stopped instead.
      track.onmute = () => hold('interrupted')
      if (track.muted) hold('interrupted')
    }
    if (this.muted) return false
    if (hold && this.phone) this.watchMic(track, hold)
    granted()
    await this.sender.replaceTrack(track)
    await this.player.play()
    return !this.muted
  }
  /**
   * Notices a lost headset without the app's word: WebKit moves on to the phone's own microphone without a sound, but
   * a microphone it captured with leaves the list. All of them are remembered: the track can report the phone's while
   * the headset is still listed. A headset that arrives leaves the others listed. Headphones with no microphone never
   * show here.
   */
  private watchMic(track: MediaStreamTrack, hold: (why: Hold) => void) {
    const used = new Set<string>()
    const look = async () => {
      const all = await navigator.mediaDevices.enumerateDevices().catch(() => [])
      const ids = all.flatMap((d) => (d.kind === 'audioinput' && d.deviceId ? [d.deviceId] : []))
      if (this.track !== track || !ids.length) return
      if ([...used].some((id) => !ids.includes(id))) return hold('route')
      const now = track.getSettings().deviceId
      if (now && ids.includes(now)) used.add(now)
    }
    navigator.mediaDevices.ondevicechange = look
    Object.assign(track, { onconfigurationchange: look })
    void look()
  }
  cut() {
    if (this.channel.readyState !== 'open') return
    if (this.responding) this.channel.send(JSON.stringify({ type: 'response.cancel' }))
    if (this.playing) this.channel.send(JSON.stringify({ type: 'output_audio_buffer.clear' }))
  }
  mute() {
    this.muted = true
    if (this.track) {
      this.track.onended = this.track.onmute = null
      if (this.phone) {
        navigator.mediaDevices.ondevicechange = null
        Object.assign(this.track, { onconfigurationchange: null })
      }
    }
    this.track?.stop()
    this.track = undefined
  }
  silence() {
    this.player.muted = true
  }
  close() {
    this.abort.abort()
    this.mute()
    this.channel.onclose = null
    this.pc.close()
    this.player.pause()
    this.player.srcObject = null
  }
}

export class Tones {
  private audio = new AudioContext()
  constructor() {
    void this.audio.resume()
  }
  play(hz: number) {
    const a = this.audio
    const o = a.createOscillator()
    const g = a.createGain()
    const t = a.currentTime
    g.gain
      .setValueAtTime(0, t)
      .linearRampToValueAtTime(0.1, t + 0.015)
      .linearRampToValueAtTime(0, t + 0.16)
    o.frequency.value = hz
    o.connect(g).connect(a.destination)
    o.start()
    o.stop(t + 0.17)
  }
  close() {
    setTimeout(() => void this.audio.close(), 220)
  }
}
