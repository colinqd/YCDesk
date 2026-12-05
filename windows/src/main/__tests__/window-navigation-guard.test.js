import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import guardModule from '../window-navigation-guard.js'

const { installWindowNavigationGuards } = guardModule

function makeWindow() {
  const webContents = new EventEmitter()
  webContents.setWindowOpenHandler = vi.fn()
  return { webContents }
}

describe('window navigation guards', () => {
  it('blocks renderer-initiated navigation to external and alternate local pages', () => {
    const window = makeWindow()
    installWindowNavigationGuards(window)
    for (const url of ['https://attacker.example/', 'file:///tmp/attacker.html', 'http://localhost:3000/']) {
      const event = { preventDefault: vi.fn() }
      window.webContents.emit('will-navigate', event, url)
      expect(event.preventDefault).toHaveBeenCalledOnce()
    }
  })

  it('denies every renderer-created popup', () => {
    const window = makeWindow()
    installWindowNavigationGuards(window)
    const handler = window.webContents.setWindowOpenHandler.mock.calls[0][0]
    expect(handler({ url: 'https://attacker.example/' })).toEqual({ action: 'deny' })
    expect(handler({ url: 'file:///tmp/attacker.html' })).toEqual({ action: 'deny' })
  })

  it('rejects invalid BrowserWindow input', () => {
    expect(() => installWindowNavigationGuards(null)).toThrow(TypeError)
  })
})
