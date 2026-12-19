// imux's themes, so the extension's pages look like the session: the
// session's own colours when imux gives them (`session.theme`), else the
// palette of the theme named in Options, as imux defines it.

/** The colours the pages draw with: imux's `client.<role>` names. */
export interface Theme {
  name: string
  focused: string
  selected: string
  unfocused: string
  indicator: string
  scope: string
  ground: string
  tabs: string
  heading: string
  column: string
  text: string
  muted: string
  mode: string
  danger: string
  warning: string
  ok: string
  info: string
  new: string
  /** The terminal's palette, for terminals in the browser, when imux gives one. */
  terminal?: { foreground?: string; background?: string; cursor?: string; ansi?: string[] }
}

type Colours = Omit<Theme, 'name' | 'terminal'>

const TRON: Colours = {
  focused: '#39ff14',
  selected: '#39ff14',
  unfocused: '#2f8a99',
  indicator: '#ff9a1f',
  scope: '#7df9ff',
  ground: '#05070a',
  tabs: '#0b2a33',
  heading: '#101c24',
  column: '#0d1f27',
  text: '#d8f6ff',
  muted: '#7a9aa8',
  mode: '#ff9a1f',
  danger: '#ff4d5e',
  warning: '#ff9a1f',
  ok: '#3dff9a',
  info: '#4d9dff',
  new: '#4fc3ff',
}

const AMBER: Colours = {
  focused: '#e3a857',
  selected: '#e3a857',
  unfocused: '#5c7389',
  indicator: '#62b4c6',
  scope: '#8fc9a3',
  ground: '#0b0f14',
  tabs: '#1a2733',
  heading: '#151d26',
  column: '#18222c',
  text: '#d7dee7',
  muted: '#8592a1',
  mode: '#e0707a',
  danger: '#e8747d',
  warning: '#f0884a',
  ok: '#98c379',
  info: '#61afef',
  new: '#56b6c2',
}

const MONO: Colours = {
  focused: '#ffffff',
  selected: '#ffffff',
  unfocused: '#6e6e6e',
  indicator: '#cfcfcf',
  scope: '#bdbdbd',
  ground: '#0b0b0b',
  tabs: '#262626',
  heading: '#1c1c1c',
  column: '#202020',
  text: '#e6e6e6',
  muted: '#9e9e9e',
  mode: '#ffffff',
  danger: '#f2f2f2',
  warning: '#d9d9d9',
  ok: '#c4c4c4',
  info: '#b0b0b0',
  new: '#e0e0e0',
}

const LIGHT: Colours = {
  focused: '#006e85',
  selected: '#006e85',
  unfocused: '#5c7782',
  indicator: '#b85700',
  scope: '#2b7a78',
  ground: '#fafafa',
  tabs: '#d5e2e8',
  heading: '#e8eef1',
  column: '#eef3f5',
  text: '#1b2430',
  muted: '#56626e',
  mode: '#b85700',
  danger: '#b3261e',
  warning: '#9a4800',
  ok: '#1e6b30',
  info: '#1a5fb4',
  new: '#006e85',
}

/** imux's theme files: a base palette and the colours they change. */
const OCEAN: Colours = {
  ...TRON,
  focused: '#ffd166',
  selected: '#ffd166',
  unfocused: '#3f6f9a',
  indicator: '#ff8fa3',
  scope: '#9ad1ff',
  mode: '#ff8fa3',
  ground: '#06111f',
  tabs: '#0d2236',
  heading: '#0b1b2c',
  column: '#0a1828',
  text: '#e3f0ff',
  muted: '#8fa9c4',
  danger: '#ff6b6b',
  warning: '#ffb454',
  ok: '#5af2b0',
  info: '#6cb6ff',
}

const EMBER: Colours = {
  ...AMBER,
  focused: '#ff7a3d',
  selected: '#ff7a3d',
  unfocused: '#8a4f3a',
  indicator: '#ffd23f',
  scope: '#ffb38a',
  mode: '#ffd23f',
  ground: '#140b08',
  tabs: '#2a160f',
  heading: '#22120c',
  column: '#1d100b',
  text: '#ffeadd',
  muted: '#c29a86',
  danger: '#ff5a5f',
  warning: '#ffc145',
  ok: '#9be564',
  info: '#7ab8ff',
}

const FOREST: Colours = {
  ...TRON,
  focused: '#a6ff4d',
  selected: '#a6ff4d',
  unfocused: '#3c7a55',
  indicator: '#ffcf5c',
  scope: '#c8ffa3',
  mode: '#ffcf5c',
  ground: '#07120c',
  tabs: '#0f2418',
  heading: '#0c1d13',
  column: '#0b1a11',
  text: '#e3f7e9',
  muted: '#93b5a0',
  danger: '#ff6b6b',
  warning: '#ffc15c',
  ok: '#6fe3a0',
  info: '#7cc4ff',
}

const PALETTES: Record<string, Colours> = { tron: TRON, amber: AMBER, mono: MONO, light: LIGHT, ocean: OCEAN, ember: EMBER, forest: FOREST }

/** The themes imux has, the default first. */
export const THEME_NAMES = Object.keys(PALETTES)

/** The palette named `name`, else imux's default. */
export function named(name: string): Theme {
  const colours = PALETTES[name] ?? TRON
  return { name: PALETTES[name] ? name : 'tron', ...colours }
}

const HEX = /^#[0-9a-f]{6}$/i

/**
 * The session's theme as imux gives it (`session.theme`): its colours over
 * the palette it is based on, a colour that is no `#rrggbb` left out.
 */
export function fromSession(raw: unknown): Theme | null {
  if (typeof raw !== 'object' || raw === null) return null
  const answer = raw as { theme?: unknown; colours?: unknown; terminal?: unknown }
  const base = named(typeof answer.theme === 'string' ? answer.theme : 'tron')
  const colours = typeof answer.colours === 'object' && answer.colours !== null ? (answer.colours as Record<string, unknown>) : {}
  const theme: Theme = { ...base, name: typeof answer.theme === 'string' ? answer.theme : base.name }
  for (const key of Object.keys(TRON) as (keyof Colours)[]) {
    const value = colours[key]
    if (typeof value === 'string' && HEX.test(value)) theme[key] = value
  }
  if (typeof answer.terminal === 'object' && answer.terminal !== null) {
    const t = answer.terminal as Record<string, unknown>
    const colour = (v: unknown): string | undefined => (typeof v === 'string' && HEX.test(v) ? v : undefined)
    const ansi = Array.isArray(t.ansi) ? t.ansi.map(colour).filter((c): c is string => c !== undefined) : []
    theme.terminal = {
      ...(colour(t.foreground) ? { foreground: colour(t.foreground) } : {}),
      ...(colour(t.background) ? { background: colour(t.background) } : {}),
      ...(colour(t.cursor) ? { cursor: colour(t.cursor) } : {}),
      ...(ansi.length === 16 ? { ansi } : {}),
    }
  }
  return theme
}

/** Whether a ground is light, by its luminance (WCAG 2), as imux decides what to draw on it. */
export function isLight(colour: string): boolean {
  if (!HEX.test(colour)) return false
  const channel = (i: number): number => {
    const c = parseInt(colour.slice(i, i + 2), 16) / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5) > 0.4
}
