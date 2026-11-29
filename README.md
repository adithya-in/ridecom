# RideCom — voice front-end

**Live:** https://ridecom-lyart.vercel.app
**Repo:** https://github.com/adithya-in/ridecom

The audio half of a phone-to-phone motorcycle intercom: take a microphone that
is being blasted by wind inside a helmet, work out when the rider is actually
talking, and hand the network a clean, gated voice signal.

This repo currently contains **the voice front-end and a tuning lab**. The
WebRTC transport, QR pairing and offline PWA shell are not built yet — see
[Next](#next).

---

## The constraint that shapes everything

A web app **cannot** talk to a helmet's Bluetooth link. Web Bluetooth is BLE
GATT only — no A2DP, no HFP, no LE Audio. The helmet must be paired in Android
or iOS settings; the OS then presents it to the browser as "the default mic" and
"the default speaker".

That means the app controls exactly one thing: whatever audio arrives from
`getUserMedia`. That is what this code is good at.

Second constraint: classic Bluetooth headsets use HFP for the mic, so the
transport is 8–16 kHz mono and adds roughly 100–200 ms each way. Budget
**250–400 ms one-way** end to end. This is a conversational intercom, not a
safety channel.

---

## What the pipeline does

```
mic ──► DC block ──► HPF 90 Hz ──► presence EQ ──► dynamic low shelf ──► VOX gain ──► limiter ──► GTCRN ──► out
                          │                              ▲
                          └──► wind detector ────────────┘
                                     │
Silero VAD ─────────────────────────►┘  (probabilities posted from the main thread)
```

All of stages 1–5 run per sample inside one AudioWorklet
(`src/audio/worklets/windgate.js`), so nothing on the main thread can glitch the
signal.

| Stage | Algorithm | Why |
|---|---|---|
| Rumble | 2nd-order Butterworth HPF, 90 Hz (RBJ cookbook) | Engine and road rumble saturate the encoder and trigger false VOX |
| Presence | Peaking biquad, 2.5 kHz | TWS earbuds inside a helmet sound occluded; this restores consonant energy |
| Wind | Dynamic one-pole low-band split, cut depth driven by the wind score | Wind is non-stationary; a static HPF either misses gusts or eats the voice |
| Denoise | **GTCRN** (2024, MIT) | 48 kHz successor to RNNoise, ~200 kB wasm, much better on non-stationary noise |
| Denoise fallback | **RNNoise 0.2** (BSD-3) | Kept switchable for A/B and for devices where GTCRN misbehaves |
| Speech | **Silero VAD v5** (ONNX, 32 ms frames) | Far more robust than energy gating under wind |
| Gate | Hysteretic soft VOX, 15 ms attack / 180 ms release, 250 ms hangover | Soft gain instead of hard mute, so word onsets are not clipped |
| Fallback VOX | Hysteretic RMS gate in the worklet | Used automatically if the model cannot load |

### How wind is detected

Plain spectral subtraction is known to fail on wind, because wind is broadband,
low-frequency and highly non-stationary. The literature converges on *detecting*
wind explicitly and switching in a different response. This implementation
follows the single-channel wind model (Nelke, RWTH Aachen, 2016) and the
line-fit statistic in US7895036:

1. **Low-band dominance** — energy below 300 Hz over total energy. Wind is
   almost entirely there.
2. **Log-spectrum tilt** — least-squares line fit over bins covering 94–750 Hz,
   in dB. A wind buffet gives a steep negative slope.
3. **Fit quality (r²)** — a buffet is well described by a straight line; speech
   harmonics are not.
4. **Clip ratio** — a saturated mic capsule means the rider is shouting or the
   wind is winning.

Those combine into a 0–1 score, smoothed with a 120 ms exponential average, which
drives the shelf depth. The score is discounted slightly while Silero reports
speech, since vowels also carry strong low formants.

Multi-band spectral subtraction scored best in the motorcycle ASR study
(Mporas et al., 2009); the neural stage supersedes it here, but the insight that
a *cascade* beats any single stage still holds — which is why the wind detector,
the neural suppressor and the VAD are separate.

---

## Running it

```bash
npm install          # also copies worklet/model assets into public/
npm run dev          # http://localhost:5173
```

`getUserMedia` needs a secure context. `localhost` counts, a LAN IP does not.

**Testing on an Android phone** — reverse the port so the phone sees it as
`localhost`:

```bash
adb reverse tcp:5173 tcp:5173
# then open http://localhost:5173 in Chrome on the phone
```

Or deploy it anywhere over HTTPS. Nothing here phones home; all models are
served from your own origin.

### Smoke test

```bash
npm run build && npm run smoke

# or against the deployment
TARGET_URL=https://ridecom-lyart.vercel.app npm run smoke
```

Runs the built app in headless Chrome with a fake microphone and asserts that the
worklet renders, GTCRN and Silero load, meters move, and mute actually mutes.
Writes `smoke.png`.

### Deploying

Vercel builds with `npm run build` and serves `dist/`. The worklet and model
assets under `public/` are committed on purpose: they are copied from
`node_modules` by `postinstall`, and committing them keeps a deploy working even
if that lifecycle script is skipped by a build cache.

```bash
vercel deploy --prod
```

**Push-to-deploy:** the repo is not yet linked, because `vercel git connect`
requires the Vercel GitHub App and `vercel tokens add` returns 403 for this team.
Connect it once in the dashboard — *Project → Settings → Git → Connect
Repository* — and every push to `main` will deploy. After that, remove the manual
`vercel deploy` habit so you don't double-deploy.

---

## Tuning by ear

The lab exists because every threshold here is wrong by default for *someone's*
helmet. Start the mic, enable **Hear processed audio**, put on the actual helmet
and open a window.

| Symptom | Knob |
|---|---|
| Voice is thin / honky | Lower **Rumble high-pass**, reduce **Wind cut depth** |
| Wind still roars when stationary in wind | Raise **Wind cut depth**, raise **Wind sensitivity** |
| Wind gusts punch through | Raise **Wind sensitivity**, lower **Wind cut corner** |
| Words get chopped at the start | Lower **Speech open threshold**, raise **Attack** (or turn off **Hard gate**) |
| Gate never closes between phrases | Raise **Gate floor** toward 0 dB, or enable **Hard gate** |
| TWS earbuds sound muffled | Raise **Presence lift** |
| Constant hiss/chatter between phrases | Lower **Gate floor** (e.g. −24 dB) |

If the wind score sits high while you are *not* speaking, the detector is
working. If it drops to zero during a real gust, raise sensitivity.

**A windsock or foam cover matters more than any of this code.** A bare mic
capsule in 60 km/h airflow clips before the DSP ever sees a clean sample.

---

## Layout

```
src/audio/worklets/windgate.js   the DSP: HPF, wind detector, VOX, limiter
src/audio/engine.ts              AudioContext graph, denoiser swap, VAD wiring
src/audio/history.ts             meter ring buffer for the timeline
src/components/                  meters, spectrum, timeline, controls
scripts/copy-assets.mjs          pulls worklets + models into public/
scripts/smoke.mjs                headless end-to-end check
```

Assets are served from `/dsp` (GTCRN, RNNoise, wasm) and `/vad` (Silero,
onnxruntime wasm). They cannot be bundled — an AudioWorklet loads by URL and the
package's export map does not survive a `?url` suffix, so they are copied
verbatim.

---

## Next

The voice front-end is the hard part and the part worth validating first. What
is still missing, in the order I would build it:

1. **WebRTC star topology.** Each rider opens one peer connection to the host;
   the host mixes N−1 inbound streams per rider with
   `MediaStreamAudioDestinationNode`. Mesh will not survive hotspot AP isolation.
2. **Offline pairing.** `gzip(SDP) → base64url → QR`. Host shows an offer per
   slot, rider scans, host scans the answer. Grant the mic *before* creating the
   offer or Chrome mDNS-obfuscates the ICE host candidates.
3. **PWA shell.** Cache the app once at home; it then runs with no data at all.
   This is the only way to get a secure context on a LAN with no internet.
4. **Ducking.** Attenuate inbound audio while the local VAD says you are
   talking — the standard trick for earbuds that sit 2 cm from the mic.
