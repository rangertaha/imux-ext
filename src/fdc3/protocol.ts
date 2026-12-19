// What passes between a page's `window.fdc3`, the relay content script and
// the background's desktop agent.

export const FDC3_PORT = 'imux-fdc3'
export const TAG = '__imuxFdc3'

export interface Context {
  type: string
  id?: Record<string, unknown>
  name?: string
  [key: string]: unknown
}

export interface ChannelInfo {
  id: string
  type: 'user' | 'app' | 'private'
  displayMetadata?: { name?: string; color?: string; glyph?: string }
}

export type Op =
  | { op: 'getInfo' }
  | { op: 'broadcast'; context: Context; channelId?: string }
  | { op: 'addContextListener'; listenerId: string; contextType: string | null; channelId?: string | null }
  | { op: 'removeListener'; listenerId: string }
  | { op: 'getUserChannels' }
  | { op: 'joinUserChannel'; channelId: string }
  | { op: 'leaveCurrentChannel' }
  | { op: 'getCurrentChannel' }
  | { op: 'getOrCreateChannel'; channelId: string }
  | { op: 'getCurrentContext'; channelId: string; contextType?: string | null }
  | { op: 'addIntentListener'; listenerId: string; intent: string }
  | { op: 'raiseIntent'; intent: string; context: Context }
  | { op: 'raiseIntentForContext'; context: Context }
  | { op: 'findIntent'; intent: string; context?: Context; resultType?: string }
  | { op: 'findIntentsByContext'; context: Context; resultType?: string }
  | { op: 'intentResult'; invocationId: string; ok: boolean; value?: unknown; error?: string }
  /** A raised intent's result, once its handler has one (IntentResolution.getResult). */
  | { op: 'getResult'; invocationId: string }

/** Page → relay → background. */
export interface OpRequest {
  [TAG]: 'req'
  id: string
  body: Op
}

/** Background → relay → page. */
export type Push =
  | { [TAG]: 'res'; id: string; ok: true; value: unknown }
  | { [TAG]: 'res'; id: string; ok: false; error: string }
  | { [TAG]: 'context'; listenerId: string; context: Context; source?: { appId: string; instanceId?: string } }
  | { [TAG]: 'intent'; listenerId: string; invocationId: string; context: Context; source?: { appId: string; instanceId?: string } }
  | { [TAG]: 'channel'; channel: ChannelInfo | null }
  /** The relay connected again (the background slept): what was asked is lost, and listeners are added anew. */
  | { [TAG]: 'reset' }

/** The FDC3 standard's errors, as strings (2.x). */
export const Errors = {
  NoAppsFound: 'NoAppsFound',
  ResolverUnavailable: 'ResolverUnavailable',
  TargetAppUnavailable: 'TargetAppUnavailable',
  IntentDeliveryFailed: 'IntentDeliveryFailed',
  NoChannelFound: 'NoChannelFound',
  AccessDenied: 'AccessDenied',
  CreationFailed: 'CreationFailed',
  MalformedContext: 'MalformedContext',
  NotImplemented: 'NotImplemented',
  IntentHandlerRejected: 'IntentHandlerRejected',
  NoResultReturned: 'NoResultReturned',
} as const

/** The user channels FDC3 recommends. */
export const USER_CHANNELS: ChannelInfo[] = [
  ['fdc3.channel.1', 'Red', '#da2d2d'],
  ['fdc3.channel.2', 'Orange', '#eb8333'],
  ['fdc3.channel.3', 'Yellow', '#e1d00e'],
  ['fdc3.channel.4', 'Green', '#20a93b'],
  ['fdc3.channel.5', 'Cyan', '#1fb2cb'],
  ['fdc3.channel.6', 'Blue', '#3762c8'],
  ['fdc3.channel.7', 'Magenta', '#b534d0'],
  ['fdc3.channel.8', 'Purple', '#6c2db9'],
].map(([id, name, color]) => ({
  id: id!,
  type: 'user' as const,
  displayMetadata: { name: name!, color: color!, glyph: String(id!.split('.').pop()) },
}))

export function isContext(value: unknown): value is Context {
  return typeof value === 'object' && value !== null && typeof (value as Context).type === 'string' && (value as Context).type !== ''
}
