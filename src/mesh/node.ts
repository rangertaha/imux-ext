// The browser as a node of the imux mesh: a libp2p peer of its own, over
// WebSockets (a browser cannot speak raw TCP or QUIC), with Noise and Yamux
// as imux's nodes speak them, answering and making calls on
// /imux/mesh/call/0 and taking and sending gossip as imux's events.

import { createLibp2p, type Libp2p } from 'libp2p'
import { webSockets } from '@libp2p/websockets'
import { noise } from '@chainsafe/libp2p-noise'
import { yamux } from '@chainsafe/libp2p-yamux'
import { identify } from '@libp2p/identify'
import { gossipsub, type GossipSub } from '@libp2p/gossipsub'
import { generateKeyPair, privateKeyFromProtobuf, privateKeyToProtobuf } from '@libp2p/crypto/keys'
import { peerIdFromString } from '@libp2p/peer-id'
import { multiaddr } from '@multiformats/multiaddr'
import type { PeerId, PrivateKey, Stream, Connection } from '@libp2p/interface'
import {
  CALL_PROTOCOL,
  MOST_REQUEST,
  MOST_RESPONSE,
  decodeRequest,
  decodeResponse,
  encodeRequest,
  encodeResponse,
  frame,
  readFramed,
  type Response,
} from './wire.js'
import { BURST, Bucket, RATE, READS, Replays, atLeast, callRole, fresh, isTopic, type Role } from './guard.js'
import type { NodeEntry } from '../shared/settings.js'

/** How long a call waits for its answer, as imux-mesh's do. */
export const CALL_WAIT_MS = 30_000
/** The largest gossip message imux-mesh takes (its max_transmit_size). */
export const MOST_EVENT = 64 * 1024
/**
 * The largest event payload sent: the message around it (author, sequence
 * number, topic, signature) has to fit in MOST_EVENT too, or imux's nodes
 * drop it unseen.
 */
export const MOST_PAYLOAD = MOST_EVENT - 1024

/** Who made a call, as this browser knows them. */
export interface Caller {
  name: string
  id: string
  /** The role it calls with: the lower of its own here and the one it asked for. */
  role: Role
}

export type MethodHandler = (params: unknown, caller: Caller) => Promise<unknown>

export interface Method {
  /** The least role a caller needs. */
  role: Role
  handler: MethodHandler
}

export interface MeshEvent {
  topic: string
  data: unknown
  atMs: number
  /** The node that published it, by name if it is one of ours. */
  from: string
}

export interface NodeStatus {
  peerId: string
  started: boolean
  nodes: { name: string; addr: string; connected: boolean; error?: string }[]
}

export interface Audit {
  atMs: number
  peer: string
  method: string
  status: string
}

/** Gossip topics carry imux's topics under `imux/` (node.rs gossip_topic). */
const wireTopic = (topic: string): string => `imux/${topic}`

export class MeshNode {
  private libp2p?: Libp2p<{ pubsub: GossipSub }>
  private nodes: NodeEntry[] = []
  private errors = new Map<string, string>()
  private replays = new Replays()
  /** Each node's allowance of calls, and of reads (calls as a viewer), as imux gives them. */
  private allowances = new Map<string, { calls: Bucket; reads: Bucket }>()
  private topics = new Set<string>()
  private eventListeners = new Set<(event: MeshEvent) => void>()
  private auditListeners = new Set<(entry: Audit) => void>()

  constructor(
    private readonly key: PrivateKey,
    private readonly methods: Map<string, Method>,
  ) {}

  /** The browser's key, made on its first run and kept from then on. */
  static async key(load: () => Promise<Uint8Array | undefined>, keep: (bytes: Uint8Array) => Promise<void>): Promise<PrivateKey> {
    const stored = await load()
    if (stored) return privateKeyFromProtobuf(stored)
    const key = await generateKeyPair('Ed25519')
    await keep(privateKeyToProtobuf(key))
    return key
  }

  get peerId(): string {
    return this.libp2p?.peerId.toString() ?? ''
  }

  async start(): Promise<void> {
    if (this.libp2p) return
    this.libp2p = await createLibp2p({
      privateKey: this.key,
      // It dials out only: a browser cannot listen.
      addresses: { listen: [] },
      transports: [webSockets()],
      connectionEncrypters: [noise()],
      streamMuxers: [yamux()],
      connectionGater: {
        // Only the nodes it is given: no one else gets a connection.
        denyDialPeer: async (peer: PeerId) => !this.allowed(peer),
        // libp2p's browser build refuses private addresses unless told
        // otherwise, but a node on 127.0.0.1 or the LAN is the usual case,
        // and the browser only dials the addresses it was given.
        denyDialMultiaddr: async () => false,
        denyInboundEncryptedConnection: async (peer: PeerId) => !this.allowed(peer),
        denyOutboundEncryptedConnection: async (peer: PeerId) => !this.allowed(peer),
      },
      services: {
        identify: identify(),
        pubsub: gossipsub({
          // Signed by their authors and checked strictly, as imux's are.
          globalSignaturePolicy: 'StrictSign',
          allowPublishToZeroTopicPeers: true,
          emitSelf: false,
          maxInboundDataLength: MOST_EVENT,
        }),
      },
    })
    await this.libp2p.handle(CALL_PROTOCOL, (stream, connection) => this.answer(stream, connection), {
      maxInboundStreams: 64,
    })
    this.libp2p.services.pubsub.addEventListener('message', (event) => {
      const message = event.detail
      if (message.type !== 'signed') return
      this.heard(message.from, message.topic, message.data)
    })
    this.libp2p.addEventListener('peer:disconnect', () => void this.connect())
    for (const topic of this.topics) this.libp2p.services.pubsub.subscribe(wireTopic(topic))
    await this.connect()
  }

  async stop(): Promise<void> {
    await this.libp2p?.stop()
    this.libp2p = undefined
  }

  /** The nodes to reach; dials those not connected. */
  async setNodes(nodes: NodeEntry[]): Promise<void> {
    this.nodes = nodes
    if (this.libp2p) {
      for (const connection of this.libp2p.getConnections()) {
        if (!this.allowed(connection.remotePeer)) await connection.close()
      }
      await this.connect()
    }
  }

  /** Dials every node it is not connected to; a failure is kept for status. */
  async connect(): Promise<void> {
    const node = this.libp2p
    if (!node) return
    await Promise.all(
      this.nodes.map(async (entry) => {
        try {
          const peer = this.peerOf(entry)
          if (node.getConnections(peer).length > 0) return
          await node.dial(multiaddr(entry.addr), { signal: AbortSignal.timeout(10_000) })
          this.errors.delete(entry.name)
        } catch (err) {
          this.errors.set(entry.name, (err as Error).message)
        }
      }),
    )
  }

  status(): NodeStatus {
    return {
      peerId: this.peerId,
      started: this.libp2p !== undefined,
      nodes: this.nodes.map((entry) => {
        let connected: boolean
        try {
          connected = (this.libp2p?.getConnections(this.peerOf(entry)).length ?? 0) > 0
        } catch {
          connected = false
        }
        const error = this.errors.get(entry.name)
        return { name: entry.name, addr: entry.addr, connected, ...(error ? { error } : {}) }
      }),
    }
  }

  /** Calls `method` on the node named `name`, as imux's `mesh.call` does. */
  async call(name: string, method: string, params: unknown = {}, role = ''): Promise<unknown> {
    const node = this.libp2p
    if (!node) throw new Error('the mesh is not started')
    const entry = this.nodes.find((n) => n.name === name)
    if (!entry) throw new Error(`no node named ${name}`)
    // One deadline for the whole call, dialing included.
    const deadline = Date.now() + CALL_WAIT_MS
    const stream = await node.dialProtocol(multiaddr(entry.addr), CALL_PROTOCOL, {
      signal: AbortSignal.timeout(CALL_WAIT_MS),
    })
    try {
      const id = crypto.getRandomValues(new Uint8Array(16))
      const request = encodeRequest({ id, atMs: Date.now(), method, params: JSON.stringify(params), role })
      if (request.length > MOST_REQUEST) throw new Error('the request is over 1 MiB')
      stream.send(frame(request))
      await stream.close()
      const response = decodeResponse(
        await withTimeout(readFramed(stream, MOST_RESPONSE), Math.max(0, deadline - Date.now()), `${method} on ${name}`),
      )
      if (!response.ok) throw new Error(response.result)
      return response.result === '' ? null : JSON.parse(response.result)
    } catch (err) {
      stream.abort(err as Error)
      throw err
    }
  }

  /** Takes the events of `topics` from now on (`build.done`; no patterns). */
  setTopics(topics: Iterable<string>): void {
    const next = new Set([...topics].filter(isTopic))
    const pubsub = this.libp2p?.services.pubsub
    for (const topic of this.topics) if (!next.has(topic)) pubsub?.unsubscribe(wireTopic(topic))
    for (const topic of next) if (!this.topics.has(topic)) pubsub?.subscribe(wireTopic(topic))
    this.topics = next
  }

  /** Publishes an event to the nodes that take `topic` from this browser. */
  async publish(topic: string, data: unknown): Promise<void> {
    if (!isTopic(topic)) throw new Error(`${JSON.stringify(topic)} is no topic`)
    const pubsub = this.libp2p?.services.pubsub
    if (!pubsub) throw new Error('the mesh is not started')
    const bytes = new TextEncoder().encode(JSON.stringify({ topic, data, at_ms: Date.now() }))
    if (bytes.length > MOST_PAYLOAD) throw new Error(`the event is ${bytes.length} bytes: more than ${MOST_PAYLOAD}`)
    await pubsub.publish(wireTopic(topic), bytes)
  }

  onEvent(listener: (event: MeshEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => this.eventListeners.delete(listener)
  }

  onAudit(listener: (entry: Audit) => void): () => void {
    this.auditListeners.add(listener)
    return () => this.auditListeners.delete(listener)
  }

  private peerOf(entry: NodeEntry): PeerId {
    const id = multiaddr(entry.addr).getComponents().findLast((c) => c.name === 'p2p')?.value
    if (!id) throw new Error(`${entry.name}: its address has no /p2p/ peer id`)
    return peerIdFromString(id)
  }

  private entryOf(peer: PeerId): NodeEntry | undefined {
    return this.nodes.find((entry) => {
      try {
        return this.peerOf(entry).equals(peer)
      } catch {
        return false
      }
    })
  }

  private allowed(peer: PeerId): boolean {
    return this.entryOf(peer) !== undefined
  }

  /** A call from a node: checked, run, answered, and kept in the audit. */
  private async answer(stream: Stream, connection: Connection): Promise<void> {
    const entry = this.entryOf(connection.remotePeer)
    let method = '?'
    let response: Response
    try {
      if (!entry) throw new Error('this node is not allowed here')
      const request = decodeRequest(
        // A request that never comes: the stream is reset, not left half open.
        await withTimeout(readFramed(stream, MOST_REQUEST), CALL_WAIT_MS, 'the request', (err) => stream.abort(err)),
      )
      method = request.method
      const now = Date.now()
      const stale = fresh(request.atMs, now)
      if (stale) throw new Error(stale)
      if (request.id.length !== 16) throw new Error('its id is not 16 bytes')
      if (!this.replays.first(request.id, now)) throw new Error('it is a replay')
      const role = callRole(entry.role, request.role)
      if (!this.allowance(entry, role, now)) throw new Error(`rate limited: too many ${role === 'viewer' ? 'reads' : 'requests'}`)
      // A node with a CA shows its chain first; the browser takes none, and the node goes on.
      if (request.method === 'mesh.cert') throw new Error('no certificates: this browser is allowed by peer id')
      const found = this.methods.get(request.method)
      if (!found) throw new Error(`no method ${request.method}`)
      if (!atLeast(role, found.role)) throw new Error(`${request.method} needs ${found.role}, not ${role}`)
      const params: unknown = request.params === '' ? {} : JSON.parse(request.params)
      const result = await found.handler(params, { name: entry.name, id: connection.remotePeer.toString(), role })
      response = { ok: true, result: JSON.stringify(result ?? null) }
      this.audit(entry.name, method, 'ok')
    } catch (err) {
      response = { ok: false, result: (err as Error).message }
      this.audit(entry?.name ?? connection.remotePeer.toString(), method, `refused: ${response.result}`)
    }
    if (stream.status !== 'open') return
    try {
      let bytes = encodeResponse(response)
      if (bytes.length > MOST_RESPONSE) bytes = encodeResponse({ ok: false, result: 'the answer is over 32 MiB' })
      stream.send(frame(bytes))
      await stream.close()
    } catch (err) {
      stream.abort(err as Error)
    }
  }

  /** An event from the mesh: taken only as imux's nodes take them. */
  private heard(from: PeerId, wire: string, data: Uint8Array): void {
    const entry = this.entryOf(from)
    // An event makes things happen here (scripts' triggers, FDC3 channels),
    // so it is taken as a call that changes something would be: not from a viewer.
    if (!entry || !atLeast(entry.role, 'operator')) return
    let payload: { topic?: unknown; data?: unknown; at_ms?: unknown }
    try {
      payload = JSON.parse(new TextDecoder().decode(data)) as typeof payload
    } catch {
      return
    }
    if (typeof payload !== 'object' || payload === null) return
    const topic = typeof payload.topic === 'string' ? payload.topic : ''
    if (wireTopic(topic) !== wire || !isTopic(topic)) return
    const atMs = typeof payload.at_ms === 'number' ? payload.at_ms : 0
    if (fresh(atMs, Date.now())) return
    const event: MeshEvent = { topic, data: payload.data, atMs, from: entry.name }
    for (const listener of this.eventListeners) listener(event)
  }

  private allowance(entry: NodeEntry, role: Role, nowMs: number): boolean {
    let buckets = this.allowances.get(entry.name)
    if (!buckets) {
      buckets = { calls: new Bucket(RATE, BURST), reads: new Bucket(RATE * READS, BURST * READS) }
      this.allowances.set(entry.name, buckets)
    }
    return (role === 'viewer' ? buckets.reads : buckets.calls).take(nowMs)
  }

  private audit(peer: string, method: string, status: string): void {
    const entry: Audit = { atMs: Date.now(), peer, method, status }
    for (const listener of this.auditListeners) listener(entry)
  }
}

async function withTimeout<T>(promise: Promise<T>, ms: number, what: string, onTimeout?: (err: Error) => void): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${what}: no answer in ${Math.round(ms / 1000)} s`)
      onTimeout?.(err)
      reject(err)
    }, ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}
