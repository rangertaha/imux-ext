// A port taken before the background is ready for it: what comes on it is
// kept and given to the listener added later, in order, so a page's first
// message (its hello) is not lost while the background starts.

export interface HeldPort {
  name: string
  sender?: { tab?: { id?: number }; frameId?: number; url?: string; origin?: string }
  postMessage(message: unknown): void
  onMessage: { addListener(listener: (message: unknown) => void): void }
  onDisconnect: { addListener(listener: () => void): void }
  disconnect(): void
}

export function hold(port: HeldPort): HeldPort {
  const early: unknown[] = []
  const messageListeners: ((message: unknown) => void)[] = []
  const disconnectListeners: (() => void)[] = []
  let gone = false
  port.onMessage.addListener((message) => {
    if (messageListeners.length === 0) early.push(message)
    else for (const listener of messageListeners) listener(message)
  })
  port.onDisconnect.addListener(() => {
    gone = true
    for (const listener of disconnectListeners) listener()
  })
  return {
    name: port.name,
    ...(port.sender ? { sender: port.sender } : {}),
    postMessage: (message) => port.postMessage(message),
    disconnect: () => port.disconnect(),
    onMessage: {
      addListener(listener) {
        messageListeners.push(listener)
        if (messageListeners.length === 1) for (const message of early.splice(0)) listener(message)
      },
    },
    onDisconnect: {
      addListener(listener) {
        // Gone before anyone listened: told at once (after what came on it).
        if (gone) queueMicrotask(listener)
        else disconnectListeners.push(listener)
      },
    },
  }
}
