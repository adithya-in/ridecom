import { useState } from 'react'
import { Qr } from '../components/sheet'

export function CodePaste({ onCode, label }: { onCode: (c: string) => void; label: string }) {
  const [value, setValue] = useState('')
  return (
    <details className="paste">
      <summary>{label}</summary>
      <div className="paste-body">
        <textarea
          value={value}
          onChange={(e) => setValue(e.target.value)}
          rows={3}
          placeholder="Paste code…"
          spellCheck={false}
        />
        <button type="button" className="btn-ghost" onClick={() => onCode(value)} disabled={!value.trim()}>
          Use code
        </button>
      </div>
    </details>
  )
}

export function JoinLink({
  answer,
  status,
  busy,
  onScan,
  onCancel,
  onPasteOffer,
}: {
  answer: string | null
  status: string
  busy: boolean
  onScan: () => void
  onCancel: () => void
  onPasteOffer: (code: string) => void
}) {
  return (
    <div className="link-screen">
      <header className="link-head">
        <button type="button" className="text-btn back" onClick={onCancel}>
          ← Cancel
        </button>
        <h1>{answer ? 'Show this to the host' : 'Scan the host'}</h1>
        <p>
          {answer
            ? 'The host scans this once. Keep the screen bright.'
            : "Point the camera at the host's code."}
        </p>
      </header>

      {answer ? (
        <>
          <div className="qr-wrap">
            <Qr text={answer} size={280} />
          </div>
          <div className="link-status">
            <span className="spinner" aria-hidden="true" />
            {status}
          </div>
        </>
      ) : (
        <>
          <button type="button" className="big-btn big-primary" onClick={onScan} disabled={busy}>
            <span className="big-icon">
              <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <path d="M4 8V5h3M20 8V5h-3M4 16v3h3M20 16v3h-3" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                <path d="M3 12h18" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" opacity="0.7" />
              </svg>
            </span>
            <span>
              <b>Open camera</b>
              <small>{status}</small>
            </span>
          </button>
          <CodePaste label="Paste the host's code instead" onCode={onPasteOffer} />
        </>
      )}
    </div>
  )
}
