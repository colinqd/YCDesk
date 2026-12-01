const fs = require('fs')
const path = require('path')
const os = require('os')

class DeviceListManager {
  constructor(options = {}) {
    this.logFn = options.log || console.log
    this.dataDir = options.dataDir || path.join(os.homedir(), '.ycdesk')
    this.devicesFile = path.join(this.dataDir, 'devices.json')
    this._writeLock = Promise.resolve()
    this._inTransaction = false
    this.ensureDataDir()
  }

  ensureDataDir() {
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true })
        this.logFn('创建数据目录: ' + this.dataDir)
      }
    } catch (e) {
      this.logFn('创建数据目录失败: ' + e.message)
    }
  }

  _atomicWriteJsonSync(filePath, data) {
    this.ensureDataDir()
    const payload = JSON.stringify(data, null, 2)
    const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
    const bakFile = `${filePath}.bak`

    try {
      if (fs.existsSync(filePath)) {
        try {
          fs.copyFileSync(filePath, bakFile)
        } catch (e) {
          // 备份失败不应阻止主写入
        }
      }

      const fd = fs.openSync(tmpFile, 'w', 0o600)
      try {
        fs.writeFileSync(fd, payload, 'utf8')
        try {
          fs.fsyncSync(fd)
        } catch (e) {
          // 某些虚拟文件系统可能不支持 fsync，忽略
        }
      } finally {
        fs.closeSync(fd)
      }

      fs.renameSync(tmpFile, filePath)
      return true
    } catch (e) {
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile)
      } catch (_) {}
      throw e
    }
  }

  _loadJsonArraySync(filePath, label) {
    const parseFile = (target) => {
      if (!fs.existsSync(target)) return null
      const raw = fs.readFileSync(target, 'utf8')
      const parsed = JSON.parse(raw)
      if (!Array.isArray(parsed)) {
        throw new Error(`${label}格式非数组`)
      }
      return parsed
    }

    try {
      const primary = parseFile(filePath)
      if (primary !== null) return primary
    } catch (e) {
      this.logFn(`加载${label}失败，尝试从备份恢复: ${e.message}`)
      try {
        const backup = parseFile(`${filePath}.bak`)
        if (backup !== null) {
          this.logFn(`已从备份恢复${label}`)
          return backup
        }
      } catch (bakErr) {
        this.logFn(`从备份恢复${label}失败: ${bakErr.message}`)
      }
    }
    return []
  }

  _withWriteLock(fn) {
    if (this._inTransaction) {
      return fn()
    }
    this._inTransaction = true
    try {
      const result = fn()
      this._writeLock = this._writeLock.catch(() => {}).then(() => result)
      return result
    } finally {
      this._inTransaction = false
    }
  }

  loadDevices() {
    return this._loadJsonArraySync(this.devicesFile, '设备列表')
  }

  saveDevices(devices) {
    if (!Array.isArray(devices)) {
      this.logFn('保存设备列表失败: 参数必须为数组')
      return false
    }
    try {
      this._atomicWriteJsonSync(this.devicesFile, devices)
      this.logFn('设备列表已保存: ' + devices.length + ' 个设备')
      return true
    } catch (e) {
      this.logFn('保存设备列表失败: ' + e.message)
      return false
    }
  }

  addDevice(deviceId, alias = '', serverUrl = '') {
    if (!deviceId || typeof deviceId !== 'string') {
      return { success: false, message: '设备ID无效' }
    }

    const trimmedId = deviceId.trim().toUpperCase()
    if (trimmedId.length < 6 || trimmedId.length > 16) {
      return { success: false, message: '设备ID长度必须在6-16个字符之间' }
    }

    return this._withWriteLock(() => {
      const devices = this.loadDevices()

      const existingIndex = devices.findIndex(d => d.deviceId === trimmedId)
      if (existingIndex !== -1) {
        devices[existingIndex] = {
          ...devices[existingIndex],
          alias: alias || devices[existingIndex].alias,
          serverUrl: serverUrl || devices[existingIndex].serverUrl,
          lastConnected: Date.now()
        }
      } else {
        devices.push({
          deviceId: trimmedId,
          alias: alias || '',
          serverUrl: serverUrl || '',
          createdAt: Date.now(),
          lastConnected: Date.now()
        })
      }

      const saved = this.saveDevices(devices)
      if (!saved) {
        return { success: false, message: '保存设备列表失败' }
      }
      return {
        success: true,
        message: existingIndex !== -1 ? '设备已更新' : '设备已添加',
        devices: devices
      }
    })
  }

  removeDevice(deviceId) {
    if (!deviceId || typeof deviceId !== 'string') {
      return { success: false, message: '设备ID无效' }
    }

    const trimmedId = deviceId.trim().toUpperCase()
    return this._withWriteLock(() => {
      const devices = this.loadDevices()
      const index = devices.findIndex(d => d.deviceId === trimmedId)

      if (index === -1) {
        return { success: false, message: '设备不存在' }
      }

      devices.splice(index, 1)
      const saved = this.saveDevices(devices)
      if (!saved) {
        return { success: false, message: '保存设备列表失败' }
      }
      return { success: true, message: '设备已删除', devices: devices }
    })
  }

  getDevices() {
    return this.loadDevices()
  }

  getDevice(deviceId) {
    if (!deviceId || typeof deviceId !== 'string') {
      return null
    }
    const trimmedId = deviceId.trim().toUpperCase()
    const devices = this.loadDevices()
    return devices.find(d => d.deviceId === trimmedId) || null
  }

  updateDeviceAlias(deviceId, alias) {
    if (!deviceId || typeof deviceId !== 'string') {
      return { success: false, message: '设备ID无效' }
    }

    const trimmedId = deviceId.trim().toUpperCase()
    return this._withWriteLock(() => {
      const devices = this.loadDevices()
      const index = devices.findIndex(d => d.deviceId === trimmedId)

      if (index === -1) {
        return { success: false, message: '设备不存在' }
      }

      devices[index].alias = alias || ''
      const saved = this.saveDevices(devices)
      if (!saved) {
        return { success: false, message: '保存设备列表失败' }
      }
      return { success: true, message: '别名已更新', devices: devices }
    })
  }

  updateLastConnected(deviceId) {
    if (!deviceId || typeof deviceId !== 'string') {
      return
    }

    const trimmedId = deviceId.trim().toUpperCase()
    this._withWriteLock(() => {
      const devices = this.loadDevices()
      const index = devices.findIndex(d => d.deviceId === trimmedId)

      if (index !== -1) {
        devices[index].lastConnected = Date.now()
        this.saveDevices(devices)
      }
    })
  }

  clearDevices() {
    return this._withWriteLock(() => {
      try {
        if (fs.existsSync(this.devicesFile)) {
          fs.unlinkSync(this.devicesFile)
        }
        const bakFile = `${this.devicesFile}.bak`
        if (fs.existsSync(bakFile)) {
          fs.unlinkSync(bakFile)
        }
        return { success: true, message: '设备列表已清空' }
      } catch (e) {
        return { success: false, message: '清空失败: ' + e.message }
      }
    })
  }
}

let instance = null

function getDeviceListManager(options) {
  if (!instance) {
    instance = new DeviceListManager(options)
  }
  return instance
}

module.exports = {
  DeviceListManager,
  getDeviceListManager
}
