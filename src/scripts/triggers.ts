// Triggers as the editor writes them, one a line:
//   load | url | interval 5000 | mutation .price | event tabs.activated

import { LEAST_INTERVAL, MOST_INTERVAL, type Trigger } from './model.js'

export function formatTriggers(triggers: Trigger[]): string {
  return triggers
    .map((t) => {
      switch (t.on) {
        case 'load':
        case 'url':
          return t.on
        case 'interval':
          return `interval ${t.ms}`
        case 'mutation':
          return `mutation ${t.selector}`
        case 'event':
          return `event ${t.name}`
      }
    })
    .join('\n')
}

export function parseTriggers(text: string): { triggers: Trigger[]; errors: string[] } {
  const triggers: Trigger[] = []
  const errors: string[] = []
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim()
    if (line === '' || line.startsWith('#')) return
    const [word = '', ...rest] = line.split(/\s+/)
    const arg = rest.join(' ')
    switch (word) {
      case 'load':
      case 'url':
        triggers.push({ on: word })
        break
      case 'interval': {
        const ms = Number(arg)
        if (!Number.isInteger(ms) || ms < LEAST_INTERVAL || ms > MOST_INTERVAL) {
          errors.push(`line ${i + 1}: interval MS, ${LEAST_INTERVAL} to ${MOST_INTERVAL}`)
        }
        else triggers.push({ on: 'interval', ms })
        break
      }
      case 'mutation':
        if (arg === '') errors.push(`line ${i + 1}: mutation SELECTOR`)
        else triggers.push({ on: 'mutation', selector: arg })
        break
      case 'event':
        if (arg === '') errors.push(`line ${i + 1}: event NAME (tabs.activated, imux:TOPIC, fdc3:TYPE)`)
        else triggers.push({ on: 'event', name: arg })
        break
      default:
        errors.push(`line ${i + 1}: ${word}? (load, url, interval, mutation, event)`)
    }
  })
  return { triggers, errors }
}
