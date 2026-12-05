const ALLOWED_CONNECTION_STATES = new Set([
  'new',
  'connecting',
  'connected',
  'disconnected',
  'failed',
  'closed',
  'unknown'
])

function isValidWatchdogStatus(status) {
  if (!status || typeof status !== 'object' || Array.isArray(status) ||
      Object.getPrototypeOf(status) !== Object.prototype) {
    return false
  }

  const keys = Object.keys(status)
  if (keys.length !== 4 ||
      !keys.includes('connected') ||
      !keys.includes('dataChannelOpen') ||
      !keys.includes('connectionState') ||
      !keys.includes('disconnected')) {
    return false
  }

  return typeof status.connected === 'boolean' &&
    typeof status.dataChannelOpen === 'boolean' &&
    typeof status.disconnected === 'boolean' &&
    typeof status.connectionState === 'string' &&
    ALLOWED_CONNECTION_STATES.has(status.connectionState) &&
    status.connected === (status.connectionState === 'connected') &&
    status.disconnected === (status.connectionState === 'disconnected')
}

module.exports = { isValidWatchdogStatus }
