/*
 * Room flow end to end: the host announces a room, the rider sees it in the
 * list and taps join. Uses the real relay, so it also proves discovery works.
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
      if (m.type() === 'error' || m.type() === 'warning') console.log(`[${label} ${m.type()}]`, m.text())
    })
    await page.goto(TARGET, { waitUntil: 'networkidle' })
    await page.getByPlaceholder('Rider').fill(label)
    return page
  }

  const host = await makePage('Adithya')
  await host.getByRole('button', { name: /host a ride/i }).click()
  await host.locator('.live-pill').waitFor({ timeout: 30000 })
  await host.locator('.room-chip').waitFor({ timeout: 30000 })
  const roomCode = await host.locator('.room-chip').innerText()
  console.log('room code   :', roomCode)

  const rider = await makePage('Meera')
  await rider.getByRole('button', { name: /join a ride/i }).click()

  const card = rider.locator('.room-card').first()
  try {
    await card.waitFor({ timeout: 20000 })
  } catch {
    const on = await rider.evaluate(() => ({
      rooms: !!document.querySelector('.rooms-screen'),
      link: !!document.querySelector('.link-screen'),
      relay: window.__relayState ?? null,
    }))
    console.log('rider stuck on:', JSON.stringify(on))
    throw new Error('room card never appeared')
  }
  const cardText = (await card.innerText()).replace(/\s+/g, ' ')
  console.log('room card   :', cardText)

  await card.click()

  await host.locator('.rider').nth(1).waitFor({ timeout: 40000 })
  await rider.locator('.rider').nth(1).waitFor({ timeout: 40000 })
  await sleep(1200)

  const hostRoster = await host.locator('.rider-name').allInnerTexts()
  const riderRoster = await rider.locator('.rider-name').allInnerTexts()

  await rider.locator('.mute').click()
  await sleep(900)
  const hostStates = await host.locator('.rider-state').allInnerTexts()

  await host.screenshot({ path: 'smoke-host.png' })
  await rider.screenshot({ path: 'smoke-rider.png' })
  await rider.getByRole('button', { name: /settings/i }).click()
  await sleep(500)
  await rider.getByRole('button', { name: /end ride/i }).click()
  await sleep(800)
  await rider.screenshot({ path: 'smoke-rooms.png' })

  console.log('host roster :', hostRoster.join(' / '))
  console.log('rider roster:', riderRoster.join(' / '))
  console.log('host states :', hostStates.join(' / '))

  const problems = []
  if (!/^[A-Z0-9]{4}$/.test(roomCode)) problems.push('host did not show a room code')
  if (!/Adithya/.test(cardText)) problems.push('room card does not name the host')
  if (hostRoster.length !== 2) problems.push('host does not see 2 riders')
  if (riderRoster.length !== 2) problems.push('rider does not see 2 riders')
  if (!hostStates.includes('muted')) problems.push('mute did not propagate')

  if (problems.length) {
    console.log('\nFAILED:')
    for (const p of problems) console.log(' -', p)
    exitCode = 1
  } else {
    console.log('\nroom discovery + tap-to-join verified')
  }

  await browser.close()
} catch (err) {
  console.error('ROOM SMOKE FAILED:', err.message)
  exitCode = 1
} finally {
  server?.kill('SIGTERM')
}

process.exit(exitCode)
