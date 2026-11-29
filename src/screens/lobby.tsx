export function Lobby({
  name,
  onName,
  onHost,
  onJoin,
  onSolo,
  busy,
  error,
}: {
  name: string
  onName: (v: string) => void
  onHost: () => void
  onJoin: () => void
  onSolo: () => void
  busy: boolean
  error: string | null
}) {
  return (
    <div className="lobby">
      <header className="lobby-head">
        <span className="mark" aria-hidden="true">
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
        <h1>RideCom</h1>
        <p>Helmet intercom over the hotspot. No data needed.</p>
      </header>

      <label className="name-field">
        <span>Your name</span>
        <input
          value={name}
          onChange={(e) => onName(e.target.value.slice(0, 20))}
          placeholder="Rider"
          autoComplete="nickname"
          enterKeyHint="done"
        />
      </label>

      {error && <p className="alert">{error}</p>}

      <div className="lobby-actions">
        <button type="button" className="big-btn big-primary" onClick={onHost} disabled={busy}>
          <span className="big-icon">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="12" r="2.4" stroke="currentColor" strokeWidth="1.7" />
              <circle cx="12" cy="12" r="6" stroke="currentColor" strokeWidth="1.7" opacity="0.6" />
              <circle cx="12" cy="12" r="9.2" stroke="currentColor" strokeWidth="1.7" opacity="0.3" />
            </svg>
          </span>
          <span>
            <b>Host a ride</b>
            <small>Your phone becomes the hotspot and the hub</small>
          </span>
        </button>

        <button type="button" className="big-btn" onClick={onJoin} disabled={busy}>
          <span className="big-icon">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <rect x="4" y="4" width="6" height="6" rx="1.4" stroke="currentColor" strokeWidth="1.7" />
              <rect x="14" y="4" width="6" height="6" rx="1.4" stroke="currentColor" strokeWidth="1.7" />
              <rect x="4" y="14" width="6" height="6" rx="1.4" stroke="currentColor" strokeWidth="1.7" />
              <path d="M14 14h3v3h3v3h-6v-6z" stroke="currentColor" strokeWidth="1.7" />
            </svg>
          </span>
          <span>
            <b>Join a ride</b>
            <small>Connect to the host's Wi-Fi, then scan their code</small>
          </span>
        </button>
      </div>

      <button type="button" className="text-btn" onClick={onSolo} disabled={busy}>
        Ride solo — test your mic and levels
      </button>

      <footer className="lobby-foot">
        <p>
          Pair your helmet or earbuds in the phone's Bluetooth settings first. A web app can't open
          the headset's link — the OS does that, and this app takes whatever mic it exposes.
        </p>
      </footer>
    </div>
  )
}
