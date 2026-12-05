import { describe, it, expect } from 'vitest'

const { isValidWatchdogStatus } = require('../watchdog-status-validation')

describe('watchdog status payload validation', () => {
  it('accepts the exact status schema emitted by the remote window', () => {
    expect(isValidWatchdogStatus({
      connected: true,
      dataChannelOpen: false,
      connectionState: 'connected',
      disconnected: false
    })).toBe(true)
  })

  it('rejects non-plain objects, arrays, and missing or extra fields', () => {
    for (const value of [null, undefined, [], 'status', 1, new Date(), Object.create(null)]) {
      expect(isValidWatchdogStatus(value)).toBe(false)
    }
    expect(isValidWatchdogStatus({
      connected: true,
      dataChannelOpen: true,
      connectionState: 'connected'
    })).toBe(false)
    expect(isValidWatchdogStatus({
      connected: true,
      dataChannelOpen: true,
      connectionState: 'connected',
      disconnected: false,
      isAdmin: true
    })).toBe(false)
  })

  it('rejects truthy strings, non-boolean flags, and unknown connection states', () => {
    const valid = {
      connected: false,
      dataChannelOpen: false,
      connectionState: 'new',
      disconnected: false
    }
    expect(isValidWatchdogStatus({ ...valid, connected: 'false' })).toBe(false)
    expect(isValidWatchdogStatus({ ...valid, dataChannelOpen: 1 })).toBe(false)
    expect(isValidWatchdogStatus({ ...valid, disconnected: null })).toBe(false)
    expect(isValidWatchdogStatus({ ...valid, connectionState: 'healthy' })).toBe(false)
    expect(isValidWatchdogStatus({ ...valid, connected: true })).toBe(false)
    expect(isValidWatchdogStatus({ ...valid, disconnected: true })).toBe(false)
  })
})
