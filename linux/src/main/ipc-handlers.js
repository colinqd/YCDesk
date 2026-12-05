const {
  getMainWindow,
  getRemoteWindow,
  minimizeMainWindow,
  maximizeMainWindow,
  closeMainWindow,
  showMainWindow,
  createRemoteWindow,
  createTray
} = require('./window-manager')
const { ipcMain } = require('electron')
const inputHandler = require('./input-handler')
const { getDeviceListManager } = require('./device-list-manager')
const {
  getLocalIps,
  startDirectServerImpl,
  stopDirectServerImpl,
  connectDirectClientImpl,
  sendDirectMessageImpl,
  closeDirectConnectionImpl,
  initLogger: initDirectServerLogger,
  cleanup: cleanupDirectServer
} = require('./direct-server')
const signalingServer = require('./signaling-server')
const authManager = require('./auth-manager')

const ipcDevice = require('./ipc/ipc-device')
const ipcScreen = require('./ipc/ipc-screen')
const ipcWindowMsg = require('./ipc/ipc-window-msg')
const ipcInput = require('./ipc/ipc-input')
const ipcAuth = require('./ipc/ipc-auth')
const ipcDirectConnection = require('./ipc/ipc-direct-connection')
const ipcSignaling = require('./ipc/ipc-signaling')
const ipcWindow = require('./ipc/ipc-window')
const ipcService = require('./ipc/ipc-service')
const ipcDeviceList = require('./ipc/ipc-device-list')
const ipcAutoStart = require('./ipc/ipc-auto-start')
const ipcAutoConnect = require('./ipc/ipc-auto-connect')
const { isAuthorizedIpcSender } = require('./ipc-sender-authorization')

let deviceId = null
let logger = null

function log(level, message, data) {
  if (logger && typeof logger[level] === 'function') {
    logger[level](message, data)
  } else if (level === 'error') {
    console.error(`[IPC Error] ${message}`, data || '')
  }
}

function safeIpcHandler(handler, handlerName, allowedWindow = 'either') {
  return async (event, ...args) => {
    if (!isAuthorizedIpcSender(event, getMainWindow, getRemoteWindow, allowedWindow)) {
      return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' }
    }
    try {
      return await handler(event, ...args)
    } catch (error) {
      log('error', handlerName, { error: error.message })
      throw error
    }
  }
}

const mainOnlySafeIpcHandler = (handler, handlerName) => safeIpcHandler(handler, handlerName, 'main')
const remoteOnlySafeIpcHandler = (handler, handlerName) => safeIpcHandler(handler, handlerName, 'remote')

function init(deviceIdParam, loggerParam) {
  deviceId = deviceIdParam
  logger = loggerParam

  inputHandler.initLogger(logger)
  initDirectServerLogger(logger)

  log('info', 'IPC 处理器初始化', { deviceId })

  signalingServer.init(deviceId, logger)
  ipcMain.handle('get-signaling-auth-token', async (event) => {
    const mainWindow = getMainWindow()
    if (!mainWindow || mainWindow.isDestroyed?.() || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
      return { success: false, error: '未授权的信令凭据访问' }
    }
    const token = process.env.YC_DESK_AUTH_TOKEN || ''
    if (Buffer.byteLength(token, 'utf8') < 32) {
      return { success: false, error: '未配置有效的 YC_DESK_AUTH_TOKEN（至少 32 字节）' }
    }
    return { success: true, token }
  })
  ipcMain.handle('reset-remote-input-state', async (event) => {
    const mainWindow = getMainWindow()
    if (!mainWindow || mainWindow.isDestroyed?.() || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
      return { success: false, error: '未授权的输入状态重置' }
    }
    inputHandler.resetAllInputState()
    return { success: true }
  })
  createTray()

  ipcDevice.register(deviceId, logger, mainOnlySafeIpcHandler,
    (newId) => signalingServer.updateDeviceId(newId))
  ipcScreen.register(mainOnlySafeIpcHandler, log)
  ipcWindow.register(mainOnlySafeIpcHandler, {
    minimizeMainWindow, maximizeMainWindow, closeMainWindow, showMainWindow
  })
  ipcWindowMsg.register(safeIpcHandler, getRemoteWindow, getMainWindow, log, { createRemoteWindow }, mainOnlySafeIpcHandler, remoteOnlySafeIpcHandler)
  ipcInput.register(safeIpcHandler, log, getMainWindow, inputHandler, getRemoteWindow, isAuthorizedIpcSender)
  ipcAuth.register(safeIpcHandler, authManager, getMainWindow)

  ipcDirectConnection.register(mainOnlySafeIpcHandler, {
    getLocalIps, startDirectServerImpl, stopDirectServerImpl,
    connectDirectClientImpl, sendDirectMessageImpl, closeDirectConnectionImpl
  }, inputHandler)

  ipcSignaling.register(mainOnlySafeIpcHandler, log, getMainWindow, signalingServer, inputHandler)

  ipcService.register(mainOnlySafeIpcHandler, log)
  ipcDeviceList.register(mainOnlySafeIpcHandler, getDeviceListManager, log)
  ipcAutoStart.register(mainOnlySafeIpcHandler, log)
  ipcAutoConnect.register(mainOnlySafeIpcHandler, log)

  ipcMain.on('set-log-role', (event, role) => {
    if (!isAuthorizedIpcSender(event, getMainWindow, getRemoteWindow, 'main')) return
    if (logger && logger.setRole) logger.setRole(role)
  })
}

function cleanup() {
  log('info', '清理 IPC 处理器')
  inputHandler.cleanup()
  cleanupDirectServer()
  signalingServer.disconnect()
}

module.exports = {
  init,
  loadDeviceId: ipcDevice.loadDeviceId,
  loadAutoStartConfig: ipcAutoStart.loadAutoStartConfig,
  loadAutoConnectConfig: ipcAutoConnect.loadAutoConnectConfig
}