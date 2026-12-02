import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  DEFAULT_PARAMS,
  PRESETS,
  VoiceEngine,
  type CaptureOptions,
  type DenoiserKind,
  type MeterFrame,
  type VoiceBoostMode,
  type VoiceParams,
} from './audio/engine'
import { MicStatus, MuteButton, Roster, VoiceOverMusic } from './components/ride'
import { Qr, Scanner, Sheet } from './components/sheet'
import { LOBBY_TOPIC, Relay, newRoomId, type RoomAnnouncement } from './rtc/relay'
import { HostRoom, JoinRoom } from './rtc/rooms'
import { RideSession, type RosterEntry } from './rtc/session'
import { JoinLink } from './screens/link'
import { Rooms } from './screens/rooms'
import { Lobby } from './screens/lobby'
import { Segmented, Slider, Switch } from './components/ui'

type Phase = 'lobby' | 'rooms' | 'joining' | 'ride'
type RelayState = 'connecting' | 'ready' | 'offline'
type SheetKind = null | 'invite' | 'devices' | 'voice' | 'scan-offer' | 'scan-answer'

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
  speaking: 0,
  clipping: 0,
}

const DEFAULT_CAPTURE: CaptureOptions = {
  echoCancellation: true,
  noiseSuppression: false,
  autoGainControl: false,
}

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : fallback
  } catch {
    return fallback
  }
}

function save(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* storage may be unavailable */
  }
}

export default function App() {
  const [engine] = useState(() => new VoiceEngine())

  const [phase, setPhase] = useState<Phase>('lobby')
  const [role, setRole] = useState<'host' | 'rider' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [status, setStatus] = useState('')

  const [name, setName] = useState(() => load('ridecom.name', ''))
  const [capture, setCapture] = useState<CaptureOptions>(() => load('ridecom.capture', DEFAULT_CAPTURE))
  const [params, setParams] = useState<VoiceParams>(() => ({ ...DEFAULT_PARAMS, ...load('ridecom.params', {}) }))
  const [preset, setPreset] = useState<keyof typeof PRESETS>(() => load('ridecom.preset', 'helmet'))
  const [denoiser, setDenoiser] = useState<DenoiserKind>(() => load('ridecom.denoiser', 'gtcrn'))
  const [monitor, setMonitor] = useState(false)

  const [meter, setMeter] = useState<MeterFrame>(EMPTY_METER)
  const [muted, setMuted] = useState(false)
  const [roster, setRoster] = useState<RosterEntry[]>([])

  const [boost, setBoost] = useState<VoiceBoostMode>(() => load('ridecom.boost', 'balanced'))

  const [relayState, setRelayState] = useState<RelayState>('connecting')
  const [rooms, setRooms] = useState<RoomAnnouncement[]>([])
  const [roomId, setRoomId] = useState<string | null>(null)
  const [joinMode, setJoinMode] = useState<'qr' | 'room'>('qr')
  const [pendingRoom, setPendingRoom] = useState<RoomAnnouncement | null>(null)

  const [sheet, setSheet] = useState<SheetKind>(null)
  const [offer, setOffer] = useState<string | null>(null)
  const [answer, setAnswer] = useState<string | null>(null)

  const [inputs, setInputs] = useState<MediaDeviceInfo[]>([])
  const [outputs, setOutputs] = useState<MediaDeviceInfo[]>([])
  const [micId, setMicId] = useState<string>('')
  const [outputId, setOutputId] = useState<string>('')

  const sessionRef = useRef<RideSession | null>(null)
  const relayRef = useRef<Relay | null>(null)
  const hostRoomRef = useRef<HostRoom | null>(null)
  const joinRoomRef = useRef<JoinRoom | null>(null)
  const scanTarget = useRef<'offer' | 'answer'>('offer')

  /* ------------------------------------------------------------- engine --- */

  useEffect(() => {
    let lastUi = 0
    engine.onMeter = (m) => {
      const now = performance.now()
      if (now - lastUi > 110) {
        lastUi = now
        setMeter(m)
      }
    }
    engine.onState = (s, err) => {
      if (s === 'error') setError(err ?? 'Audio engine failed')
    }
    ;(window as unknown as { __ridecom: VoiceEngine }).__ridecom = engine
    return () => {
      void engine.stop()
      sessionRef.current?.dispose()
    }
  }, [engine])

  const refreshDevices = useCallback(async () => {
    const [ins, outs] = await Promise.all([engine.listInputs(), engine.listOutputs()])
    setInputs(ins)
    setOutputs(outs)
  }, [engine])

  useEffect(() => {
    save('ridecom.name', name)
  }, [name])
  useEffect(() => {
    save('ridecom.capture', capture)
  }, [capture])
  useEffect(() => {
    save('ridecom.params', params)
  }, [params])
  useEffect(() => {
    save('ridecom.preset', preset)
  }, [preset])
  useEffect(() => {
    save('ridecom.denoiser', denoiser)
  }, [denoiser])
  useEffect(() => {
    save('ridecom.boost', boost)
  }, [boost])

  useEffect(() => {
    ;(window as unknown as { __ridecomOffer: string | null }).__ridecomOffer = offer
  }, [offer])

  useEffect(() => {
    sessionRef.current?.setLocalState({ speaking: meter.speaking === 1, muted })
  }, [meter.speaking, muted])

  // Live room list while the rider is choosing.
  useEffect(() => {
    if (phase !== 'rooms') return
    const relay = relayRef.current
    if (!relay) return
    const seen = new Map<string, RoomAnnouncement>()
    const push = () => setRooms([...seen.values()].sort((a, b) => b.ts - a.ts))
    const onRoom = (msg: Record<string, unknown>) => {
      const r = msg as unknown as RoomAnnouncement
      if (!r?.id || typeof r.ts !== 'number') return
      seen.set(r.id, r)
      push()
    }
    relay.subscribe(LOBBY_TOPIC, onRoom)
    const tick = window.setInterval(() => {
      const now = Date.now()
      for (const [id, r] of seen) if (now - r.ts > 8000) seen.delete(id)
      push()
    }, 2500)
    return () => {
      relay.unsubscribe(LOBBY_TOPIC, onRoom)
      window.clearInterval(tick)
    }
  }, [phase])

  // Keep the room card's rider count fresh.
  useEffect(() => {
    hostRoomRef.current?.refresh()
  }, [roster.length])

  /* -------------------------------------------------------------- start --- */

  const wireSession = useCallback((s: RideSession) => {
    s.onRoster = (r) => {
      setRoster(r)
      if (s.role === 'rider') {
        setPhase('ride')
        setSheet(null)
        setStatus('connected')
      }
    }
    s.onStatus = (text) => setStatus(text)
    s.onLog = (line) => console.debug('[rtc]', line)
    ;(window as unknown as { __ridecomSession: RideSession }).__ridecomSession = s
  }, [])

  const bootEngine = useCallback(async () => {
    await engine.start(capture, params, denoiser)
    engine.setVoiceBoost(boost)
    await refreshDevices()
  }, [engine, capture, params, denoiser, refreshDevices, boost])

  const bootRelay = useCallback(async (): Promise<Relay | null> => {
    const relay = relayRef.current ?? new Relay()
    relayRef.current = relay
    setRelayState('connecting')
    // Public brokers drop connections; one retry before falling back to QR.
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await relay.connect(5000)
        setRelayState('ready')
        return relay
      } catch {
        /* try again, then fall back */
      }
    }
    setRelayState('offline')
    return null
  }, [])

  const beginHost = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      await bootEngine()
      const s = new RideSession(engine, 'host')
      s.name = name.trim() || 'Host'
      wireSession(s)
      sessionRef.current = s
      setRole('host')
      setPhase('ride')

      const relay = await bootRelay()
      if (relay) {
        const id = newRoomId()
        const host = new HostRoom(relay, s, s.name, id)
        host.start()
        hostRoomRef.current = host
        setRoomId(id)
      } else {
        // No relay reachable: fall back to carrying the offer by QR.
        const code = await s.createInvite()
        setOffer(code)
        setSheet('invite')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [bootEngine, bootRelay, engine, name, wireSession])

  const startQrJoin = useCallback(async () => {
    setJoinMode('qr')
    setError(null)
    try {
      await bootEngine()
      const s = new RideSession(engine, 'rider')
      s.name = name.trim() || 'Rider'
      wireSession(s)
      sessionRef.current = s
      setRole('rider')
      setPhase('joining')
      setStatus('scan the host’s code')
      scanTarget.current = 'offer'
      setSheet('scan-offer')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [bootEngine, engine, name, wireSession])


  const beginJoin = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      const relay = await bootRelay()
      if (relay) {
        setJoinMode('room')
        setPhase('rooms')
        return
      }
      await startQrJoin()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [bootRelay, startQrJoin])

  const joinRoom = useCallback(
    async (room: RoomAnnouncement) => {
      setBusy(true)
      setError(null)
      setPendingRoom(room)
      setJoinMode('room')
      try {
        await bootEngine()
        const s = new RideSession(engine, 'rider')
        s.name = name.trim() || 'Rider'
        wireSession(s)
        sessionRef.current = s
        setRole('rider')
        setStatus(`connecting to ${room.host}`)
        setPhase('joining')
        const relay = relayRef.current
        if (!relay) throw new Error('Lost the relay.')
        const jr = new JoinRoom(relay, s, room.id)
        joinRoomRef.current = jr
        jr.start()
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      } finally {
        setBusy(false)
      }
    },
    [bootEngine, engine, name, wireSession],
  )

  const beginSolo = useCallback(async () => {
    setBusy(true)
    setError(null)
    try {
      await bootEngine()
      setRole(null)
      setPhase('ride')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [bootEngine])

  const leave = useCallback(async () => {
    hostRoomRef.current?.stop()
    hostRoomRef.current = null
    joinRoomRef.current?.stop()
    joinRoomRef.current = null
    relayRef.current?.close()
    relayRef.current = null
    setRoomId(null)
    setRooms([])
    setPendingRoom(null)
    sessionRef.current?.dispose()
    sessionRef.current = null
    setRoster([])
    setRole(null)
    setPhase('lobby')
    setSheet(null)
    setOffer(null)
    setAnswer(null)
    setMuted(false)
    await engine.stop()
  }, [engine])

  const addRider = useCallback(async () => {
    const s = sessionRef.current
    if (!s) return
    try {
      setBusy(true)
      const code = await s.createInvite()
      setOffer(code)
      setSheet('invite')
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }, [])

  const handleScan = useCallback(
    async (code: string) => {
      const s = sessionRef.current
      if (!s) return
      const target = scanTarget.current
      setSheet(null)
      try {
        if (target === 'answer') {
          await s.acceptAnswer(code)
          setOffer(null)
          setStatus('connecting…')
        } else {
          const reply = await s.joinWithOffer(code)
          setAnswer(reply)
          setStatus('waiting for the host to scan')
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
        setSheet(target === 'answer' ? 'invite' : 'scan-offer')
      }
    },
    [],
  )

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      engine.setMuted(!prev)
      return !prev
    })
  }, [engine])

  const updateParams = useCallback(
    (patch: Partial<VoiceParams>) => {
      setParams((prev) => ({ ...prev, ...patch }))
      engine.updateParams(patch)
    },
    [engine],
  )

  const applyPreset = useCallback(
    (key: keyof typeof PRESETS) => {
      setPreset(key)
      const next = { ...PRESETS[key].params }
      setParams(next)
      engine.updateParams(next)
    },
    [engine],
  )

  const pickMic = useCallback(
    async (id: string) => {
      setMicId(id)
      if (!id) return
      try {
        await engine.setInputDevice(id)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [engine],
  )

  const pickOutput = useCallback(
    async (id: string) => {
      setOutputId(id)
      if (!id) return
      try {
        await engine.setOutputDevice(id)
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [engine],
  )

  /* --------------------------------------------------------------- view --- */

  const selfEntry: RosterEntry = {
    id: 'self',
    name: name.trim() || 'You',
    speaking: meter.speaking === 1 && !muted,
    muted,
    self: true,
    status: 'connected',
  }
  const displayRoster = useMemo(
    () => (roster.length ? roster : [selfEntry]),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [roster, selfEntry.name, selfEntry.speaking, selfEntry.muted],
  )

  const micLabel = inputs.find((d) => d.deviceId === micId)?.label || 'Default mic'
  const outLabel = outputs.find((d) => d.deviceId === outputId)?.label || 'Default output'

  const openScanner = (target: 'offer' | 'answer') => {
    scanTarget.current = target
    setSheet(target === 'answer' ? 'scan-answer' : 'scan-offer')
  }

  if (phase === 'lobby') {
    return (
      <div className="shell">
        <Lobby
          name={name}
          onName={setName}
          onHost={() => void beginHost()}
          onJoin={() => void beginJoin()}
          onSolo={() => void beginSolo()}
          busy={busy}
          error={error}
        />
      </div>
    )
  }

  if (phase === 'rooms') {
    return (
      <div className="shell">
        <Rooms
          rooms={rooms}
          status={relayState}
          onJoin={(room) => void joinRoom(room)}
          onUseQr={() => void startQrJoin()}
          onCancel={() => void leave()}
        />
      </div>
    )
  }

  if (phase === 'joining') {
    if (joinMode === 'room') {
      return (
        <div className="shell">
          <div className="link-screen">
            <header className="link-head">
              <button type="button" className="text-btn back" onClick={() => void leave()}>
                ← Cancel
              </button>
              <h1>Joining {pendingRoom?.host ?? 'ride'}</h1>
              <p>Handshaking over the hotspot. This takes a second.</p>
            </header>
            <div className="link-status">
              <span className="spinner" aria-hidden="true" />
              {status || 'connecting'}
            </div>
          </div>
        </div>
      )
    }
    return (
      <div className="shell">
        <JoinLink
          answer={answer}
          status={status || 'scan the host’s code'}
          busy={busy}
          onScan={() => openScanner('offer')}
          onCancel={() => void leave()}
          onPasteOffer={(code) => void handleScan(code)}
        />
        <Sheet open={sheet === 'scan-offer'} title="Scan the host" onClose={() => setSheet(null)}>
          <Scanner onCode={(code) => void handleScan(code)} onError={setError} />
        </Sheet>
      </div>
    )
  }

  return (
    <div className="shell">
      <header className="ride-bar">
        <div className="live-pill">
          <span className={`live-dot ${role ? 'on' : ''}`} aria-hidden="true" />
          {role === 'host' ? 'Hosting' : role === 'rider' ? 'Joined' : 'Solo'}
          <span className="live-sep">·</span>
          {displayRoster.length} {displayRoster.length === 1 ? 'rider' : 'riders'}
        </div>
        <div className="ride-bar-right">
          {role === 'host' && roomId && <span className="room-chip">{roomId}</span>}
          <button type="button" className="icon-btn" onClick={() => setSheet('voice')} aria-label="Settings">
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
            <circle cx="12" cy="12" r="3" stroke="currentColor" strokeWidth="1.7" />
            <path
              d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1 1.56V21a2 2 0 1 1-4 0v-.11a1.7 1.7 0 0 0-1.11-1.56 1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.56-1H3a2 2 0 1 1 0-4h.11A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6h.05a1.7 1.7 0 0 0 1-1.56V3a2 2 0 1 1 4 0v.11a1.7 1.7 0 0 0 1 1.56 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9v.05a1.7 1.7 0 0 0 1.56 1H21a2 2 0 1 1 0 4h-.11a1.7 1.7 0 0 0-1.49 1z"
              stroke="currentColor"
              strokeWidth="1.4"
            />
          </svg>
          </button>
        </div>
      </header>

      {error && (
        <button type="button" className="alert alert-dismiss" onClick={() => setError(null)}>
          {error}
        </button>
      )}

      <div className="ride-scroll">
        <Roster
          riders={displayRoster}
          onAddRider={() => void addRider()}
          canAdd={role === 'host' && !roomId}
        />

        <MicStatus meter={meter} muted={muted} />

        <VoiceOverMusic
          mode={boost}
          onChange={(m) => {
            setBoost(m)
            engine.setVoiceBoost(m)
          }}
        />
      </div>

      <div className="dock">
        <div className="chips">
          <button type="button" className="chip" onClick={() => setSheet('devices')}>
            <span className="chip-icon">🎧</span>
            <span className="chip-text">
              <b>Output</b>
              <small>{outLabel}</small>
            </span>
          </button>
          <button type="button" className="chip" onClick={() => setSheet('devices')}>
            <span className="chip-icon">🎙</span>
            <span className="chip-text">
              <b>Mic</b>
              <small>{micLabel}</small>
            </span>
          </button>
        </div>
        <MuteButton muted={muted} onToggle={toggleMute} />
      </div>

      {/* invite sheet (host) */}
      <Sheet
        open={sheet === 'invite'}
        title="Invite a rider"
        subtitle="They scan this, then you scan their reply."
        onClose={() => setSheet(null)}
      >
        <div className="invite-qr">{offer ? <Qr text={offer} size={300} /> : <div className="qr-skeleton" />}</div>
        <p className="sheet-note">
          Keep this screen bright. The code is the whole handshake — no internet, no server.
        </p>
        <button type="button" className="btn-primary btn-wide" onClick={() => openScanner('answer')}>
          Scan their reply
        </button>
      </Sheet>

      {/* scanner sheets */}
      <Sheet open={sheet === 'scan-answer'} title="Scan the rider's reply" onClose={() => setSheet('invite')}>
        <Scanner onCode={(code) => void handleScan(code)} onError={setError} />
      </Sheet>
      <Sheet open={sheet === 'scan-offer'} title="Scan the host" onClose={() => setSheet(null)}>
        <Scanner onCode={(code) => void handleScan(code)} onError={setError} />
      </Sheet>

      {/* devices */}
      <Sheet open={sheet === 'devices'} title="Audio devices" subtitle="Paired in the phone's Bluetooth settings" onClose={() => setSheet(null)}>
        <label className="field">
          <span className="field-label">Helmet / earbuds (output)</span>
          <select value={outputId} onChange={(e) => void pickOutput(e.target.value)}>
            <option value="">System default</option>
            {outputs.map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `Output ${i + 1}`}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          <span className="field-label">Microphone</span>
          <select value={micId} onChange={(e) => void pickMic(e.target.value)}>
            <option value="">System default</option>
            {inputs.map((d, i) => (
              <option key={d.deviceId} value={d.deviceId}>
                {d.label || `Input ${i + 1}`}
              </option>
            ))}
          </select>
        </label>
        <p className="sheet-note">
          Chrome often keeps using the phone's own mic even with a headset connected. If riders say
          you sound distant, switch the mic here.
        </p>
        <Switch
          label="Hear yourself"
          hint="Routes your processed voice back to the output. Headphones only."
          checked={monitor}
          onChange={(v) => {
            setMonitor(v)
            engine.setMonitor(v)
          }}
        />
      </Sheet>

      {/* voice tuning */}
      <Sheet open={sheet === 'voice'} title="Voice" subtitle="Tune it in the helmet, at speed" onClose={() => setSheet(null)}>
        <Segmented
          label="Preset"
          value={preset}
          options={Object.entries(PRESETS).map(([k, p]) => ({ value: k as keyof typeof PRESETS, label: p.label }))}
          onChange={applyPreset}
        />
        <p className="sheet-note">{PRESETS[preset].note}</p>

        <Segmented
          label="Suppressor"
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

        <div className="sliders">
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
            format={(v) => v.toFixed(2)}
            onChange={(v) => updateParams({ windSensitivity: v })}
          />
          <Slider
            label="Presence (TWS)"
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
            label="Rumble high-pass"
            value={params.highpassHz}
            min={60}
            max={220}
            step={5}
            unit=" Hz"
            onChange={(v) => updateParams({ highpassHz: v })}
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
        </div>

        <Switch
          label="Hard gate"
          hint="Total silence between phrases, at the cost of clipped word onsets."
          checked={params.hardGate}
          onChange={(v) => updateParams({ hardGate: v })}
        />
        <Switch
          label="Echo cancellation"
          hint="Keep on. Earpieces feed back into the mic inside a helmet."
          checked={capture.echoCancellation}
          onChange={(v) => {
            setCapture({ ...capture, echoCancellation: v })
            setError('Restart the ride for capture changes to apply.')
          }}
        />

        <button type="button" className="btn-danger btn-wide" onClick={() => void leave()}>
          End ride
        </button>
      </Sheet>
    </div>
  )
}
