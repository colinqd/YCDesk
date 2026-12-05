const MAIN_TO_REMOTE_CHANNELS = new Set()
const REMOTE_TO_MAIN_CHANNELS = new Set(['remote-reconnect-request'])

function isAllowedCrossWindowMessage(direction, channel, data) {
  const allowedChannels = direction === 'main-to-remote'
    ? MAIN_TO_REMOTE_CHANNELS
    : direction === 'remote-to-main'
      ? REMOTE_TO_MAIN_CHANNELS
      : null

  if (!allowedChannels || !allowedChannels.has(channel)) return false
  if (data === null || typeof data !== 'object' || Array.isArray(data)) return false
  if (Object.getPrototypeOf(data) !== Object.prototype) return false
  return Object.keys(data).length === 0
}

module.exports = { isAllowedCrossWindowMessage }
