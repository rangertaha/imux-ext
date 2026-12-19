// The mesh's call protocol, as imux-mesh speaks it (crates/imux-mesh/src/wire.rs):
// one message a stream each way, its protobuf bytes after their length as
// four bytes big-endian; the writer closes its half when done.

export const CALL_PROTOCOL = '/imux/mesh/call/0'

/** The largest request read: a method's parameters are small. */
export const MOST_REQUEST = 1 << 20
/** The largest answer read: a pane's screen and scrollback. */
export const MOST_RESPONSE = 32 << 20

export interface Request {
  /** 16 random bytes, fresh each time: one seen before is a replay. */
  id: Uint8Array
  /** When it was made, in milliseconds since the epoch. */
  atMs: number
  method: string
  /** Its parameters, as JSON. */
  params: string
  /** The role to call as; empty for the caller's own. */
  role: string
}

export interface Response {
  ok: boolean
  /** The answer as JSON when ok, else why not, in words. */
  result: string
}

const utf8 = new TextEncoder()
const fromUtf8 = new TextDecoder('utf-8', { fatal: true })

class Writer {
  private parts: Uint8Array[] = []
  private size = 0

  private put(bytes: Uint8Array): void {
    this.parts.push(bytes)
    this.size += bytes.length
  }

  varint(value: number | bigint): void {
    let v = BigInt(value)
    if (v < 0n) throw new RangeError('negative varint')
    const out: number[] = []
    while (v > 0x7fn) {
      out.push(Number((v & 0x7fn) | 0x80n))
      v >>= 7n
    }
    out.push(Number(v))
    this.put(Uint8Array.from(out))
  }

  tag(field: number, wire: number): void {
    this.varint((field << 3) | wire)
  }

  lengthDelimited(field: number, data: Uint8Array): void {
    if (data.length === 0) return
    this.tag(field, 2)
    this.varint(data.length)
    this.put(data)
  }

  string(field: number, value: string): void {
    this.lengthDelimited(field, utf8.encode(value))
  }

  uint(field: number, value: number): void {
    if (value === 0) return
    this.tag(field, 0)
    this.varint(value)
  }

  bool(field: number, value: boolean): void {
    if (!value) return
    this.tag(field, 0)
    this.varint(1)
  }

  finish(): Uint8Array {
    const out = new Uint8Array(this.size)
    let at = 0
    for (const part of this.parts) {
      out.set(part, at)
      at += part.length
    }
    return out
  }
}

class Reader {
  private at = 0
  constructor(private readonly bytes: Uint8Array) {}

  get done(): boolean {
    return this.at >= this.bytes.length
  }

  varint(): bigint {
    let result = 0n
    let shift = 0n
    for (;;) {
      if (this.at >= this.bytes.length) throw new Error('truncated varint')
      if (shift > 63n) throw new Error('varint too long')
      const b = this.bytes[this.at++]!
      result |= BigInt(b & 0x7f) << shift
      if ((b & 0x80) === 0) return result
      shift += 7n
    }
  }

  take(length: number): Uint8Array {
    if (this.at + length > this.bytes.length) throw new Error('truncated field')
    const out = this.bytes.subarray(this.at, this.at + length)
    this.at += length
    return out
  }

  /** Each field as its number, wire type and value. */
  *fields(): Generator<[number, number, bigint | Uint8Array]> {
    while (!this.done) {
      const key = this.varint()
      const field = Number(key >> 3n)
      const wire = Number(key & 7n)
      switch (wire) {
        case 0:
          yield [field, wire, this.varint()]
          break
        case 1:
          yield [field, wire, this.take(8)]
          break
        case 2:
          yield [field, wire, this.take(Number(this.varint()))]
          break
        case 5:
          yield [field, wire, this.take(4)]
          break
        default:
          throw new Error(`unknown wire type ${wire}`)
      }
    }
  }
}

export function encodeRequest(request: Request): Uint8Array {
  const w = new Writer()
  w.lengthDelimited(1, request.id)
  w.uint(2, request.atMs)
  w.string(3, request.method)
  w.string(4, request.params)
  w.string(5, request.role)
  return w.finish()
}

export function decodeRequest(bytes: Uint8Array): Request {
  const request: Request = { id: new Uint8Array(), atMs: 0, method: '', params: '', role: '' }
  for (const [field, wire, value] of new Reader(bytes).fields()) {
    if (field === 1 && wire === 2) request.id = Uint8Array.from(value as Uint8Array)
    else if (field === 2 && wire === 0) request.atMs = Number(value as bigint)
    else if (field === 3 && wire === 2) request.method = fromUtf8.decode(value as Uint8Array)
    else if (field === 4 && wire === 2) request.params = fromUtf8.decode(value as Uint8Array)
    else if (field === 5 && wire === 2) request.role = fromUtf8.decode(value as Uint8Array)
  }
  return request
}

export function encodeResponse(response: Response): Uint8Array {
  const w = new Writer()
  w.bool(1, response.ok)
  w.string(2, response.result)
  return w.finish()
}

export function decodeResponse(bytes: Uint8Array): Response {
  const response: Response = { ok: false, result: '' }
  for (const [field, wire, value] of new Reader(bytes).fields()) {
    if (field === 1 && wire === 0) response.ok = (value as bigint) !== 0n
    else if (field === 2 && wire === 2) response.result = fromUtf8.decode(value as Uint8Array)
  }
  return response
}

/** The message after its length, four bytes big-endian. */
export function frame(message: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + message.length)
  new DataView(out.buffer).setUint32(0, message.length, false)
  out.set(message, 4)
  return out
}

/**
 * Reads one framed message from chunks as they come, refusing one longer
 * than `most` before reading it.
 */
export async function readFramed(
  chunks: AsyncIterable<Uint8Array | { subarray(): Uint8Array }>,
  most: number,
): Promise<Uint8Array> {
  // Chunks are kept as they come and joined once: copying the whole on
  // each would be quadratic in a large answer.
  const parts: Uint8Array[] = []
  let have = 0
  let want = -1
  const join = (length: number): Uint8Array => {
    const out = new Uint8Array(length)
    let at = 0
    for (const part of parts) {
      if (at >= length) break
      const take = Math.min(part.length, length - at)
      out.set(part.subarray(0, take), at)
      at += take
    }
    return out
  }
  for await (const chunk of chunks) {
    const bytes = chunk instanceof Uint8Array ? chunk : chunk.subarray()
    parts.push(bytes)
    have += bytes.length
    if (want < 0 && have >= 4) {
      want = new DataView(join(4).buffer).getUint32(0, false)
      if (want > most) throw new Error(`${want} bytes: more than ${most}`)
    }
    if (want >= 0 && have >= 4 + want) return join(4 + want).slice(4)
  }
  throw new Error('the stream ended before its message')
}
