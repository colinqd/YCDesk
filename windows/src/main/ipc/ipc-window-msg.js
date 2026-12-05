const { ipcMain } = require('electron')
const { isAuthorizedIpcSender } = require('../ipc-sender-authorization')
const { isAllowedCrossWindowMessage } = require('./cross-window-message-policy')

function register(safeHandler, getRemoteWindow, getMainWindow, logFn, windowManager, mainOnlyHandler = safeHandler, remoteOnlyHandler = safeHandler) {
  let remoteStreamInfo = null

  ipcMain.handle('open-remote-window', mainOnlyHandler(() => {
    logFn('info', '打开远程控制窗口')
    windowManager.createRemoteWindow()
    return true
  }, 'open-remote-window'))

  ipcMain.handle('set-remote-stream-info', mainOnlyHandler((event, info) => {
    remoteStreamInfo = info
    return true
  }, 'set-remote-stream-info'))

  ipcMain.handle('get-remote-stream-info', safeHandler(() => remoteStreamInfo, 'get-remote-stream-info'))

  ipcMain.handle('send-to-remote-window', mainOnlyHandler((event, channel, data) => {
    if (!isAllowedCrossWindowMessage('main-to-remote', channel, data)) return false
    const w = getRemoteWindow()
    if (w && !w.isDestroyed?.() && !w.webContents.isDestroyed?.()) {
      w.webContents.send(channel, data)
      return true
    }
    return false
  }, 'send-to-remote-window'))

  ipcMain.handle('send-to-main-window', remoteOnlyHandler((event, channel, data) => {
    if (!isAllowedCrossWindowMessage('remote-to-main', channel, data)) return false
    const w = getMainWindow()
    if (w && !w.isDestroyed?.() && !w.webContents.isDestroyed?.()) {
      w.webContents.send(channel, data)
      return true
    }
    return false
  }, 'send-to-main-window'))

  ipcMain.on('send-signaling-offer', (event, data) => {
    if (!isAuthorizedIpcSender(event, getMainWindow, getRemoteWindow, 'either')) return
    try { forwardToMain(getMainWindow(), 'send-signaling-offer', data) } catch (e) {
      logFn('error', 'send-signaling-offer handler error', { error: e.message })
    }
  })
  ipcMain.on('send-signaling-answer', (event, data) => {
    if (!isAuthorizedIpcSender(event, getMainWindow, getRemoteWindow, 'either')) return
    try { forwardToMain(getMainWindow(), 'send-signaling-answer', data) } catch (e) {
      logFn('error', 'send-signaling-answer handler error', { error: e.message })
    }
  })
  ipcMain.on('send-signaling-ice-candidate', (event, data) => {
    if (!isAuthorizedIpcSender(event, getMainWindow, getRemoteWindow, 'either')) return
    try { forwardToMain(getMainWindow(), 'send-signaling-ice-candidate', data) } catch (e) {
      logFn('error', 'send-signaling-ice-candidate handler error', { error: e.message })
    }
  })
}

function forwardToMain(mainWindow, channel, data) {
  if (mainWindow && !mainWindow.isDestroyed?.() && !mainWindow.webContents.isDestroyed?.()) {
    mainWindow.webContents.send(channel, data)
  }
}

module.exports = { register }
