/*
 * Two-tab audio end-to-end.
 *
 * Host and rider connect through the real session, a 440 Hz test tone is fed
 * into the host's microphone path, and the rider captures the received PCM.
 * Prints RMS and how much energy lands on 440 Hz at every node, so a dead link
 * is located rather than guessed at.
 *
 *   node scripts/audio-e2e.mjs          # headless
 *   node scripts/audio-e2e.mjs --headed # real audio stack
 */
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'

const HEADED = process.argv.includes('--headed')
const PORT = 4196
const LOCAL_URL = `http://localhost:${PORT}/`
const TARGET = process.env.TARGET_URL ?? LOCAL_URL

const server = process.env.TARGET_URL
  ? null
  : spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], { stdio: 'ignore' })

for (let i = 0; i < 60; i++) {
  try {
    if ((await fetch(TARGET)).ok) break
  } catch {
    /* wait */
  }
  await sleep(300)
}

const browser = await chromium.launch({
  channel: 'chrome',
  headless: !HEADED,
  args: [
    '--use-fake-device-for-media-stream',
    '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required',
  ],
})

const makePage = async (label) => {
  const page = await browser.newPage({
    viewport: { width: 430, height: 932 },
    permissions: ['microphone', 'camera'],
  })
  page.on('pageerror', (e) => console.log(`[${label} pageerror]`, e.message))
  await page.goto(TARGET, { waitUntil: 'networkidle' })
  await page.getByPlaceholder('Rider').fill(label)
  return page
}

/** Analyse a Float32Array: rms, peak and the share of energy at `f`. */
const analyseSrc = `
  (buf, sr, f) => {
    let energy = 0, peak = 0
    for (const v of buf) { energy += v * v; peak = Math.max(peak, Math.abs(v)) }
    const rms = Math.sqrt(energy / buf.length)
    // Goertzel at the probe frequency
    const w = 2 * Math.PI * f / sr
    const coeff = 2 * Math.cos(w)
    let s0 = 0, s1 = 0, s2 = 0
    for (let i = 0; i < buf.length; i++) {
      s0 = buf[i] + coeff * s1 - s2
      s2 = s1; s1 = s0
    }
    const power = s1 * s1 + s2 * s2 - coeff * s1 * s2
    return { rms, peak, toneShare: power / (energy * buf.length + 1e-12) }
  }
`

const host = await makePage('Adithya')
await host.getByRole('button', { name: /host a ride/i }).click()
await host.locator('.live-pill').waitFor({ timeout: 30000 })

const rider = await makePage('Meera')
await rider.getByRole('button', { name: /join a ride/i }).click()
const card = rider.locator('.room-card').first()
await card.waitFor({ timeout: 30000 })
await card.click()

await host.locator('.rider').nth(1).waitFor({ timeout: 40000 })
console.log('connected: both rosters show 2')

// Let the DSP out of the way: the probe is a steady tone, exactly what a
// suppressor is built to remove.
await host.evaluate(async () => {
  const e = window.__ridecom
  e.setDenoiser('none')
  e.updateParams({ gateFloorDb: 0, shelfDepthDb: 0, windSensitivity: 0, hardGate: false })
  await new Promise((r) => setTimeout(r, 600))
})

// Probe tone into the host's mic path, at roughly speech level.
await host.evaluate(async () => {
  const e = window.__ridecom
  const ctx = e.ctx
  const osc = ctx.createOscillator()
  osc.type = 'sine'
  osc.frequency.value = 440
  const g = ctx.createGain()
  g.gain.value = 0.25
  osc.connect(g)
  g.connect(e.gate)
  osc.start()
  window.__osc = osc
  window.__tone = g
})

await sleep(1500)

const capture = async (page, tap, freq = 440, seconds = 2) => {
  return await page.evaluate(
    async ({ tap, freq, seconds, analyseSrc }) => {
      const analyse = eval(analyseSrc)
      const e = window.__ridecom
      const ctx = e.ctx
      let node
      if (tap === 'gate') node = e.gate
      else if (tap === 'programBus') node = e.programBus
      else if (tap === 'boost') node = e.boostLimit
      else if (tap === 'remote') {
        const p = window.__ridecomSession?.rider?.pc ?? [...(window.__ridecomSession?.peers?.values() ?? [])][0]?.pc
        const recv = p?.getReceivers?.()[0]
        if (!recv?.track) return { error: 'no receiver track' }
        node = ctx.createMediaStreamSource(new MediaStream([recv.track]))
      }
      if (!node) return { error: 'no node ' + tap }

      const sp = ctx.createScriptProcessor(2048, 1, 1)
      const chunks = []
      sp.onaudioprocess = (ev) => {
        chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)))
      }
      node.connect(sp)
      sp.connect(ctx.destination)
      await new Promise((r) => setTimeout(r, seconds * 1000))
      try {
        node.disconnect(sp)
      } catch {}
      sp.disconnect()

      const total = chunks.length * 2048
      const buf = new Float32Array(total)
      let off = 0
      for (const c of chunks) {
        buf.set(c, off)
        off += c.length
      }
      return { frames: chunks.length, ...analyse(buf, ctx.sampleRate, freq) }
    },
    { tap, freq, seconds, analyseSrc },
  )
}

await rider.evaluate(async () => {
  const e = window.__ridecom
  e.setDenoiser('none')
  e.updateParams({ gateFloorDb: 0, shelfDepthDb: 0, windSensitivity: 0, hardGate: false })
  await new Promise((r) => setTimeout(r, 600))
  const osc = e.ctx.createOscillator()
  osc.type = 'sine'
  osc.frequency.value = 880
  const g = e.ctx.createGain()
  g.gain.value = 0.25
  osc.connect(g)
  g.connect(e.gate)
  osc.start()
})
await sleep(1200)

const report = {}
report['host mic (440)'] = await capture(host, 'gate', 440, 1.5)
report['rider recv (440)'] = await capture(rider, 'remote', 440, 2)
report['rider boost (440)'] = await capture(rider, 'boost', 440, 2)
report['rider mic (880)'] = await capture(rider, 'gate', 880, 1.5)
report['host recv (880)'] = await capture(host, 'remote', 880, 2)

const diag = await rider.evaluate(async () => {
  const p = window.__ridecomSession.rider.pc
  const out = { transceivers: [], receivers: [], inbound: null, track: null }
  for (const t of p.getTransceivers()) {
    out.transceivers.push({ dir: t.direction, cur: t.currentDirection, mid: t.mid })
  }
  for (const r of p.getReceivers()) {
    out.receivers.push({ kind: r.track?.kind, state: r.track?.readyState, muted: r.track?.muted })
  }
  const s = await p.getStats()
  s.forEach((r) => {
    if (r.type === 'inbound-rtp' && r.kind === 'audio') {
      out.inbound = {
        level: r.audioLevel,
        energy: r.totalAudioEnergy,
        packets: r.packetsReceived,
        lost: r.packetsLost,
        jitter: r.jitter,
        codec: r.codecId,
        jbDelay: r.jitterBufferDelay,
        jbEmitted: r.jitterBufferEmittedCount,
      }
    }
    if (r.type === 'track') out.track = { muted: r.muted, remoteSource: r.remoteSource }
    if (r.type === 'codec') out.codec = r.mimeType
  })
  return out
})
console.log('rider diag  :', JSON.stringify(diag))

const stats = await host.evaluate(async () => {
  const p = [...window.__ridecomSession.peers.values()][0]
  const s = await p.pc.getStats()
  let src = null
  let out = null
  s.forEach((r) => {
    if (r.type === 'media-source') src = { level: r.audioLevel, energy: r.totalAudioEnergy }
    if (r.type === 'outbound-rtp') out = { packets: r.packetsSent, bytes: r.bytesSent }
  })
  return { src, out, outEl: { paused: window.__ridecom.outEl.paused, volume: window.__ridecom.outEl.volume } }
})

console.log('\nnode                    frames   rms      peak     tone@440')
for (const [k, v] of Object.entries(report)) {
  if (v.error) {
    console.log(`${k.padEnd(22)}  ${v.error}`)
    continue
  }
  console.log(
    `${k.padEnd(22)}  ${String(v.frames).padStart(5)}   ${v.rms.toFixed(5)}  ${v.peak.toFixed(4)}  ${(v.toneShare * 100).toFixed(1)}%`,
  )
}
console.log('\nhost webrtc :', JSON.stringify(stats))

const bothWays =
  (report['rider boost (440)']?.rms > 0.01) && (report['host recv (880)']?.rms > 0.01)
console.log(
  bothWays ? '\nAUDIO WORKS BOTH WAYS' : '\nAUDIO BROKEN',
  '| rider<-host', report['rider boost (440)']?.rms?.toFixed(4),
  '| host<-rider', report['host recv (880)']?.rms?.toFixed(4),
)
const ok = bothWays

await browser.close()
server?.kill('SIGTERM')
process.exit(ok ? 0 : 1)
