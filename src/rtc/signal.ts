export interface SignalPayload {
  v: 1
  t: 'offer' | 'answer'
  sdp: string
}

const PREFIX_DEFLATE = 'D1'
const PREFIX_RAW = 'R1'

function toBase64Url(bytes: Uint8Array<ArrayBuffer>): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function fromBase64Url(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/')
  const pad = b64.length % 4 ? '='.repeat(4 - (b64.length % 4)) : ''
  const bin = atob(b64 + pad)
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

async function pipe(bytes: Uint8Array<ArrayBuffer>, stream: CompressionStream): Promise<Uint8Array<ArrayBuffer>> {
  const writer = stream.writable.getWriter()
  void writer.write(bytes)
  void writer.close()
  const buf = await new Response(stream.readable).arrayBuffer()
  return new Uint8Array(buf)
}

/**
 * SDP is mostly boilerplate, so a round of deflate takes an offer from ~1.6 kB
 * to a few hundred bytes — the difference between a QR that scans off a phone
 * screen and one that does not.
 */
export async function encodeSignal(payload: SignalPayload): Promise<string> {
  const json = new TextEncoder().encode(JSON.stringify(payload))
  if (typeof CompressionStream !== 'undefined') {
    try {
      const packed = await pipe(json, new CompressionStream('deflate'))
      return PREFIX_DEFLATE + toBase64Url(packed)
    } catch {
      /* fall through */
    }
  }
  return PREFIX_RAW + toBase64Url(json)
}

export async function decodeSignal(code: string): Promise<SignalPayload> {
  const trimmed = code.trim()
  const prefix = trimmed.slice(0, 2)
  const body = fromBase64Url(trimmed.slice(2))
  let json = body
  if (prefix === PREFIX_DEFLATE) {
    json = await pipe(body, new DecompressionStream('deflate') as unknown as CompressionStream)
  } else if (prefix !== PREFIX_RAW) {
    throw new Error('That is not a RideCom code.')
  }
  const parsed = JSON.parse(new TextDecoder().decode(json)) as SignalPayload
  if (!parsed?.sdp) throw new Error('Code is missing its session description.')
  return parsed
}
