const { ipcMain } = require('electron')
const path = require('path')
const fs = require('fs')
const os = require('os')
const crypto = require('crypto')

const serviceDataStore = require('../../../service/service-data-store')
const deviceIdFilePath = path.join(serviceDataStore.SHARED_DATA_DIRECTORY, 'device-id')
const legacyDeviceIdFilePath = path.join(os.homedir(), '.ycdesk_device_id')
let deviceId = null
let logger = null

function generateDeviceId() {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  let id = ''
  const bytes = crypto.randomBytes(9)
  for (let i = 0; i < 9; i++) {
    id += chars.charAt(bytes[i] % chars.length)
  }
  return id.toUpperCase()
}

function validateDeviceId(id) {
  if (!id || typeof id !== 'string') {
    return { valid: false, message: '设备ID不能为空' }
  }
  const trimmedId = id.trim()
  if (trimmedId.length < 6 || trimmedId.length > 16) {
    return { valid: false, message: '设备ID长度必须在6-16个字符之间' }
  }
  if (!/^[a-zA-Z0-9]+$/.test(trimmedId)) {
    return { valid: false, message: '设备ID只能包含字母和数字' }
  }
  return { valid: true, message: '设备ID格式正确' }
}

function loadDeviceId() {
  serviceDataStore.ensureSharedDataDirectory()

  const sharedId = serviceDataStore.readText('device-id')
  if (sharedId) {
    const validation = validateDeviceId(sharedId.trim())
    if (validation.valid) return sharedId.trim().toUpperCase()
  }

  // Migrate the previous per-user device ID so service and desktop app use
  // the same identity across the LocalSystem/user profile boundary.
  if (fs.existsSync(legacyDeviceIdFilePath)) {
    const legacyId = fs.readFileSync(legacyDeviceIdFilePath, 'utf8').trim()
    const validation = validateDeviceId(legacyId)
    if (validation.valid) {
      saveDeviceId(legacyId)
      return legacyId.toUpperCase()
    }
  }

  const newId = generateDeviceId()
  saveDeviceId(newId)
  return newId
}

function saveDeviceId(id) {
  const validation = validateDeviceId(id)
  if (!validation.valid) throw new Error(validation.message)
  try {
    serviceDataStore.writeTextAtomic('device-id', id.trim().toUpperCase())
    return true
  } catch (e) {
    console.error('保存设备ID失败:', e.message)
    throw new Error('保存设备ID失败')
  }
}

function resetDeviceId() {
  const newId = generateDeviceId()
  saveDeviceId(newId)
  return newId
}

function register(did, log, safeHandler, notifySignaling) {
  deviceId = did
  logger = log

  ipcMain.handle('get-device-id', safeHandler(() => deviceId, 'get-device-id'))
  ipcMain.handle('set-device-id', safeHandler((event, id) => {
    saveDeviceId(id)
    deviceId = id.trim().toUpperCase()
    if (notifySignaling) notifySignaling(deviceId)
    if (logger) logger.info('设备ID已更新', { deviceId })
    return { success: true, deviceId }
  }, 'set-device-id'))
  ipcMain.handle('reset-device-id', safeHandler(() => {
    deviceId = resetDeviceId()
    if (notifySignaling) notifySignaling(deviceId)
    if (logger) logger.info('设备ID已重置', { deviceId })
    return { success: true, deviceId }
  }, 'reset-device-id'))
  ipcMain.handle('validate-device-id', safeHandler((event, id) => validateDeviceId(id), 'validate-device-id'))
}

function getDeviceId() { return deviceId }

module.exports = { register, loadDeviceId, generateDeviceId, validateDeviceId, saveDeviceId, resetDeviceId, getDeviceId, deviceIdFilePath }