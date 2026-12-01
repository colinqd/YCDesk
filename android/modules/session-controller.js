import { Capacitor } from '@capacitor/core'
import s from './state.js'
import { TCPSocket, FloatingMouse, InputExecutor } from './plugins.js'
import { convertToInputCommand } from './input.js'
import {
  wsSend,
  isSocketConnected,
  connectToServer,
  disconnectFromServer,
  sendDirectMessage,
  isIpAddress,
  resolveHostname
} from './signaling.js'
import {
  startDirectControllerConnection,
  handleDirectOffer,
  handleDirectAnswer,
  handleRenegotiationAnswer,
  handleDirectIceCandidate,
  handleRenegotiationOffer,
  startControlledConnection
} from './webrtc.js'
import { handleFloatingMouseEvent, hideFloatingMouse } from './ui.js'
import { hideRemoteScreen } from './screen.js'
import {
  renderHistory,
  renderServerList,
  renderServerListControlled,
  renderDeviceList,
  saveToHistory
} from './storage-manager.js'

let deviceIdManagerRef = null
let controllerNativeListenersBound = false
let controlledNativeListenersBound = false
let activeConfirmCleanup = null

function logMsg(msg) {
  if (typeof window.log === 'function') {
    window.log(msg)
  } else {
    console.log(msg)
  }
}

function toast(msg) {
  if (typeof window.showToast === 'function') {
    window.showToast(msg)
  }
}

function setStatus(text, status) {
  if (typeof window.updateServerStatus === 'function') {
    window.updateServerStatus(text, status)
  }
}

export function setDeviceIdManager(manager) {
  deviceIdManagerRef = manager
}

export function showConfirmDialog(options = {}) {
  const {
    title = '确认操作',
    message = '',
    confirmText = '确认',
    cancelText = '取消',
    danger = false
  } = typeof options === 'string' ? { message: options } : options

  const backdrop = document.getElementById('confirmModalBackdrop')
  const titleEl = document.getElementById('confirmModalTitle')
  const msgEl = document.getElementById('confirmModalMessage')
  const okBtn = document.getElementById('confirmModalOk')
  const cancelBtn = document.getElementById('confirmModalCancel')

  if (!backdrop || !titleEl || !msgEl || !okBtn || !cancelBtn) {
    return Promise.resolve(typeof window.confirm === 'function' ? Boolean(window.confirm(message)) : false)
  }

  if (typeof activeConfirmCleanup === 'function') {
    activeConfirmCleanup(false)
  }

  return new Promise((resolve) => {
    const previousFocus = document.activeElement
    titleEl.textContent = title
    msgEl.textContent = message
    okBtn.textContent = confirmText
    cancelBtn.textContent = cancelText
    okBtn.classList.toggle('confirm-btn-danger', Boolean(danger))

    const cleanup = (result) => {
      backdrop.style.display = 'none'
      okBtn.removeEventListener('click', onOk)
      cancelBtn.removeEventListener('click', onCancel)
      backdrop.removeEventListener('click', onBackdropClick)
      document.removeEventListener('keydown', onKeyDown)
      activeConfirmCleanup = null
      if (previousFocus && typeof previousFocus.focus === 'function') {
        try { previousFocus.focus() } catch (_) {}
      }
      resolve(result)
    }

    const onOk = () => cleanup(true)
    const onCancel = () => cleanup(false)
    const onBackdropClick = (e) => {
      if (e.target === backdrop) cleanup(false)
    }
    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        cleanup(false)
      }
    }

    activeConfirmCleanup = cleanup
    okBtn.addEventListener('click', onOk)
    cancelBtn.addEventListener('click', onCancel)
    backdrop.addEventListener('click', onBackdropClick)
    document.addEventListener('keydown', onKeyDown)

    backdrop.style.display = 'flex'
    cancelBtn.focus()
  })
}

export function getServerUrl() {
  const input = document.getElementById('serverUrl')
  return input ? input.value.trim() : ''
}

export function getControlledServerUrl() {
  const input = document.getElementById('controlledServerUrl')
  return input ? input.value.trim() : ''
}

export function updateDeviceIdDisplay() {
  const deviceIdEl = document.getElementById('deviceId')
  if (deviceIdEl) {
    deviceIdEl.textContent = s.myDeviceId
  }
}

export async function setCustomDeviceId() {
  const customIdInput = document.getElementById('customDeviceId')
  const customId = customIdInput ? customIdInput.value.trim() : ''

  if (!customId) {
    toast('请输入设备ID')
    return
  }
  if (!deviceIdManagerRef) {
    toast('设备ID管理器尚未就绪')
    return
  }

  try {
    deviceIdManagerRef.setDeviceId(customId)
    s.myDeviceId = deviceIdManagerRef.getDeviceId()
    updateDeviceIdDisplay()
    if (customIdInput) customIdInput.value = ''
    toast('设备ID已设置为: ' + s.myDeviceId)
  } catch (error) {
    toast('设置失败: ' + error.message)
  }
}

export async function resetDeviceId() {
  const confirmed = await showConfirmDialog({
    title: '重置设备 ID',
    message: '确定要随机生成新的设备ID吗？',
    confirmText: '确认生成',
    danger: true
  })
  if (!confirmed || !deviceIdManagerRef) return

  try {
    s.myDeviceId = deviceIdManagerRef.resetDeviceId()
    updateDeviceIdDisplay()
    toast('设备ID已重置为: ' + s.myDeviceId)
  } catch (error) {
    toast('重置失败: ' + error.message)
  }
}

export async function copyDeviceId() {
  try {
    await navigator.clipboard.writeText(s.myDeviceId)
    toast('设备 ID 已复制')
  } catch (_) {
    toast('复制失败')
  }
}

export function selectRole(role) {
  s.currentRole = role
  const rolePage = document.getElementById('rolePage')
  if (rolePage) rolePage.classList.remove('active')

  if (role === 'controller') {
    const controllerPage = document.getElementById('controllerPage')
    if (controllerPage) controllerPage.classList.add('active')
    s.connectionLogDiv = document.getElementById('connectionLog')
    initController()
  } else {
    const controlledPage = document.getElementById('controlledPage')
    if (controlledPage) controlledPage.classList.add('active')
    s.connectionLogDiv = document.getElementById('connectionLogControlled')
    initControlled()
  }
}

export function goBack() {
  s.currentRole = null
  document.querySelectorAll('.page').forEach((p) => p.classList.remove('active'))
  const rolePage = document.getElementById('rolePage')
  if (rolePage) rolePage.classList.add('active')
}

export function toggleLogBox(boxId) {
  const logBox = document.getElementById(boxId)
  if (!logBox) return

  const btn = logBox.querySelector('.log-toggle-btn')
  if (logBox.classList.contains('collapsed')) {
    logBox.classList.remove('collapsed')
    if (btn) {
      btn.textContent = '收起'
      btn.setAttribute('aria-expanded', 'true')
    }
  } else {
    logBox.classList.add('collapsed')
    if (btn) {
      btn.textContent = '展开'
      btn.setAttribute('aria-expanded', 'false')
    }
  }
}

export function switchControllerMode(mode) {
  s.controllerMode = mode
  document.querySelectorAll('#controllerPage .mode-tab').forEach((t) => {
    t.classList.remove('active')
    t.setAttribute('aria-selected', 'false')
  })
  document.querySelectorAll('#controllerPage .mode-content').forEach((c) => c.classList.remove('active'))

  if (mode === 'direct') {
    const tab = document.querySelector('#controllerPage .mode-tab:first-child')
    if (tab) {
      tab.classList.add('active')
      tab.setAttribute('aria-selected', 'true')
    }
    const directMode = document.getElementById('controllerDirectMode')
    if (directMode) directMode.classList.add('active')
  } else {
    const tab = document.querySelector('#controllerPage .mode-tab:last-child')
    if (tab) {
      tab.classList.add('active')
      tab.setAttribute('aria-selected', 'true')
    }
    const signalingMode = document.getElementById('controllerSignalingMode')
    if (signalingMode) signalingMode.classList.add('active')
    renderDeviceList()
  }
}

export function switchControlledMode(mode) {
  s.controlledMode = mode
  document.querySelectorAll('#controlledPage .mode-tab').forEach((t) => {
    t.classList.remove('active')
    t.setAttribute('aria-selected', 'false')
  })
  document.querySelectorAll('#controlledPage .mode-content').forEach((c) => c.classList.remove('active'))

  if (mode === 'direct') {
    const tab = document.querySelector('#controlledPage .mode-tab:first-child')
    if (tab) {
      tab.classList.add('active')
      tab.setAttribute('aria-selected', 'true')
    }
    const directMode = document.getElementById('controlledDirectMode')
    if (directMode) directMode.classList.add('active')
  } else {
    const tab = document.querySelector('#controlledPage .mode-tab:last-child')
    if (tab) {
      tab.classList.add('active')
      tab.setAttribute('aria-selected', 'true')
    }
    const signalingMode = document.getElementById('controlledSignalingMode')
    if (signalingMode) signalingMode.classList.add('active')
  }
}

export function manualConnectToServer() {
  connectToServer(getServerUrl(), 'controller')
}

export function controlledConnectToServer() {
  connectToServer(getControlledServerUrl(), 'controlled')
}

export function controlledDisconnectFromServer() {
  disconnectFromServer()
}

export async function connectDevice() {
  const targetInput = document.getElementById('targetDeviceId')
  const targetId = targetInput ? targetInput.value.trim().toUpperCase() : ''

  if (!targetId) {
    toast('请输入设备 ID')
    return
  }
  if (targetId.length < 6 || targetId.length > 16) {
    toast('设备 ID 格式不正确（需要 6-16 位字符）')
    return
  }
  if (!isSocketConnected()) {
    toast('未连接到信令服务器，请先连接服务器')
    return
  }

  s.incomingFromDeviceId = targetId
  wsSend('connect-request', {
    fromDeviceId: s.myDeviceId,
    toDeviceId: targetId
  })

  toast('连接请求已发送，请等待对方确认...')
}

export async function showIncomingConnectionDialog(fromDeviceId) {
  const accepted = await showConfirmDialog({
    title: '远程连接请求',
    message: `设备 ${fromDeviceId} 请求连接，是否接受？`,
    confirmText: '接受',
    cancelText: '拒绝'
  })
  if (accepted) {
    await acceptConnection()
  } else {
    rejectConnection()
  }
}

export async function acceptConnection() {
  if (!isSocketConnected()) return
  wsSend('connection-response', {
    sessionId: s.currentSessionId,
    accepted: true,
    fromDeviceId: s.incomingFromDeviceId,
    toDeviceId: s.myDeviceId
  })
  toast('已接受连接')
  await startControlledConnection()
}

export function rejectConnection() {
  if (!isSocketConnected()) return
  wsSend('connection-response', {
    sessionId: s.currentSessionId,
    accepted: false,
    fromDeviceId: s.incomingFromDeviceId,
    toDeviceId: s.myDeviceId
  })
}

export async function startListening() {
  if (!Capacitor.isNativePlatform()) {
    toast('Web 浏览器不支持 TCP 直连监听，请使用信令服务器模式')
    return
  }
  const portInput = document.getElementById('listenPort')
  const port = parseInt(portInput ? portInput.value : '', 10)
  if (isNaN(port) || port < 1024 || port > 65535) {
    toast('请输入有效的端口号 (1024-65535)')
    return
  }

  try {
    logMsg('正在启动TCP服务器，端口: ' + port)
    const result = await TCPSocket.startServer({ port })

    if (result.success) {
      logMsg('TCP服务器已启动，监听端口: ' + port)
      setStatus('监听中 (端口 ' + port + ')', 'connected')
      toast('已开始监听')
    } else {
      logMsg('启动TCP服务器失败: ' + result.error)
      toast('启动监听失败: ' + result.error)
    }
  } catch (error) {
    logMsg('启动TCP服务器异常: ' + error.message)
    toast('启动监听失败')
  }
}

export async function stopListening() {
  if (!Capacitor.isNativePlatform()) return
  try {
    await TCPSocket.stopServer()
    logMsg('TCP服务器已停止')
    setStatus('就绪', 'disconnected')
  } catch (error) {
    logMsg('停止TCP服务器失败: ' + error.message)
  }
}

export async function connectDirect() {
  if (!Capacitor.isNativePlatform()) {
    toast('Web 浏览器不支持原生 TCP 直连，请使用信令服务器模式')
    return
  }
  const ipEl = document.getElementById('remoteIp')
  const portEl = document.getElementById('remotePort')
  const remoteIp = ipEl ? ipEl.value.trim() : ''
  const remotePort = parseInt(portEl ? portEl.value : '', 10)

  if (!remoteIp) {
    toast('请输入对方IP地址或域名')
    return
  }

  if (isNaN(remotePort) || remotePort < 1024 || remotePort > 65535) {
    toast('请输入有效的端口号 (1024-65535)')
    return
  }

  if (s.currentDirectClientId) {
    logMsg('清理旧连接...')
    stopHeartbeat()
    try { await TCPSocket.disconnect({ clientId: s.currentDirectClientId }) } catch (_) {}
    s.currentDirectClientId = null
  }
  if (s.directPeerConnection) {
    s.directPeerConnection.close()
    s.directPeerConnection = null
  }
  if (s.dataChannel) s.dataChannel = null
  if (s.inputChannel) {
    s.inputChannel = null
    s.inputChannelReady = false
  }
  s.isDirectControllerMode = false
  s.isWaitingRenegotiation = false
  s.pendingDirectIceCandidates = []

  let resolvedHost = remoteIp
  if (!isIpAddress(remoteIp)) {
    logMsg('检测到域名，正在解析: ' + remoteIp)
    const dnsResult = await resolveHostname(remoteIp)
    if (dnsResult.success) {
      resolvedHost = dnsResult.ipAddress
      logMsg('域名解析成功: ' + remoteIp + ' -> ' + resolvedHost)
    } else {
      logMsg('域名解析失败，尝试直接连接: ' + dnsResult.error)
    }
  }

  saveToHistory('direct', { ip: remoteIp, port: remotePort })
  logMsg('正在连接到 ' + remoteIp + (resolvedHost !== remoteIp ? ' (' + resolvedHost + ')' : '') + ':' + remotePort + '...')

  try {
    const result = await TCPSocket.connect({ host: resolvedHost, port: remotePort })
    if (result.success) {
      s.currentDirectClientId = result.clientId
      logMsg('TCP连接成功，clientId: ' + s.currentDirectClientId)
      toast('已连接到服务器')
      startHeartbeat()
      await startDirectControllerConnection()
    } else {
      logMsg('TCP连接失败: ' + result.error)
      toast('连接失败: ' + result.error)
    }
  } catch (error) {
    logMsg('TCP连接异常: ' + error.message)
    toast('连接失败')
  }
}

export function startHeartbeat() {
  stopHeartbeat()
  s.heartbeatInterval = setInterval(() => {
    if (s.currentDirectClientId) {
      sendDirectMessage(s.currentDirectClientId, { type: 'heartbeat' })
    }
  }, 5000)
  logMsg('心跳已启动，每5秒发送一次')
}

export function stopHeartbeat() {
  if (s.heartbeatInterval) {
    clearInterval(s.heartbeatInterval)
    s.heartbeatInterval = null
    logMsg('心跳已停止')
  }
}

export async function handleDirectMessage(message) {
  try {
    switch (message.type) {
      case 'offer':
        if (s.directPeerConnection && s.directPeerConnection.connectionState === 'connected') {
          await handleRenegotiationOffer(message.offer)
        } else {
          await handleDirectOffer(message.offer)
        }
        break
      case 'answer':
        if (s.directPeerConnection && s.isDirectControllerMode && s.directPeerConnection.signalingState === 'have-local-offer') {
          await handleRenegotiationAnswer(message.answer)
        } else {
          await handleDirectAnswer(message.answer)
        }
        break
      case 'ice-candidate':
        await handleDirectIceCandidate(message.candidate)
        break
      case 'offer-with-video':
        await handleRenegotiationOffer(message.offer)
        break
      case 'heartbeat':
        break
      default:
        logMsg('未知TCP消息类型: ' + message.type)
    }
  } catch (error) {
    logMsg('处理TCP消息失败: ' + error.message)
  }
}

export async function initController() {
  logMsg('YCDesk 主控端初始化完成，设备ID: ' + s.myDeviceId)
  renderHistory('direct')
  renderHistory('signaling')
  renderServerList()

  if (!Capacitor.isNativePlatform()) {
    const serverUrlInput = document.getElementById('serverUrl')
    if (serverUrlInput && serverUrlInput.value === '10.0.2.2:3000') {
      serverUrlInput.value = window.location.origin
    }
    return
  }

  try {
    await FloatingMouse.startService()
    logMsg('悬浮鼠标服务已启动')

    if (!controllerNativeListenersBound) {
      FloatingMouse.addListener('mouseEvent', (event) => {
        handleFloatingMouseEvent(event)
      })
      logMsg('悬浮鼠标事件监听已注册')
    }
  } catch (e) {
    logMsg('启动悬浮鼠标服务失败: ' + e.message)
  }

  if (!controllerNativeListenersBound) {
    controllerNativeListenersBound = true

    TCPSocket.addListener('message', (data) => {
      try {
        const message = JSON.parse(data.message)
        handleDirectMessage(message)
      } catch (e) {
        console.error('解析TCP消息失败:', e)
      }
    })

    TCPSocket.addListener('disconnected', (data) => {
      logMsg('TCP连接断开: ' + data.clientId)
      if (data.clientId === s.currentDirectClientId) {
        s.currentDirectClientId = null
        s.isConnected = false
        stopHeartbeat()
        hideFloatingMouse()
        toast('连接已断开')
      }
    })
  }
}

export async function initControlled() {
  updateDeviceIdDisplay()
  s.isAndroidControlled = true
  logMsg('YCDesk 被控端初始化完成，设备ID: ' + s.myDeviceId)

  renderServerListControlled()

  const localIpList = document.getElementById('localIpList')
  if (localIpList) {
    localIpList.textContent = ''
    const ipDiv = document.createElement('div')
    ipDiv.className = 'ip-item'
    ipDiv.textContent = 'Web 端请使用信令服务器模式连接'
    localIpList.appendChild(ipDiv)
  }

  if (!Capacitor.isNativePlatform()) {
    const controlledServerUrlInput = document.getElementById('controlledServerUrl')
    if (controlledServerUrlInput && controlledServerUrlInput.value === '10.0.2.2:3000') {
      controlledServerUrlInput.value = window.location.origin
    }
    return
  }

  try {
    await InputExecutor.setControlledMode({ enabled: true })
    logMsg('InputExecutor被控模式已启用')
  } catch (e) {
    logMsg('设置InputExecutor模式失败: ' + e.message)
  }

  if (!controlledNativeListenersBound) {
    controlledNativeListenersBound = true

    TCPSocket.addListener('incomingConnection', async (data) => {
      logMsg('收到来自 ' + data.remoteAddress + ':' + data.remotePort + ' 的连接')
      s.currentDirectClientId = data.clientId
      s.isAndroidControlled = true
      try {
        await InputExecutor.setControlledMode({ enabled: true })
      } catch (e) {
        logMsg('设置InputExecutor模式失败: ' + e.message)
      }
      toast('收到连接请求，正在建立连接...')
    })

    TCPSocket.addListener('message', (data) => {
      try {
        const message = JSON.parse(data.message)
        handleDirectMessage(message)
      } catch (e) {
        console.error('解析TCP消息失败:', e)
      }
    })

    TCPSocket.addListener('disconnected', (data) => {
      logMsg('TCP连接断开: ' + data.clientId)
      if (data.clientId === s.currentDirectClientId) {
        s.currentDirectClientId = null
        s.isConnected = false
        s.isAndroidControlled = false
        InputExecutor.setControlledMode({ enabled: false }).catch(() => {})
      }
    })
  }
}

export function sendPhysicalKeyEvent(eventType, e) {
  if (!s.isConnected) return

  const keyEvent = {
    type: eventType,
    code: e.code,
    key: e.key,
    ctrlKey: e.ctrlKey,
    shiftKey: e.shiftKey,
    altKey: e.altKey,
    metaKey: e.metaKey
  }

  const inputCommand = convertToInputCommand(keyEvent)
  const message = JSON.stringify(inputCommand)

  if (s.dataChannel && s.dataChannel.readyState === 'open') {
    s.dataChannel.send(message)
  } else if (s.inputChannel && s.inputChannel.readyState === 'open') {
    if (s.inputChannel.bufferedAmount < 65536) {
      s.inputChannel.send(message)
    }
  }
}

function performDisconnectCleanup() {
  stopHeartbeat()
  hideFloatingMouse()
  if (s.dataChannel) {
    s.dataChannel.close()
    s.dataChannel = null
  }
  if (s.peerConnection) {
    s.peerConnection.close()
    s.peerConnection = null
  }
  if (s.directPeerConnection) {
    s.directPeerConnection.close()
    s.directPeerConnection = null
  }
  if (s.currentDirectClientId) {
    TCPSocket.disconnect({ clientId: s.currentDirectClientId })
    s.currentDirectClientId = null
  }
  s.isConnected = false
  s.isController = false
  s.keyboardVisible = false
  const keyboardOverlay = document.getElementById('keyboardOverlay')
  if (keyboardOverlay) keyboardOverlay.classList.remove('active')

  if (s.matrixTransformer) {
    s.matrixTransformer.fullReset()
  }

  hideRemoteScreen()
  toast('已断开连接')
}

export async function disconnect(skipConfirm = false) {
  if (!skipConfirm) {
    const confirmed = await showConfirmDialog({
      title: '断开连接',
      message: '确定要断开连接吗？',
      confirmText: '断开',
      danger: true
    })
    if (!confirmed) return
  }
  performDisconnectCleanup()
}

let exitBehavior = (() => {
  try {
    return localStorage.getItem('ycdesk_exit_behavior') || 'lock_and_disconnect'
  } catch (_) {
    return 'lock_and_disconnect'
  }
})()

export async function disconnectAndLock() {
  const confirmed = await showConfirmDialog({
    title: '锁屏并退出',
    message: '确定要退出连接并锁定远程屏幕吗？',
    confirmText: '锁屏并退出',
    danger: true
  })
  if (!confirmed) return

  if (s.inputDispatcher && s.inputDispatcher.sendInputCommand) {
    s.inputDispatcher.sendInputCommand({ type: 'lock_screen' })
  }
  setTimeout(() => {
    performDisconnectCleanup()
  }, 500)
}

export function toggleExitMode() {
  exitBehavior = exitBehavior === 'disconnect_only' ? 'lock_and_disconnect' : 'disconnect_only'
  try { localStorage.setItem('ycdesk_exit_behavior', exitBehavior) } catch (_) {}
  updateExitBtnDisplay()
  toast(exitBehavior === 'lock_and_disconnect' ? '退出模式：退出并锁屏' : '退出模式：仅退出')
}

export function updateExitBtnDisplay() {
  const btn = document.getElementById('exitBtn')
  if (!btn) return
  if (exitBehavior === 'lock_and_disconnect') {
    btn.textContent = '✕ 锁'
    btn.style.background = '#e94560'
  } else {
    btn.textContent = '✕'
    btn.style.background = ''
  }
}

const hideExitOptionsHandler = (e) => {
  const popup = document.getElementById('exitOptionsPopup')
  if (!popup) return
  if (popup.contains(e.target)) return
  hideExitOptions()
}

export function showExitOptions() {
  const popup = document.getElementById('exitOptionsPopup')
  if (!popup) return

  if (popup.style.display === 'flex') {
    hideExitOptions()
    return
  }

  const checkLock = document.getElementById('checkLock')
  const checkUnlock = document.getElementById('checkUnlock')
  if (checkLock && checkUnlock) {
    if (exitBehavior === 'lock_and_disconnect') {
      checkLock.style.display = ''
      checkUnlock.style.display = 'none'
    } else {
      checkLock.style.display = 'none'
      checkUnlock.style.display = ''
    }
  }

  const btn = document.getElementById('exitBtn')
  if (btn) {
    const rect = btn.getBoundingClientRect()
    popup.style.left = (rect.left + rect.width / 2 - 55) + 'px'
    popup.style.top = (rect.top - 10) + 'px'
  }
  popup.style.display = 'flex'

  setTimeout(() => {
    document.addEventListener('touchstart', hideExitOptionsHandler, { passive: true, once: true })
  }, 100)
}

export function hideExitOptions() {
  const popup = document.getElementById('exitOptionsPopup')
  if (popup) popup.style.display = 'none'
  document.removeEventListener('touchstart', hideExitOptionsHandler)
}

export function doExit(mode) {
  hideExitOptions()
  exitBehavior = mode
  updateExitBtnDisplay()
  try { localStorage.setItem('ycdesk_exit_behavior', mode) } catch (_) {}
  if (mode === 'lock_and_disconnect') {
    disconnectAndLock()
  } else {
    disconnect()
  }
}

export function requestUnlock() {
  const inputDispatcher = s.inputDispatcher
  if (!inputDispatcher) {
    toast('Input dispatcher not initialized')
    return
  }

  inputDispatcher.sendInputCommand({
    type: 'unlock_screen',
    password: ''
  })
  toast('Unlock request sent')

  setTimeout(() => {
    inputDispatcher.sendInputCommand({
      type: 'keydown',
      code: 'Enter',
      key: 'Enter'
    })
  }, 500)
}

export function requestLock() {
  const inputDispatcher = s.inputDispatcher
  if (!inputDispatcher) {
    toast('Input dispatcher not initialized')
    return
  }

  inputDispatcher.sendInputCommand({ type: 'lock_screen' })
  toast('Lock request sent')
}
