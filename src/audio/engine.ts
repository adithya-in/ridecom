import {
  GtcrnWorkletNode,
  RnnoiseWorkletNode,
  loadGtcrn,
  loadRnnoise,
} from '@sapphi-red/web-noise-suppressor'
import { MicVAD } from '@ricky0123/vad-web'
import { env as ortEnv } from 'onnxruntime-web/wasm'
import windgateWorkletUrl from './worklets/windgate.js?url'

/*
 * The package ships its worklets and models behind an export map that does not
 * survive a `?url` suffix, and an AudioWorklet cannot fetch a bundled module.
 * Both are copied verbatim into /public/dsp by scripts/copy-assets.mjs, which
 * also keeps the wasm next to the worklet so relative resolution still works.
 */
const DSP_PATH = '/dsp'
const GTCRN_WORKLET = `${DSP_PATH}/gtcrn.worklet.js`
const GTCRN_WASM = `${DSP_PATH}/gtcrn.wasm`
const RNNOISE_WORKLET = `${DSP_PATH}/rnnoise.worklet.js`
const RNNOISE_WASM = `${DSP_PATH}/rnnoise.wasm`
const RNNOISE_SIMD_WASM = `${DSP_PATH}/rnnoise_simd.wasm`

export type DenoiserKind = 'gtcrn' | 'rnnoise' | 'none'
export type EngineState = 'idle' | 'starting' | 'running' | 'error'

export interface CaptureOptions {
  deviceId?: string
  echoCancellation: boolean
  noiseSuppression: boolean
  autoGainControl: boolean
}

export interface VoiceParams {
  highpassHz: number
  shelfHz: number
  shelfDepthDb: number
  windSensitivity: number
  clarityDb: number
  gateFloorDb: number
  attackMs: number
  releaseMs: number
  hangoverMs: number
  openThreshold: number
  closeThreshold: number
  hardGate: boolean
}

export interface MeterFrame {
  rms: number
  peak: number
  wind: number
  lowRatio: number
  tilt: number
  r2: number
  flatness: number
  gate: number
  vad: number
  clipping: number
}

export const DEFAULT_PARAMS: VoiceParams = {
  highpassHz: 90,
  shelfHz: 320,
  shelfDepthDb: 18,
  windSensitivity: 1,
  clarityDb: 0,
  gateFloorDb: -18,
  attackMs: 15,
  releaseMs: 180,
  hangoverMs: 250,
  openThreshold: 0.45,
  closeThreshold: 0.3,
  hardGate: false,
}

export const PRESETS: Record<string, { label: string; note: string; params: VoiceParams }> = {
  helmet: {
    label: 'Helmet intercom',
    note: 'Firm bass cut and a moderate gate. The safe starting point for a helmet unit with a boom mic.',
    params: { ...DEFAULT_PARAMS },
  },
  tws: {
    label: 'TWS earbuds in helmet',
    note: 'Occluded, muffled mic. More presence lift, tighter gate, deeper rumble cut.',
    params: {
      ...DEFAULT_PARAMS,
      highpassHz: 120,
      shelfHz: 400,
      shelfDepthDb: 20,
      clarityDb: 4,
      gateFloorDb: -14,
      openThreshold: 0.5,
      releaseMs: 140,
    },
  },
  open: {
    label: 'Open mic, no helmet',
    note: 'Quiet environment. Light touch so it stays natural.',
    params: {
      ...DEFAULT_PARAMS,
      highpassHz: 70,
      shelfDepthDb: 10,
      windSensitivity: 0.6,
      gateFloorDb: -24,
      clarityDb: 0,
    },
  },
}

const VAD_ASSET_PATH = '/vad/'

interface VadHandle {
  destroy: () => Promise<void>
}

export class VoiceEngine {
  state: EngineState = 'idle'
  error: string | null = null

  ctx: AudioContext | null = null
  stream: MediaStream | null = null

  private source: MediaStreamAudioSourceNode | null = null
  private gate: AudioWorkletNode | null = null
  private denoiser: AudioWorkletNode | null = null
  private cleanDest: MediaStreamAudioDestinationNode | null = null
  private rawDest: MediaStreamAudioDestinationNode | null = null
  private sink: GainNode | null = null

  private analyserIn: AnalyserNode | null = null
  private analyserOut: AnalyserNode | null = null

  private vad: VadHandle | null = null
  private outputEl: HTMLAudioElement | null = null

  params: VoiceParams = { ...DEFAULT_PARAMS }
  denoiserKind: DenoiserKind = 'gtcrn'
  vadReady = false

  onMeter: ((m: MeterFrame) => void) | null = null
  onState: ((s: EngineState, err?: string | null) => void) | null = null
  onVadReady: ((ok: boolean) => void) | null = null

  private wasmBinary: Record<DenoiserKind, ArrayBuffer | null> = {
    gtcrn: null,
    rnnoise: null,
    none: null,
  }

  private setState(s: EngineState, err: string | null = null) {
    this.state = s
    this.error = err
    this.onState?.(s, err)
  }

  async listInputs(): Promise<MediaDeviceInfo[]> {
    const devices = await navigator.mediaDevices.enumerateDevices()
    return devices.filter((d) => d.kind === 'audioinput')
  }

  async listOutputs(): Promise<MediaDeviceInfo[]> {
    const devices = await navigator.mediaDevices.enumerateDevices()
    return devices.filter((d) => d.kind === 'audiooutput')
  }

  private async prepareDenoiser(ctx: AudioContext, kind: DenoiserKind) {
    if (kind === 'none') return null
    if (kind === 'gtcrn') {
      if (!this.wasmBinary.gtcrn) {
        await ctx.audioWorklet.addModule(GTCRN_WORKLET)
        this.wasmBinary.gtcrn = await loadGtcrn({ url: GTCRN_WASM })
      }
      return new GtcrnWorkletNode(ctx, {
        maxChannels: 1,
        wasmBinary: this.wasmBinary.gtcrn!,
      })
    }
    if (!this.wasmBinary.rnnoise) {
      await ctx.audioWorklet.addModule(RNNOISE_WORKLET)
      this.wasmBinary.rnnoise = await loadRnnoise({
        url: RNNOISE_WASM,
        simdUrl: RNNOISE_SIMD_WASM,
      })
    }
    return new RnnoiseWorkletNode(ctx, {
      maxChannels: 1,
      wasmBinary: this.wasmBinary.rnnoise!,
    })
  }

  async start(opts: CaptureOptions, params: VoiceParams, denoiser: DenoiserKind) {
    if (this.state === 'starting' || this.state === 'running') return
    this.setState('starting')
    this.params = { ...params }
    this.denoiserKind = denoiser

    try {
      const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' })
      this.ctx = ctx
      if (ctx.state === 'suspended') await ctx.resume()

      if (ctx.sampleRate !== 48000) {
        throw new Error(
          `This device opened the audio context at ${ctx.sampleRate} Hz. The denoisers need 48 kHz.`,
        )
      }

      await ctx.audioWorklet.addModule(windgateWorkletUrl)

      const constraints: MediaStreamConstraints = {
        audio: {
          deviceId: opts.deviceId ? { exact: opts.deviceId } : undefined,
          channelCount: 1,
          echoCancellation: opts.echoCancellation,
          noiseSuppression: opts.noiseSuppression,
          autoGainControl: opts.autoGainControl,
        },
        video: false,
      }
      const stream = await navigator.mediaDevices.getUserMedia(constraints)
      this.stream = stream

      const source = ctx.createMediaStreamSource(stream)
      this.source = source

      const gate = new AudioWorkletNode(ctx, 'ridecom-windgate', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
        channelCount: 1,
        processorOptions: { ...this.params },
      })
      this.gate = gate
      gate.onprocessorerror = (ev) => {
        console.error('[windgate] processor error', (ev as ErrorEvent).message ?? ev)
      }
      gate.port.onmessage = (e) => {
        const d = e.data
        if (!d) return
        if (d.type === 'meter') {
          this.onMeter?.(d as MeterFrame)
        } else if (d.type === 'ready') {
          console.info('[windgate] processor ready at', d.sampleRate, 'Hz')
        } else if (d.type === 'started') {
          console.info('[windgate] rendering')
        }
      }

      this.cleanDest = ctx.createMediaStreamDestination()
      this.rawDest = ctx.createMediaStreamDestination()

      // Analysers need a path to a sink or Chrome may not pull them.
      this.sink = ctx.createGain()
      this.sink.gain.value = 0
      this.sink.connect(ctx.destination)

      this.analyserIn = ctx.createAnalyser()
      this.analyserIn.fftSize = 1024
      this.analyserIn.smoothingTimeConstant = 0.6
      this.analyserOut = ctx.createAnalyser()
      this.analyserOut.fftSize = 1024
      this.analyserOut.smoothingTimeConstant = 0.6
      this.analyserIn.connect(this.sink)
      this.analyserOut.connect(this.sink)

      this.denoiser = await this.prepareDenoiser(ctx, denoiser)
      this.rewire()

      await this.startVad(ctx)

      this.setState('running')
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      await this.stop()
      this.setState('error', msg)
      throw err
    }
  }

  private rewire() {
    const ctx = this.ctx
    const source = this.source
    const gate = this.gate
    const cleanDest = this.cleanDest
    const rawDest = this.rawDest
    if (!ctx || !source || !gate || !cleanDest || !rawDest) return

    // tear down previous denoiser links
    try {
      this.denoiser?.disconnect()
    } catch {
      /* noop */
    }
    try {
      gate.disconnect()
    } catch {
      /* noop */
    }
    try {
      source.disconnect()
    } catch {
      /* noop */
    }

    source.connect(gate)
    source.connect(this.analyserIn!)
    source.connect(rawDest)

    if (this.denoiser) {
      gate.connect(this.denoiser)
      this.denoiser.connect(cleanDest)
      this.denoiser.connect(this.analyserOut!)
    } else {
      gate.connect(cleanDest)
      gate.connect(this.analyserOut!)
    }
  }

  private async startVad(ctx: AudioContext) {
    if (!this.cleanDest) return
    const cleanStream = this.cleanDest.stream

    ortEnv.wasm.numThreads = 1
    ortEnv.wasm.proxy = false

    const gate = this.gate
    try {
      const vad = await MicVAD.new({
        audioContext: ctx,
        startOnLoad: false,
        model: 'v5',
        processorType: 'AudioWorklet',
        baseAssetPath: VAD_ASSET_PATH,
        onnxWASMBasePath: VAD_ASSET_PATH,
        getStream: async () => cleanStream,
        pauseStream: async () => {},
        resumeStream: async () => cleanStream,
        positiveSpeechThreshold: 0.4,
        negativeSpeechThreshold: 0.28,
        redemptionMs: 280,
        preSpeechPadMs: 0,
        minSpeechMs: 60,
        onFrameProcessed: (p) => {
          gate?.port.postMessage({ type: 'vad', p: p.isSpeech })
        },
        onSpeechStart: () => {},
        onSpeechRealStart: () => {},
        onSpeechEnd: () => {},
        onVADMisfire: () => {},
      })
      await vad.start()
      this.vad = vad as unknown as VadHandle
      this.vadReady = true
      this.onVadReady?.(true)
    } catch (err) {
      // The pipeline still works; the worklet falls back to an energy VAD.
      console.warn('Silero VAD unavailable, falling back to energy VAD:', err)
      this.vadReady = false
      this.onVadReady?.(false)
    }
  }

  setDenoiser(kind: DenoiserKind) {
    if (!this.ctx || kind === this.denoiserKind) return
    this.denoiserKind = kind
    void this.prepareDenoiser(this.ctx, kind).then((node) => {
      this.denoiser?.disconnect()
      this.denoiser = node
      this.rewire()
    })
  }

  updateParams(patch: Partial<VoiceParams>) {
    this.params = { ...this.params, ...patch }
    this.gate?.port.postMessage({ type: 'config', params: patch })
  }

  setMuted(muted: boolean) {
    this.gate?.port.postMessage({ type: 'mute', value: muted })
  }

  /** Attach a hidden <audio> element so output can be routed to a helmet/earbuds. */
  attachOutput(el: HTMLAudioElement) {
    this.outputEl = el
    this.applyOutput()
  }

  setMonitor(on: boolean) {
    this.monitoring = on
    this.applyOutput()
  }

  private monitoring = false

  private applyOutput() {
    const el = this.outputEl
    if (!el) return
    if (this.monitoring) {
      el.srcObject = this.cleanDest?.stream ?? null
      void el.play().catch(() => {})
    } else {
      el.srcObject = null
      el.pause()
    }
  }

  async setOutputDevice(deviceId: string) {
    const el = this.outputEl as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null
    if (!el) return
    if (typeof el.setSinkId !== 'function') {
      throw new Error('This browser cannot select an output device.')
    }
    await el.setSinkId(deviceId)
  }

  getAnalysers() {
    return { input: this.analyserIn, output: this.analyserOut }
  }

  getCleanStream(): MediaStream | null {
    return this.cleanDest?.stream ?? null
  }

  getLatencyBudget() {
    if (!this.ctx) return null
    return {
      base: this.ctx.baseLatency ?? 0,
      output: (this.ctx as AudioContext & { outputLatency?: number }).outputLatency ?? 0,
      sampleRate: this.ctx.sampleRate,
    }
  }

  async stop() {
    try {
      this.vad?.destroy()
    } catch {
      /* noop */
    }
    this.vad = null
    this.vadReady = false

    if (this.outputEl) {
      this.outputEl.srcObject = null
      this.outputEl.pause()
    }

    this.stream?.getTracks().forEach((t) => t.stop())
    this.stream = null

    try {
      await this.ctx?.close()
    } catch {
      /* noop */
    }
    this.ctx = null
    this.source = null
    this.gate = null
    this.denoiser = null
    this.cleanDest = null
    this.rawDest = null
    this.sink = null
    this.analyserIn = null
    this.analyserOut = null

    if (this.state !== 'error') this.setState('idle')
  }
}
