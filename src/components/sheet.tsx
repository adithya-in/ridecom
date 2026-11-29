import { useEffect, useRef, useState, type ReactNode } from 'react'
import jsQR from 'jsqr'
import QRCode from 'qrcode'

export function Sheet({
  open,
  title,
  subtitle,
  onClose,
  children,
}: {
  open: boolean
  title: string
  subtitle?: string
  onClose: () => void
  children: ReactNode
}) {
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null
  return (
    <div className="sheet-root" role="dialog" aria-modal="true" aria-label={title}>
      <button type="button" className="sheet-backdrop" aria-label="Close" onClick={onClose} />
      <div className="sheet">
        <div className="sheet-grabber" aria-hidden="true" />
        <header className="sheet-head">
          <div>
            <h2>{title}</h2>
            {subtitle && <p>{subtitle}</p>}
          </div>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
            <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M7 7l10 10M17 7L7 17" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
            </svg>
          </button>
        </header>
        <div className="sheet-body">{children}</div>
      </div>
    </div>
  )
}

export function Qr({ text, size = 300 }: { text: string; size?: number }) {
  const [url, setUrl] = useState<string>('')
  useEffect(() => {
    let alive = true
    QRCode.toDataURL(text, {
      errorCorrectionLevel: 'L',
      margin: 1,
      width: 900,
      color: { dark: '#050506', light: '#ffffff' },
    })
      .then((u) => {
        if (alive) setUrl(u)
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [text])

  if (!url) return <div className="qr qr-blank" style={{ width: size, height: size }} />
  return <img className="qr" src={url} width={size} height={size} alt="Pairing code" />
}

interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<{ rawValue: string }[]>
}
type BarcodeDetectorCtor = new (opts: { formats: string[] }) => BarcodeDetectorLike

/**
 * Camera scanner. Chrome on Android has BarcodeDetector; everywhere else falls
 * back to jsQR on a canvas grab, so iOS Safari still works at a lower frame rate.
 */
export function Scanner({
  onCode,
  onError,
}: {
  onCode: (code: string) => void
  onError?: (message: string) => void
}) {
  const videoRef = useRef<HTMLVideoElement | null>(null)
  const [error, setError] = useState<string | null>(null)
  const doneRef = useRef(false)
  const cbRef = useRef(onCode)
  cbRef.current = onCode

  useEffect(() => {
    let stream: MediaStream | null = null
    let raf = 0
    let lastScan = 0
    const canvas = document.createElement('canvas')

    const fail = (message: string) => {
      setError(message)
      onError?.(message)
    }

    const tick = async (detector: BarcodeDetectorLike | null) => {
      raf = requestAnimationFrame(() => void tick(detector))
      const video = videoRef.current
      if (!video || doneRef.current || video.readyState < 2) return
      const now = performance.now()
      if (now - lastScan < 180) return
      lastScan = now

      try {
        let value: string | null = null
        if (detector) {
          const found = await detector.detect(video)
          value = found[0]?.rawValue ?? null
        } else {
          canvas.width = video.videoWidth
          canvas.height = video.videoHeight
          const ctx = canvas.getContext('2d', { willReadFrequently: true })
          if (!ctx) return
          ctx.drawImage(video, 0, 0)
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
          value = jsQR(img.data, img.width, img.height)?.data ?? null
        }
        if (value) {
          doneRef.current = true
          cbRef.current(value)
        }
      } catch {
        /* transient decode failure */
      }
    }

    void (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        })
        const video = videoRef.current
        if (!video) return
        video.srcObject = stream
        await video.play()
        const Ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector
        const detector = Ctor ? new Ctor({ formats: ['qr_code'] }) : null
        void tick(detector)
      } catch (err) {
        fail(err instanceof Error ? err.message : 'Camera unavailable')
      }
    })()

    return () => {
      cancelAnimationFrame(raf)
      stream?.getTracks().forEach((t) => t.stop())
    }
  }, [onError])

  return (
    <div className="scanner">
      <video ref={videoRef} muted playsInline className="scanner-video" />
      <div className="scanner-frame" aria-hidden="true" />
      {error && <p className="scanner-error">{error}</p>}
    </div>
  )
}
