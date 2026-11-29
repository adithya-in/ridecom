import { useEffect, useRef } from 'react'
import type { MeterHistory } from '../audio/history'

function setupCanvas(canvas: HTMLCanvasElement) {
  const dpr = window.devicePixelRatio || 1
  const rect = canvas.getBoundingClientRect()
  const w = Math.max(1, Math.floor(rect.width))
  const h = Math.max(1, Math.floor(rect.height))
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr
    canvas.height = h * dpr
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  return { ctx, w, h }
}

const F_MIN = 60
const F_MAX = 8000
const BANDS = 56

export function Spectrum({
  input,
  output,
  running,
}: {
  input: AnalyserNode | null
  output: AnalyserNode | null
  running: boolean
}) {
  const ref = useRef<HTMLCanvasElement | null>(null)
  const inArr = useRef<Uint8Array<ArrayBuffer> | null>(null)
  const outArr = useRef<Uint8Array<ArrayBuffer> | null>(null)

  useEffect(() => {
    let raf = 0
    const draw = () => {
      raf = requestAnimationFrame(draw)
      const canvas = ref.current
      if (!canvas) return
      const s = setupCanvas(canvas)
      if (!s) return
      const { ctx, w, h } = s

      ctx.clearRect(0, 0, w, h)

      const sr = output?.context.sampleRate ?? 48000
      const binCount = output?.frequencyBinCount ?? 512
      if (!outArr.current || outArr.current.length !== binCount) {
        outArr.current = new Uint8Array(binCount)
      }
      if (!inArr.current || inArr.current.length !== binCount) {
        inArr.current = new Uint8Array(binCount)
      }

      if (output) output.getByteFrequencyData(outArr.current)
      if (input) input.getByteFrequencyData(inArr.current)
      if (!running) {
        outArr.current.fill(0)
        if (inArr.current) inArr.current.fill(0)
      }

      const pad = 14
      const plotH = h - pad
      const ratio = F_MAX / F_MIN
      const binHz = sr / 2 / binCount

      for (let i = 0; i < BANDS; i++) {
        const f0 = F_MIN * Math.pow(ratio, i / BANDS)
        const f1 = F_MIN * Math.pow(ratio, (i + 1) / BANDS)
        const k0 = Math.max(1, Math.floor(f0 / binHz))
        const k1 = Math.max(k0 + 1, Math.floor(f1 / binHz))
        let vOut = 0
        let vIn = 0
        for (let k = k0; k < k1 && k < binCount; k++) {
          if (outArr.current![k] > vOut) vOut = outArr.current![k]
          if (inArr.current![k] > vIn) vIn = inArr.current![k]
        }
        const x = (i / BANDS) * w
        const bw = w / BANDS - 1.5

        const hIn = (vIn / 255) * plotH
        ctx.fillStyle = 'rgba(255,255,255,0.10)'
        ctx.fillRect(x, h - pad - hIn, bw, hIn)

        const hOut = (vOut / 255) * plotH
        const grad = ctx.createLinearGradient(0, h - pad - hOut, 0, h - pad)
        grad.addColorStop(0, 'rgba(255,122,26,0.95)')
        grad.addColorStop(1, 'rgba(255,60,0,0.35)')
        ctx.fillStyle = grad
        ctx.fillRect(x, h - pad - hOut, bw, hOut)
      }

      ctx.fillStyle = 'rgba(255,255,255,0.28)'
      ctx.font = '9px ui-monospace, monospace'
      ctx.textBaseline = 'bottom'
      for (const f of [60, 300, 1000, 3000, 8000]) {
        const x = (Math.log(f / F_MIN) / Math.log(ratio)) * w
        ctx.fillRect(x, 0, 1, pad - 6)
        ctx.fillText(f >= 1000 ? `${f / 1000}k` : `${f}`, Math.min(x + 2, w - 18), h - 1)
      }
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [input, output, running])

  return <canvas ref={ref} className="spectrum" />
}

const WINDOW_MS = 12000

export function Timeline({ history }: { history: MeterHistory }) {
  const ref = useRef<HTMLCanvasElement | null>(null)

  useEffect(() => {
    let raf = 0
    const draw = () => {
      raf = requestAnimationFrame(draw)
      const canvas = ref.current
      if (!canvas) return
      const s = setupCanvas(canvas)
      if (!s) return
      const { ctx, w, h } = s
      ctx.clearRect(0, 0, w, h)

      const items = history.snapshot()
      const now = performance.now()
      const lane = h / 3

      // lane backgrounds
      for (let i = 0; i < 3; i++) {
        ctx.fillStyle = i % 2 ? 'rgba(255,255,255,0.015)' : 'rgba(255,255,255,0.03)'
        ctx.fillRect(0, i * lane, w, lane)
      }

      const xOf = (t: number) => w - ((now - t) / WINDOW_MS) * w

      const drawLane = (
        idx: number,
        value: (s0: (typeof items)[number]) => number,
        color: string,
        baseline = true,
      ) => {
        const top = idx * lane
        ctx.beginPath()
        ctx.strokeStyle = color
        ctx.lineWidth = 1.5
        let started = false
        for (const it of items) {
          const x = xOf(it.t)
          if (x < -4 || x > w + 4) continue
          const v = Math.max(0, Math.min(1, value(it)))
          const y = top + lane - 3 - v * (lane - 6)
          if (!started) {
            ctx.moveTo(x, y)
            started = true
          } else {
            ctx.lineTo(x, y)
          }
        }
        ctx.stroke()
        if (baseline) {
          ctx.strokeStyle = 'rgba(255,255,255,0.08)'
          ctx.lineWidth = 1
          ctx.beginPath()
          ctx.moveTo(0, top + lane - 0.5)
          ctx.lineTo(w, top + lane - 0.5)
          ctx.stroke()
        }
      }

      // RMS (-60..0 dBFS -> 0..1)
      drawLane(0, (it) => (it.rms + 60) / 60, 'rgba(120,200,255,0.85)')
      // Wind score
      drawLane(1, (it) => it.wind, 'rgba(255,180,60,0.9)')
      // VAD probability
      drawLane(2, (it) => it.vad, 'rgba(80,230,150,0.9)')

      ctx.fillStyle = 'rgba(255,255,255,0.45)'
      ctx.font = '9px ui-monospace, monospace'
      ctx.textBaseline = 'top'
      ctx.fillText('LEVEL dBFS', 6, 3)
      ctx.fillText('WIND', 6, lane + 3)
      ctx.fillText('SPEECH', 6, lane * 2 + 3)
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [history])

  return <canvas ref={ref} className="timeline" />
}
