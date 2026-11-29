export interface Track {
  name: string
  url: string
  revoke?: boolean
}

/**
 * Music playback that lives inside the same AudioContext as the intercom, so it
 * can be ducked against speech. A media element is used rather than an
 * AudioBufferSource so long tracks stream instead of being decoded into memory.
 */
export class MusicPlayer {
  tracks: Track[] = []
  index = -1
  playing = false
  volume = 0.8

  /** Level the music falls to while someone is talking (0..1). */
  duckLevel = 0.18

  onChange: (() => void) | null = null

  private el: HTMLAudioElement
  private srcNode: MediaElementAudioSourceNode | null = null
  private volumeGain: GainNode
  private duckGain: GainNode
  private disposed = false

  private ctx: AudioContext

  constructor(ctx: AudioContext, dest: AudioNode) {
    this.ctx = ctx
    this.el = new Audio()
    this.el.preload = 'auto'
    this.volumeGain = ctx.createGain()
    this.duckGain = ctx.createGain()
    this.volumeGain.gain.value = this.volume
    this.duckGain.gain.value = 1
    this.volumeGain.connect(this.duckGain)
    this.duckGain.connect(dest)

    this.el.addEventListener('ended', () => {
      void this.next()
    })
    this.el.addEventListener('play', () => {
      this.playing = true
      this.onChange?.()
    })
    this.el.addEventListener('pause', () => {
      this.playing = false
      this.onChange?.()
    })
  }

  get current(): Track | null {
    return this.tracks[this.index] ?? null
  }

  addFiles(files: File[] | FileList) {
    const list = Array.from(files).filter((f) => f.type.startsWith('audio/') || /\.(mp3|m4a|aac|ogg|opus|wav|flac)$/i.test(f.name))
    for (const file of list) {
      this.tracks.push({
        name: file.name.replace(/\.[^.]+$/, ''),
        url: URL.createObjectURL(file),
        revoke: true,
      })
    }
    if (this.index === -1 && this.tracks.length) this.index = 0
    this.onChange?.()
  }

  async playIndex(i: number) {
    if (this.disposed || i < 0 || i >= this.tracks.length) return
    this.index = i
    if (!this.srcNode) {
      this.srcNode = this.ctx.createMediaElementSource(this.el)
      this.srcNode.connect(this.volumeGain)
    }
    this.el.src = this.tracks[i].url
    try {
      await this.el.play()
    } catch {
      // Autoplay blocked or file unreadable; the UI reflects the paused state.
    }
    this.onChange?.()
  }

  async toggle() {
    if (!this.tracks.length) return
    if (this.playing) {
      this.el.pause()
    } else if (this.index >= 0) {
      try {
        await this.el.play()
      } catch {
        /* noop */
      }
    } else {
      await this.playIndex(0)
    }
  }

  async next() {
    if (!this.tracks.length) return
    await this.playIndex((this.index + 1) % this.tracks.length)
  }

  async prev() {
    if (!this.tracks.length) return
    await this.playIndex((this.index - 1 + this.tracks.length) % this.tracks.length)
  }

  setVolume(v: number) {
    this.volume = Math.max(0, Math.min(1, v))
    const now = this.ctx.currentTime
    this.volumeGain.gain.setTargetAtTime(this.volume, now, 0.05)
    this.onChange?.()
  }

  /**
   * Duck to `duckLevel` while speech is active, return to full afterwards.
   * 120 ms down, 700 ms up: fast enough to clear the first word, slow enough
   * to avoid pumping between phrases.
   */
  duck(on: boolean) {
    if (this.disposed) return
    const now = this.ctx.currentTime
    const g = this.duckGain.gain
    const target = on ? this.duckLevel : 1
    g.cancelScheduledValues(now)
    g.setValueAtTime(g.value, now)
    g.linearRampToValueAtTime(target, now + (on ? 0.12 : 0.7))
  }

  stop() {
    this.el.pause()
    this.el.removeAttribute('src')
  }

  dispose() {
    this.disposed = true
    this.stop()
    for (const t of this.tracks) if (t.revoke) URL.revokeObjectURL(t.url)
    this.tracks = []
    this.index = -1
    this.srcNode?.disconnect()
    this.volumeGain.disconnect()
    this.duckGain.disconnect()
  }
}
