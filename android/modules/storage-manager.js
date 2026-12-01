import s from './state.js'
import {
  parseStoredArray,
  upsertServerEntry,
  removeArrayIndex,
  upsertDeviceEntry,
  removeDeviceEntry,
  upsertHistoryEntry
} from './storage-logic.js'

const DEVICE_LIST_KEY = 'ycdesk_device_list'

function toast(msg) {
  if (typeof window.showToast === 'function') window.showToast(msg)
}

function logMsg(msg) {
  if (typeof window.log === 'function') window.log(msg)
}

async function confirmAction(options) {
  if (typeof window.showConfirmDialog === 'function') {
    return window.showConfirmDialog(options)
  }
  return true
}

function bindEnterSpaceActivation(el, handler) {
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      handler()
    }
  })
}

export function loadServers() {
  try {
    return parseStoredArray(localStorage.getItem(s.STORAGE_KEYS.SIGNALING_SERVERS) || '[]')
  } catch (_) {
    return []
  }
}

export function saveServers(servers) {
  try {
    localStorage.setItem(s.STORAGE_KEYS.SIGNALING_SERVERS, JSON.stringify(servers))
  } catch (e) {
    console.error('保存信令服务器列表失败:', e)
  }
}

export function addSignalingServer() {
  const nameInput = document.getElementById('newServerName')
  const urlInput = document.getElementById('newServerUrl')
  if (!nameInput || !urlInput) return

  const res = upsertServerEntry(loadServers(), nameInput.value, urlInput.value)
  if (!res.ok) {
    toast(res.message)
    return
  }

  saveServers(res.servers)
  nameInput.value = ''
  urlInput.value = ''
  renderServerList()
  toast(res.message)
}

export function editSignalingServer(index) {
  const servers = loadServers()
  if (index < 0 || index >= servers.length) return

  const server = servers[index]
  const nameInput = document.getElementById('newServerName')
  const urlInput = document.getElementById('newServerUrl')
  const addBtn = document.getElementById('addServerBtn')
  const panel = document.getElementById('serverManagePanel')

  if (nameInput) nameInput.value = server.name
  if (urlInput) urlInput.value = server.url
  if (addBtn) {
    addBtn.textContent = '更新'
    addBtn.setAttribute('data-edit-index', String(index))
  }
  if (panel) panel.style.display = 'block'
  toast('编辑服务器: ' + server.name)
}

export function updateSignalingServer(index) {
  const servers = loadServers()
  if (index < 0 || index >= servers.length) return

  const nameInput = document.getElementById('newServerName')
  const urlInput = document.getElementById('newServerUrl')
  if (!nameInput || !urlInput) return

  const res = upsertServerEntry(servers, nameInput.value, urlInput.value, index)
  if (!res.ok) {
    toast(res.message)
    return
  }

  saveServers(res.servers)
  nameInput.value = ''
  urlInput.value = ''
  const addBtn = document.getElementById('addServerBtn')
  if (addBtn) {
    addBtn.textContent = '添加'
    addBtn.removeAttribute('data-edit-index')
  }
  renderServerList()
  toast(res.message)
}

export function cancelEditServer() {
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

export function deleteSignalingServer(index) {
  const res = removeArrayIndex(loadServers(), index)
  if (!res.ok) return
  saveServers(res.items)
  renderServerList()
  toast('服务器已删除')
}

export function selectServer(index) {
  const servers = loadServers()
  if (index < 0 || index >= servers.length) return

  const server = servers[index]
  const urlInput = document.getElementById('serverUrl')
  if (urlInput) urlInput.value = server.url
  toast('已选择: ' + server.name)
}

export function onAddServerClick() {
  const btn = document.getElementById('addServerBtn')
  const editIndex = btn ? btn.getAttribute('data-edit-index') : null
  if (editIndex !== null && editIndex !== undefined) {
    updateSignalingServer(parseInt(editIndex, 10))
  } else {
    addSignalingServer()
  }
}

export function manageSignalingServer() {
  const panel = document.getElementById('serverManagePanel')
  if (panel) {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none'
  }
}

export function manageSignalingServerControlled() {
  const panel = document.getElementById('controlledServerManagePanel')
  if (panel) {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none'
  }
}

export function addSignalingServerControlled() {
  const nameInput = document.getElementById('controlledNewServerName')
  const urlInput = document.getElementById('controlledNewServerUrl')
  if (!nameInput || !urlInput) return

  const res = upsertServerEntry(loadServers(), nameInput.value, urlInput.value)
  if (!res.ok) {
    toast(res.message)
    return
  }

  saveServers(res.servers)
  nameInput.value = ''
  urlInput.value = ''
  renderServerListControlled()
  toast(res.message)
}

export function updateSignalingServerControlled(index) {
  const servers = loadServers()
  if (index < 0 || index >= servers.length) return

  const nameInput = document.getElementById('controlledNewServerName')
  const urlInput = document.getElementById('controlledNewServerUrl')
  if (!nameInput || !urlInput) return

  const res = upsertServerEntry(servers, nameInput.value, urlInput.value, index)
  if (!res.ok) {
    toast(res.message)
    return
  }

  saveServers(res.servers)
  nameInput.value = ''
  urlInput.value = ''
  const addBtn = document.getElementById('controlledAddServerBtn')
  if (addBtn) {
    addBtn.textContent = '添加'
    addBtn.removeAttribute('data-edit-index')
  }
  renderServerListControlled()
  toast(res.message)
}

export function editSignalingServerControlled(index) {
  const servers = loadServers()
  if (index < 0 || index >= servers.length) return

  const server = servers[index]
  const nameInput = document.getElementById('controlledNewServerName')
  const urlInput = document.getElementById('controlledNewServerUrl')
  const addBtn = document.getElementById('controlledAddServerBtn')
  const panel = document.getElementById('controlledServerManagePanel')

  if (nameInput) nameInput.value = server.name
  if (urlInput) urlInput.value = server.url
  if (addBtn) {
    addBtn.textContent = '更新'
    addBtn.setAttribute('data-edit-index', String(index))
  }
  if (panel) panel.style.display = 'block'
  toast('编辑服务器: ' + server.name)
}

export function cancelEditServerControlled() {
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

export function deleteSignalingServerControlled(index) {
  const res = removeArrayIndex(loadServers(), index)
  if (!res.ok) return
  saveServers(res.items)
  renderServerListControlled()
  toast('服务器已删除')
}

export function selectServerControlled(index) {
  const servers = loadServers()
  if (index < 0 || index >= servers.length) return

  const server = servers[index]
  const urlInput = document.getElementById('controlledServerUrl')
  if (urlInput) urlInput.value = server.url
  toast('已选择: ' + server.name)
}

export function onAddServerClickControlled() {
  const btn = document.getElementById('controlledAddServerBtn')
  const editIndex = btn ? btn.getAttribute('data-edit-index') : null
  if (editIndex !== null && editIndex !== undefined) {
    updateSignalingServerControlled(parseInt(editIndex, 10))
  } else {
    addSignalingServerControlled()
  }
}

function renderAndroidEmpty(container, lines) {
  container.textContent = ''
  const emptyDiv = document.createElement('div')
  emptyDiv.className = 'history-empty'
  lines.forEach((line, idx) => {
    if (idx > 0) emptyDiv.appendChild(document.createElement('br'))
    emptyDiv.appendChild(document.createTextNode(line))
  })
  container.appendChild(emptyDiv)
}

function renderAndroidServerList(elementId, onSelect, onEdit, onDelete) {
  const listEl = document.getElementById(elementId)
  if (!listEl) return

  const servers = loadServers()
  if (servers.length === 0) {
    renderAndroidEmpty(listEl, ['暂无已保存的信令服务器', '请添加后从列表选择'])
    return
  }

  listEl.textContent = ''
  const fragment = document.createDocumentFragment()

  servers.forEach((server, index) => {
    const time = new Date(server.timestamp).toLocaleDateString()
    const labelName = server.name || server.url || String(index + 1)
    const row = document.createElement('div')
    row.className = 'history-item'
    row.setAttribute('role', 'button')
    row.setAttribute('tabindex', '0')
    row.setAttribute('aria-label', `选择服务器 ${labelName}`)
    row.addEventListener('click', () => onSelect(index))
    bindEnterSpaceActivation(row, () => onSelect(index))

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
    actionsDiv.style.flexShrink = '0'

    const editBtn = document.createElement('button')
    editBtn.className = 'history-btn history-btn-connect'
    editBtn.textContent = '编辑'
    editBtn.setAttribute('aria-label', `编辑服务器 ${labelName}`)
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      onEdit(index)
    })

    const deleteBtn = document.createElement('button')
    deleteBtn.className = 'history-btn history-btn-delete'
    deleteBtn.textContent = '删除'
    deleteBtn.setAttribute('aria-label', `删除服务器 ${labelName}`)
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

export function renderServerList() {
  renderAndroidServerList(
    'signalingServerList',
    selectServer,
    editSignalingServer,
    deleteSignalingServer
  )
}

export function renderServerListControlled() {
  renderAndroidServerList(
    'controlledSignalingServerList',
    selectServerControlled,
    editSignalingServerControlled,
    deleteSignalingServerControlled
  )
}

export function loadDeviceList() {
  try {
    return parseStoredArray(localStorage.getItem(DEVICE_LIST_KEY) || '[]')
  } catch (_) {
    return []
  }
}

export function saveDeviceList(devices) {
  try {
    localStorage.setItem(DEVICE_LIST_KEY, JSON.stringify(devices))
  } catch (e) {
    console.error('保存设备列表失败:', e)
  }
}

export function renderDeviceList() {
  const container = document.getElementById('deviceListContainer')
  if (!container) return

  const devices = loadDeviceList()
  if (devices.length === 0) {
    renderAndroidEmpty(container, ['暂无已保存的设备', '连接成功后会自动添加'])
    return
  }

  container.textContent = ''
  const fragment = document.createDocumentFragment()

  devices.forEach((device) => {
    const alias = device.alias || ''
    const displayName = alias ? `${alias} (${device.deviceId})` : device.deviceId
    const lastConnected = device.lastConnected
      ? new Date(device.lastConnected).toLocaleDateString()
      : '未连接'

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
    connectBtn.setAttribute('aria-label', `连接设备 ${displayName}`)
    connectBtn.addEventListener('click', () => connectFromDeviceList(device.deviceId))

    const deleteBtn = document.createElement('button')
    deleteBtn.className = 'history-btn history-btn-delete'
    deleteBtn.textContent = '删除'
    deleteBtn.setAttribute('aria-label', `删除设备 ${displayName}`)
    deleteBtn.addEventListener('click', () => removeDeviceFromList(device.deviceId))

    actionsDiv.appendChild(connectBtn)
    actionsDiv.appendChild(deleteBtn)

    row.appendChild(infoDiv)
    row.appendChild(actionsDiv)
    fragment.appendChild(row)
  })

  container.appendChild(fragment)
}

export function manageDeviceList() {
  const panel = document.getElementById('deviceManagePanel')
  if (panel) {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none'
  }
}

export function addDeviceToList() {
  const deviceIdInput = document.getElementById('newDeviceId')
  const aliasInput = document.getElementById('newDeviceAlias')
  if (!deviceIdInput) return

  const res = upsertDeviceEntry(
    loadDeviceList(),
    deviceIdInput.value,
    aliasInput ? aliasInput.value : ''
  )
  if (!res.ok) {
    toast(res.message)
    return
  }

  saveDeviceList(res.devices)
  renderDeviceList()
  toast(res.message)

  deviceIdInput.value = ''
  if (aliasInput) aliasInput.value = ''
}

export async function removeDeviceFromList(deviceId) {
  const confirmed = await confirmAction({
    title: '删除设备',
    message: `确定要删除设备 ${deviceId} 吗？`,
    confirmText: '删除',
    danger: true
  })
  if (!confirmed) return

  const res = removeDeviceEntry(loadDeviceList(), deviceId)
  if (!res.ok) return
  saveDeviceList(res.devices)
  renderDeviceList()
  toast('设备已删除')
}

export function cancelDeviceManage() {
  const panel = document.getElementById('deviceManagePanel')
  if (panel) panel.style.display = 'none'

  const deviceIdInput = document.getElementById('newDeviceId')
  const aliasInput = document.getElementById('newDeviceAlias')
  if (deviceIdInput) deviceIdInput.value = ''
  if (aliasInput) aliasInput.value = ''
}

export function connectFromDeviceList(deviceId) {
  const targetInput = document.getElementById('targetDeviceId')
  if (targetInput) {
    targetInput.value = deviceId
    if (typeof window.connectDevice === 'function') {
      window.connectDevice()
    }
  }
}

export function saveConnectedDevice(deviceId) {
  if (!deviceId) return
  const res = upsertDeviceEntry(loadDeviceList(), deviceId, '')
  if (!res.ok) return
  saveDeviceList(res.devices)
  renderDeviceList()
}

export function saveToHistory(type, data) {
  try {
    const key = type === 'direct' ? s.STORAGE_KEYS.DIRECT_HISTORY : s.STORAGE_KEYS.SIGNALING_HISTORY
    const current = parseStoredArray(localStorage.getItem(key) || '[]')
    const updated = upsertHistoryEntry(current, type, data, s.MAX_HISTORY_ITEMS)
    localStorage.setItem(key, JSON.stringify(updated))
  } catch (e) {
    logMsg('保存历史记录失败: ' + e.message)
  }
}

export function loadHistory(type) {
  try {
    const key = type === 'direct' ? s.STORAGE_KEYS.DIRECT_HISTORY : s.STORAGE_KEYS.SIGNALING_HISTORY
    return parseStoredArray(localStorage.getItem(key) || '[]')
  } catch (_) {
    return []
  }
}

export function deleteFromHistory(type, index) {
  try {
    const key = type === 'direct' ? s.STORAGE_KEYS.DIRECT_HISTORY : s.STORAGE_KEYS.SIGNALING_HISTORY
    const res = removeArrayIndex(parseStoredArray(localStorage.getItem(key) || '[]'), index)
    if (res.ok) {
      localStorage.setItem(key, JSON.stringify(res.items))
      renderHistory(type)
    }
  } catch (e) {
    logMsg('删除历史记录失败: ' + e.message)
  }
}

export function renderHistory(type) {
  const history = loadHistory(type)
  const listId = type === 'direct' ? 'directHistoryList' : 'signalingHistoryList'
  const listEl = document.getElementById(listId)
  if (!listEl) return

  if (history.length === 0) {
    renderAndroidEmpty(listEl, ['暂无历史连接记录'])
    return
  }

  listEl.textContent = ''
  const fragment = document.createDocumentFragment()

  history.forEach((item, index) => {
    const label = type === 'direct' ? `${item.ip}:${item.port}` : (item.serverUrl || '')
    const row = document.createElement('div')
    row.className = 'history-item'
    row.setAttribute('role', 'button')
    row.setAttribute('tabindex', '0')
    row.setAttribute('aria-label', `连接历史记录 ${label}`)
    row.addEventListener('click', () => reconnectFromHistory(type, index))
    bindEnterSpaceActivation(row, () => reconnectFromHistory(type, index))

    const textSpan = document.createElement('span')
    textSpan.className = 'history-text'
    textSpan.textContent = label

    const deleteBtn = document.createElement('button')
    deleteBtn.className = 'history-delete'
    deleteBtn.textContent = '×'
    deleteBtn.setAttribute('aria-label', `删除历史记录 ${label}`)
    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation()
      deleteFromHistory(type, index)
    })

    row.appendChild(textSpan)
    row.appendChild(deleteBtn)
    fragment.appendChild(row)
  })

  listEl.appendChild(fragment)
}

export function reconnectFromHistory(type, index) {
  const history = loadHistory(type)
  if (index < 0 || index >= history.length) return

  const item = history[index]
  if (type === 'direct') {
    const ipEl = document.getElementById('remoteIp')
    const portEl = document.getElementById('remotePort')
    if (ipEl) ipEl.value = item.ip
    if (portEl) portEl.value = item.port
    if (typeof window.connectDirect === 'function') window.connectDirect()
  } else {
    const urlEl = document.getElementById('serverUrl')
    if (urlEl) urlEl.value = item.serverUrl
    if (typeof window.manualConnectToServer === 'function') window.manualConnectToServer()
  }
}
