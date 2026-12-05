import { describe, it, expect } from 'vitest'

const { isAllowedCrossWindowMessage } = require('../ipc/cross-window-message-policy')

describe('cross-window message policy', () => {
  it('denies all cross-window forwarding until a Linux call site is explicitly approved', () => {
    expect(isAllowedCrossWindowMessage('remote-to-main', 'remote-reconnect-request', {})).toBe(false)
    expect(isAllowedCrossWindowMessage('main-to-remote', 'remote-window-ready', {})).toBe(false)
  })

  it('rejects malformed payloads and unknown directions', () => {
    for (const payload of [null, undefined, [], 'value', 1, { unexpected: true }, Object.create(null)]) {
      expect(isAllowedCrossWindowMessage('remote-to-main', 'remote-reconnect-request', payload)).toBe(false)
    }
    expect(isAllowedCrossWindowMessage('either', 'remote-reconnect-request', {})).toBe(false)
  })
})
