import type { MeterFrame } from '../audio/engine'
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

export interface MusicView {
  track: string | null
  playing: boolean
  volume: number
  count: number
}

export function NowPlaying({
  music,
  ducked,
  duckEnabled,
  duckAmount,
  onToggle,
  onPrev,
  onNext,
  onVolume,
  onAdd,
  onDuckEnabled,
  onDuckAmount,
}: {
  music: MusicView
  ducked: boolean
  duckEnabled: boolean
  duckAmount: number
  onToggle: () => void
  onPrev: () => void
  onNext: () => void
  onVolume: (v: number) => void
  onAdd: (files: FileList) => void
  onDuckEnabled: (v: boolean) => void
  onDuckAmount: (v: number) => void
}) {
  const empty = music.count === 0
  return (
    <section className={`now-playing ${ducked ? 'is-ducked' : ''}`} aria-label="Music">
      <header className="section-head">
        <h2>Music</h2>
        {!empty && (
          <span className={`duck-pill ${ducked ? 'on' : ''}`}>
            {ducked ? 'ducked' : duckEnabled ? 'auto-duck' : 'fixed'}
          </span>
        )}
      </header>

      {empty ? (
        <label className="music-empty">
          <input
            type="file"
            accept="audio/*"
            multiple
            onChange={(e) => e.target.files && onAdd(e.target.files)}
          />
          <span className="music-empty-icon">♪</span>
          <span>
            <b>Add music</b>
            <small>Pick songs from this phone. They play through the helmet and duck automatically.</small>
          </span>
        </label>
      ) : (
        <>
          <div className="np-main">
            <div className="np-meta">
              <span className="np-track" title={music.track ?? ''}>
                {music.track}
              </span>
              <span className="np-sub">
                {music.count > 1 ? `${music.count} tracks` : '1 track'}
                {music.playing ? ' · playing' : ' · paused'}
              </span>
            </div>
            <div className="np-controls">
              <button type="button" className="icon-btn" onClick={onPrev} aria-label="Previous track">
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M7 6v12M18 6l-8 6 8 6V6z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
                </svg>
              </button>
              <button
                type="button"
                className="play-btn"
                onClick={onToggle}
                aria-label={music.playing ? 'Pause' : 'Play'}
              >
                {music.playing ? (
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <rect x="7" y="5" width="3.5" height="14" rx="1" />
                    <rect x="13.5" y="5" width="3.5" height="14" rx="1" />
                  </svg>
                ) : (
                  <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                    <path d="M8 5.5v13l11-6.5-11-6.5z" />
                  </svg>
                )}
              </button>
              <button type="button" className="icon-btn" onClick={onNext} aria-label="Next track">
                <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <path d="M17 6v12M6 6l8 6-8 6V6z" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" />
                </svg>
              </button>
            </div>
          </div>

          <div className="np-slider">
            <span className="np-slider-label">Volume</span>
            <input
              type="range"
              min={0}
              max={1}
              step={0.01}
              value={music.volume}
              onChange={(e) => onVolume(Number(e.target.value))}
              aria-label="Music volume"
            />
          </div>

          <div className="duck-row">
            <label className="duck-toggle">
              <input
                type="checkbox"
                checked={duckEnabled}
                onChange={(e) => onDuckEnabled(e.target.checked)}
              />
              <span className="duck-switch" aria-hidden="true" />
              <span>Duck while talking</span>
            </label>
            <span className="duck-amount">{Math.round(duckAmount * 100)}%</span>
          </div>
          <input
            className="duck-slider"
            type="range"
            min={0}
            max={0.95}
            step={0.05}
            value={duckAmount}
            disabled={!duckEnabled}
            onChange={(e) => onDuckAmount(Number(e.target.value))}
            aria-label="How far music drops while someone talks"
          />
        </>
      )}
    </section>
  )
}
