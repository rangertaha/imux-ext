// Topics as imux takes them: words of [A-Za-z0-9_-] joined by dots; a
// subscription may also end in `.*`, or be `*`.

export function isTopic(topic: string): boolean {
  return /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(topic)
}

export function isSubscription(topic: string): boolean {
  return topic === '*' || isTopic(topic) || (topic.endsWith('.*') && isTopic(topic.slice(0, -2)))
}

/** `id` made into a topic word: anything else becomes '_'. */
export function topicWord(id: string): string {
  const word = id.replace(/[^A-Za-z0-9_-]/g, '_')
  return word === '' ? '_' : word
}
