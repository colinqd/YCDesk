const { ipcMain } = require('electron')

function register(safeHandler, authManager, getMainWindow) {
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

  ipcMain.handle('set-connection-password', mainOnly((event, pwd) => authManager.setPassword(pwd), 'set-connection-password'))
  ipcMain.handle('has-connection-password', mainOnly(() => authManager.hasPassword(), 'has-connection-password'))
  ipcMain.handle('clear-connection-password', mainOnly(() => { authManager.clearPassword(); return { success: true } }, 'clear-connection-password'))
  ipcMain.handle('verify-connection-password', mainOnly((event, pwd) => authManager.verifyPassword(pwd), 'verify-connection-password'))
  ipcMain.handle('encrypt-data', mainOnly((event, params) => authManager.encrypt(params.data, params.password), 'encrypt-data'))
  ipcMain.handle('decrypt-data', mainOnly((event, params) => authManager.decrypt(params.encryptedData, params.password), 'decrypt-data'))
}

module.exports = { register }
