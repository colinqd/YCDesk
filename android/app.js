import { App } from '@capacitor/app'
import { Device } from '@capacitor/device'
import { Network } from '@capacitor/network'
import { Capacitor } from '@capacitor/core'
import './shared/config.js'
import './shared/device-id-manager.js'

import s from './modules/state.js'
import { attemptReconnect, disconnectFromServer } from './modules/signaling.js'
import { startControllerConnection, handleOffer, handleAnswer, handleIceCandidate } from './modules/webrtc.js'
import { toggleMouseMode, toggleFullscreen, resetZoomAndPan, handleOrientationChange, setupRemoteScreenInteraction } from './modules/ui.js'
import {
  cycleKeyboardPosition,
  cycleKeyboardSize,
  cycleKeyboardOpacity,
  saveKeyboardSettings,
  loadKeyboardSettings,
  setupKeyboardDrag,
  toggleKeyboard,
  sendKey,
  toggleModifier,
  toggleSystemKeyboard,
  setupSystemKeyboardListener,
  toggleSpecialKeys,
  setupSystemKbBarDrag
} from './modules/keyboard.js'
import {
  updateScreenSize,
  showRemoteScreen,
  hideRemoteScreen,
  toggleStatsOverlay,
  initStatsVisibility
} from './modules/screen.js'
import FileTransferManager from './modules/file-transfer.js'
import {
  deleteFromHistory,
  reconnectFromHistory,
  manageSignalingServer,
  addSignalingServer,
  onAddServerClick,
  editSignalingServer,
  deleteSignalingServer,
  selectServer,
  cancelEditServer,
  manageSignalingServerControlled,
  addSignalingServerControlled,
  onAddServerClickControlled,
  editSignalingServerControlled,
  deleteSignalingServerControlled,
  selectServerControlled,
  cancelEditServerControlled,
  manageDeviceList,
  addDeviceToList,
  removeDeviceFromList,
  cancelDeviceManage,
  connectFromDeviceList,
  saveConnectedDevice,
  renderDeviceList
} from './modules/storage-manager.js'
import {
  setDeviceIdManager,
  showConfirmDialog,
  selectRole,
  goBack,
  switchControllerMode,
  switchControlledMode,
  copyDeviceId,
  setCustomDeviceId,
  resetDeviceId,
  connectDevice,
  connectDirect,
  disconnect,
  disconnectAndLock,
  toggleExitMode,
  updateExitBtnDisplay,
  showExitOptions,
  doExit,
  requestUnlock,
  requestLock,
  manualConnectToServer,
  controlledConnectToServer,
  controlledDisconnectFromServer,
  toggleLogBox,
  startListening,
  stopListening,
  acceptConnection,
  rejectConnection,
  showIncomingConnectionDialog,
  sendPhysicalKeyEvent
} from './modules/session-controller.js'

let deviceIdManager = null
let windowListenersBound = false

function log(message) {
  const timestamp = new Date().toLocaleTimeString()
  const logMessage = `[${timestamp}] ${message}`
  console.log(logMessage)
  if (s.connectionLogDiv) {
    const div = document.createElement('div')
    div.textContent = logMessage
    s.connectionLogDiv.appendChild(div)
    while (s.connectionLogDiv.children.length > 200) {
      s.connectionLogDiv.removeChild(s.connectionLogDiv.firstChild)
    }
    s.connectionLogDiv.scrollTop = s.connectionLogDiv.scrollHeight
  }
}

function showToast(message, duration = 3000) {
  const existing = document.querySelector('.toast-message')
  if (existing) existing.remove()

  const toast = document.createElement('div')
  toast.className = 'toast-message'
  toast.textContent = message
  document.body.appendChild(toast)

  setTimeout(() => toast.classList.add('show'), 10)
  setTimeout(() => {
    toast.classList.remove('show')
    setTimeout(() => toast.remove(), 300)
  }, duration)
}

function updateServerStatus(text, status) {
  const statusEl = document.getElementById('serverStatusText')
  const statusDot = document.querySelector('.status-dot')

  if (statusEl) statusEl.textContent = text
  if (statusDot) {
    statusDot.className = 'status-dot'
    if (status === 'connected') statusDot.classList.add('connected')
    else if (status === 'connecting') statusDot.classList.add('connecting')
    else if (status === 'error') statusDot.classList.add('error')
  }
}

function onWindowKeyDown(e) {
  if (s.isConnected && !e.target.matches('input, textarea')) {
    e.preventDefault()
    sendPhysicalKeyEvent('keydown', e)
  }
}

function onWindowKeyUp(e) {
  if (s.isConnected && !e.target.matches('input, textarea')) {
    e.preventDefault()
    sendPhysicalKeyEvent('keyup', e)
  }
}

function cleanupWindowListeners() {
  if (!windowListenersBound) return
  windowListenersBound = false
  window.removeEventListener('orientationchange', handleOrientationChange)
  window.removeEventListener('resize', handleOrientationChange)
  window.removeEventListener('keydown', onWindowKeyDown)
  window.removeEventListener('keyup', onWindowKeyUp)
  window.removeEventListener('beforeunload', cleanupWindowListeners)
}

async function init() {
  console.log('YCDesk Android 初始化')

  deviceIdManager = new window.DeviceIdManager(window.CONFIG)
  setDeviceIdManager(deviceIdManager)

  try {
    const deviceInfo = await Device.getInfo()
    console.log('设备信息:', deviceInfo)
  } catch (_) {
    console.log('获取设备信息失败')
  }

  s.myDeviceId = deviceIdManager.getDeviceId()

  try {
    const networkStatus = await Network.getStatus()
    console.log('网络状态:', networkStatus)

    Network.addListener('networkStatusChange', (status) => {
      console.log('网络状态变化:', status)
      if (!status.connected) {
        showToast('网络已断开')
        if (s.connectionStatus === s.CONNECTION_STATUS.CONNECTED) {
          attemptReconnect()
        }
      }
    })
  } catch (e) {
    console.log('获取网络状态跳过:', e.message)
  }

  if (Capacitor.isNativePlatform()) {
    App.addListener('backButton', () => {
      if (s.isConnected) {
        disconnect()
      } else if (s.currentRole) {
        goBack()
      } else {
        App.exitApp()
      }
    })
  }

  if (!windowListenersBound) {
    windowListenersBound = true
    window.addEventListener('orientationchange', handleOrientationChange)
    window.addEventListener('resize', handleOrientationChange)
    window.addEventListener('keydown', onWindowKeyDown)
    window.addEventListener('keyup', onWindowKeyUp)
    window.addEventListener('beforeunload', cleanupWindowListeners)
  }

  setupKeyboardDrag()
  loadKeyboardSettings()
  setupSystemKeyboardListener()
  setupSystemKbBarDrag()
  initStatsVisibility()
  FileTransferManager.init()
  updateExitBtnDisplay()

  console.log('初始化完成，设备ID:', s.myDeviceId)
}

document.addEventListener('DOMContentLoaded', init)

window.log = log
window.showToast = showToast
window.updateServerStatus = updateServerStatus
window.showConfirmDialog = showConfirmDialog
window.selectRole = selectRole
window.goBack = goBack
window.switchControllerMode = switchControllerMode
window.switchControlledMode = switchControlledMode
window.copyDeviceId = copyDeviceId
window.connectDevice = connectDevice
window.connectDirect = connectDirect
window.toggleKeyboard = toggleKeyboard
window.toggleSystemKeyboard = toggleSystemKeyboard
window.toggleSpecialKeys = toggleSpecialKeys
window.cycleKeyboardPosition = cycleKeyboardPosition
window.cycleKeyboardSize = cycleKeyboardSize
window.cycleKeyboardOpacity = cycleKeyboardOpacity
window.toggleMouseMode = toggleMouseMode
window.toggleFullscreen = toggleFullscreen
window.toggleStatsOverlay = toggleStatsOverlay
window.resetZoomAndPan = resetZoomAndPan
window.sendKey = sendKey
window.toggleModifier = toggleModifier
window.disconnect = disconnect
window.disconnectAndLock = disconnectAndLock
window.toggleExitMode = toggleExitMode
window.updateExitBtnDisplay = updateExitBtnDisplay
window.showExitOptions = showExitOptions
window.doExit = doExit
window.requestUnlock = requestUnlock
window.requestLock = requestLock
window.manualConnectToServer = manualConnectToServer
window.disconnectFromServer = disconnectFromServer
window.toggleLogBox = toggleLogBox
window.controlledConnectToServer = controlledConnectToServer
window.controlledDisconnectFromServer = controlledDisconnectFromServer
window.startListening = startListening
window.stopListening = stopListening
window.FileTransferManager = FileTransferManager
window.acceptConnection = acceptConnection
window.rejectConnection = rejectConnection
window.deleteFromHistory = deleteFromHistory
window.reconnectFromHistory = reconnectFromHistory
window.manageSignalingServer = manageSignalingServer
window.addSignalingServer = addSignalingServer
window.onAddServerClick = onAddServerClick
window.editSignalingServer = editSignalingServer
window.deleteSignalingServer = deleteSignalingServer
window.selectServer = selectServer
window.cancelEditServer = cancelEditServer
window.setCustomDeviceId = setCustomDeviceId
window.resetDeviceId = resetDeviceId
window.manageSignalingServerControlled = manageSignalingServerControlled
window.addSignalingServerControlled = addSignalingServerControlled
window.onAddServerClickControlled = onAddServerClickControlled
window.editSignalingServerControlled = editSignalingServerControlled
window.deleteSignalingServerControlled = deleteSignalingServerControlled
window.selectServerControlled = selectServerControlled
window.cancelEditServerControlled = cancelEditServerControlled
window.manageDeviceList = manageDeviceList
window.addDeviceToList = addDeviceToList
window.removeDeviceFromList = removeDeviceFromList
window.cancelDeviceManage = cancelDeviceManage
window.connectFromDeviceList = connectFromDeviceList
window.saveConnectedDevice = saveConnectedDevice
window.renderDeviceList = renderDeviceList
window.showIncomingConnectionDialog = showIncomingConnectionDialog
window.startControllerConnection = startControllerConnection
window.handleOffer = handleOffer
window.handleAnswer = handleAnswer
window.handleIceCandidate = handleIceCandidate
window.showRemoteScreen = showRemoteScreen
window.hideRemoteScreen = hideRemoteScreen
window.updateScreenSize = updateScreenSize
window.setupRemoteScreenInteraction = setupRemoteScreenInteraction
window.saveKeyboardSettings = saveKeyboardSettings
