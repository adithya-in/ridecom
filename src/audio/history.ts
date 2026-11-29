export interface HistorySample {
  t: number
  rms: number
  vad: number
  wind: number
  gate: number
}

/** Fixed-window ring of meter frames, drawn by the timeline canvas. */
export class MeterHistory {
  private items: HistorySample[] = []
  private readonly max = 260

  push(m: { rms: number; vad: number; wind: number; gate: number }) {
    this.items.push({ t: performance.now(), rms: m.rms, vad: m.vad, wind: m.wind, gate: m.gate })
    if (this.items.length > this.max) this.items.shift()
  }

  clear() {
    this.items = []
  }

  snapshot() {
    return this.items
  }
}
