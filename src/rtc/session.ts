import type { VoiceEngine } from '../audio/engine'
import { decodeSignal, encodeSignal } from './signal'

export type SessionRole = 'host' | 'rider'

export interface RosterEntry {
  id: string
  name: string
  speaking: boolean
  muted: boolean
  self: boolean
  status: 'inviting' | 'connecting' | 'connected' | 'failed'
}

/** Offline ride: no STUN, no TURN. Everything is on the host's hotspot. */
const RTC_CONFIG: RTCConfiguration = { iceServers: [], iceCandidatePoolSize: 0 }

const randomId = () => Math.random().toString(36).slice(2, 9)

/**
 * Chrome receives RTP for a remote track but never starts the audio receive
 * stream — jitterBufferEmittedCount stays at 0 and the track decodes to silence —
 * unless the track is attached to a media element sink. A MediaStreamAudioSource
 * node alone is not enough. So every remote track gets a muted element purely to
 * turn the decoder on, while the audible path still goes through the AudioContext
 * and the voice-over-music chain.
 */
function startReceivePipeline(track: MediaStreamTrack): HTMLAudioElement {
  const el = new Audio()
  el.srcObject = new MediaStream([track])
  el.volume = 0
  el.autoplay = true
  el.muted = true
  el.setAttribute('playsinline', 'true')
  void el.play().catch(() => {})
  return el
}

/**
 * Drop IPv6 candidates before encoding. A ride happens on one IPv4 hotspot, and
 * every candidate line is a few dozen bytes of QR density; IPv6 only makes the
 * code harder to scan.
 */
/**
 * Offer Opus only. Chrome otherwise advertises PCMU, PCMA, G.722, RED, comfort
 * noise and telephone-event, and every one of those lines is QR density we do
 * not need on a voice-only link.
 */
function preferOpus(pc: RTCPeerConnection) {
  try {
    const caps = RTCRtpSender.getCapabilities('audio')
    const opus = caps?.codecs.filter((c) => c.mimeType === 'audio/opus')
    const transceiver = pc.getTransceivers()[0]
    if (opus?.length && transceiver) transceiver.setCodecPreferences(opus)
  } catch {
    /* older engines: leave the default codec list alone */
  }
}

function pruneSdp(sdp: string): string {
  return sdp
    .split('\r\n')
    .filter((line) => {
      if (!line.startsWith('a=candidate:')) return true
      const addr = line.split(' ')[4] ?? ''
      return addr.endsWith('.local') || /^\d+\.\d+\.\d+\.\d+$/.test(addr)
    })
    .join('\r\n')
}

async function waitForIce(pc: RTCPeerConnection, timeoutMs = 4000) {
  if (pc.iceGatheringState === 'complete') return
  await new Promise<void>((resolve) => {
    let settled = false
    const done = () => {
      if (settled) return
      settled = true
      pc.removeEventListener('icegatheringstatechange', check)
      resolve()
    }
    const check = () => {
      if (pc.iceGatheringState === 'complete') done()
    }
    pc.addEventListener('icegatheringstatechange', check)
    setTimeout(done, timeoutMs)
  })
}

interface HostPeer {
  key: string
  id: string
  name: string
  speaking: boolean
  muted: boolean
  status: RosterEntry['status']
  pc: RTCPeerConnection
  dc: RTCDataChannel | null
  mix: MediaStreamAudioDestinationNode
  remoteSrc: MediaStreamAudioSourceNode | null
  sink: HTMLAudioElement | null
}

interface RiderConn {
  pc: RTCPeerConnection
  dc: RTCDataChannel | null
}

export class RideSession {
  readonly role: SessionRole
  readonly meId = randomId()
  name = 'Rider'

  onRoster: ((r: RosterEntry[]) => void) | null = null
  onStatus: ((text: string) => void) | null = null
  onLog: ((line: string) => void) | null = null

  private engine: VoiceEngine
  private peers = new Map<string, HostPeer>()
  private pending: HostPeer | null = null
  private rider: RiderConn | null = null
  private riderSink: HTMLAudioElement | null = null
  private localState = { speaking: false, muted: false }
  private selfMix: GainNode | null = null
  private localSrc: MediaStreamAudioSourceNode | null = null
  private closed = false
  private stateTimer: ReturnType<typeof setTimeout> | null = null
  private helloSent = false

  constructor(engine: VoiceEngine, role: SessionRole) {
    this.engine = engine
    this.role = role
  }

  private graph() {
    const g = this.engine.getGraph()
    if (!g.ctx || !g.programBus || !g.cleanStream) throw new Error('Audio engine is not running.')
    return { ctx: g.ctx, programBus: g.programBus, clean: g.cleanStream }
  }

  private log(line: string) {
    this.onLog?.(line)
  }

  private ensureHostSources() {
    const { ctx, programBus, clean } = this.graph()
    if (!this.localSrc) this.localSrc = ctx.createMediaStreamSource(clean)
    if (!this.selfMix) {
      this.selfMix = ctx.createGain()
      this.selfMix.connect(programBus)
    }
    return this.localSrc
  }

  /* ------------------------------------------------------------- host ---- */

  async createInvite(): Promise<string> {
    if (this.role !== 'host') throw new Error('Only the host can invite.')
    const { ctx } = this.graph()
    const localSrc = this.ensureHostSources()

    const mix = ctx.createMediaStreamDestination()
    localSrc.connect(mix)

    const key = `p${randomId()}`
    const pc = new RTCPeerConnection(RTC_CONFIG)

    const peer: HostPeer = {
      key,
      id: '',
      name: 'Rider',
      speaking: false,
      muted: false,
      status: 'inviting',
      pc,
      dc: null,
      mix,
      remoteSrc: null,
      sink: null,
    }

    pc.addTrack(mix.stream.getAudioTracks()[0], mix.stream)
    preferOpus(pc)

    pc.ontrack = (ev) => this.attachRemote(peer, ev.track)
    pc.onconnectionstatechange = () => {
      this.log(`${key}: ${pc.connectionState}`)
      if (pc.connectionState === 'connected') {
        peer.status = 'connected'
      } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
        peer.status = 'failed'
        this.peers.delete(key)
        if (this.pending?.key === key) this.pending = null
      } else if (pc.connectionState === 'connecting') {
        peer.status = 'connecting'
      }
      this.publishRoster()
    }

    const dc = pc.createDataChannel('ridecom', { ordered: true })
    this.wireChannel(peer, dc)

    // Existing riders' audio must reach the newcomer too.
    for (const other of this.peers.values()) {
      if (other.remoteSrc) other.remoteSrc.connect(mix)
    }

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    await waitForIce(pc)

    this.peers.set(key, peer)
    this.pending = peer
    this.publishRoster()

    return encodeSignal({ v: 1, t: 'offer', sdp: pruneSdp(pc.localDescription!.sdp) })
  }

  async acceptAnswer(code: string) {
    if (!this.pending) throw new Error('No invite is waiting for an answer.')
    const payload = await decodeSignal(code)
    if (payload.t !== 'answer') throw new Error('That code is an invite, not an answer.')
    await this.pending.pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp })
    this.log('answer applied')
    this.pending = null
  }

  private attachRemote(peer: HostPeer, track: MediaStreamTrack) {
    const { ctx } = this.graph()
    try {
      peer.remoteSrc?.disconnect()
    } catch {
      /* noop */
    }
    const src = ctx.createMediaStreamSource(new MediaStream([track]))
    peer.remoteSrc = src
    try {
      peer.sink?.pause()
    } catch {
      /* noop */
    }
    peer.sink = startReceivePipeline(track)

    // Every other rider hears this one; the host hears it directly.
    for (const other of this.peers.values()) {
      if (other.key !== peer.key) src.connect(other.mix)
    }
    const selfMix = this.selfMix
    if (selfMix) src.connect(selfMix)
    this.log(`${peer.key}: remote audio attached`)
  }

  private wireChannel(peer: HostPeer, dc: RTCDataChannel) {
    peer.dc = dc
    dc.onopen = () => {
      peer.status = 'connected'
      this.publishRoster()
    }
    dc.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data as string)
        if (msg.t === 'hello') {
          peer.id = String(msg.id ?? '')
          peer.name = String(msg.name ?? 'Rider').slice(0, 24)
          this.publishRoster()
        } else if (msg.t === 'state') {
          peer.speaking = !!msg.speaking
          peer.muted = !!msg.muted
          this.publishRoster()
        }
      } catch {
        /* ignore malformed */
      }
    }
    dc.onclose = () => {
      this.peers.delete(peer.key)
      this.publishRoster()
    }
  }

  /* ------------------------------------------------------------ rider ---- */

  async joinWithOffer(code: string): Promise<string> {
    if (this.role !== 'rider') throw new Error('Only a rider can join.')
    const payload = await decodeSignal(code)
    if (payload.t !== 'offer') throw new Error('Expected an invite from the host.')

    const { ctx, programBus, clean } = this.graph()
    const pc = new RTCPeerConnection(RTC_CONFIG)
    const conn: RiderConn = { pc, dc: null }
    this.rider = conn

    pc.ontrack = (ev) => {
      const src = ctx.createMediaStreamSource(new MediaStream([ev.track]))
      src.connect(programBus)
      this.riderSink?.pause()
      this.riderSink = startReceivePipeline(ev.track)
      this.log('host mix attached')
    }
    pc.ondatachannel = (ev) => {
      conn.dc = ev.channel
      ev.channel.onopen = () => {
        this.sendState()
        this.onStatus?.('connected')
      }
      ev.channel.onmessage = (e) => {
        try {
          const msg = JSON.parse(e.data as string)
          if (msg.t === 'roster' && Array.isArray(msg.riders)) {
            this.onRoster?.(
              (msg.riders as RosterEntry[]).map((r) => ({ ...r, self: r.id === this.meId })),
            )
          }
        } catch {
          /* ignore */
        }
      }
      ev.channel.onclose = () => this.onStatus?.('disconnected')
    }
    pc.onconnectionstatechange = () => this.log(`pc: ${pc.connectionState}`)

    pc.addTrack(clean.getAudioTracks()[0], clean)
    preferOpus(pc)
    await pc.setRemoteDescription({ type: 'offer', sdp: payload.sdp })
    const answer = await pc.createAnswer()
    await pc.setLocalDescription(answer)
    await waitForIce(pc)

    return encodeSignal({ v: 1, t: 'answer', sdp: pruneSdp(pc.localDescription!.sdp) })
  }

  /* ------------------------------------------------------------ shared --- */

  setLocalState(state: Partial<{ speaking: boolean; muted: boolean }>) {
    const next = { ...this.localState, ...state }
    if (next.speaking === this.localState.speaking && next.muted === this.localState.muted) return
    this.localState = next
    if (this.stateTimer !== null) return
    this.stateTimer = setTimeout(() => {
      this.stateTimer = null
      if (this.role === 'host') this.publishRoster()
      else this.sendState()
    }, 120)
  }

  private sendState() {
    const dc = this.rider?.dc
    if (!dc || dc.readyState !== 'open') return
    if (!this.helloSent) {
      this.helloSent = true
      dc.send(JSON.stringify({ t: 'hello', id: this.meId, name: this.name }))
    }
    dc.send(JSON.stringify({ t: 'state', ...this.localState }))
  }

  private publishRoster() {
    if (this.closed) return
    const roster: RosterEntry[] = [
      {
        id: this.meId,
        name: this.name,
        speaking: this.localState.speaking,
        muted: this.localState.muted,
        self: true,
        status: 'connected',
      },
      ...[...this.peers.values()].filter((p) => p.id).map((p) => ({
        id: p.id || p.key,
        name: p.name,
        speaking: p.speaking,
        muted: p.muted,
        self: false,
        status: p.status,
      })),
    ]
    this.onRoster?.(roster)

    const payload = JSON.stringify({ t: 'roster', riders: roster })
    for (const p of this.peers.values()) {
      if (p.dc?.readyState === 'open') {
        try {
          p.dc.send(payload)
        } catch {
          /* noop */
        }
      }
    }
  }

  get connectedCount() {
    if (this.role === 'rider') return this.rider?.dc?.readyState === 'open' ? 1 : 0
    return [...this.peers.values()].filter((p) => p.status === 'connected').length
  }

  dispose() {
    this.closed = true
    for (const p of this.peers.values()) {
      try {
        p.dc?.close()
        p.pc.close()
        p.remoteSrc?.disconnect()
        p.sink?.pause()
        p.sink = null
        p.mix.disconnect()
      } catch {
        /* noop */
      }
    }
    this.peers.clear()
    this.pending = null
    if (this.rider) {
      try {
        this.rider.dc?.close()
        this.rider.pc.close()
      } catch {
        /* noop */
      }
      this.riderSink?.pause()
      this.riderSink = null
      this.rider = null
    }
    try {
      this.localSrc?.disconnect()
      this.selfMix?.disconnect()
    } catch {
      /* noop */
    }
    this.localSrc = null
    this.selfMix = null
  }
}
