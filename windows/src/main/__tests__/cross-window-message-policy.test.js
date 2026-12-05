import { describe, it, expect } from 'vitest'

const { isAllowedCrossWindowMessage } = require('../ipc/cross-window-message-policy')

describe('cross-window message policy', () => {
  it('allows only the explicitly required remote reconnect request', () => {
    expect(isAllowedCrossWindowMessage('remote-to-main', 'remote-reconnect-request', {})).toBe(true)
  })

  it('rejects unknown channels and attempts to forge main-process events', () => {
    for (const channel of ['service:stateChange', 'service:started', 'connection-result', 'signaling-disconnected', 'remote-reconnect-request:extra']) {
      expect(isAllowedCrossWindowMessage('remote-to-main', channel, {})).toBe(false)
    }
  })

  it('rejects every main-to-remote channel until a real call site is approved', () => {
    expect(isAllowedCrossWindowMessage('main-to-remote', 'remote-window-ready', {})).toBe(false)
    expect(isAllowedCrossWindowMessage('main-to-remote', 'service-frame', {})).toBe(false)
  })

  it('rejects malformed, non-empty, and non-plain payloads', () => {
    for (const payload of [null, undefined, [], 'value', 1, { unexpected: true }, Object.create(null)]) {
      expect(isAllowedCrossWindowMessage('remote-to-main', 'remote-reconnect-request', payload)).toBe(false)
    }
  })

  it('rejects invalid directions', () => {
    expect(isAllowedCrossWindowMessage('either', 'remote-reconnect-request', {})).toBe(false)
  })
})
