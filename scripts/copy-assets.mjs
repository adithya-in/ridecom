/*
 * Copies the AudioWorklet + model assets that cannot be bundled into public/.
 *
 *  /public/dsp  GTCRN and RNNoise worklets with their wasm next to them, so the
 *               worklets' relative `new URL('*.wasm', import.meta.url)` works.
 *  /public/vad  Silero v5 model, the VAD worklet, and the onnxruntime wasm set.
 *
 * Run by `npm install` (postinstall) and available as `npm run copy-assets`.
 */
import { copyFile, mkdir, readdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const mods = join(root, 'node_modules')
const pub = join(root, 'public')

const dsp = join(mods, '@sapphi-red/web-noise-suppressor/dist')
const vad = join(mods, '@ricky0123/vad-web/dist')
const ort = join(mods, 'onnxruntime-web/dist')

const dspOut = join(pub, 'dsp')
const vadOut = join(pub, 'vad')

const jobs = [
  [join(dsp, 'gtcrn/workletProcessor.js'), join(dspOut, 'gtcrn.worklet.js')],
  [join(dsp, 'rnnoise/workletProcessor.js'), join(dspOut, 'rnnoise.worklet.js')],
  [join(dsp, 'gtcrn.wasm'), join(dspOut, 'gtcrn.wasm')],
  [join(dsp, 'rnnoise.wasm'), join(dspOut, 'rnnoise.wasm')],
  [join(dsp, 'rnnoise_simd.wasm'), join(dspOut, 'rnnoise_simd.wasm')],

  [join(vad, 'silero_vad_v5.onnx'), join(vadOut, 'silero_vad_v5.onnx')],
  [join(vad, 'vad.worklet.bundle.min.js'), join(vadOut, 'vad.worklet.bundle.min.js')],
]

for (const f of await readdir(ort)) {
  // The `wasm` backend resolves to the simd-threaded pair. The jsep / jspi /
  // asyncify variants belong to other backends and add ~70 MB we never load.
  if (/^ort-wasm-simd-threaded\.(mjs|wasm)$/.test(f)) {
    jobs.push([join(ort, f), join(vadOut, f)])
  }
}

await mkdir(dspOut, { recursive: true })
await mkdir(vadOut, { recursive: true })

for (const [src, dest] of jobs) {
  await copyFile(src, dest)
}

console.log(`[ridecom] copied ${jobs.length} audio assets into public/`)
