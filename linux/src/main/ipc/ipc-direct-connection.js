const { ipcMain } = require('electron')
const { VALIDATORS } = require('../../../shared/ipc-validator')

function register(safeHandler, directServer, inputHandler) {
  ipcMain.handle('get-local-ips', safeHandler(() => directServer.getLocalIps(), 'get-local-ips'))
  ipcMain.handle('start-direct-server', safeHandler((event, port) => {
    if (!VALIDATORS.port(port)) return { success: false, error: '无效的端口号' }
    return directServer.startDirectServerImpl(port)
  }, 'start-direct-server'))
  ipcMain.handle('stop-direct-server', safeHandler(() => directServer.stopDirectServerImpl(), 'stop-direct-server'))
  ipcMain.handle('connect-direct-client', safeHandler((event, params) => {
    if (!params || !VALIDATORS.host(params.host) || !VALIDATORS.port(params.port)) {
      return { success: false, error: '无效的主机或端口参数' }
    }
    return directServer.connectDirectClientImpl(params.host, params.port)
  }, 'connect-direct-client'))
  ipcMain.handle('send-direct-message', safeHandler((event, params) => {
    if (!params || typeof params.clientId !== 'string' || !params.clientId || params.message === undefined) {
      return { success: false, error: '无效的直连消息参数' }
    }
    return directServer.sendDirectMessageImpl(params.clientId, params.message)
  }, 'send-direct-message'))
  ipcMain.handle('close-direct-connection', safeHandler((event, clientId) => {
    if (inputHandler) inputHandler.cleanup()
    return directServer.closeDirectConnectionImpl(clientId)
  }, 'close-direct-connection'))
}

module.exports = { register }