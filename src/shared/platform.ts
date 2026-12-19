// What the two browsers differ in: the userScripts API (Chrome's behind a
// switch the user turns on; Firefox's an optional permission).

import browser from 'webextension-polyfill'

export interface UserScriptsApi {
  register(scripts: object[]): Promise<void>
  update?(scripts: object[]): Promise<void>
  unregister(filter?: { ids?: string[] }): Promise<void>
  getScripts(filter?: { ids?: string[] }): Promise<{ id: string }[]>
  configureWorld(properties: { csp?: string; messaging?: boolean }): Promise<void> | void
  /** Chrome 135 and later; Firefox has none, so pages open before need a reload there. */
  execute?(injection: {
    target: { tabId: number; allFrames?: boolean }
    js: { file: string }[]
    world?: 'USER_SCRIPT'
    injectImmediately?: boolean
  }): Promise<unknown>
}

interface Globals {
  chrome?: { userScripts?: UserScriptsApi; runtime?: { getURL(p: string): string } }
  browser?: { userScripts?: UserScriptsApi }
}

export const isFirefox = typeof (globalThis as Globals).browser !== 'undefined' && navigator.userAgent.includes('Firefox')

/** The userScripts API, or why there is none. */
export async function userScripts(): Promise<{ api?: UserScriptsApi; why?: string }> {
  const g = globalThis as Globals
  if (isFirefox) {
    const granted = await browser.permissions.contains({ permissions: ['userScripts' as never] })
    if (!granted) return { why: 'Firefox: allow user scripts on the options page' }
    const api = g.browser?.userScripts
    return api ? { api } : { why: 'this Firefox has no userScripts API (140 or later is needed)' }
  }
  try {
    const api = g.chrome?.userScripts
    // Chrome makes the namespace throw until "Allow User Scripts" is on.
    if (api) {
      await api.getScripts()
      return { api }
    }
  } catch {
    // fall through
  }
  return { why: 'Chrome: turn on "Allow User Scripts" in the extension\'s details (chrome://extensions)' }
}

/** Asks for what scripts need: the userScripts permission (Firefox) and every site. */
export async function askForAccess(): Promise<boolean> {
  const permissions = isFirefox ? ['userScripts'] : []
  return browser.permissions.request({ permissions: permissions as never[], origins: ['<all_urls>'] })
}

export async function hasSiteAccess(): Promise<boolean> {
  return browser.permissions.contains({ origins: ['<all_urls>'] })
}
