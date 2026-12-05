const { ipcMain } = require('electron')
const { isAuthorizedIpcSender } = require('../ipc-sender-authorization')

function register(safeHandler, credentialsManager, logFn, getMainWindow, ipcMainOverride) {
  const ipc = ipcMainOverride || ipcMain
  const isAuthorizedMainFrame = (event) => {
    const mainWindow = typeof getMainWindow === 'function' ? getMainWindow() : null
    return Boolean(mainWindow && !mainWindow.isDestroyed?.() && event?.sender === mainWindow.webContents && event?.senderFrame === mainWindow.webContents.mainFrame)
  }
  const mainOnly = (handler, handlerName) => safeHandler((event, ...args) => {
    if (!isAuthorizedMainFrame(event)) return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' }
    return handler(event, ...args)
  }, handlerName)
  ipc.handle('auto-unlock-get-status', mainOnly(async () => {
    try {
      const passwordResult = await credentialsManager.getUnlockPassword()
      return {
        hasSavedPassword: passwordResult.success && passwordResult.password !== null
      }
    } catch (e) {
      if (logFn) logFn.error('获取自动解锁状态失败', { error: e.message })
      return { success: false, error: e.message }
    }
  }, 'auto-unlock-get-status'))

  ipc.handle('auto-unlock-save-password', mainOnly(async (event, password) => {
    try {
      return await credentialsManager.saveUnlockPassword(password, true)
    } catch (e) {
      if (logFn) logFn.error('保存自动解锁密码失败', { error: e.message })
      return { success: false, error: e.message }
    }
  }, 'auto-unlock-save-password'))

  ipc.handle('auto-unlock-clear-password', mainOnly(async () => {
    try {
      return await credentialsManager.clearUnlockPassword()
    } catch (e) {
      if (logFn) logFn.error('清除自动解锁密码失败', { error: e.message })
      return { success: false, error: e.message }
    }
  }, 'auto-unlock-clear-password'))

  ipc.on('set-log-role', (event, role) => {
    if (!isAuthorizedIpcSender(event, getMainWindow, null, 'main')) return
    try {
      if (logFn && logFn.setRole) {
        logFn.setRole(role)
      }
    } catch (e) {
      console.error('set-log-role handler error:', e.message)
    }
  })
}

module.exports = { register }
