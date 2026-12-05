const { ipcMain } = require('electron')
const fs = require('fs')
const path = require('path')
const os = require('os')
const serviceDataStore = require('../../../service/service-data-store')

const CONFIG_DIR = serviceDataStore.SHARED_DATA_DIRECTORY
const AUTO_CONNECT_CONFIG = path.join(CONFIG_DIR, 'auto-connect.json')
const LEGACY_AUTO_CONNECT_CONFIG = path.join(os.homedir(), '.ycdesk', 'auto-connect.json')

function register(safeHandler, logFn) {
  // 保存自动连接配置
  ipcMain.handle('auto-connect:save', safeHandler(async (event, config) => {
    try {
      serviceDataStore.writeTextAtomic('auto-connect.json', JSON.stringify(config, null, 2))
      if (logFn) logFn('info', '自动连接配置已保存', config)
      return { success: true }
    } catch (e) {
      if (logFn) logFn('error', '保存自动连接配置失败', { error: e.message })
      return { success: false, error: e.message }
    }
  }, 'auto-connect:save'))

  // 加载自动连接配置
  ipcMain.handle('auto-connect:load', safeHandler(async () => {
    try {
      const config = loadAutoConnectConfig()
      if (config && logFn) logFn('info', '已加载自动连接配置')
      return { success: true, config }
    } catch (e) {
      if (logFn) logFn('error', '加载自动连接配置失败', { error: e.message })
      return { success: false, config: null, error: e.message }
    }
  }, 'auto-connect:load'))
}

function loadAutoConnectConfig() {
  try {
    const shared = serviceDataStore.readText('auto-connect.json')
    if (shared) return JSON.parse(shared)

    // Migrate the previous user-profile config to the shared service path.
    if (fs.existsSync(LEGACY_AUTO_CONNECT_CONFIG)) {
      const legacy = fs.readFileSync(LEGACY_AUTO_CONNECT_CONFIG, 'utf8')
      const config = JSON.parse(legacy)
      serviceDataStore.writeTextAtomic('auto-connect.json', JSON.stringify(config, null, 2))
      return config
    }
  } catch (e) {
    // Fail closed: malformed or inaccessible configuration is not activated.
  }
  return null
}

module.exports = { register, loadAutoConnectConfig }
