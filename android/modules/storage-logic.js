export function parseStoredArray(raw) {
  if (!raw || typeof raw !== 'string') return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch (_) {
    return []
  }
}

export function normalizeDeviceId(rawId) {
  if (typeof rawId !== 'string') {
    return { valid: false, deviceId: '', error: '请输入设备ID' }
  }
  const trimmed = rawId.trim().toUpperCase()
  if (!trimmed) {
    return { valid: false, deviceId: '', error: '请输入设备ID' }
  }
  if (trimmed.length < 6 || trimmed.length > 16) {
    return { valid: false, deviceId: trimmed, error: '设备ID长度必须在6-16个字符之间' }
  }
  return { valid: true, deviceId: trimmed, error: '' }
}

export function validateServerInput(rawName, rawUrl) {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  const url = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (!name) {
    return { valid: false, name: '', url: '', error: '请输入服务器名称' }
  }
  if (!url) {
    return { valid: false, name, url: '', error: '请输入服务器地址' }
  }
  return { valid: true, name, url, error: '' }
}

export function upsertServerEntry(servers, rawName, rawUrl, editIndex = null, now = Date.now()) {
  const list = Array.isArray(servers) ? [...servers] : []
  const validation = validateServerInput(rawName, rawUrl)
  if (!validation.valid) {
    return { ok: false, action: 'invalid', message: validation.error, servers: list }
  }

  const entry = { name: validation.name, url: validation.url, timestamp: now }
  if (Number.isInteger(editIndex) && editIndex >= 0 && editIndex < list.length) {
    list[editIndex] = entry
    return { ok: true, action: 'updated', message: '服务器已更新', servers: list }
  }

  list.unshift(entry)
  return { ok: true, action: 'added', message: '服务器已添加', servers: list }
}

export function removeArrayIndex(items, index) {
  const list = Array.isArray(items) ? [...items] : []
  if (!Number.isInteger(index) || index < 0 || index >= list.length) {
    return { ok: false, removed: null, items: list }
  }
  const [removed] = list.splice(index, 1)
  return { ok: true, removed, items: list }
}

export function upsertDeviceEntry(devices, rawDeviceId, rawAlias = '', now = Date.now()) {
  const list = Array.isArray(devices) ? [...devices] : []
  const idCheck = normalizeDeviceId(rawDeviceId)
  if (!idCheck.valid) {
    return { ok: false, action: 'invalid', message: idCheck.error, devices: list }
  }

  const alias = typeof rawAlias === 'string' ? rawAlias.trim() : ''
  const existingIndex = list.findIndex((d) => d && d.deviceId === idCheck.deviceId)

  if (existingIndex !== -1) {
    const existing = list[existingIndex]
    list[existingIndex] = {
      ...existing,
      alias: alias || existing.alias || '',
      lastConnected: now
    }
    return { ok: true, action: 'updated', message: '设备已更新', devices: list }
  }

  list.push({
    deviceId: idCheck.deviceId,
    alias,
    createdAt: now,
    lastConnected: now
  })
  return { ok: true, action: 'added', message: '设备已添加', devices: list }
}

export function removeDeviceEntry(devices, deviceId) {
  const list = Array.isArray(devices) ? [...devices] : []
  const index = list.findIndex((d) => d && d.deviceId === deviceId)
  if (index === -1) {
    return { ok: false, removed: null, devices: list }
  }
  const [removed] = list.splice(index, 1)
  return { ok: true, removed, devices: list }
}

export function upsertHistoryEntry(history, type, data, maxItems = 10, now = Date.now()) {
  const list = Array.isArray(history) ? [...history] : []
  if (!data || typeof data !== 'object') {
    return list
  }

  const existingIndex = list.findIndex((item) => {
    if (!item) return false
    if (type === 'direct') {
      return item.ip === data.ip && item.port === data.port
    }
    return item.serverUrl === data.serverUrl
  })

  if (existingIndex >= 0) {
    list.splice(existingIndex, 1)
  }

  list.unshift({ ...data, timestamp: now })
  const limit = Number.isInteger(maxItems) && maxItems > 0 ? maxItems : 10
  return list.slice(0, limit)
}
