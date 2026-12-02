import { lobbyTopic, roomTopic, type Relay } from './relay'
import type { RideSession } from './session'

/**
 * Host side of a room: announces a retained room entry so riders can see it,
 * and answers each join request with a fresh offer.
 */
export class HostRoom {
  private queue: { id: string; name: string }[] = []
  private seen = new Set<string>()
  private currentId: string | null = null
  private busy = false
  private heartbeat: number | null = null
  private answerTimer: number | null = null
  private active = false
  private readonly onMessage = (msg: Record<string, unknown>) => {
    if (msg.t === 'join') {
      const id = String(msg.id ?? '')
      // Riders retry until they get an offer; only queue each one once.
      if (!id || this.seen.has(id)) return
      this.seen.add(id)
      this.queue.push({ id, name: String(msg.name ?? 'Rider') })
      void this.next()
    } else if (msg.t === 'answer') {
      this.finishAnswer(String(msg.sdp ?? ''))
    }
  }

  private relay: Relay
  private session: RideSession
  private name: string
  readonly roomId: string

  constructor(relay: Relay, session: RideSession, name: string, roomId: string) {
    this.relay = relay
    this.session = session
    this.name = name
    this.roomId = roomId
  }

  start() {
    this.active = true
    this.relay.subscribe(roomTopic(this.roomId), this.onMessage)
    this.announce()
    this.heartbeat = window.setInterval(() => this.announce(), 2500)
  }

  refresh() {
    this.announce()
  }

  private announce() {
    if (!this.active) return
    this.relay.publish(
      lobbyTopic(this.roomId),
      {
        id: this.roomId,
        host: this.name,
        ts: Date.now(),
        riders: this.session.connectedCount + 1,
      },
      // Not retained: a retained lobby entry would live in the broker forever
      // and every joiner would have to download all of them. A 2.5 s heartbeat
      // costs a few messages and expires on its own.
      false,
    )
  }

  private async next() {
    if (!this.active || this.busy) return
    const job = this.queue.shift()
    if (!job) return
    this.busy = true
    this.currentId = job.id
    try {
      const offer = await this.session.createInvite()
      // QoS 1: a dropped offer means a rider waits forever.
      this.relay.publish(roomTopic(this.roomId), { t: 'offer', to: job.id, sdp: offer }, false, 1)
      this.answerTimer = window.setTimeout(() => {
        this.answerTimer = null
        this.busy = false
        if (this.currentId) this.seen.delete(this.currentId)
        this.currentId = null
        void this.next()
      }, 12000)
    } catch {
      this.busy = false
      this.seen.delete(job.id)
      this.currentId = null
    }
  }

  private finishAnswer(sdp: string) {
    if (this.answerTimer !== null) {
      window.clearTimeout(this.answerTimer)
      this.answerTimer = null
    }
    this.busy = false
    if (this.currentId) this.seen.delete(this.currentId)
    this.currentId = null
    if (sdp) void this.session.acceptAnswer(sdp).catch(() => {})
    void this.next()
  }

  stop() {
    this.active = false
    if (this.heartbeat !== null) window.clearInterval(this.heartbeat)
    if (this.answerTimer !== null) window.clearTimeout(this.answerTimer)
    this.heartbeat = null
    this.answerTimer = null
    this.relay.unsubscribe(roomTopic(this.roomId), this.onMessage)
  }
}

/** Rider side: asks a room for an offer, answers it, and waits. */
export class JoinRoom {
  private active = false
  private gotOffer = false
  private retry: number | null = null
  private readonly onMessage = (msg: Record<string, unknown>) => {
    if (!this.active || this.gotOffer) return
    if (msg.t !== 'offer') return
    if (msg.to && msg.to !== this.session.meId) return
    this.gotOffer = true
    if (this.retry !== null) {
      window.clearInterval(this.retry)
      this.retry = null
    }
    void this.answer(String(msg.sdp ?? ''))
  }

  private relay: Relay
  private session: RideSession
  readonly roomId: string

  constructor(relay: Relay, session: RideSession, roomId: string) {
    this.relay = relay
    this.session = session
    this.roomId = roomId
  }

  start() {
    this.active = true
    this.relay.subscribe(roomTopic(this.roomId), this.onMessage)
    this.request()
    // Keep asking until an offer lands. The host dedupes by rider id, so a
    // retry that crosses an offer already in flight is harmless.
    this.retry = window.setInterval(() => {
      if (!this.active || this.gotOffer) return
      this.request()
    }, 2500)
  }

  private request() {
    this.relay.publish(
      roomTopic(this.roomId),
      { t: 'join', id: this.session.meId, name: this.session.name },
      false,
      1,
    )
  }

  private async answer(offer: string) {
    if (!offer) return
    try {
      const reply = await this.session.joinWithOffer(offer)
      this.relay.publish(roomTopic(this.roomId), { t: 'answer', sdp: reply }, false, 1)
    } catch {
      // A malformed or stale offer: ask again so the host reissues one.
      this.gotOffer = false
      this.request()
    }
  }

  stop() {
    this.active = false
    if (this.retry !== null) window.clearInterval(this.retry)
    this.retry = null
    this.relay.unsubscribe(roomTopic(this.roomId), this.onMessage)
  }
}
