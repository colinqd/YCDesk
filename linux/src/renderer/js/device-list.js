/**
 * Linux 渲染进程 — 设备列表与历史连接记录管理
 */

function _renderEmptyBox(container, lines) {
  container.textContent = ''
  const emptyDiv = document.createElement('div')
  emptyDiv.className = 'history-empty'
  lines.forEach((line, idx) => {
    if (idx > 0) emptyDiv.appendChild(document.createElement('br'))
    emptyDiv.appendChild(document.createTextNode(line))
  })
  container.appendChild(emptyDiv)
}

function renderHistory(type) {
  const history = historyManager.loadHistory(type)
  const listId = type === 'direct' ? 'directHistoryList' : 'signalingHistoryList'
  const listEl = document.getElementById(listId)

  if (!listEl) return

  if (history.length === 0) {
    _renderEmptyBox(listEl, ['暂无历史连接记录'])
    return
  }

  listEl.textContent = ''
  const fragment = document.createDocumentFragment()

  history.forEach((item, index) => {
    const time = new Date(item.timestamp).toLocaleString('zh-CN')
    const targetText = type === 'direct'
      ? `${item.ip}:${item.port}`
      : `设备: ${item.deviceId}`

    const row = document.createElement('div')
    row.className = 'history-item'

    const infoDiv = document.createElement('div')
    infoDiv.className = 'history-info'

    const targetDiv = document.createElement('div')
    targetDiv.className = 'history-target'
    targetDiv.textContent = targetText

    const timeDiv = document.createElement('div')
    timeDiv.className = 'history-time'
    timeDiv.textContent = time

    infoDiv.appendChild(targetDiv)
    infoDiv.appendChild(timeDiv)

    const actionsDiv = document.createElement('div')
    actionsDiv.className = 'history-actions'

    const connectBtn = document.createElement('button')
    connectBtn.className = 'history-btn history-btn-connect'
    connectBtn.textContent = '重连'
    connectBtn.addEventListener('click', () => reconnectFromHistory(type, index))

    const deleteBtn = document.createElement('button')
    deleteBtn.className = 'history-btn history-btn-delete'
    deleteBtn.textContent = '删除'
    deleteBtn.addEventListener('click', () => deleteFromHistory(type, index))

    actionsDiv.appendChild(connectBtn)
    actionsDiv.appendChild(deleteBtn)

    row.appendChild(infoDiv)
    row.appendChild(actionsDiv)
    fragment.appendChild(row)
  })

  listEl.appendChild(fragment)
}

function reconnectFromHistory(type, index) {
  const item = historyManager.getHistoryItem(type, index)
  if (!item) return

  if (type === 'direct') {
    document.getElementById('remoteIp').value = item.ip
    document.getElementById('remotePort').value = item.port
    connectDirect()
  } else {
    document.getElementById('controllerServerUrl').value = item.serverUrl
    document.getElementById('targetDeviceId').value = item.deviceId

    if (!signalingManager.signalingClient.isConnected()) {
      controllerConnectToServer()
    } else {
      connectDevice()
    }
  }
}

function deleteFromHistory(type, index) {
  historyManager.deleteFromHistory(type, index)
  renderHistory(type)
}

async function loadDeviceList() {
  try {
    const result = await window.electronAPI.getDeviceList()
    if (result.success) {
      renderDeviceList(result.devices)
    } else {
      log('加载设备列表失败')
    }
  } catch (e) {
    log('加载设备列表异常: ' + e.message)
  }
}

function renderDeviceList(devices) {
  const container = document.getElementById('deviceListContainer')
  if (!container) return

  if (!devices || devices.length === 0) {
    _renderEmptyBox(container, ['暂无已保存的设备', '连接成功后会自动添加'])
    return
  }

  container.textContent = ''
  const fragment = document.createDocumentFragment()

  devices.forEach((device) => {
    const alias = device.alias || ''
    const displayName = alias ? `${alias} (${device.deviceId})` : device.deviceId
    const lastConnected = device.lastConnected ? new Date(device.lastConnected).toLocaleDateString('zh-CN') : '未连接'

    const row = document.createElement('div')
    row.className = 'history-item'

    const infoDiv = document.createElement('div')
    infoDiv.className = 'history-info'

    const targetDiv = document.createElement('div')
    targetDiv.className = 'history-target'
    targetDiv.textContent = displayName

    const timeDiv = document.createElement('div')
    timeDiv.className = 'history-time'
    timeDiv.textContent = `最后连接: ${lastConnected}`

    infoDiv.appendChild(targetDiv)
    infoDiv.appendChild(timeDiv)

    const actionsDiv = document.createElement('div')
    actionsDiv.className = 'history-actions'

    const connectBtn = document.createElement('button')
    connectBtn.className = 'history-btn history-btn-connect'
    connectBtn.textContent = '连接'
    connectBtn.addEventListener('click', () => connectFromDeviceList(device.deviceId))

    const deleteBtn = document.createElement('button')
    deleteBtn.className = 'history-btn history-btn-delete'
    deleteBtn.textContent = '删除'
    deleteBtn.addEventListener('click', () => removeDeviceFromList(device.deviceId))

    actionsDiv.appendChild(connectBtn)
    actionsDiv.appendChild(deleteBtn)

    row.appendChild(infoDiv)
    row.appendChild(actionsDiv)
    fragment.appendChild(row)
  })

  container.appendChild(fragment)
}

function manageDeviceList() {
  const panel = document.getElementById('deviceManagePanel')
  if (panel) {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none'
  }
}

async function addDeviceToList() {
  const deviceIdInput = document.getElementById('newDeviceId')
  const aliasInput = document.getElementById('newDeviceAlias')

  if (!deviceIdInput) return

  const deviceId = deviceIdInput.value.trim().toUpperCase()
  const alias = aliasInput ? aliasInput.value.trim() : ''

  if (!deviceId) {
    log('请输入设备ID')
    return
  }

  if (deviceId.length < 6 || deviceId.length > 16) {
    log('设备ID长度必须在6-16个字符之间')
    return
  }

  try {
    const serverUrl = document.getElementById('controllerServerUrl')?.value || ''
    const result = await window.electronAPI.addDevice(deviceId, alias, serverUrl)

    if (result.success) {
      log(result.message)
      renderDeviceList(result.devices)
      deviceIdInput.value = ''
      if (aliasInput) aliasInput.value = ''
    } else {
      log('添加失败: ' + result.message)
    }
  } catch (e) {
    log('添加设备异常: ' + e.message)
  }
}

async function removeDeviceFromList(deviceId) {
  if (!confirm('确定要删除设备 ' + deviceId + ' 吗？')) {
    return
  }

  try {
    const result = await window.electronAPI.removeDevice(deviceId)

    if (result.success) {
      log('设备已删除')
      renderDeviceList(result.devices)
    } else {
      log('删除失败: ' + result.message)
    }
  } catch (e) {
    log('删除设备异常: ' + e.message)
  }
}

function cancelDeviceManage() {
  const panel = document.getElementById('deviceManagePanel')
  if (panel) {
    panel.style.display = 'none'
  }

  const deviceIdInput = document.getElementById('newDeviceId')
  const aliasInput = document.getElementById('newDeviceAlias')
  if (deviceIdInput) deviceIdInput.value = ''
  if (aliasInput) aliasInput.value = ''
}

function connectFromDeviceList(deviceId) {
  const targetInput = document.getElementById('targetDeviceId')
  if (targetInput) {
    targetInput.value = deviceId
    connectDevice()
  }
}

async function saveConnectedDevice(deviceId, serverUrl) {
  try {
    await window.electronAPI.addDevice(deviceId, '', serverUrl)
    loadDeviceList()
  } catch (e) {
    log('保存设备信息失败: ' + e.message)
  }
}

async function loadDeviceListControlled() {
  try {
    const result = await window.electronAPI.getDeviceList()
    if (result.success) {
      renderDeviceListControlled(result.devices)
    }
  } catch (e) {
    log('加载设备列表异常: ' + e.message)
  }
}

function renderDeviceListControlled(devices) {
  const container = document.getElementById('controlledDeviceListContainer')
  if (!container) return

  if (!devices || devices.length === 0) {
    _renderEmptyBox(container, ['暂无已保存的设备', '连接成功后会自动添加'])
    return
  }

  container.textContent = ''
  const fragment = document.createDocumentFragment()

  devices.forEach((device) => {
    const alias = device.alias || ''
    const displayName = alias ? `${alias} (${device.deviceId})` : device.deviceId
    const lastConnected = device.lastConnected ? new Date(device.lastConnected).toLocaleDateString('zh-CN') : '未连接'

    const row = document.createElement('div')
    row.className = 'history-item'

    const infoDiv = document.createElement('div')
    infoDiv.className = 'history-info'

    const targetDiv = document.createElement('div')
    targetDiv.className = 'history-target'
    targetDiv.textContent = displayName

    const timeDiv = document.createElement('div')
    timeDiv.className = 'history-time'
    timeDiv.textContent = `最后连接: ${lastConnected}`

    infoDiv.appendChild(targetDiv)
    infoDiv.appendChild(timeDiv)

    const actionsDiv = document.createElement('div')
    actionsDiv.className = 'history-actions'

    const deleteBtn = document.createElement('button')
    deleteBtn.className = 'history-btn history-btn-delete'
    deleteBtn.textContent = '删除'
    deleteBtn.addEventListener('click', () => removeDeviceFromListControlled(device.deviceId))

    actionsDiv.appendChild(deleteBtn)

    row.appendChild(infoDiv)
    row.appendChild(actionsDiv)
    fragment.appendChild(row)
  })

  container.appendChild(fragment)
}

function manageDeviceListControlled() {
  const panel = document.getElementById('controlledDeviceManagePanel')
  if (panel) {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none'
  }
}

async function addDeviceToListControlled() {
  const deviceIdInput = document.getElementById('controlledNewDeviceId')
  const aliasInput = document.getElementById('controlledNewDeviceAlias')

  if (!deviceIdInput) return

  const deviceId = deviceIdInput.value.trim().toUpperCase()
  const alias = aliasInput ? aliasInput.value.trim() : ''

  if (!deviceId) {
    log('请输入设备ID')
    return
  }

  if (deviceId.length < 6 || deviceId.length > 16) {
    log('设备ID长度必须在6-16个字符之间')
    return
  }

  try {
    const serverUrl = document.getElementById('controlledServerUrl')?.value || ''
    const result = await window.electronAPI.addDevice(deviceId, alias, serverUrl)

    if (result.success) {
      log(result.message)
      renderDeviceListControlled(result.devices)
      deviceIdInput.value = ''
      if (aliasInput) aliasInput.value = ''
    } else {
      log('添加失败: ' + result.message)
    }
  } catch (e) {
    log('添加设备异常: ' + e.message)
  }
}

async function removeDeviceFromListControlled(deviceId) {
  if (!confirm('确定要删除设备 ' + deviceId + ' 吗？')) {
    return
  }

  try {
    const result = await window.electronAPI.removeDevice(deviceId)

    if (result.success) {
      log('设备已删除')
      renderDeviceListControlled(result.devices)
    } else {
      log('删除失败: ' + result.message)
    }
  } catch (e) {
    log('删除设备异常: ' + e.message)
  }
}

function cancelDeviceManageControlled() {
  const panel = document.getElementById('controlledDeviceManagePanel')
  if (panel) {
    panel.style.display = 'none'
  }

  const deviceIdInput = document.getElementById('controlledNewDeviceId')
  const aliasInput = document.getElementById('controlledNewDeviceAlias')
  if (deviceIdInput) deviceIdInput.value = ''
  if (aliasInput) aliasInput.value = ''
}
