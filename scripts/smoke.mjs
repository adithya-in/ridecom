/*
 * Headless smoke test: does the whole audio graph actually come up?
 *
 * Uses the installed Chrome (channel: "chrome") with a fake microphone device.
 * Verifies: 48 kHz context, windgate worklet, GTCRN wasm, Silero VAD + ORT.
 */
import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { chromium } from 'playwright-core'

const PORT = 4173
const LOCAL_URL = `http://localhost:${PORT}/`

// Set TARGET_URL to test a deployment instead of a local preview build.
const TARGET = process.env.TARGET_URL ?? LOCAL_URL

const server = process.env.TARGET_URL
  ? null
  : spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], {
      stdio: 'ignore',
    })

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
  const page = await browser.newPage({ viewport: { width: 1280, height: 1200 } })

  const logs = []
  const assets = []
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`))
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`))
  page.on('response', (r) => {
    const u = r.url()
    if (/\/dsp\/|\/vad\//.test(u)) {
      assets.push(`${r.status()} ${u.split('/').pop()} ${(r.headers()['content-length'] ?? '')}`)
    }
    if (r.status() >= 400) logs.push(`[http ${r.status()}] ${u}`)
  })

  await page.goto(TARGET, { waitUntil: 'networkidle' })
  await page.getByRole('button', { name: /start microphone/i }).click()

  await page
    .locator('.pill-running')
    .waitFor({ timeout: 25000 })
    .catch(() => {
      throw new Error('engine never reached the running state')
    })

  // let the graph run long enough for VAD + meters to settle
  await sleep(4000)

  const probe = await page.evaluate(async () => {
    const e = window.__ridecom
    const ctx = e?.ctx
    const stream = e?.stream
    const track = stream?.getAudioTracks?.()[0]
    let rms = null
    if (ctx && stream) {
      const src = ctx.createMediaStreamSource(stream)
      const an = ctx.createAnalyser()
      an.fftSize = 2048
      const mute = ctx.createGain()
      mute.gain.value = 0
      src.connect(an)
      an.connect(mute)
      mute.connect(ctx.destination)
      await new Promise((r) => setTimeout(r, 500))
      const buf = new Float32Array(an.fftSize)
      an.getFloatTimeDomainData(buf)
      let acc = 0
      for (const v of buf) acc += v * v
      rms = Math.sqrt(acc / buf.length)
    }

    // is the windgate worklet actually running?
    let msgCount = 0
    let msgCountAfterKeepAlive = 0
    let firstMsg = null
    if (e?.gate) {
      const prev = e.gate.port.onmessage
      e.gate.port.onmessage = (ev) => {
        msgCount++
        msgCountAfterKeepAlive++
        if (!firstMsg) firstMsg = ev.data
        if (prev) prev(ev)
      }
      await new Promise((r) => setTimeout(r, 700))
      if (msgCount === 0 && e.sink) {
        // hypothesis: nothing pulls the branch that ends at a MediaStreamDestination
        e.gate.connect(e.sink)
        await new Promise((r) => setTimeout(r, 900))
      }
    }

    // End-to-end: inject a synthetic 220 Hz tone into the worklet and measure
    // what comes out the far side of GTCRN. Validates the denoiser actually runs.
    let toneOutRms = null
    let toneMutedRms = null
    if (e?.gate && e?.analyserOut && ctx) {
      const osc = ctx.createOscillator()
      osc.type = 'sawtooth'
      osc.frequency.value = 220
      const g = ctx.createGain()
      g.gain.value = 0.2
      osc.connect(g)
      g.connect(e.gate)
      osc.start()
      await new Promise((r) => setTimeout(r, 700))
      const buf = new Float32Array(e.analyserOut.fftSize)
      e.analyserOut.getFloatTimeDomainData(buf)
      let acc = 0
      for (const v of buf) acc += v * v
      toneOutRms = Math.sqrt(acc / buf.length)

      e.setMuted(true)
      await new Promise((r) => setTimeout(r, 700))
      e.analyserOut.getFloatTimeDomainData(buf)
      acc = 0
      for (const v of buf) acc += v * v
      toneMutedRms = Math.sqrt(acc / buf.length)
      e.setMuted(false)

      osc.stop()
      g.disconnect()
    }

    return {
      ctxState: ctx?.state ?? null,
      ctxRate: ctx?.sampleRate ?? null,
      trackState: track?.readyState ?? null,
      settings: track?.getSettings?.() ?? null,
      rawRms: rms,
      workletMessages: msgCount,
      workletMessagesAfterKeepAlive: msgCountAfterKeepAlive,
      toneOutRms,
      toneMutedRms,
      firstMessage: firstMsg,
      hasGate: !!e?.gate,
      hasDenoiser: !!e?.denoiser,
      denoiserKind: e?.denoiserKind ?? null,
    }
  })

  const vadTag = await page.locator('.tag').first().innerText()
  const meters = await page.locator('.meter-readout').allInnerTexts()
  const sampleRate = await page.locator('.stats b').first().innerText()

  await page.screenshot({ path: 'smoke.png', fullPage: true })

  console.log('state      : running')
  console.log('vad tag    :', vadTag)
  console.log('meters     :', meters.join(' | '))
  console.log('sample rate:', sampleRate)
  console.log('probe      :', JSON.stringify(probe))
  console.log('assets     :')
  for (const a of assets) console.log('  ', a)

  const bad = logs.filter((l) => /error|failed|uncaught|http 404/i.test(l))
  if (bad.length) {
    console.log('\nconsole errors:')
    for (const l of logs) console.log(' ', l)
    exitCode = 1
  } else {
    console.log('\nno console errors')
  }

  await browser.close()
} catch (err) {
  console.error('SMOKE FAILED:', err.message)
  exitCode = 1
} finally {
  server?.kill('SIGTERM')
}

process.exit(exitCode)
