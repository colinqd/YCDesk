const {
  getMainWindow,
  getRemoteWindow,
  minimizeMainWindow,
  maximizeMainWindow,
  closeMainWindow,
  showMainWindow,
  createRemoteWindow
} = require('./window-manager')
const inputHandler = require('./input-handler')
const credentialsManager = require('./credentials-manager')
const autoUnlockService = require('./auto-unlock-service')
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
const authTokenStore = require('../../service/auth-token-store')
const authManager = require('./auth-manager')
const { getServiceIntegration, SERVICE_STATE } = require('./service-integration')
const elevationManager = require('./elevation-manager')
const testUnlockLogger = require('./test-unlock-logger')

const ipcDevice = require('./ipc/ipc-device')
const ipcScreen = require('./ipc/ipc-screen')
const ipcWindowMsg = require('./ipc/ipc-window-msg')
const ipcInput = require('./ipc/ipc-input')
const ipcAuth = require('./ipc/ipc-auth')
const ipcDirectConnection = require('./ipc/ipc-direct-connection')
const ipcSignaling = require('./ipc/ipc-signaling')
const ipcWindow = require('./ipc/ipc-window')
const ipcService = require('./ipc/ipc-service')
const ipcTestUnlock = require('./ipc/ipc-test-unlock')
const ipcCredProvider = require('./ipc/ipc-cred-provider')
const ipcElevation = require('./ipc/ipc-elevation')
const ipcDeviceList = require('./ipc/ipc-device-list')
const ipcAutoUnlock = require('./ipc/ipc-auto-unlock')
const ipcController = require('./ipc/ipc-controller')
const ipcClipboard = require('./ipc/ipc-clipboard')
const ipcFileTransfer = require('./ipc/ipc-file-transfer')
const ipcAutoConnect = require('./ipc/ipc-auto-connect')
const ipcAutoStart = require('./ipc/ipc-auto-start')
const { isAuthorizedIpcSender } = require('./ipc-sender-authorization')
const { isValidWatchdogStatus } = require('./watchdog-status-validation')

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
      return { success: false, error: error.message }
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

  const serviceIntegration = getServiceIntegration({ logger })

  ipcService.register(mainOnlySafeIpcHandler, serviceIntegration, getMainWindow, getRemoteWindow, log)

  ipcTestUnlock.register(mainOnlySafeIpcHandler, log, testUnlockLogger, getServiceIntegration, SERVICE_STATE, inputHandler)

  ipcCredProvider.register(mainOnlySafeIpcHandler, log)
  ipcElevation.register(mainOnlySafeIpcHandler, elevationManager, log)

  ipcAutoUnlock.register(safeIpcHandler, credentialsManager, logger, getMainWindow)

  ipcController.register(mainOnlySafeIpcHandler, log, logger)

  // Clipboard and file-transfer controls exist in remote.html and are not part
  // of the main-window UI. Keep these privileged host operations remote-only.
  ipcClipboard.register(remoteOnlySafeIpcHandler, log)
  ipcFileTransfer.register(remoteOnlySafeIpcHandler, log)

  ipcAutoStart.register(mainOnlySafeIpcHandler, log, { elevationManager })
  ipcAutoConnect.register(mainOnlySafeIpcHandler, log)

  // Watchdog 状态更新（渲染进程汇报连接状态）
  const { ipcMain } = require('electron')
  ipcMain.handle('get-signaling-auth-token', async (event) => {
    const mainWindow = getMainWindow()
    if (!mainWindow || mainWindow.isDestroyed?.() || event.sender !== mainWindow.webContents || event.senderFrame !== mainWindow.webContents.mainFrame) {
      return { success: false, error: '未授权的信令凭据访问' }
    }
    let token = null
    try {
      token = authTokenStore.loadAuthToken()
    } catch (e) {
      return { success: false, error: '服务认证凭据不可用' }
    }
    if (!token || Buffer.byteLength(token, 'utf8') < 32) {
      return { success: false, error: '未配置有效的服务认证凭据（至少 32 字节）' }
    }
    return { success: true, token }
  })
  ipcMain.handle('reset-remote-input-state', async (event) => {
    if (!isAuthorizedIpcSender(event, getMainWindow, getRemoteWindow, 'main')) {
      return { success: false, error: '未授权的输入状态重置' }
    }
    inputHandler.resetAllInputState()
    return { success: true }
  })
  ipcMain.on('watchdog-status-response', (event, status) => {
    if (!isAuthorizedIpcSender(event, getMainWindow, getRemoteWindow, 'remote')) return
    if (!isValidWatchdogStatus(status)) return
    try {
        const cache = global.connectionHealthCache
        if (cache) {
          // OR 合并：任一窗口连接健康即视为健康
          cache.connected = cache.connected || !!status.connected
          cache.dataChannelOpen = cache.dataChannelOpen || !!status.dataChannelOpen
          cache.disconnected = cache.disconnected && !!status.disconnected
          cache.connectionState = status.connectionState || cache.connectionState
          cache.lastUpdated = Date.now()
          log('debug', 'Watchdog 状态缓存已更新', status)
        }
      }
    } catch (error) {
      log('error', 'watchdog-status-response', { error: error.message })
    }
  })

  const deviceListManager = getDeviceListManager({ log })
  ipcDeviceList.register(mainOnlySafeIpcHandler, deviceListManager)
}

function notifyAllWindows(channel, data) {
  const windows = [getMainWindow(), getRemoteWindow()]
  for (const win of windows) {
    if (win && !win.isDestroyed()) {
      try { win.webContents.send(channel, data) } catch (e) { log('warn', '发送 IPC 消息失败', { channel, error: e.message }) }
    }
  }
}

function cleanup() {
  log('info', '清理 IPC 处理器')
  inputHandler.cleanup()
  cleanupDirectServer()
  signalingServer.disconnect()

  const serviceIntegration = getServiceIntegration()
  if (serviceIntegration) {
    serviceIntegration.disconnect().catch(err => {
      log('error', '清理服务集成失败', { error: err.message })
    })
  }
}

module.exports = {
  init,
  generateDeviceId: ipcDevice.generateDeviceId,
  loadDeviceId: ipcDevice.loadDeviceId,
  notifyAllWindows,
  cleanup,
  loadAutoStartConfig: ipcAutoStart.loadAutoStartConfig,
  loadAutoConnectConfig: ipcAutoConnect.loadAutoConnectConfig
}
