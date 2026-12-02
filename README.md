# RideCom

**Live:** https://ridecom-lyart.vercel.app · **Repo:** https://github.com/adithya-in/ridecom

A helmet intercom that runs in the browser. One rider hosts, everyone else joins
over that phone's Wi-Fi hotspot, and each rider's own helmet or earbuds provide
the mic and speakers. No server, no data plan, no account.

The home screen is the ride: who is here, who is talking, one big mute button,
your devices, and music that gets out of the way when somebody speaks.

---

## What actually works

| | |
|---|---|
| **Host / join** | Host starts a ride, riders see it in a list and tap. Costs a few bytes of internet for discovery; falls back to QR when there is none |
| **Star topology** | The host mixes every rider into every other rider's stream (N−1 summing). Mesh would break on hotspots with AP isolation |
| **Mute** | Big glove-sized button. Propagates to everyone's roster in ~120 ms |
| **Devices** | Pick the helmet/earbud output and the mic explicitly, because Chrome often keeps the phone's own mic |
| **Voice over music** | Receive-side mastering (presence lift, heavy compression, limiter) so riders stay legible over Spotify or YouTube Music |
| **Voice front-end** | Wind detection, GTCRN denoise, Silero VAD, soft VOX gate (details below) |

## Two hardware limits worth knowing before you build on this

**1. A web app cannot open the helmet's Bluetooth link.** Web Bluetooth is BLE
GATT only — no A2DP, no HFP, no LE Audio. Pair the helmet in Android/iOS
settings; the OS then exposes it to the browser as "the default mic" and "the
default speaker". That is the only lever this app has, so it makes the most of
it: device pickers, output routing via `setSinkId`, and a serious mic chain.

**2. A web page cannot touch another app's audio.** There is no browser API for
audio focus. Ducking Spotify requires the Android flag
`AUDIOFOCUS_GAIN_TRANSIENT_MAY_DUCK`, which only a native app can request. What
Android does when a mic opens — duck, pause, or nothing — is out of our hands.

**3. Music and a live mic share one narrowband link.** When the mic is open on a
classic Bluetooth headset, Android switches the link to HFP/SCO for the call.
Music routed through it drops to call quality (8–16 kHz), and A2DP is
unavailable. This is the headset's limitation, not the app's — but it means
"music plus intercom" sounds like a phone call, not like Spotify.

---

## Music from another app

Your music keeps playing from its own app. This app does not play music and does
not try to control it.

Since the browser cannot duck another app, the lever left is the voice itself.
"Voice over music" sits on the playback path and processes everything we play:

| Stage | Effect |
|---|---|
| High-pass 110–130 Hz | removes mud and rumble that masks consonants |
| Peaking +4 to +6.5 dB @ 2.6 kHz | presence lift, where intelligibility lives |
| Compressor, 3:1 to 6:1 | pulls quiet riders up, keeps loud ones in check |
| Limiter, −3 dBFS | never clips, never startles |

`Off` is raw. `Balanced` is natural. `Cut-through` sits well above music level,
which is what you want at speed with music on. Measured in the test: a quiet
probe at −34 dBFS comes out **13× louder** in Cut-through than in Off, with the
peak held at −10 dBFS by the limiter.

If the music matters more than the helmet's mic, switch the microphone to the
phone's own in **Devices**: the headset then stays on A2DP and music keeps its
quality, at the cost of a worse mic position.

## Connecting

Host taps **Host a ride**, riders open the app and see it:

```
[Rides nearby]
  (A) Adithya's ride     2 riders · join   [ Join ]
```

Tap, handshake, in. Offer and answer travel over a small message bus, so joining
takes about a second.

**Why a bus at all?** A browser cannot listen on a port, cannot enumerate a LAN,
and cannot open `ws://` from an `https://` page. So two phones on a hotspot with
no internet have no way to find each other — that is a platform limit, not a
design choice. Native apps solve it with mDNS and a listening socket; the web
has no equivalent.

The moment the hotspot shares data — the default on Android and iOS — a relay
solves it, and that is what this does. Discovery is a 2.5 s heartbeat to
`ridecom/v1/lobby`; signalling is `ridecom/v1/room/<id>`. Nothing is retained,
so no stale rooms pile up in the broker.

**No internet?** The relay connection fails in ~4 s, the app says so, and the
host falls back to the QR handshake, which needs no network at all. Same
session code underneath, different delivery.

The default is `test.mosquitto.org` (public, for testing). HiveMQ's public
broker dropped ~40% of connections under test, which is why it is not the
default. Point it at your own:

```bash
VITE_SIGNAL_URL=wss://your-broker.example:8884/mqtt npm run build
```

Audio still never touches the internet: `iceServers` is empty and only host
candidates are used, because everyone is on the same subnet.

## Music from another app

Your music keeps playing from its own app. This app does not play music and does
not try to control it.

Since the browser cannot duck another app, the lever left is the voice itself.
"Voice over music" sits on the playback path and processes everything we play:

| Stage | Effect |
|---|---|
| High-pass 110–130 Hz | removes mud and rumble that masks consonants |
| Peaking +4 to +6.5 dB @ 2.6 kHz | presence lift, where intelligibility lives |
| Compressor, 3:1 to 6:1 | pulls quiet riders up, keeps loud ones in check |
| Limiter, −3 dBFS | never clips, never startles |

`Off` is raw. `Balanced` is natural. `Cut-through` sits well above music level,
which is what you want at speed with music on. Measured in the test: a quiet
probe at −34 dBFS comes out **13× louder** in Cut-through than in Off, with the
peak held at −10 dBFS by the limiter.

If the music matters more than the helmet's mic, switch the microphone to the
phone's own in **Devices**: the headset then stays on A2DP and music keeps its
quality, at the cost of a worse mic position.

## Connecting

The host is an access point with no internet, so there is nowhere to put a
signalling server. The session description travels by QR:

```
host:   offer  ──QR──▶  rider
rider:  answer ──QR──▶  host
```

The offer is compressed (`deflate`) and stripped of IPv6 candidates and extra
codecs before encoding, which takes ~2.5 kB of SDP down to ~1.1 kB — the
difference between a code that scans and one that does not. Both sides wait for
ICE gathering to finish before rendering, so the code is complete the moment it
appears.

Audio never touches the internet: `iceServers` is empty and only host candidates
are used, because everyone is on the same subnet.

One rider at a time. "Add a rider" generates a fresh offer per person, which
keeps the state machine and the QR small.

---

## The voice front-end

```
mic → DC block → HPF 90 Hz → presence EQ → dynamic low shelf → VOX gate → limiter → GTCRN → out
                        │                        ▲
                        └── wind detector ───────┘
Silero VAD ─────────────┴─── probabilities, from the main thread
```

Per-sample work happens in one AudioWorklet, so main-thread jank cannot glitch
the audio.

| Stage | Algorithm |
|---|---|
| Rumble | 2nd-order Butterworth HPF at 90 Hz (RBJ cookbook) |
| Presence | Peaking biquad at 2.5 kHz, for occluded TWS mics |
| Wind | Dynamic low-band split, cut depth driven by a wind score |
| Denoise | **GTCRN** (MIT, 2024), 48 kHz, with **RNNoise 0.2** as a switchable fallback |
| Speech | **Silero VAD v5**, 32 ms frames, ONNX |
| Gate | Hysteretic soft VOX, 15 ms attack / 180 ms release / 250 ms hangover |

**How wind is detected.** Spectral subtraction is documented to fail on wind
because it is broadband, low-frequency and non-stationary. The literature
converges on detecting wind and switching response, so this follows the
single-channel wind model (Nelke, RWTH Aachen, 2016) and the line-fit statistic
in US7895036:

1. low-band dominance — energy below 300 Hz over total
2. log-spectrum tilt — least-squares line fit over 94–750 Hz
3. fit quality (r²) — a buffet is a straight line, speech harmonics are not
4. clip ratio — a saturated capsule

Combined into a 0–1 score, smoothed over 120 ms, driving the shelf depth. The
score is discounted while Silero reports speech, since vowels carry strong low
formants too.

The multi-band spectral subtraction result from the motorcycle ASR study
(Mporas et al., 2009) still holds: a cascade beats any single stage, which is
why wind detection, the neural suppressor and the VAD stay separate.

---

## Running

```bash
npm install            # also copies worklet + model assets into public/
npm run dev            # http://localhost:5173
```

`getUserMedia` needs a secure context. `localhost` counts; a LAN IP does not.

**On an Android phone**, reverse the port so the phone sees `localhost`:

```bash
adb reverse tcp:5173 tcp:5173   # open http://localhost:5173 in Chrome on the phone
```

Two real phones on one hotspot is the only honest test of this product. To try
it without a second phone, open two browser tabs and use the "Paste the code
instead" fields.

### Tests

```bash
npm run smoke       # one page: audio graph, models, mute, speech boost
npm run test:room   # host announces, rider sees the room, taps, connects
npm run test:rtc    # two pages: offer/answer, ICE, roster, mute sync, RTP
npm run test:audio  # two tabs, a 440 Hz probe, measured at every node both ways
TARGET_URL=https://ridecom-lyart.vercel.app npm run test:rtc
```

Both run headless Chrome with a fake microphone. Note the last limitation below.

---

## Known limits

- **A Chrome gotcha worth keeping.** A remote WebRTC audio track wired only into
  a `MediaStreamAudioSourceNode` is received but never decoded:
  `jitterBufferEmittedCount` stays at 0 and the track is silent. Chrome needs a
  media-element sink. Every remote track is attached to a muted `<audio>`
  element to start the decoder, while the audible path still runs through the
  AudioContext and the voice chain.
- **Audibility cannot be verified headless.** Received WebRTC audio decodes to
  silence in headless Chrome on macOS, even for a plain `getUserMedia` track
  across two separate browser processes. The test therefore asserts on
  signalling, ICE, roster sync, mute propagation, RTP packet flow and send-side
  audio energy — everything up to the wire. Two real phones confirm the rest.
- **Ducking is not ours to do.** If Android pauses your music when a ride starts,
  that is the OS and the headset, not this app. The only fix is native.
- **No host migration.** If the host phone dies, the ride ends and everyone
  re-pairs. That follows from there being no signalling server.
- **Re-pairing after a drop.** An ICE restart needs a signalling channel, so a
  failed link means rescanning.
- **The host does the mixing.** Three or four riders is fine; eight would cook a
  mid-range phone.
- **iOS** works for the network layer but Bluetooth mic routing through Safari
  is unverified, and `BarcodeDetector` is missing (jsQR covers it, more slowly).

## Layout

```
src/audio/worklets/windgate.js   HPF, wind detector, VOX, limiter
src/audio/engine.ts              AudioContext graph, program bus, voice boost, VAD
src/rtc/session.ts               host/rider session, star mix, roster channel
src/rtc/relay.ts                 room discovery + signalling over MQTT
src/rtc/rooms.ts                 host announce/queue, rider join
src/rtc/signal.ts                SDP ⇄ deflated base64url ⇄ QR
src/screens/                     lobby, join
src/components/                  roster, mute, now-playing, sheets, scanner
scripts/                         asset copy, smoke tests
```
