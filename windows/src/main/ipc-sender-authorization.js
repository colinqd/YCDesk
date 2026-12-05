function isAuthorizedIpcSender(event, getMainWindow, getRemoteWindow, allowedWindow = 'either') {
  if (!event || !event.sender || !event.senderFrame) return false

  let candidates
  if (allowedWindow === 'main') {
    candidates = [typeof getMainWindow === 'function' ? getMainWindow() : null]
  } else if (allowedWindow === 'remote') {
    candidates = [typeof getRemoteWindow === 'function' ? getRemoteWindow() : null]
  } else if (allowedWindow === 'either') {
    candidates = [
      typeof getMainWindow === 'function' ? getMainWindow() : null,
      typeof getRemoteWindow === 'function' ? getRemoteWindow() : null
    ]
  } else {
    return false
  }

  return candidates.some((window) => {
    if (!window || window.isDestroyed?.()) return false
    const webContents = window.webContents
    if (!webContents || webContents.isDestroyed?.()) return false
    return event.sender === webContents && event.senderFrame === webContents.mainFrame
  })
}

module.exports = { isAuthorizedIpcSender }
