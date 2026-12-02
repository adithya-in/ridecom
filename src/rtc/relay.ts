import mqtt, { type MqttClient } from 'mqtt'

/**
 * Room discovery + signalling.
 *
 * A browser cannot listen on a port or enumerate a LAN, so a hotspot with no
 * internet has no rendezvous point and the session description has to travel by
 * QR. With the hotspot sharing data (the default on both Android and iOS) a
 * small message bus can do it instead: hosts announce a retained room, riders
 * see a list, and offer/answer travel over the same bus.
 *
 * This is deliberately a pluggable URL. The default is a public test broker so
 * the flow works out of the box; point VITE_SIGNAL_URL at your own broker for
 * anything real.
 */
export const SIGNAL_URL =
  (import.meta.env.VITE_SIGNAL_URL as string | undefined) ?? 'wss://test.mosquitto.org:8081/mqtt'

const NS = 'ridecom/v1'
export const LOBBY_TOPIC = `${NS}/lobby/+`
export const lobbyTopic = (room: string) => `${NS}/lobby/${room}`
export const roomTopic = (room: string) => `${NS}/room/${room}`

export interface RoomAnnouncement {
  id: string
  host: string
  ts: number
  riders: number
}

type Handler = (msg: Record<string, unknown>, room: string) => void

export class Relay {
  private client: MqttClient | null = null
  private handlers = new Map<string, Set<Handler>>()
  private connecting: Promise<void> | null = null

  get connected() {
    return this.client?.connected ?? false
  }

  async connect(timeoutMs = 4000) {
    if (this.client?.connected) return
    if (this.connecting) return this.connecting

    this.connecting = new Promise<void>((resolve, reject) => {
      const client = mqtt.connect(SIGNAL_URL, {
        clientId: `ridecom-${Math.random().toString(16).slice(2, 10)}`,
        connectTimeout: timeoutMs,
        reconnectPeriod: 2000,
        clean: true,
        keepalive: 30,
      })
      this.client = client

      const fail = (err: Error) => {
        cleanup()
        client.end(true)
        this.client = null
        reject(err)
      }

      const timer = setTimeout(() => fail(new Error('relay timeout')), timeoutMs)

      const onConnect = () => {
        cleanup()
        client.on('message', (topic, payload) => this.dispatch(topic, payload.toString()))
        resolve()
      }
      const onError = (err: Error) => {
        fail(err)
      }
      const cleanup = () => {
        clearTimeout(timer)
        client.off('connect', onConnect)
        client.off('error', onError)
      }

      client.once('connect', onConnect)
      client.once('error', onError)
    }).finally(() => {
      this.connecting = null
    })

    return this.connecting
  }

  private dispatch(topic: string, raw: string) {
    const segs = topic.split('/')
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(raw) as Record<string, unknown>
    } catch {
      return
    }
    const room = segs[segs.length - 1]
    for (const [pattern, set] of this.handlers) {
      const p = pattern.split('/')
      if (p.length !== segs.length) continue
      let match = true
      for (let i = 0; i < p.length; i++) {
        if (p[i] !== '+' && p[i] !== segs[i]) {
          match = false
          break
        }
      }
      if (!match) continue
      for (const cb of set) cb(msg, room)
    }
  }

  subscribe(pattern: string, cb: Handler) {
    if (!this.client) return
    let set = this.handlers.get(pattern)
    if (!set) {
      set = new Set()
      this.handlers.set(pattern, set)
      this.client.subscribe(pattern, { qos: 0 })
    }
    set.add(cb)
  }

  unsubscribe(pattern: string, cb: Handler) {
    const set = this.handlers.get(pattern)
    if (!set) return
    set.delete(cb)
    if (set.size === 0) {
      this.handlers.delete(pattern)
      this.client?.unsubscribe(pattern)
    }
  }

  publish(topic: string, payload: Record<string, unknown> | '', retain = false, qos: 0 | 1 = 0) {
    if (!this.client?.connected) return
    const body = payload === '' ? '' : JSON.stringify(payload)
    this.client.publish(topic, body, { qos, retain })
  }

  close() {
    for (const pattern of this.handlers.keys()) this.client?.unsubscribe(pattern)
    this.handlers.clear()
    this.client?.end(true)
    this.client = null
  }
}

export function newRoomId(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let out = ''
  for (let i = 0; i < 4; i++) out += alphabet[Math.floor(Math.random() * alphabet.length)]
  return out
}
