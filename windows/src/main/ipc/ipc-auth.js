const { ipcMain } = require('electron')

function register(safeHandler, authManager, getMainWindow, ipcMainOverride) {
  const ipc = ipcMainOverride || ipcMain
  const isAuthorizedMainFrame = (event) => {
    const mainWindow = typeof getMainWindow === 'function' ? getMainWindow() : null
    return Boolean(
      mainWindow &&
      !mainWindow.isDestroyed?.() &&
      event?.sender === mainWindow.webContents &&
      event?.senderFrame === mainWindow.webContents.mainFrame
    )
  }

  const mainOnly = (handler, handlerName) => safeHandler((event, ...args) => {
    if (!isAuthorizedMainFrame(event)) {
      return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' }
    }
    return handler(event, ...args)
  }, handlerName)

  ipc.handle('set-connection-password', mainOnly((event, pwd) => authManager.setPassword(pwd), 'set-connection-password'))
  ipc.handle('has-connection-password', mainOnly(() => authManager.hasPassword(), 'has-connection-password'))
  ipc.handle('clear-connection-password', mainOnly(() => { authManager.clearPassword(); return { success: true } }, 'clear-connection-password'))
  ipc.handle('verify-connection-password', mainOnly((event, pwd) => authManager.verifyPassword(pwd), 'verify-connection-password'))
  ipc.handle('encrypt-data', mainOnly((event, params) => authManager.encrypt(params.data, params.password), 'encrypt-data'))
  ipc.handle('decrypt-data', mainOnly((event, params) => authManager.decrypt(params.encryptedData, params.password), 'decrypt-data'))
}

module.exports = { register }
