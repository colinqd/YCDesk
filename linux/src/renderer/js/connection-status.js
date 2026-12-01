/**
 * Linux 渲染进程 — 信令服务器列表、角色/模式切换、连接控制与设备 ID 管理
 */

function manageSignalingServer() {
  const panel = document.getElementById('serverManagePanel')
  if (panel) {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none'
  }
}

function onAddServerClick() {
  const btn = document.getElementById('addServerBtn')
  const editIndex = btn ? btn.getAttribute('data-edit-index') : null
  if (editIndex !== null && editIndex !== undefined) {
    updateSignalingServer(parseInt(editIndex, 10))
  } else {
    addSignalingServer()
  }
}

function addSignalingServer() {
  const nameInput = document.getElementById('newServerName')
  const urlInput = document.getElementById('newServerUrl')
  if (!nameInput || !urlInput) return

  const name = nameInput.value.trim()
  const url = urlInput.value.trim()

  if (!name) { alert('请输入服务器名称'); return }
  if (!url) { alert('请输入服务器地址'); return }

  historyManager.addServer(name, url)
  nameInput.value = ''
  urlInput.value = ''
  renderServerList()
  log('信令服务器已添加: ' + name)
}

function updateSignalingServer(index) {
  const nameInput = document.getElementById('newServerName')
  const urlInput = document.getElementById('newServerUrl')
  if (!nameInput || !urlInput) return

  const name = nameInput.value.trim()
  const url = urlInput.value.trim()

  if (!name) { alert('请输入服务器名称'); return }
  if (!url) { alert('请输入服务器地址'); return }

  historyManager.editServer(index, name, url)
  nameInput.value = ''
  urlInput.value = ''
  const addBtn = document.getElementById('addServerBtn')
  if (addBtn) {
    addBtn.textContent = '添加'
    addBtn.removeAttribute('data-edit-index')
  }
  renderServerList()
  log('信令服务器已更新')
}

function editSignalingServer(index) {
  const servers = historyManager.getServers()
  if (index >= servers.length) return

  const server = servers[index]
  const nameInput = document.getElementById('newServerName')
  const urlInput = document.getElementById('newServerUrl')
  const addBtn = document.getElementById('addServerBtn')

  if (nameInput) nameInput.value = server.name
  if (urlInput) urlInput.value = server.url
  if (addBtn) {
    addBtn.textContent = '更新'
    addBtn.setAttribute('data-edit-index', index)
  }
}

function cancelEditServer() {
  const nameInput = document.getElementById('newServerName')
  const urlInput = document.getElementById('newServerUrl')
  const addBtn = document.getElementById('addServerBtn')
  if (nameInput) nameInput.value = ''
  if (urlInput) urlInput.value = ''
  if (addBtn) {
    addBtn.textContent = '添加'
    addBtn.removeAttribute('data-edit-index')
  }
}

function manageSignalingServerControlled() {
  const panel = document.getElementById('controlledServerManagePanel')
  if (panel) {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none'
  }
}

function addSignalingServerControlled() {
  const nameInput = document.getElementById('controlledNewServerName')
  const urlInput = document.getElementById('controlledNewServerUrl')
  if (!nameInput || !urlInput) return

  const name = nameInput.value.trim()
  const url = urlInput.value.trim()

  if (!name) { alert('请输入服务器名称'); return }
  if (!url) { alert('请输入服务器地址'); return }

  historyManager.addServer(name, url)
  nameInput.value = ''
  urlInput.value = ''
  renderServerListControlled()
  log('信令服务器已添加: ' + name)
}

function updateSignalingServerControlled(index) {
  const nameInput = document.getElementById('controlledNewServerName')
  const urlInput = document.getElementById('controlledNewServerUrl')
  if (!nameInput || !urlInput) return

  const name = nameInput.value.trim()
  const url = urlInput.value.trim()

  if (!name) { alert('请输入服务器名称'); return }
  if (!url) { alert('请输入服务器地址'); return }

  historyManager.editServer(index, name, url)
  nameInput.value = ''
  urlInput.value = ''
  const addBtn = document.getElementById('controlledAddServerBtn')
  if (addBtn) {
    addBtn.textContent = '添加'
    addBtn.removeAttribute('data-edit-index')
  }
  renderServerListControlled()
  log('信令服务器已更新')
}

function editSignalingServerControlled(index) {
  const servers = historyManager.getServers()
  if (index >= servers.length) return

  const server = servers[index]
  const nameInput = document.getElementById('controlledNewServerName')
  const urlInput = document.getElementById('controlledNewServerUrl')
  const addBtn = document.getElementById('controlledAddServerBtn')

  if (nameInput) nameInput.value = server.name
  if (urlInput) urlInput.value = server.url
  if (addBtn) {
    addBtn.textContent = '更新'
    addBtn.setAttribute('data-edit-index', index)
  }
}

function cancelEditServerControlled() {
  const nameInput = document.getElementById('controlledNewServerName')
  const urlInput = document.getElementById('controlledNewServerUrl')
  const addBtn = document.getElementById('controlledAddServerBtn')
  if (nameInput) nameInput.value = ''
  if (urlInput) urlInput.value = ''
  if (addBtn) {
    addBtn.textContent = '添加'
    addBtn.removeAttribute('data-edit-index')
  }
}

function deleteSignalingServerControlled(index) {
  historyManager.deleteServer(index)
  renderServerListControlled()
  log('信令服务器已删除')
}

function selectServerControlled(index) {
  const servers = historyManager.getServers()
  if (index >= servers.length) return

  const server = servers[index]
  const urlInput = document.getElementById('controlledServerUrl')
  if (urlInput) urlInput.value = server.url
  log('已选择信令服务器: ' + server.name)
}

function _renderServerListSafe(elementId, onSelect, onEdit, onDelete) {
  const listEl = document.getElementById(elementId)
  if (!listEl) return

  const servers = historyManager.getServers()
  if (servers.length === 0) {
    _renderEmptyBox(listEl, ['暂无已保存的信令服务器', '请添加后从列表选择'])
    return
  }

  listEl.textContent = ''
  const fragment = document.createDocumentFragment()

  servers.forEach((server, index) => {
    const time = new Date(server.timestamp).toLocaleDateString()
    const row = document.createElement('div')
    row.className = 'history-item'
    row.addEventListener('click', () => onSelect(index))

    const infoDiv = document.createElement('div')
    infoDiv.className = 'history-info'

    const targetDiv = document.createElement('div')
    targetDiv.className = 'history-target'
    targetDiv.textContent = server.name || ''

    const metaDiv = document.createElement('div')
    metaDiv.className = 'history-meta'
    metaDiv.textContent = `${server.url || ''} · ${time}`

    infoDiv.appendChild(targetDiv)
    infoDiv.appendChild(metaDiv)

    const actionsDiv = document.createElement('div')
    actionsDiv.className = 'history-actions'

    const editBtn = document.createElement('button')
    editBtn.className = 'history-btn history-btn-connect'
    editBtn.textContent = '编辑'
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      onEdit(index)
    })

    const deleteBtn = document.createElement('button')
    deleteBtn.className = 'history-btn history-btn-delete'
    deleteBtn.textContent = '删除'
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      onDelete(index)
    })

    actionsDiv.appendChild(editBtn)
    actionsDiv.appendChild(deleteBtn)

    row.appendChild(infoDiv)
    row.appendChild(actionsDiv)
    fragment.appendChild(row)
  })

  listEl.appendChild(fragment)
}

function renderServerListControlled() {
  _renderServerListSafe(
    'controlledSignalingServerList',
    selectServerControlled,
    editSignalingServerControlled,
    deleteSignalingServerControlled
  )
}

function onAddServerClickControlled() {
  const btn = document.getElementById('controlledAddServerBtn')
  const editIndex = btn ? btn.getAttribute('data-edit-index') : null
  if (editIndex !== null && editIndex !== undefined) {
    updateSignalingServerControlled(parseInt(editIndex, 10))
  } else {
    addSignalingServerControlled()
  }
}

function deleteSignalingServer(index) {
  historyManager.deleteServer(index)
  renderServerList()
  log('信令服务器已删除')
}

function selectServer(index) {
  const servers = historyManager.getServers()
  if (index >= servers.length) return

  const server = servers[index]
  const urlInput = document.getElementById('controllerServerUrl')
  if (urlInput) urlInput.value = server.url
  log('已选择信令服务器: ' + server.name)
}

function renderServerList() {
  _renderServerListSafe(
    'signalingServerList',
    selectServer,
    editSignalingServer,
    deleteSignalingServer
  )
}

function selectRole(role) {
  const selectedRole = uiManager.selectRole(role)

  if (selectedRole === 'controlled') {
    initControlled()
  } else {
    initController()
  }
}

function switchControlledMode(mode) {
  currentControlledMode = mode
  uiManager.switchMode('controlled', mode)

  if (mode === 'direct') {
    if (signalingManager) {
      signalingManager.disconnect()
    }
  } else {
    loadDeviceListControlled()
  }

  log('被控端切换到 ' + (mode === 'direct' ? '直连模式' : '信令服务器模式'))
}

function switchControllerMode(mode) {
  currentControllerMode = mode
  uiManager.switchMode('controller', mode)

  if (mode === 'direct') {
    if (signalingManager) {
      signalingManager.disconnect()
    }
  } else {
    loadDeviceList()
  }

  log('主控端切换到 ' + (mode === 'direct' ? '直连模式' : '信令服务器模式'))
}

function goBack() {
  uiManager.goBack()
  stopListening()
  if (signalingManager) {
    signalingManager.disconnect()
  }
}

let _boundControlledApi = null
let _boundControllerApi = null

async function initControlled() {
  myDeviceId = await window.electronAPI.getDeviceId()
  uiManager.setDeviceId(myDeviceId)
  signalingManager.setDeviceId(myDeviceId)
  directManager.setDeviceId(myDeviceId)

  log('YCDesk 被控端初始化完成，设备ID: ' + myDeviceId)

  if (_boundControlledApi !== window.electronAPI) {
    _boundControlledApi = window.electronAPI

    window.electronAPI.on('direct-incoming-connection', (data) => {
      log('收到来自 ' + data.remoteAddress + ':' + data.remotePort + ' 的连接')
      directManager.startControlledConnection(data.clientId)
    })

    window.electronAPI.on('direct-message', async (data) => {
      await directManager.handleMessage(data.clientId, data.message)
    })

    window.electronAPI.on('direct-connection-closed', () => {
      log('连接已关闭')
      uiManager.updateServerStatus('就绪', 'disconnected')
    })
  }

  renderServerListControlled()
  await getLocalIps()

  if (typeof loadLastConnectConfig === 'function') {
    loadLastConnectConfig()
  }
}

async function initController() {
  myDeviceId = await window.electronAPI.getDeviceId()
  signalingManager.setDeviceId(myDeviceId)
  directManager.setDeviceId(myDeviceId)

  log('YCDesk 主控端初始化完成，设备ID: ' + myDeviceId)

  if (_boundControllerApi !== window.electronAPI) {
    _boundControllerApi = window.electronAPI

    window.electronAPI.on('direct-message', async (data) => {
      await directManager.handleMessage(data.clientId, data.message)
    })

    window.electronAPI.on('direct-connection-closed', () => {
      log('连接已关闭')
    })

    window.electronAPI.on('remote-window-ready', async () => {
      log('收到远程窗口准备就绪信号')

      if (signalingManager && signalingManager.pendingStartSignal) {
        log('发送信令模式启动信号到远程窗口: ' + JSON.stringify(signalingManager.pendingStartSignal))
        try {
          const result = await window.electronAPI.sendToRemoteWindow('signaling-mode-start', signalingManager.pendingStartSignal)
          log('sendToRemoteWindow 返回: ' + JSON.stringify(result))
        } catch (error) {
          log('sendToRemoteWindow 错误: ' + error.message)
        }
        signalingManager.pendingStartSignal = null
      }

      if (directManager && directManager.pendingStartSignal) {
        log('发送直连模式启动信号到远程窗口: ' + JSON.stringify(directManager.pendingStartSignal))
        try {
          const result = await window.electronAPI.sendToRemoteWindow('direct-mode-start', directManager.pendingStartSignal)
          log('sendToRemoteWindow 返回: ' + JSON.stringify(result))
        } catch (error) {
          log('sendToRemoteWindow 错误: ' + error.message)
        }
        directManager.pendingStartSignal = null
      }
    })

    window.electronAPI.on('webrtc-offer', async (data) => {
      log('收到远程窗口的offer，转发给被控端')
      directManager.sendMessage({
        type: 'offer',
        offer: data.offer
      })
    })

    window.electronAPI.on('webrtc-answer', async (data) => {
      log('收到远程窗口的answer，转发给被控端')
      directManager.sendMessage({
        type: 'answer',
        answer: data.answer
      })
    })

    window.electronAPI.on('webrtc-ice-candidate', async (data) => {
      log('收到远程窗口的ICE候选，转发给被控端')
      directManager.sendMessage({
        type: 'ice-candidate',
        candidate: data.candidate
      })
    })
  }

  renderHistory('direct')
  renderHistory('signaling')
  renderServerList()
}

async function getLocalIps() {
  try {
    const ipList = await window.electronAPI.getLocalIps()
    uiManager.updateLocalIpList(ipList)
    log('获取本地IP地址成功')
  } catch (error) {
    log('获取本地IP地址失败: ' + error.message)
    uiManager.updateLocalIpList([])
  }
}

async function startListening() {
  const port = uiManager.getListenPort()
  if (!uiManager._validatePort(port)) {
    alert('请输入有效的端口号 (1024-65535)')
    return
  }

  await directManager.startListening(port)
  if (typeof saveCurrentConnectConfig === 'function') {
    saveCurrentConnectConfig()
  }
}

async function stopListening() {
  await directManager.stopListening()
}

async function connectDirect() {
  const remoteIp = uiManager.getRemoteIp()
  const remotePort = uiManager.getRemotePort()

  if (!remoteIp) {
    alert('请输入对方IP地址')
    return
  }

  if (!uiManager._validateIpAddress(remoteIp) && remoteIp !== 'localhost') {
    alert('请输入有效的IP地址')
    return
  }

  if (!uiManager._validatePort(remotePort)) {
    alert('请输入有效的端口号 (1024-65535)')
    return
  }

  const success = await directManager.connect(remoteIp, remotePort)
  if (success) {
    historyManager.saveToHistory('direct', { ip: remoteIp, port: remotePort })
    renderHistory('direct')
  }
}

async function controlledConnectToServer() {
  const serverUrl = uiManager.getControlledServerUrl()
  connectionManager.saveRoleAndServer('controlled', serverUrl)
  connectionManager.cancelReconnect()

  await signalingManager.connect(serverUrl, 'controlled')
  if (typeof saveCurrentConnectConfig === 'function') {
    saveCurrentConnectConfig()
  }
}

function controlledDisconnectFromServer() {
  signalingManager.disconnect()
}

async function controllerConnectToServer() {
  const serverUrl = uiManager.getControllerServerUrl()
  connectionManager.saveRoleAndServer('controller', serverUrl)
  connectionManager.cancelReconnect()

  await signalingManager.connect(serverUrl, 'controller')
}

function controllerDisconnectFromServer() {
  signalingManager.disconnect()
}

function connectDevice() {
  const targetDeviceId = uiManager.getTargetDeviceId()
  if (!uiManager._validateDeviceId(targetDeviceId)) {
    alert('请输入有效的设备 ID（需要 6-16 位字符）')
    return false
  }
  if (!signalingManager.signalingClient.isConnected()) {
    alert('未连接到信令服务器，请先连接服务器')
    return false
  }
  if (signalingManager.connectDevice(targetDeviceId)) {
    historyManager.saveToHistory('signaling', {
      deviceId: targetDeviceId,
      serverUrl: uiManager.getControllerServerUrl()
    })
    renderHistory('signaling')
  }
}

function acceptConnection() {
  signalingManager.acceptConnection()
}

function rejectConnection() {
  signalingManager.rejectConnection()
}

function copyDeviceId() {
  uiManager.copyDeviceId(myDeviceId)
}

async function setCustomDeviceId() {
  const inputs = document.querySelectorAll('#customDeviceId')
  let activeInput = null
  for (const el of inputs) {
    if (el.value && el.value.trim()) {
      activeInput = el
      break
    }
  }
  const customId = activeInput ? activeInput.value.trim() : ''

  if (!customId) {
    showMessage('请输入设备ID')
    return
  }

  try {
    const result = await window.electronAPI.setDeviceId(customId)
    if (result.success) {
      myDeviceId = result.deviceId
      uiManager.setDeviceId(myDeviceId)
      signalingManager.setDeviceId(myDeviceId)
      directManager.setDeviceId(myDeviceId)
      inputs.forEach((el) => { el.value = '' })
      showMessage('设备ID已设置为: ' + myDeviceId)
    }
  } catch (error) {
    showMessage('设置失败: ' + error.message)
  }
}

async function resetDeviceId() {
  if (!confirm('确定要随机生成新的设备ID吗？')) {
    return
  }

  try {
    const result = await window.electronAPI.resetDeviceId()
    if (result.success) {
      myDeviceId = result.deviceId
      uiManager.setDeviceId(myDeviceId)
      signalingManager.setDeviceId(myDeviceId)
      directManager.setDeviceId(myDeviceId)
      alert('设备ID已重置为: ' + myDeviceId)
    }
  } catch (error) {
    alert('重置设备ID失败: ' + error.message)
  }
}

window.manageSignalingServerControlled = manageSignalingServerControlled
window.addSignalingServerControlled = addSignalingServerControlled
window.onAddServerClickControlled = onAddServerClickControlled
window.editSignalingServerControlled = editSignalingServerControlled
window.deleteSignalingServerControlled = deleteSignalingServerControlled
window.selectServerControlled = selectServerControlled
window.cancelEditServerControlled = cancelEditServerControlled
