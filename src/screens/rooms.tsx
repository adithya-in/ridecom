import type { RoomAnnouncement } from '../rtc/relay'

export function Rooms({
  rooms,
  status,
  onJoin,
  onUseQr,
  onCancel,
}: {
  rooms: RoomAnnouncement[]
  status: 'connecting' | 'ready' | 'offline'
  onJoin: (room: RoomAnnouncement) => void
  onUseQr: () => void
  onCancel: () => void
}) {
  return (
    <div className="rooms-screen">
      <header className="link-head">
        <button type="button" className="text-btn back" onClick={onCancel}>
          ← Back
        </button>
        <h1>Rides nearby</h1>
        <p>Anyone hosting on this hotspot shows up here. Tap to join.</p>
      </header>

      {status === 'connecting' && (
        <div className="rooms-list">
          {[0, 1].map((i) => (
            <div key={i} className="room-skeleton" />
          ))}
          <p className="rooms-hint">Looking for rides…</p>
        </div>
      )}

      {status === 'ready' && rooms.length === 0 && (
        <div className="rooms-empty">
          <span className="rooms-empty-icon">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="12" r="2.4" stroke="currentColor" strokeWidth="1.7" />
              <circle cx="12" cy="12" r="6" stroke="currentColor" strokeWidth="1.7" opacity="0.55" />
              <circle cx="12" cy="12" r="9.2" stroke="currentColor" strokeWidth="1.7" opacity="0.28" />
            </svg>
          </span>
          <p>
            <b>No rides yet</b>
            <small>Ask the host to tap “Host a ride”. This list updates by itself.</small>
          </p>
        </div>
      )}

      {status === 'ready' && rooms.length > 0 && (
        <ul className="rooms-list">
          {rooms.map((room) => (
            <li key={room.id}>
              <button type="button" className="room-card" onClick={() => onJoin(room)}>
                <span className="avatar avatar-live">{(room.host || 'R').slice(0, 1).toUpperCase()}</span>
                <span className="room-text">
                  <span className="room-name">{room.host}’s ride</span>
                  <span className="room-sub">
                    {room.riders} {room.riders === 1 ? 'rider' : 'riders'} on this hotspot
                  </span>
                </span>
                <span className="room-join">Join</span>
              </button>
            </li>
          ))}
        </ul>
      )}

      {status === 'offline' && (
        <div className="rooms-empty">
          <span className="rooms-empty-icon">⚠</span>
          <p>
            <b>No internet on this hotspot</b>
            <small>
              Rooms need a shared connection to find each other. Without one, pair with a QR code —
              it needs no network at all.
            </small>
          </p>
        </div>
      )}

      <button type="button" className="text-btn" onClick={onUseQr}>
        Join with a QR code instead
      </button>
    </div>
  )
}
