import { describe, expect, it } from 'vitest'
import { decodeRequest, decodeResponse, encodeRequest, encodeResponse, frame, readFramed, MOST_REQUEST } from '../src/mesh/wire.js'

async function* chunks(...parts: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const part of parts) yield part
}

describe('wire', () => {
  const request = { id: new Uint8Array(16).fill(7), atMs: 1_700_000_000_000, method: 'pane.list', params: '{}', role: 'viewer' }

  it('encodes a request as prost does', () => {
    const bytes = encodeRequest(request)
    // field 1, bytes: 0x0a, 16, then the id
    expect([...bytes.slice(0, 2)]).toEqual([0x0a, 16])
    // field 2, varint 1_700_000_000_000
    expect([...bytes.slice(18, 25)]).toEqual([0x10, 0x80, 0xd0, 0x95, 0xff, 0xbc, 0x31])
    // field 3, "pane.list"
    expect([...bytes.slice(25, 27)]).toEqual([0x1a, 9])
    expect(new TextDecoder().decode(bytes.slice(27, 36))).toBe('pane.list')
    expect(decodeRequest(bytes)).toEqual(request)
  })

  it('leaves out default fields and skips unknown ones', () => {
    expect([...encodeResponse({ ok: false, result: '' })]).toEqual([])
    const ok = encodeResponse({ ok: true, result: '[]' })
    expect([...ok]).toEqual([0x08, 1, 0x12, 2, 0x5b, 0x5d])
    // An unknown field 9 (varint) is passed over.
    expect(decodeResponse(Uint8Array.from([0x48, 5, ...ok]))).toEqual({ ok: true, result: '[]' })
  })

  it('frames with four bytes big-endian and reads across chunks', async () => {
    const framed = frame(encodeRequest(request))
    expect(new DataView(framed.buffer).getUint32(0, false)).toBe(framed.length - 4)
    const back = await readFramed(chunks(framed.slice(0, 3), framed.slice(3, 10), framed.slice(10)), MOST_REQUEST)
    expect(decodeRequest(back)).toEqual(request)
  })

  it('refuses a length past the most before reading it', async () => {
    const huge = new Uint8Array(4)
    new DataView(huge.buffer).setUint32(0, 0xffffffff, false)
    await expect(readFramed(chunks(huge), MOST_REQUEST)).rejects.toThrow(/more than/)
  })

  it('refuses a stream that ends early', async () => {
    const framed = frame(encodeRequest(request))
    await expect(readFramed(chunks(framed.slice(0, 8)), MOST_REQUEST)).rejects.toThrow(/ended/)
  })
})
