/**
 * Linux 渲染进程 — 设置页面、窗口控制、日志折叠与自动连接/自启动管理
 */

let currentSettingsPage = null

function openSettingsPage() {
  currentSettingsPage = uiManager.currentPage

  const pages = document.querySelectorAll('.page')
  pages.forEach(page => page.classList.remove('active'))

  const settingsPage = document.getElementById('settingsPage')
  if (settingsPage) {
    settingsPage.classList.add('active')
  }

  loadAutoStartStatus()
  log('打开设置页面')
}

function closeSettingsPage() {
  const settingsPage = document.getElementById('settingsPage')
  if (settingsPage) {
    settingsPage.classList.remove('active')
  }

  if (currentSettingsPage) {
    const page = document.getElementById(currentSettingsPage)
    if (page) {
      page.classList.add('active')
    }
    currentSettingsPage = null
  }

  log('关闭设置页面')
}

function showMessage(msg) {
  const msgDiv = document.createElement('div')
  msgDiv.style.cssText = 'position:fixed;top:50%;left:50%;transform:translate(-50%,-50%);background:rgba(0,0,0,0.8);color:white;padding:20px 40px;border-radius:8px;font-size:16px;z-index:10000;'
  msgDiv.textContent = msg
  document.body.appendChild(msgDiv)
  setTimeout(() => msgDiv.remove(), 2000)
}

function openRemoteWindow() {
  window.electronAPI.openRemoteWindow()
}

async function minimizeWindow() {
  try {
    await window.electronAPI.windowMinimize()
  } catch (e) {
    console.error('最小化失败:', e)
  }
}

async function closeWindow() {
  try {
    await window.electronAPI.windowClose()
  } catch (e) {
    console.error('关闭失败:', e)
  }
}

function toggleLogBox(boxId) {
  const logBox = document.getElementById(boxId)
  if (!logBox) return

  const btn = logBox.querySelector('.log-toggle-btn')
  if (logBox.classList.contains('collapsed')) {
    logBox.classList.remove('collapsed')
    if (btn) btn.textContent = '收起'
  } else {
    logBox.classList.add('collapsed')
    if (btn) btn.textContent = '展开'
  }
}

function updateServerStatusDisplay(text, type) {
  const badge = document.getElementById('serverStatus')
  const dot = badge ? badge.querySelector('.status-dot') : null
  const textEl = document.getElementById('serverStatusText')
  if (textEl) textEl.textContent = text
  if (badge) {
    badge.classList.remove('connecting', 'error')
    if (type === 'error') badge.classList.add('error')
    else if (type === 'connecting') badge.classList.add('connecting')
  }
  if (dot) {
    dot.classList.remove('connecting', 'error')
    if (type === 'error') dot.classList.add('error')
    else if (type === 'connecting') dot.classList.add('connecting')
  }
}

async function executeAutoConnect(config) {
  if (!config || !config.enabled) {
    log('自动连接未启用，跳过')
    return
  }

  try {
    selectRole('controlled')
    await new Promise(resolve => setTimeout(resolve, 1000))

    if (config.mode === 'signaling') {
      const serverUrlInput = document.getElementById('controlledServerUrl')
      if (serverUrlInput && config.serverUrl) {
        serverUrlInput.value = config.serverUrl
      }
      switchControlledMode('signaling')
      await new Promise(resolve => setTimeout(resolve, 500))
      log('自动连接到信令服务器: ' + config.serverUrl)
      controlledConnectToServer()
    } else if (config.mode === 'direct') {
      const listenPortInput = document.getElementById('listenPort')
      if (listenPortInput && config.listenPort) {
        listenPortInput.value = config.listenPort
      }
      switchControlledMode('direct')
      await new Promise(resolve => setTimeout(resolve, 500))
      log('自动开始监听端口: ' + config.listenPort)
      startListening()
    }
  } catch (e) {
    log('自动连接执行失败: ' + e.message)
  }
}

async function saveCurrentConnectConfig() {
  try {
    const config = {
      enabled: true,
      mode: currentControlledMode
    }

    if (currentControlledMode === 'signaling') {
      const serverUrlInput = document.getElementById('controlledServerUrl')
      config.serverUrl = serverUrlInput ? serverUrlInput.value : ''
    } else {
      const listenPortInput = document.getElementById('listenPort')
      config.listenPort = listenPortInput ? parseInt(listenPortInput.value, 10) : 8080
    }

    await window.electronAPI.saveAutoConnectConfig(config)
    log('连接配置已保存')
  } catch (e) {
    log('保存连接配置失败: ' + e.message)
  }
}

async function loadLastConnectConfig() {
  try {
    const result = await window.electronAPI.loadAutoConnectConfig()
    if (result.success && result.config) {
      const config = result.config
      if (config.mode === 'signaling' && config.serverUrl) {
        const serverUrlInput = document.getElementById('controlledServerUrl')
        if (serverUrlInput) serverUrlInput.value = config.serverUrl
      } else if (config.mode === 'direct' && config.listenPort) {
        const listenPortInput = document.getElementById('listenPort')
        if (listenPortInput) listenPortInput.value = config.listenPort
      }
    }
  } catch (e) {
    // 静默失败
  }
}

function _setAutoStartStatusText(statusDiv, color, text) {
  if (!statusDiv) return
  statusDiv.textContent = ''
  const span = document.createElement('span')
  span.style.color = color
  span.textContent = text
  statusDiv.appendChild(span)
}

async function loadAutoStartStatus() {
  const toggle = document.getElementById('autoStartToggle')
  const statusDiv = document.getElementById('autoStartStatus')
  try {
    const result = await window.electronAPI.getAutoStartStatus()

    if (result.success) {
      if (toggle) toggle.checked = result.enabled
      if (result.enabled) {
        _setAutoStartStatusText(statusDiv, '#4caf50', '✅ 已启用开机自启动')
      } else {
        _setAutoStartStatusText(statusDiv, '#ff9800', '⚠️ 未启用开机自启动')
      }
    } else {
      if (toggle) toggle.checked = false
      _setAutoStartStatusText(statusDiv, '#e94560', '❌ 获取状态失败')
    }
  } catch (e) {
    log('加载自启动状态失败: ' + e.message)
    if (toggle) toggle.checked = false
    _setAutoStartStatusText(statusDiv, '#e94560', '❌ 获取状态失败')
  }
}

async function toggleAutoStart() {
  const toggle = document.getElementById('autoStartToggle')
  const enabled = toggle ? toggle.checked : false

  try {
    const result = await window.electronAPI.setAutoStart(enabled)
    if (result.success) {
      showMessage(enabled ? '已启用开机自启动' : '已禁用开机自启动')
      loadAutoStartStatus()
    } else {
      showMessage('设置失败: ' + (result.error || '未知错误'))
      if (toggle) toggle.checked = !enabled
    }
  } catch (e) {
    showMessage('设置失败: ' + e.message)
    if (toggle) toggle.checked = !enabled
  }
}

window.loadAutoStartStatus = loadAutoStartStatus
window.toggleAutoStart = toggleAutoStart
