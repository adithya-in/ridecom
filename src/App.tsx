import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_PARAMS,
  PRESETS,
  VoiceEngine,
  type CaptureOptions,
  type DenoiserKind,
  type EngineState,
  type MeterFrame,
  type VoiceParams,
} from './audio/engine'
import { MeterHistory } from './audio/history'
import { Card, MeterBar, Segmented, Slider, Switch } from './components/ui'
import { Spectrum, Timeline } from './components/Visuals'

const DEFAULT_CAPTURE: CaptureOptions = {
  echoCancellation: true,
  noiseSuppression: false,
  autoGainControl: false,
}

const EMPTY_METER: MeterFrame = {
  rms: -90,
  peak: 0,
  wind: 0,
  lowRatio: 0,
  tilt: 0,
  r2: 0,
  flatness: 0,
  gate: 1,
  vad: 0,
  clipping: 0,
}

const dbTo01 = (db: number) => Math.max(0, Math.min(1, (db + 60) / 60))

export default function App() {
  const [engine] = useState(() => new VoiceEngine())
  const history = useMemo(() => new MeterHistory(), [])
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const wakeRef = useRef<{ release: () => Promise<void> } | null>(null)

  const [state, setState] = useState<EngineState>('idle')
  const [error, setError] = useState<string | null>(null)
  const [vadReady, setVadReady] = useState(false)
  const [meter, setMeter] = useState<MeterFrame>(EMPTY_METER)

  const [capture, setCapture] = useState<CaptureOptions>(DEFAULT_CAPTURE)
  const [params, setParams] = useState<VoiceParams>({ ...DEFAULT_PARAMS })
  const [preset, setPreset] = useState<keyof typeof PRESETS>('helmet')
  const [denoiser, setDenoiser] = useState<DenoiserKind>('gtcrn')

  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([])
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([])
  const [outputId, setOutputId] = useState<string>('')

  const [monitor, setMonitor] = useState(false)
  const [muted, setMuted] = useState(false)

  const running = state === 'running' || state === 'starting'

  useEffect(() => {
    let lastUi = 0
    engine.onMeter = (m) => {
      history.push(m)
      const now = performance.now()
      if (now - lastUi > 110) {
        lastUi = now
        setMeter(m)
      }
    }
    engine.onState = (s, err) => {
      setState(s)
      setError(err ?? null)
      if (s !== 'running') {
        setMeter(EMPTY_METER)
        history.clear()
      }
    }
    engine.onVadReady = setVadReady
    if (audioRef.current) engine.attachOutput(audioRef.current)
    ;(window as unknown as { __ridecom: VoiceEngine }).__ridecom = engine
    return () => {
      void engine.stop()
    }
  }, [engine, history])

  const refreshDevices = useCallback(async () => {
    const [ins, outs] = await Promise.all([engine.listInputs(), engine.listOutputs()])
    setInputs(ins)
    setOutputs(outs)
  }, [engine])

  const requestWake = useCallback(async () => {
    try {
      if ('wakeLock' in navigator) {
        const wl = await (navigator as Navigator & {
          wakeLock: { request: (t: string) => Promise<{ release: () => Promise<void> }> }
        }).wakeLock.request('screen')
        wakeRef.current = wl
      }
    } catch {
      /* wake lock is best effort */
    }
  }, [])

  const start = useCallback(async () => {
    setError(null)
    try {
      await requestWake()
      await engine.start(capture, params, denoiser)
      await refreshDevices()
      if (audioRef.current) {
        engine.attachOutput(audioRef.current)
        if (monitor) engine.setMonitor(true)
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [capture, denoiser, engine, monitor, params, refreshDevices, requestWake])

  const stop = useCallback(async () => {
    await engine.stop()
    void wakeRef.current?.release().catch(() => {})
    wakeRef.current = null
    setMonitor(false)
    setMuted(false)
  }, [engine])

  const updateParams = (patch: Partial<VoiceParams>) => {
    setParams((prev) => ({ ...prev, ...patch }))
    engine.updateParams(patch)
  }

  const applyPreset = (key: keyof typeof PRESETS) => {
    setPreset(key)
    const next = { ...PRESETS[key].params }
    setParams(next)
    engine.updateParams(next)
  }

  const changeMonitor = (on: boolean) => {
    setMonitor(on)
    engine.setMonitor(on)
  }

  const changeMute = (on: boolean) => {
    setMuted(on)
    engine.setMuted(on)
  }

  const analysers = engine.getAnalysers()
  const latency = engine.getLatencyBudget()

  return (
    <div className="app">
      <audio ref={audioRef} playsInline />

      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            <svg viewBox="0 0 24 24" fill="none">
              <path
                d="M4 17V9a3 3 0 0 1 3-3h4l3 4h3a3 3 0 0 1 3 3v4"
                stroke="currentColor"
                strokeWidth="1.6"
                strokeLinecap="round"
              />
              <circle cx="7" cy="18" r="2.2" stroke="currentColor" strokeWidth="1.6" />
              <circle cx="17" cy="18" r="2.2" stroke="currentColor" strokeWidth="1.6" />
            </svg>
          </span>
          <div>
            <h1>RideCom</h1>
            <p>voice front-end lab</p>
          </div>
        </div>

        <div className="topbar-right">
          <span className={`pill pill-${state}`}>
            <span className="dot" />
            {state}
          </span>
          <button
            type="button"
            className={running ? 'btn btn-ghost' : 'btn btn-primary'}
            onClick={() => void (running ? stop() : start())}
            disabled={state === 'starting'}
          >
            {state === 'starting' ? 'Opening mic…' : running ? 'Stop' : 'Start microphone'}
          </button>
        </div>
      </header>

      {error && (
        <div className="banner banner-error">
          <strong>Audio engine error.</strong> {error}
        </div>
      )}

      <main className="layout">
        <Card
          title="Live signal"
          aside={
            <span className={`tag ${vadReady ? 'tag-good' : 'tag-muted'}`}>
              {vadReady ? 'Silero VAD v5' : running ? 'energy VAD fallback' : 'VAD idle'}
            </span>
          }
        >
          <div className="meters">
            <MeterBar
              label="Input"
              value={dbTo01(meter.rms)}
              readout={`${meter.rms.toFixed(1)} dB`}
            />
            <MeterBar
              label="Wind buffet"
              value={meter.wind}
              tone={meter.wind > 0.55 ? 'bad' : meter.wind > 0.3 ? 'warn' : 'good'}
              readout={`${Math.round(meter.wind * 100)}%`}
            />
            <MeterBar
              label="Speech"
              value={meter.vad}
              tone="good"
              readout={`${Math.round(meter.vad * 100)}%`}
            />
            <MeterBar
              label="Gate"
              value={meter.gate}
              readout={`${(20 * Math.log10(Math.max(meter.gate, 1e-4))).toFixed(0)} dB`}
            />
          </div>

          <div className="visuals">
            <div className="visual-block">
              <div className="visual-head">
                <span>Spectrum</span>
                <span className="legend">
                  <i className="sw sw-input" /> input <i className="sw sw-output" /> output
                </span>
              </div>
              <Spectrum input={analysers.input} output={analysers.output} running={running} />
            </div>
            <div className="visual-block">
              <div className="visual-head">
                <span>Last 12 s</span>
                <span className="legend mono">
                  lowRatio {meter.lowRatio.toFixed(2)} · tilt {meter.tilt.toFixed(1)} dB/bin · r²{' '}
                  {meter.r2.toFixed(2)}
                </span>
              </div>
              <Timeline history={history} />
            </div>
          </div>
        </Card>

        <div className="grid-2">
          <Card title="Capture">
            <div className="field">
              <label className="field-label" htmlFor="mic">
                Microphone
              </label>
              <select
                id="mic"
                value={capture.deviceId ?? ''}
                onChange={(e) => setCapture({ ...capture, deviceId: e.target.value || undefined })}
              >
                <option value="">System default</option>
                {inputs.map((d, i) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Input ${i + 1}`}
                  </option>
                ))}
              </select>
              <p className="hint">
                Pair the helmet unit or TWS earbuds in the phone's Bluetooth settings first, then pick
                their mic here. The browser will not show the helmet as a separate device — only the
                mic the OS exposes.
              </p>
            </div>

            <div className="switches">
              <Switch
                label="Echo cancellation"
                hint="Keep on. Your own earpieces feed back into the mic inside a helmet."
                checked={capture.echoCancellation}
                onChange={(v) => setCapture({ ...capture, echoCancellation: v })}
              />
              <Switch
                label="Browser noise suppression"
                hint="Off. It fights the neural suppressor and sounds metallic when stacked."
                checked={capture.noiseSuppression}
                onChange={(v) => setCapture({ ...capture, noiseSuppression: v })}
              />
              <Switch
                label="Auto gain"
                hint="Off by default — it pumps hard on wind gusts."
                checked={capture.autoGainControl}
                onChange={(v) => setCapture({ ...capture, autoGainControl: v })}
              />
            </div>

            <Segmented
              label="Neural suppressor"
              value={denoiser}
              options={[
                { value: 'gtcrn', label: 'GTCRN' },
                { value: 'rnnoise', label: 'RNNoise' },
                { value: 'none', label: 'Off' },
              ]}
              onChange={(v) => {
                setDenoiser(v)
                engine.setDenoiser(v)
              }}
            />

            <Segmented
              label="Preset"
              value={preset}
              options={Object.entries(PRESETS).map(([k, p]) => ({
                value: k as keyof typeof PRESETS,
                label: p.label,
              }))}
              onChange={applyPreset}
            />
            <p className="hint">{PRESETS[preset].note}</p>
          </Card>

          <Card title="Monitor & output">
            <Switch
              label="Hear processed audio"
              hint="Route the cleaned signal to this device. Use headphones — speakers will howl."
              checked={monitor}
              onChange={changeMonitor}
              disabled={!running}
            />
            <Switch
              label="Mute transmit"
              hint="Silences everything sent to other riders."
              checked={muted}
              onChange={changeMute}
              disabled={!running}
            />

            <div className="field">
              <label className="field-label" htmlFor="out">
                Playback device
              </label>
              <select
                id="out"
                value={outputId}
                onChange={(e) => {
                  setOutputId(e.target.value)
                  if (e.target.value) {
                    void engine.setOutputDevice(e.target.value).catch(() => {})
                  }
                }}
                disabled={outputs.length === 0}
              >
                <option value="">System default</option>
                {outputs.map((d, i) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Output ${i + 1}`}
                  </option>
                ))}
              </select>
            </div>

            <div className="stats">
              <div>
                <span>Sample rate</span>
                <b>{latency ? `${latency.sampleRate / 1000} kHz` : '—'}</b>
              </div>
              <div>
                <span>Base latency</span>
                <b>{latency ? `${Math.round(latency.base * 1000)} ms` : '—'}</b>
              </div>
              <div>
                <span>Wind cut</span>
                <b>{params.shelfDepthDb} dB</b>
              </div>
              <div>
                <span>Gate floor</span>
                <b>{params.gateFloorDb} dB</b>
              </div>
            </div>
          </Card>
        </div>

        <Card title="Voice shaping" aside={<span className="tag tag-muted">tune by ear, then save</span>}>
          <div className="sliders">
            <Slider
              label="Rumble high-pass"
              value={params.highpassHz}
              min={60}
              max={220}
              step={5}
              unit=" Hz"
              onChange={(v) => updateParams({ highpassHz: v })}
            />
            <Slider
              label="Wind cut corner"
              value={params.shelfHz}
              min={150}
              max={700}
              step={10}
              unit=" Hz"
              onChange={(v) => updateParams({ shelfHz: v })}
            />
            <Slider
              label="Wind cut depth"
              value={params.shelfDepthDb}
              min={0}
              max={30}
              step={1}
              unit=" dB"
              onChange={(v) => updateParams({ shelfDepthDb: v })}
            />
            <Slider
              label="Wind sensitivity"
              value={params.windSensitivity}
              min={0}
              max={2}
              step={0.05}
              onChange={(v) => updateParams({ windSensitivity: v })}
              format={(v) => v.toFixed(2)}
            />
            <Slider
              label="Presence lift (TWS)"
              value={params.clarityDb}
              min={0}
              max={8}
              step={0.5}
              unit=" dB"
              onChange={(v) => updateParams({ clarityDb: v })}
            />
            <Slider
              label="Gate floor"
              value={params.gateFloorDb}
              min={-40}
              max={0}
              step={1}
              unit=" dB"
              onChange={(v) => updateParams({ gateFloorDb: v })}
            />
            <Slider
              label="Attack"
              value={params.attackMs}
              min={5}
              max={60}
              step={1}
              unit=" ms"
              onChange={(v) => updateParams({ attackMs: v })}
            />
            <Slider
              label="Release"
              value={params.releaseMs}
              min={60}
              max={600}
              step={10}
              unit=" ms"
              onChange={(v) => updateParams({ releaseMs: v })}
            />
            <Slider
              label="Hangover"
              value={params.hangoverMs}
              min={50}
              max={800}
              step={10}
              unit=" ms"
              onChange={(v) => updateParams({ hangoverMs: v })}
            />
            <Slider
              label="Speech open threshold"
              value={params.openThreshold}
              min={0.1}
              max={0.9}
              step={0.01}
              onChange={(v) => updateParams({ openThreshold: v })}
              format={(v) => v.toFixed(2)}
            />
            <Slider
              label="Speech close threshold"
              value={params.closeThreshold}
              min={0.05}
              max={0.8}
              step={0.01}
              onChange={(v) => updateParams({ closeThreshold: v })}
              format={(v) => v.toFixed(2)}
            />
          </div>

          <Switch
            label="Hard gate"
            hint="Full silence between phrases. Cleaner on a busy channel, but clips the first syllable and removes room tone."
            checked={params.hardGate}
            onChange={(v) => updateParams({ hardGate: v })}
          />

          <div className="note">
            <strong>What runs where.</strong> Rumble high-pass and the wind shelf are computed per
            sample in an AudioWorklet. Wind is detected from low-band dominance plus a least-squares
            line fit on the 94–750 Hz log spectrum, following the single-channel wind model of Nelke
            (2016) and the line-fit statistic in US7895036. The neural stage is GTCRN (2024, MIT), a
            48 kHz successor to RNNoise, which is kept as a fallback. Speech decisions come from
            Silero VAD v5 at 32 ms frames; the worklet falls back to an RMS gate if the model cannot
            load.
          </div>
        </Card>
      </main>

      <footer className="foot">
        <p>
          The browser cannot open the helmet's Bluetooth link. Pair the helmet in the OS, then let
          the OS route audio here. Everything above is the part the web app actually controls.
        </p>
      </footer>
    </div>
  )
}
