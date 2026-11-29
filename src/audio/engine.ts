import {
  GtcrnWorkletNode,
  RnnoiseWorkletNode,
  loadGtcrn,
  loadRnnoise,
} from '@sapphi-red/web-noise-suppressor'
import { MicVAD } from '@ricky0123/vad-web'
import { env as ortEnv } from 'onnxruntime-web/wasm'
import windgateWorkletUrl from './worklets/windgate.js?url'

export type DenoiserKind = 'gtcrn' | 'rnnoise' | 'none'
export type VoiceBoostMode = 'off' | 'balanced' | 'strong'

/**
 * Receive-side mastering. We cannot duck Spotify or YouTube Music — no browser
 * API reaches another app's audio — so the alternative is to make the voice
 * win on merit: cut the mud, lift presence, compress hard, limit.
 */
const BOOST_PRESETS: Record<
  VoiceBoostMode,
  { hp: number; eq: number; label: string; threshold: number; ratio: number; makeup: number }
> = {
  off: { hp: 40, eq: 0, label: 'Off', threshold: 0, ratio: 1, makeup: 1 },
  balanced: { hp: 110, eq: 4, label: 'Balanced', threshold: -22, ratio: 3, makeup: 1.5 },
  strong: { hp: 130, eq: 6.5, label: 'Cut-through', threshold: -32, ratio: 6, makeup: 2.6 },
}
export type EngineState = 'idle' | 'starting' | 'running' | 'error'

export const VOICE_BOOST_OPTIONS: { value: VoiceBoostMode; label: string; note: string }[] = [
  { value: 'off', label: 'Off', note: 'Raw riders. Quietest, but speech can sit under the music.' },
  { value: 'balanced', label: 'Balanced', note: 'Mud cut, presence lift, gentle compression.' },
  { value: 'strong', label: 'Cut-through', note: 'Heavy compression and lift. Legible over loud music.' },
]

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
  speaking: number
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
    label: 'Helmet unit',
    note: 'Firm bass cut, moderate gate. Boom mic on a full-face helmet.',
    params: { ...DEFAULT_PARAMS },
  },
  tws: {
    label: 'TWS earbuds',
    note: 'Occluded, muffled mic. More presence lift and a tighter gate.',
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
    label: 'No helmet',
    note: 'Quiet environment. Light touch so it stays natural.',
    params: {
      ...DEFAULT_PARAMS,
      highpassHz: 70,
      shelfDepthDb: 10,
      windSensitivity: 0.6,
      gateFloorDb: -24,
    },
  },
}

const DSP_PATH = '/dsp'
const GTCRN_WORKLET = `${DSP_PATH}/gtcrn.worklet.js`
const GTCRN_WASM = `${DSP_PATH}/gtcrn.wasm`
const RNNOISE_WORKLET = `${DSP_PATH}/rnnoise.worklet.js`
const RNNOISE_WASM = `${DSP_PATH}/rnnoise.wasm`
const RNNOISE_SIMD_WASM = `${DSP_PATH}/rnnoise_simd.wasm`
const VAD_ASSET_PATH = '/vad/'

interface VadHandle {
  destroy: () => Promise<void>
}

export class VoiceEngine {
  state: EngineState = 'idle'
  error: string | null = null

  ctx: AudioContext | null = null
  stream: MediaStream | null = null
  boostMode: VoiceBoostMode = 'balanced'

  params: VoiceParams = { ...DEFAULT_PARAMS }
  denoiserKind: DenoiserKind = 'gtcrn'
  vadReady = false
  muted = false

  onMeter: ((m: MeterFrame) => void) | null = null
  onState: ((s: EngineState, err?: string | null) => void) | null = null
  onVadReady: ((ok: boolean) => void) | null = null

  private source: MediaStreamAudioSourceNode | null = null
  private gate: AudioWorkletNode | null = null
  private denoiser: AudioWorkletNode | null = null
  private cleanDest: MediaStreamAudioDestinationNode | null = null
  private programBus: GainNode | null = null
  private programDest: MediaStreamAudioDestinationNode | null = null
  private monitorGain: GainNode | null = null
  private sink: GainNode | null = null
  private analyserIn: AnalyserNode | null = null
  private analyserOut: AnalyserNode | null = null
  private boostHp: BiquadFilterNode | null = null
  private boostEq: BiquadFilterNode | null = null
  private boostComp: DynamicsCompressorNode | null = null
  private boostMakeup: GainNode | null = null
  private boostLimit: DynamicsCompressorNode | null = null
  private vad: VadHandle | null = null
  private wasmBinary: Record<DenoiserKind, ArrayBuffer | null> = {
    gtcrn: null,
    rnnoise: null,
    none: null,
  }

  private outEl: HTMLAudioElement

  constructor() {
    this.outEl = new Audio()
    this.outEl.autoplay = true
    this.outEl.setAttribute('playsinline', 'true')
  }

  private setState(s: EngineState, err: string | null = null) {
    this.state = s
    this.error = err
    this.onState?.(s, err)
  }

  async listInputs(): Promise<MediaDeviceInfo[]> {
    const all = await navigator.mediaDevices.enumerateDevices()
    return all.filter((d) => d.kind === 'audioinput')
  }

  async listOutputs(): Promise<MediaDeviceInfo[]> {
    const all = await navigator.mediaDevices.enumerateDevices()
    return all.filter((d) => d.kind === 'audiooutput')
  }

  private async prepareDenoiser(ctx: AudioContext, kind: DenoiserKind) {
    if (kind === 'none') return null
    if (kind === 'gtcrn') {
      if (!this.wasmBinary.gtcrn) {
        await ctx.audioWorklet.addModule(GTCRN_WORKLET)
        this.wasmBinary.gtcrn = await loadGtcrn({ url: GTCRN_WASM })
      }
      return new GtcrnWorkletNode(ctx, { maxChannels: 1, wasmBinary: this.wasmBinary.gtcrn! })
    }
    if (!this.wasmBinary.rnnoise) {
      await ctx.audioWorklet.addModule(RNNOISE_WORKLET)
      this.wasmBinary.rnnoise = await loadRnnoise({
        url: RNNOISE_WASM,
        simdUrl: RNNOISE_SIMD_WASM,
      })
    }
    return new RnnoiseWorkletNode(ctx, { maxChannels: 1, wasmBinary: this.wasmBinary.rnnoise! })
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
          `Device opened audio at ${ctx.sampleRate} Hz; the denoisers need 48 kHz.`,
        )
      }

      await ctx.audioWorklet.addModule(windgateWorkletUrl)

      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: opts.deviceId ? { exact: opts.deviceId } : undefined,
          channelCount: 1,
          echoCancellation: opts.echoCancellation,
          noiseSuppression: opts.noiseSuppression,
          autoGainControl: opts.autoGainControl,
        },
        video: false,
      })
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
        if (d.type === 'meter') this.onMeter?.(d as MeterFrame)
      }

      this.cleanDest = ctx.createMediaStreamDestination()
      this.programDest = ctx.createMediaStreamDestination()
      this.programBus = ctx.createGain()
      this.monitorGain = ctx.createGain()
      this.monitorGain.gain.value = 0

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

      this.boostHp = ctx.createBiquadFilter()
      this.boostHp.type = 'highpass'
      this.boostHp.Q.value = 0.7
      this.boostEq = ctx.createBiquadFilter()
      this.boostEq.type = 'peaking'
      this.boostEq.frequency.value = 2600
      this.boostEq.Q.value = 1
      this.boostComp = ctx.createDynamicsCompressor()
      this.boostMakeup = ctx.createGain()
      this.boostLimit = ctx.createDynamicsCompressor()
      this.boostLimit.threshold.value = -3
      this.boostLimit.knee.value = 0
      this.boostLimit.ratio.value = 20
      this.boostLimit.attack.value = 0.002
      this.boostLimit.release.value = 0.12

      this.monitorGain.connect(this.programBus)
      this.programBus.connect(this.boostHp)
      this.boostHp.connect(this.boostEq)
      this.boostEq.connect(this.boostComp)
      this.boostComp.connect(this.boostMakeup)
      this.boostMakeup.connect(this.boostLimit)
      this.boostLimit.connect(this.programDest)
      this.programBus.connect(this.sink)
      this.applyBoost()

      this.denoiser = await this.prepareDenoiser(ctx, denoiser)
      this.rewire()

      // Everything the app plays leaves through one element, so the output
      // device can be switched in one place.
      this.outEl.srcObject = this.programDest.stream
      void this.outEl.play().catch(() => {})

      this.outEl.volume = 1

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
    const source = this.source
    const gate = this.gate
    const cleanDest = this.cleanDest
    const monitorGain = this.monitorGain
    if (!source || !gate || !cleanDest || !monitorGain) return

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
    gate.connect(monitorGain)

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
      console.warn('Silero VAD unavailable, using energy VAD:', err)
      this.vadReady = false
      this.onVadReady?.(false)
    }
  }

  setDenoiser(kind: DenoiserKind) {
    if (!this.ctx || kind === this.denoiserKind) return
    this.denoiserKind = kind
    void this.prepareDenoiser(this.ctx, kind).then((node) => {
      try {
        this.denoiser?.disconnect()
      } catch {
        /* noop */
      }
      this.denoiser = node
      this.rewire()
    })
  }

  updateParams(patch: Partial<VoiceParams>) {
    this.params = { ...this.params, ...patch }
    this.gate?.port.postMessage({ type: 'config', params: patch })
  }

  setMuted(muted: boolean) {
    this.muted = muted
    this.gate?.port.postMessage({ type: 'mute', value: muted })
  }

  setVoiceBoost(mode: VoiceBoostMode) {
    this.boostMode = mode
    this.applyBoost()
  }

  private applyBoost() {
    const preset = BOOST_PRESETS[this.boostMode]
    const ctx = this.ctx
    if (!ctx || !this.boostHp || !this.boostEq || !this.boostComp || !this.boostMakeup) return
    const now = ctx.currentTime
    const smooth = (p: AudioParam, v: number) => {
      p.cancelScheduledValues(now)
      p.setTargetAtTime(v, now, 0.05)
    }
    smooth(this.boostHp.frequency, preset.hp)
    smooth(this.boostEq.gain, preset.eq)
    smooth(this.boostComp.threshold, preset.threshold)
    smooth(this.boostComp.ratio, preset.ratio)
    smooth(this.boostComp.knee, preset.ratio > 1 ? 12 : 0)
    smooth(this.boostComp.attack, 0.004)
    smooth(this.boostComp.release, 0.18)
    smooth(this.boostMakeup.gain, preset.makeup)
  }

  setMonitor(on: boolean) {
    if (!this.monitorGain || !this.ctx) return
    this.monitorGain.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, 0.05)
  }

  async setOutputDevice(deviceId: string) {
    const el = this.outEl as HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }
    if (typeof el.setSinkId !== 'function') {
      throw new Error('This browser cannot pick an output device.')
    }
    await el.setSinkId(deviceId)
  }

  /** Switching the mic in place, without tearing down the graph. */
  async setInputDevice(deviceId: string) {
    const track = this.stream?.getAudioTracks()[0]
    if (!track) throw new Error('No microphone is open.')
    await track.applyConstraints({ deviceId: { exact: deviceId } })
  }

  getGraph() {
    return {
      ctx: this.ctx,
      programBus: this.programBus,
      cleanStream: this.cleanDest?.stream ?? null,
      micStream: this.stream,
    }
  }

  getAnalysers() {
    return { input: this.analyserIn, output: this.analyserOut }
  }

  getLatencyBudget() {
    if (!this.ctx) return null
    return {
      base: this.ctx.baseLatency ?? 0,
      sampleRate: this.ctx.sampleRate,
    }
  }

  async stop() {
    try {
      await this.vad?.destroy()
    } catch {
      /* noop */
    }
    this.vad = null
    this.vadReady = false


    this.outEl.pause()
    this.outEl.srcObject = null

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
    this.programBus = null
    this.programDest = null
    this.monitorGain = null
    this.sink = null
    this.analyserIn = null
    this.analyserOut = null
    this.boostHp = null
    this.boostEq = null
    this.boostComp = null
    this.boostMakeup = null
    this.boostLimit = null

    if (this.state !== 'error') this.setState('idle')
  }
}
