import { VOICE_BOOST_OPTIONS, type MeterFrame, type VoiceBoostMode } from '../audio/engine'
import type { RosterEntry } from '../rtc/session'

export function MicIcon({ off = false, size = 22 }: { off?: boolean; size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" aria-hidden="true">
      <rect x="9" y="3" width="6" height="10" rx="3" stroke="currentColor" strokeWidth="1.7" />
      <path
        d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
      {off && <path d="M4 4l16 16" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />}
    </svg>
  )
}

export function Roster({
  riders,
  onAddRider,
  canAdd,
}: {
  riders: RosterEntry[]
  onAddRider: () => void
  canAdd: boolean
}) {
  return (
    <section className="roster" aria-label="Riders">
      <header className="section-head">
        <h2>Riders</h2>
        <span className="section-count">{riders.length}</span>
      </header>

      <ul className="roster-list">
        {riders.map((r) => {
          const speaking = r.speaking && !r.muted
          return (
            <li key={r.id} className={`rider ${speaking ? 'is-speaking' : ''}`}>
              <span className={`avatar ${speaking ? 'avatar-live' : ''}`}>
                {(r.name || 'R').slice(0, 1).toUpperCase()}
                {speaking && <span className="pulse" aria-hidden="true" />}
              </span>
              <span className="rider-text">
                <span className="rider-name">
                  {r.name || 'Rider'}
                  {r.self && <em className="you">you</em>}
                </span>
                <span className="rider-state">
                  {r.status !== 'connected'
                    ? 'connecting…'
                    : r.muted
                      ? 'muted'
                      : speaking
                        ? 'talking'
                        : 'listening'}
                </span>
              </span>
              <span className={`rider-mic ${r.muted ? 'is-muted' : ''}`}>
                <MicIcon off={r.muted} size={18} />
              </span>
            </li>
          )
        })}

        {canAdd && (
          <li>
            <button type="button" className="add-rider" onClick={onAddRider}>
              <span className="add-plus">+</span>
              Add a rider
            </button>
          </li>
        )}
      </ul>
    </section>
  )
}

const LEDS = 28
const lvl = (db: number) => Math.max(0, Math.min(1, (db + 58) / 58))

export function MicStatus({ meter, muted }: { meter: MeterFrame; muted: boolean }) {
  const lit = Math.round(lvl(meter.rms) * LEDS)
  const wind = Math.round(meter.wind * 100)
  return (
    <section className={`mic-card ${muted ? 'is-muted' : ''}`} aria-label="Your microphone">
      <header className="section-head">
        <h2>Your mic</h2>
        <span className={`mic-state ${muted ? 'off' : meter.speaking ? 'talking' : 'on'}`}>
          {muted ? 'muted' : meter.speaking ? 'talking' : 'live'}
        </span>
      </header>
      <div className="leds" aria-hidden="true">
        {Array.from({ length: LEDS }, (_, i) => (
          <span
            key={i}
            className={
              i < lit ? (i > LEDS - 4 ? 'led red' : i > LEDS - 8 ? 'led amber' : 'led on') : 'led'
            }
          />
        ))}
      </div>
      <div className="mic-meta">
        <span>{Math.round(meter.rms)} dB</span>
        <span className={wind > 25 ? 'warn' : ''}>{wind > 25 ? `wind ${wind}%` : 'wind clear'}</span>
        <span>{muted ? 'not transmitting' : 'transmitting'}</span>
      </div>
    </section>
  )
}

export function MuteButton({ muted, onToggle }: { muted: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      className={`mute ${muted ? 'is-muted' : 'is-live'}`}
      onClick={onToggle}
      aria-pressed={muted}
      aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
    >
      <span className="mute-ring" aria-hidden="true" />
      <MicIcon off={muted} size={30} />
      <span className="mute-label">{muted ? 'Muted' : 'Live'}</span>
      <span className="mute-hint">{muted ? 'tap to speak' : 'tap to mute'}</span>
    </button>
  )
}

export function VoiceOverMusic({
  mode,
  onChange,
}: {
  mode: VoiceBoostMode
  onChange: (m: VoiceBoostMode) => void
}) {
  const active = VOICE_BOOST_OPTIONS.find((o) => o.value === mode) ?? VOICE_BOOST_OPTIONS[1]
  return (
    <section className="voice-card" aria-label="Voice over music">
      <header className="section-head">
        <h2>Voice over music</h2>
        <span className={`boost-pill ${mode === 'off' ? '' : 'on'}`}>
          {mode === 'off' ? 'flat' : 'boosted'}
        </span>
      </header>

      <div className="segmented segmented-block" role="radiogroup" aria-label="Speech boost">
        {VOICE_BOOST_OPTIONS.map((o) => (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={mode === o.value}
            className={mode === o.value ? 'is-active' : ''}
            onClick={() => onChange(o.value)}
          >
            {o.label}
          </button>
        ))}
      </div>

      <p className="voice-note">{active.note}</p>
      <p className="voice-fineprint">
        Your music keeps playing from its own app. A web app cannot duck another app — only a
        native app can ask Android for ducking focus — so this makes voices cut through instead.
      </p>
    </section>
  )
}
