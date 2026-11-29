/*
 * RideCom voice front-end (AudioWorklet).
 *
 * Runs in the audio render thread, 48 kHz mono, 128-sample render quanta.
 *
 * Stage 1  DC blocker + 2nd-order Butterworth high-pass (engine / rumble)
 * Stage 2  Dynamic low-shelf cut driven by the wind-buffet score
 * Stage 3  Optional presence peaking EQ (TWS earbuds sound occluded in a helmet)
 * Stage 4  Soft VOX gain driven by Silero VAD probabilities posted from the
 *          main thread, with an energy fallback if the model is unavailable
 * Stage 5  Soft-knee peak limiter
 *
 * The wind detector follows the classic single-channel wind model: a wind
 * buffet is low-frequency dominant, steeply tilted and well described by a
 * straight line in the log-power domain (Nelke 2016; US7895036 fits a line to
 * the low-frequency spectrum and treats slope/intercept/fit-quality as the
 * detection statistic). We combine that with band dominance and clip ratio.
 */

const FFT_N = 512;
const FFT_BINS = FFT_N / 2;

/* ---------------------------------------------------------------- FFT ---- */

function buildFFT(n) {
  const bits = Math.round(Math.log2(n));
  const rev = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    let r = 0;
    let x = i;
    for (let b = 0; b < bits; b++) {
      r = (r << 1) | (x & 1);
      x >>= 1;
    }
    rev[i] = r;
  }
  const cos = new Float32Array(n / 2);
  const sin = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) {
    cos[i] = Math.cos((-2 * Math.PI * i) / n);
    sin[i] = Math.sin((-2 * Math.PI * i) / n);
  }
  return { n, rev, cos, sin, re: new Float32Array(n), im: new Float32Array(n) };
}

function fftInPlace(t) {
  const { n, rev, cos, sin, re, im } = t;
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      let v = re[i];
      re[i] = re[j];
      re[j] = v;
      v = im[i];
      im[i] = im[j];
      im[j] = v;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = n / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const tw = k * step;
        const c = cos[tw];
        const s = sin[tw];
        const a = i + k;
        const b = a + half;
        const tr = re[b] * c - im[b] * s;
        const ti = re[b] * s + im[b] * c;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}

/* ------------------------------------------------------------- biquads --- */

function makeBiquad(type, sr, freq, q, gainDb) {
  const w0 = (2 * Math.PI * freq) / sr;
  const cw = Math.cos(w0);
  const sw = Math.sin(w0);
  const alpha = sw / (2 * q);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'highpass') {
    b0 = (1 + cw) / 2;
    b1 = -(1 + cw);
    b2 = (1 + cw) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cw;
    a2 = 1 - alpha;
  } else {
    // peaking
    const A = Math.pow(10, gainDb / 40);
    b0 = 1 + alpha * A;
    b1 = -2 * cw;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cw;
    a2 = 1 - alpha / A;
  }
  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
    s1: 0,
    s2: 0,
  };
}

function biquad(f, x) {
  const y = f.b0 * x + f.s1;
  f.s1 = f.b1 * x - f.a1 * y + f.s2;
  f.s2 = f.b2 * x - f.a2 * y;
  return y;
}

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

/* ------------------------------------------------------------ processor -- */

const DEFAULTS = {
  highpassHz: 90,
  shelfHz: 320,
  shelfDepthDb: 18,
  windSensitivity: 1,
  clarityDb: 0,
  clarityHz: 2500,
  gateFloorDb: -18,
  attackMs: 15,
  releaseMs: 180,
  hardGate: false,
  openThreshold: 0.45,
  closeThreshold: 0.3,
  hangoverMs: 250,
  limiterCeilDb: -1,
  internalOpenDb: -38,
  internalCloseDb: -48,
};

class WindGateProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const p = Object.assign({}, DEFAULTS, (options && options.processorOptions) || {});
    this.p = p;
    this.sr = sampleRate;

    this.hp = makeBiquad('highpass', this.sr, p.highpassHz, 0.7071, 0);
    this.presence = makeBiquad('peaking', this.sr, p.clarityHz, 0.9, p.clarityDb);

    // one-pole low band split
    this.lpCoef = 1 - Math.exp((-2 * Math.PI * p.shelfHz) / this.sr);
    this.lpState = 0;

    // DC blocker
    this.dcX = 0;
    this.dcY = 0;

    // gain / analysis state
    this.floor = Math.pow(10, p.gateFloorDb / 20);
    this.attack = 1 - Math.exp(-1 / ((p.attackMs / 1000) * this.sr));
    this.release = 1 - Math.exp(-1 / ((p.releaseMs / 1000) * this.sr));
    this.gain = this.floor;

    this.vadProb = 0;
    this.vadSeenAt = -1e9;
    this.vadElapsedSamples = 0;
    this.speaking = false;
    this.holdSamples = 0;

    this.windInstant = 0;
    this.windSmoothed = 0;
    this.windAlpha = 1 - Math.exp(-1 / (0.12 * this.sr));

    this.muted = false;

    // block energy
    this.blockEnergy = 0;
    this.blockPeak = 0;
    this.blockCount = 0;
    this.meterSum = 0;
    this.meterSamples = 0;
    this.rmsSmoothed = 0;

    // fft buffers
    this.fft = buildFFT(FFT_N);
    this.frame = new Float32Array(FFT_N);
    this.frameFill = 0;
    this.window = new Float32Array(FFT_N);
    for (let i = 0; i < FFT_N; i++) {
      this.window[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (FFT_N - 1)));
    }
    this.power = new Float32Array(FFT_BINS);
    this.clipCount = 0;
    this.sampleCount = 0;

    // metric publishing
    this.postEvery = Math.round((0.05 * this.sr) / 128) * 128;
    this.postCounter = 0;
    this.metrics = {
      rms: 0,
      peak: 0,
      wind: 0,
      lowRatio: 0,
      tilt: 0,
      r2: 0,
      flatness: 0,
      gate: 1,
      vad: 0,
      speaking: 0,
      clipping: 0,
    };

    this.port.onmessage = (e) => {
      const d = e.data;
      if (!d) return;
      if (d.type === 'vad') {
        this.vadProb = d.p;
        this.vadElapsedSamples = 0;
      } else if (d.type === 'mute') {
        this.muted = !!d.value;
      } else if (d.type === 'config') {
        this.applyConfig(d.params || {});
      }
    };

    this.announced = false;
    this.port.postMessage({ type: 'ready', sampleRate: this.sr });
  }

  applyConfig(q) {
    const p = this.p;
    if (typeof q.shelfDepthDb === 'number') p.shelfDepthDb = q.shelfDepthDb;
    if (typeof q.windSensitivity === 'number') p.windSensitivity = q.windSensitivity;
    if (typeof q.gateFloorDb === 'number') {
      p.gateFloorDb = q.gateFloorDb;
      this.floor = Math.pow(10, q.gateFloorDb / 20);
    }
    if (typeof q.attackMs === 'number') {
      p.attackMs = q.attackMs;
      this.attack = 1 - Math.exp(-1 / ((q.attackMs / 1000) * this.sr));
    }
    if (typeof q.releaseMs === 'number') {
      p.releaseMs = q.releaseMs;
      this.release = 1 - Math.exp(-1 / ((q.releaseMs / 1000) * this.sr));
    }
    if (typeof q.hangoverMs === 'number') p.hangoverMs = q.hangoverMs;
    if (typeof q.openThreshold === 'number') p.openThreshold = q.openThreshold;
    if (typeof q.closeThreshold === 'number') p.closeThreshold = q.closeThreshold;
    if (typeof q.hardGate === 'boolean') p.hardGate = q.hardGate;
    if (typeof q.shelfHz === 'number') {
      p.shelfHz = q.shelfHz;
      this.lpCoef = 1 - Math.exp((-2 * Math.PI * q.shelfHz) / this.sr);
    }
    if (typeof q.clarityDb === 'number') {
      p.clarityDb = q.clarityDb;
      this.presence = makeBiquad('peaking', this.sr, p.clarityHz, 0.9, q.clarityDb);
    }
    if (typeof q.highpassHz === 'number') {
      p.highpassHz = q.highpassHz;
      this.hp = makeBiquad('highpass', this.sr, q.highpassHz, 0.7071, 0);
    }
  }

  /** Log-spectrum line fit + band dominance. Called once per FFT_N samples. */
  analyse() {
    const t = this.fft;
    for (let i = 0; i < FFT_N; i++) {
      t.re[i] = this.frame[i] * this.window[i];
      t.im[i] = 0;
    }
    fftInPlace(t);

    const binHz = this.sr / FFT_N;
    const kLow = Math.max(2, Math.round(300 / binHz));
    const kMid = Math.max(kLow + 1, Math.round(1200 / binHz));
    const kHigh = Math.max(kMid + 1, Math.round(6000 / binHz));
    const kFit = Math.max(3, Math.round(750 / binHz));

    const P = this.power;
    let lowE = 0;
    let midE = 0;
    let allE = 0;
    let logSum = 0;
    let logCount = 0;
    for (let k = 1; k <= kHigh; k++) {
      const p = t.re[k] * t.re[k] + t.im[k] * t.im[k] + 1e-18;
      P[k] = p;
      if (k <= kLow) lowE += p;
      if (k <= kMid) midE += p;
      allE += p;
      if (k >= 4) {
        logSum += Math.log(p);
        logCount++;
      }
    }
    const allSafe = allE + 1e-18;
    const lowRatio = lowE / allSafe;
    const flatness = logCount > 0 ? Math.exp(logSum / logCount) / (allSafe / kHigh) : 0;

    // least squares fit of dB power over bins 1..kFit
    let sx = 0;
    let sy = 0;
    let sxx = 0;
    let sxy = 0;
    let n = 0;
    for (let k = 1; k <= kFit; k++) {
      const y = 10 * Math.log10(P[k] + 1e-18);
      sx += k;
      sy += y;
      sxx += k * k;
      sxy += k * y;
      n++;
    }
    const denom = n * sxx - sx * sx;
    let slope = 0;
    let intercept = 0;
    let r2 = 0;
    if (Math.abs(denom) > 1e-9) {
      slope = (n * sxy - sx * sy) / denom;
      intercept = (sy - slope * sx) / n;
      const yMean = sy / n;
      let ssTot = 0;
      let ssRes = 0;
      for (let k = 1; k <= kFit; k++) {
        const y = 10 * Math.log10(P[k] + 1e-18);
        const pred = slope * k + intercept;
        ssTot += (y - yMean) * (y - yMean);
        ssRes += (y - pred) * (y - pred);
      }
      r2 = ssTot > 1e-9 ? 1 - ssRes / ssTot : 0;
    }

    const clipRatio = this.sampleCount > 0 ? this.clipCount / this.sampleCount : 0;

    // --- wind likelihood -------------------------------------------------
    const ratioScore = clamp01((lowRatio - 0.5) / 0.3);
    const tiltScore = clamp01((-slope - 4) / 10) * clamp01((r2 - 0.45) / 0.45);
    const clipScore = clamp01(clipRatio * 6);
    let wind = 0.55 * ratioScore + 0.35 * tiltScore + 0.1 * clipScore;
    // A confirmed talker's low formants also look "low-heavy"; discount a bit.
    wind *= 1 - 0.35 * clamp01(this.vadProb);
    wind = clamp01(wind * this.p.windSensitivity);

    this.windInstant = wind;
    this.windSmoothed += (wind - this.windSmoothed) * this.windAlpha;

    const m = this.metrics;
    m.wind = this.windSmoothed;
    m.lowRatio = lowRatio;
    m.tilt = slope;
    m.r2 = r2;
    m.flatness = flatness;
    m.clipping = clipRatio;

    this.clipCount = 0;
    this.sampleCount = 0;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    const out = output && output[0];
    const inCh = input && input[0];

    if (!inCh || !out) {
      if (out) out.fill(0);
      return true;
    }

    const p = this.p;
    const n = Math.min(inCh.length, out.length);
    if (!this.announced) {
      this.announced = true;
      this.port.postMessage({ type: 'started' })
    }
    const vadStaleSamples = 1.5 * this.sr;
    const hangover = (p.hangoverMs / 1000) * this.sr;
    let vadFresh = false;

    // wind drives a static-ish low shelf; update once per quantum (3 ms)
    const shelfDepth = 1 - Math.pow(10, -p.shelfDepthDb / 20);
    const shelfGain = 1 - shelfDepth * this.windSmoothed;

    for (let i = 0; i < n; i++) {
      let x = inCh[i];

      // DC blocker
      const dc = x - this.dcX + 0.995 * this.dcY;
      this.dcX = x;
      this.dcY = dc;
      x = dc;

      // high-pass
      x = biquad(this.hp, x);

      // presence / clarity
      if (p.clarityDb > 0.01) x = biquad(this.presence, x);

      // low-band dynamic cut
      this.lpState += this.lpCoef * (x - this.lpState);
      const low = this.lpState;
      x = x - low + low * shelfGain;

      // ---- VOX decision ------------------------------------------------
      this.vadElapsedSamples++;
      vadFresh = this.vadElapsedSamples < vadStaleSamples;
      if (vadFresh) {
        if (!this.speaking && this.vadProb >= p.openThreshold) {
          this.speaking = true;
          this.holdSamples = hangover;
        } else if (this.speaking && this.vadProb < p.closeThreshold) {
          this.holdSamples -= 1;
          if (this.holdSamples <= 0) this.speaking = false;
        } else if (this.speaking) {
          this.holdSamples = hangover;
        }
      } else {
        // energy fallback: hysteresis on ~50 ms smoothed RMS
        this.blockEnergy += x * x;
        this.blockCount++;
        if (this.blockCount >= 512) {
          const rms = Math.sqrt(this.blockEnergy / this.blockCount);
          this.rmsSmoothed = rms;
          const db = 20 * Math.log10(rms + 1e-9);
          if (!this.speaking && db > p.internalOpenDb) {
            this.speaking = true;
            this.holdSamples = hangover;
          } else if (this.speaking && db < p.internalCloseDb) {
            this.holdSamples -= 512;
            if (this.holdSamples <= 0) this.speaking = false;
          } else if (this.speaking) {
            this.holdSamples = hangover;
          }
          this.blockEnergy = 0;
          this.blockCount = 0;
        }
      }

      // ---- VOX gain ----------------------------------------------------
      let target = this.speaking ? 1 : this.floor;
      if (p.hardGate && !this.speaking) target = 0;
      if (this.muted) target = 0;
      const a = target > this.gain ? this.attack : this.release;
      this.gain += (target - this.gain) * a;
      x *= this.gain;

      // ---- soft limiter -------------------------------------------------
      const abs = x < 0 ? -x : x;
      const knee = 0.7;
      if (abs > knee) {
        const over = (abs - knee) / (1 - knee);
        const shaped = knee + (1 - knee) * Math.tanh(over);
        x = x < 0 ? -shaped : shaped;
      }

      out[i] = x;

      // ---- metering -----------------------------------------------------
      this.blockPeak = abs > this.blockPeak ? abs : this.blockPeak;
      this.meterSum += x * x;
      this.meterSamples++;
      if (abs >= 0.995) this.clipCount++;
      this.sampleCount++;

      this.frame[this.frameFill++] = inCh[i];
      if (this.frameFill >= FFT_N) {
        this.frameFill = 0;
        this.analyse();
      }
    }

    // mono -> any extra output channels
    for (let c = 1; c < output.length; c++) output[c].set(out);

    this.postCounter += n;
    if (this.postCounter >= this.postEvery) {
      this.postCounter = 0;
      const m = this.metrics;
      m.gate = this.gain;
      m.vad = vadFresh ? this.vadProb : this.speaking ? 1 : 0;
      m.speaking = this.speaking ? 1 : 0;
      m.peak = this.blockPeak;
      const meanPower = this.meterSamples > 0 ? this.meterSum / this.meterSamples : 0;
      m.rms = 10 * Math.log10(meanPower + 1e-12);
      this.blockPeak = 0;
      this.meterSum = 0;
      this.meterSamples = 0;
      this.port.postMessage({ type: 'meter', ...m });
    }

    return true;
  }
}

registerProcessor('ridecom-windgate', WindGateProcessor);
