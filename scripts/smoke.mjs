/*
 * Single-page audio smoke test: build a host session and prove the graph runs.
 */
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'

const PORT = 4173
const LOCAL_URL = `http://localhost:${PORT}/`
const TARGET = process.env.TARGET_URL ?? LOCAL_URL

const server = process.env.TARGET_URL
  ? null
  : spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], { stdio: 'ignore' })

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(TARGET)
      if (res.ok) return
    } catch {
      /* keep waiting */
    }
    await sleep(300)
  }
  throw new Error('target never came up')
}

let exitCode = 0
try {
  await waitForServer()

  const browser = await chromium.launch({
    channel: 'chrome',
    headless: true,
    args: [
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  })
  const context = await browser.newContext({
    viewport: { width: 430, height: 932 },
    permissions: ['microphone', 'camera'],
  })
  const page = await context.newPage()

  const logs = []
  const assets = []
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`))
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`))
  page.on('response', (r) => {
    const u = r.url()
    if (/\/dsp\/|\/vad\//.test(u)) assets.push(`${r.status()} ${u.split('/').pop()}`)
    if (r.status() >= 400) logs.push(`[http ${r.status()}] ${u}`)
  })

  await page.goto(TARGET, { waitUntil: 'networkidle' })
  await page.getByRole('button', { name: /host a ride/i }).click()
  await page.locator('.live-pill').waitFor({ timeout: 30000 })
  await sleep(3500)

  const probe = await page.evaluate(async () => {
    const e = window.__ridecom
    const ctx = e?.ctx
    const track = e?.stream?.getAudioTracks?.()[0]

    // tone through the whole chain, measured after the denoiser
    let toneOutRms = null
    let toneMutedRms = null
    if (e?.gate && e?.analyserOut && ctx) {
      const an = e.analyserOut
      const osc = ctx.createOscillator()
      osc.type = 'sawtooth'
      osc.frequency.value = 220
      const g = ctx.createGain()
      g.gain.value = 0.25
      osc.connect(g)
      g.connect(e.gate)
      osc.start()
      await new Promise((r) => setTimeout(r, 700))
      const buf = new Float32Array(an.fftSize)
      an.getFloatTimeDomainData(buf)
      let acc = 0
      for (const v of buf) acc += v * v
      toneOutRms = Math.sqrt(acc / buf.length)

      e.setMuted(true)
      await new Promise((r) => setTimeout(r, 700))
      an.getFloatTimeDomainData(buf)
      acc = 0
      for (const v of buf) acc += v * v
      toneMutedRms = Math.sqrt(acc / buf.length)
      e.setMuted(false)
      osc.stop()
      g.disconnect()
    }

    // Speech boost: a quiet probe tone must come out louder in cut-through
    // mode than in flat mode, and the limiter must keep it below unity.
    let boostOff = null
    let boostStrong = null
    let boostPeak = null
    if (e?.programBus && e?.boostLimit && ctx) {
      const an2 = ctx.createAnalyser()
      an2.fftSize = 2048
      e.boostLimit.connect(an2)
      const osc2 = ctx.createOscillator()
      osc2.frequency.value = 700
      const g2 = ctx.createGain()
      g2.gain.value = 0.02
      osc2.connect(g2)
      g2.connect(e.programBus)
      osc2.start()
      const read = async () => {
        await new Promise((r) => setTimeout(r, 450))
        const b = new Float32Array(an2.fftSize)
        an2.getFloatTimeDomainData(b)
        let a2 = 0
        let pk = 0
        for (const v of b) {
          a2 += v * v
          pk = Math.max(pk, Math.abs(v))
        }
        return { rms: Math.sqrt(a2 / b.length), peak: pk }
      }
      e.setVoiceBoost('off')
      boostOff = (await read()).rms
      e.setVoiceBoost('strong')
      const strongRead = await read()
      boostStrong = strongRead.rms
      boostPeak = strongRead.peak
      osc2.stop()
      g2.disconnect()
      e.boostLimit.disconnect(an2)
    }

    return {
      ctxState: ctx?.state ?? null,
      ctxRate: ctx?.sampleRate ?? null,
      trackState: track?.readyState ?? null,
      vadReady: e?.vadReady ?? null,
      muted: e?.muted ?? null,
      toneOutRms,
      toneMutedRms,
      boostOff,
      boostStrong,
      boostPeak,
    }
  })

  const pill = await page.locator('.live-pill').innerText()
  const muteLabel = await page.locator('.mute-label').innerText()
  await page.screenshot({ path: 'smoke.png', fullPage: false })

  console.log('ride pill  :', pill.replace(/\s+/g, ' '))
  console.log('mute label :', muteLabel)
  console.log('probe      :', JSON.stringify(probe))
  console.log('assets     :', assets.join(', '))

  const problems = []
  if (probe.ctxState !== 'running') problems.push('audio context is not running')
  if (!probe.vadReady) problems.push('silero VAD did not load')
  if (!(probe.toneOutRms > 0)) problems.push('no audio through the chain')
  if (!(probe.toneMutedRms < (probe.toneOutRms ?? 1) * 0.2)) problems.push('mute did not attenuate')
  if (!(probe.boostStrong > probe.boostOff * 1.4)) problems.push('speech boost did not lift a quiet voice')
  if (!(probe.boostPeak < 0.99)) problems.push('limiter let the signal clip')

  const noisy = logs.filter((l) => /pageerror|\[http 4|\[error\]/i.test(l) && !/favicon/.test(l))
  if (noisy.length) {
    console.log('\nconsole problems:')
    for (const l of noisy) console.log(' ', l)
    exitCode = 1
  }
  if (problems.length) {
    console.log('\nFAILED:')
    for (const p of problems) console.log(' -', p)
    exitCode = 1
  } else {
    console.log('\nall checks passed')
  }

  await browser.close()
} catch (err) {
  console.error('SMOKE FAILED:', err.message)
  exitCode = 1
} finally {
  server?.kill('SIGTERM')
}

process.exit(exitCode)
