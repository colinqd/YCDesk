/**
 * YCDesk Linux 渲染进程入口 — 应用状态、初始化、日志与生命周期管理
 *
 * 拆分自原 app.js（1327 行），职责分离至：
 *   - device-list.js        设备列表与历史记录管理
 *   - connection-status.js  信令服务器、角色切换、连接与设备 ID 管理
 *   - settings.js           设置页面、窗口控制、日志与开机自启动
 */

let myDeviceId = ''
let currentControlledMode = 'direct'
let currentControllerMode = 'direct'

let uiManager = null
let historyManager = null
let connectionManager = null
let signalingManager = null
let directManager = null
let networkManager = null

function initializeApp() {
  uiManager = new UIManager({
    log: log
  })

  historyManager = new HistoryManager({
    storageKeys: CONFIG.storage.keys,
    maxItems: CONFIG.maxHistoryItems,
    log: log
  })

  connectionManager = new ConnectionManager({
    maxReconnectAttempts: CONFIG.maxReconnectAttempts,
    baseReconnectDelay: CONFIG.baseReconnectDelay,
    heartbeatInterval: CONFIG.heartbeatInterval,
    log: log,
    onStatusChange: () => {}
  })

  signalingManager = new SignalingModeManager({
    log: log,
    uiManager: uiManager,
    config: CONFIG,
    onIncomingConnection: (fromDeviceId) => {
      const autoAccept = document.getElementById('autoAcceptConnection')?.checked
      if (autoAccept) {
        log('自动接受来自 ' + fromDeviceId + ' 的连接')
        acceptConnection()
      } else {
        if (uiManager.showIncomingConnectionDialog(fromDeviceId)) {
          acceptConnection()
        } else {
          rejectConnection()
        }
      }
    },
    onWebRTCConnected: (targetDeviceId, serverUrl) => {
      if (targetDeviceId) {
        saveConnectedDevice(targetDeviceId, serverUrl)
      }
    }
  })

  directManager = new DirectModeManager({
    log: log,
    uiManager: uiManager,
    config: CONFIG
  })
}

function log(message) {
  const timestamp = new Date().toLocaleTimeString()
  const logMessage = `[${timestamp}] ${message}`
  console.log(logMessage)
  if (uiManager && uiManager.connectionLogDiv) {
    const div = document.createElement('div')
    div.textContent = logMessage
    uiManager.connectionLogDiv.appendChild(div)
    while (uiManager.connectionLogDiv.children.length > 200) {
      uiManager.connectionLogDiv.removeChild(uiManager.connectionLogDiv.firstChild)
    }
    uiManager.connectionLogDiv.scrollTop = uiManager.connectionLogDiv.scrollHeight
  }
}

document.addEventListener('DOMContentLoaded', () => {
  initializeApp()

  const _ipcHandlers = {}

  if (window.electronAPI && typeof window.electronAPI.on === 'function') {
    _ipcHandlers['auto-start:trigger-auto-connect'] = (config) => {
      log('收到自动连接通知: ' + JSON.stringify(config))
      if (typeof executeAutoConnect === 'function') {
        executeAutoConnect(config)
      }
    }
    window.electronAPI.on('auto-start:trigger-auto-connect', _ipcHandlers['auto-start:trigger-auto-connect'])
  }

  window.addEventListener('beforeunload', (e) => {
    if (window.electronAPI && typeof window.electronAPI.removeListener === 'function') {
      for (const [event, handler] of Object.entries(_ipcHandlers)) {
        try { window.electronAPI.removeListener(event, handler) } catch (err) {}
      }
    }

    if (signalingManager && signalingManager.peerConnection && signalingManager.peerConnection.connectionState === 'connected') {
      e.preventDefault()
      e.returnValue = '当前有活跃的远程连接，关闭窗口将断开连接。是否继续？'
      return e.returnValue
    }
  })
})
