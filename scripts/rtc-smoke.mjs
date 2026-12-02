/*
 * Two-page end-to-end ride test: host + rider over the real WebRTC session.
 *
 * Skips the QR cameras (there is no second device here) but exercises the real
 * offer/answer, the star mix, the data channel roster, mute propagation, and
 * that the host's mix reaches WebRTC with real audio energy.
 *
 * Note on the last assertion: headless Chrome on macOS decodes received WebRTC
 * audio to silence even for a plain getUserMedia track across two separate
 * browser processes, so audibility itself can only be confirmed on two real
 * phones. Everything up to and including the send-side capture is checked here.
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
      if ((await fetch(TARGET)).ok) return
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

  const makePage = async (label) => {
    const page = await browser.newPage({
      viewport: { width: 430, height: 932 },
      permissions: ['microphone', 'camera'],
    })
    page.on('pageerror', (e) => console.log(`[${label} pageerror]`, e.message))
    page.on('console', (m) => {
      const t = m.text()
      if (t.includes('[rtc]')) console.log(`[${label}]`, t)
    })
    await page.goto(TARGET, { waitUntil: 'networkidle' })
    await page.getByPlaceholder('Rider').fill(label)
    return page
  }

  const host = await makePage('Adithya')
  await host.getByRole('button', { name: /host a ride/i }).click()
  await host.locator('.live-pill').waitFor({ timeout: 30000 })

  // The room relay may already have taken over; this test drives the raw
  // session, so create an invite directly if the QR path was not used.
  const offer = await host.evaluate(async () => {
    if (window.__ridecomOffer) return window.__ridecomOffer
    return await window.__ridecomSession.createInvite()
  })
  if (!offer) throw new Error('host produced no invite code')

  const rider = await makePage('Meera')
  await rider.getByRole('button', { name: /join a ride/i }).click()
  // Take the QR branch so this test owns the session instead of the room relay.
  await rider.getByRole('button', { name: /join with a qr code instead/i }).click()
  await rider.locator('.link-screen').waitFor({ timeout: 20000 })

  const answer = await rider.evaluate(async (code) => window.__ridecomSession.joinWithOffer(code), offer)
  await host.evaluate(async (code) => window.__ridecomSession.acceptAnswer(code), answer)

  await host.locator('.rider').nth(1).waitFor({ timeout: 30000 })
  await rider.locator('.rider').nth(1).waitFor({ timeout: 30000 })
  await sleep(1200)

  const hostRoster = await host.locator('.rider-name').allInnerTexts()
  const riderRoster = await rider.locator('.rider-name').allInnerTexts()

  // Take the DSP out of the way: a steady tone is exactly what the suppressor
  // removes, and this test is about the transport.
  await host.evaluate(async () => {
    const e = window.__ridecom
    e.setDenoiser('none')
    e.updateParams({ gateFloorDb: 0, shelfDepthDb: 0, windSensitivity: 0 })
    await new Promise((r) => setTimeout(r, 600))
  })
  await host.evaluate(async () => {
    const e = window.__ridecom
    const osc = e.ctx.createOscillator()
    osc.type = 'sawtooth'
    osc.frequency.value = 220
    const g = e.ctx.createGain()
    g.gain.value = 0.4
    osc.connect(g)
    g.connect(e.gate)
    osc.start()
  })
  await sleep(1500)

  const sendSide = await host.evaluate(async () => {
    const p = [...window.__ridecomSession.peers.values()][0]
    const stats = await p.pc.getStats()
    let source = null
    let outbound = null
    stats.forEach((r) => {
      if (r.type === 'media-source') source = { level: r.audioLevel, energy: r.totalAudioEnergy }
      if (r.type === 'outbound-rtp') outbound = { packets: r.packetsSent, bytes: r.bytesSent }
    })
    return { source, outbound }
  })

  const receiveSide = await rider.evaluate(async () => {
    const p = window.__ridecomSession.rider.pc
    const stats = await p.getStats()
    let inbound = null
    stats.forEach((r) => {
      if (r.type === 'inbound-rtp') inbound = { packets: r.packetsReceived, bytes: r.bytesReceived }
    })
    return { inbound, state: p.connectionState, receivers: p.getReceivers().length }
  })

  // Mute propagation: the rider mutes, the host roster must say so.
  await rider.locator('.mute').click()
  await sleep(800)
  const hostStates = await host.locator('.rider-state').allInnerTexts()
  const riderButton = await rider.locator('.mute-label').innerText()

  await host.screenshot({ path: 'smoke-host.png' })
  await rider.screenshot({ path: 'smoke-rider.png' })

  const sdpInfo = await host.evaluate((code) => {
    const p = [...window.__ridecomSession.peers.values()][0]
    const raw = p.pc.localDescription.sdp
    return {
      len: raw.length,
      cands: (raw.match(/a=candidate/g) || []).length,
      prefix: code.slice(0, 2),
    }
  }, offer)
  console.log('invite / answer :', offer.length, '/', answer.length, 'chars')
  console.log('raw sdp         :', sdpInfo.len, 'candidates:', sdpInfo.cands, 'prefix:', sdpInfo.prefix)
  console.log('host roster     :', hostRoster.join(' / '))
  console.log('rider roster    :', riderRoster.join(' / '))
  console.log('send side       :', JSON.stringify(sendSide))
  console.log('receive side    :', JSON.stringify(receiveSide))
  console.log('host states     :', hostStates.join(' / '))
  console.log('rider button    :', riderButton)

  const problems = []
  if (hostRoster.length !== 2) problems.push('host does not see 2 riders')
  if (riderRoster.length !== 2) problems.push('rider does not see 2 riders')
  if (!hostRoster.some((n) => /Adithya/.test(n))) problems.push('host name missing from roster')
  if (!riderRoster.some((n) => /Meera/.test(n))) problems.push('rider name missing from roster')
  if (!(sendSide.source?.level > 0.1)) problems.push('host mix never reached the WebRTC source')
  if (!(sendSide.outbound?.packets > 30)) problems.push('no outbound RTP packets')
  if (!(receiveSide.inbound?.packets > 30)) problems.push('no inbound RTP packets at the rider')
  if (receiveSide.state !== 'connected') problems.push('rider peer connection is not connected')
  if (!hostStates.includes('muted')) problems.push('mute did not propagate to the host')
  if (!/muted/i.test(riderButton)) problems.push('rider mute button did not change')

  if (problems.length) {
    console.log('\nFAILED:')
    for (const p of problems) console.log(' -', p)
    exitCode = 1
  } else {
    console.log('\nride link verified: signalling, ICE, roster, mute, RTP, send-side audio')
  }

  await browser.close()
} catch (err) {
  console.error('RTC SMOKE FAILED:', err.message)
  exitCode = 1
} finally {
  server?.kill('SIGTERM')
}

process.exit(exitCode)
