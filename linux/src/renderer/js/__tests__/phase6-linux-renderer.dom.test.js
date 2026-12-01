// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import vm from 'vm'

const ROOT_DIR = path.resolve(__dirname, '../../../../..')
const LINUX_JS_DIR = path.resolve(ROOT_DIR, 'linux/src/renderer/js')

function runScriptsInContext(filePaths, extraGlobals = {}) {
  const listeners = new Map()
  const docAdd = document.addEventListener.bind(document)
  const docSpy = vi.spyOn(document, 'addEventListener').mockImplementation((evt, cb) => {
    listeners.set(evt, cb)
    return docAdd(evt, cb)
  })

  const context = {
    window,
    document,
    navigator,
    localStorage,
    location: window.location,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    Date,
    Math,
    parseInt,
    parseFloat,
    isNaN,
    JSON,
    Array,
    Object,
    Set,
    Map,
    Promise,
    Error,
    performance,
    ...extraGlobals
  }
  context.globalThis = context
  const ctx = vm.createContext(context)

  for (const fp of filePaths) {
    const code = fs.readFileSync(fp, 'utf8')
    const script = new vm.Script(code, { filename: fp })
    script.runInContext(ctx)
  }

  return { ctx, docListeners: listeners, docSpy }
}

describe('Phase 6 Linux 渲染层模块化与生命周期验证', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    localStorage.clear()
    delete window.__xss
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('device-list.js 应以纯文本安全渲染历史记录与设备列表且无 XSS', () => {
    document.body.innerHTML = `
      <div id="directHistoryList"></div>
      <div id="signalingHistoryList"></div>
      <div id="deviceListContainer"></div>
      <div id="controlledDeviceListContainer"></div>
      <input id="targetDeviceId" value="" />
    `

    const xssId = `DEV'"><img src=x onerror="window.__xss=1">`
    const xssAlias = `<script>window.__xss=2</script>`
    const connectDevice = vi.fn()

    const { ctx } = runScriptsInContext([path.join(LINUX_JS_DIR, 'device-list.js')], {
      historyManager: {
        loadHistory: () => [{ ip: '<img src=x onerror=window.__xss=3>', port: 8080, timestamp: Date.now() }],
        getHistoryItem: () => null,
        deleteFromHistory: vi.fn()
      },
      signalingManager: { signalingClient: { isConnected: () => true } },
      connectDevice,
      log: () => {},
      confirm: () => true
    })

    ctx.renderHistory('direct')
    const histEl = document.getElementById('directHistoryList')
    expect(histEl.querySelector('img')).toBeNull()
    expect(histEl.innerHTML).not.toContain('onclick=')

    ctx.renderDeviceList([{ deviceId: xssId, alias: xssAlias, lastConnected: Date.now() }])
    const devEl = document.getElementById('deviceListContainer')
    expect(devEl.querySelector('img')).toBeNull()
    expect(devEl.querySelector('script')).toBeNull()
    expect(devEl.querySelector('.history-target').textContent).toBe(`${xssAlias} (${xssId})`)
    expect(window.__xss).toBeUndefined()

    devEl.querySelector('.history-btn-connect').click()
    expect(document.getElementById('targetDeviceId').value).toBe(xssId)
    expect(connectDevice).toHaveBeenCalledTimes(1)
  })

  it('connection-status.js 应去重注册主控/被控 IPC 监听器且支持安全渲染服务器列表', async () => {
    document.body.innerHTML = `
      <div id="signalingServerList"></div>
      <div id="controlledSignalingServerList"></div>
      <input id="controllerServerUrl" value="" />
      <input id="controlledServerUrl" value="" />
      <div id="localIpList"></div>
    `

    const onHandlers = []
    const electronAPI = {
      getDeviceId: vi.fn(async () => 'LNX123456'),
      getLocalIps: vi.fn(async () => [{ family: 'IPv4', address: '127.0.0.1', name: 'lo' }]),
      loadAutoConnectConfig: vi.fn(async () => ({ success: false })),
      on: vi.fn((ch, cb) => onHandlers.push({ ch, cb }))
    }
    window.electronAPI = electronAPI

    const { ctx } = runScriptsInContext([
      path.join(LINUX_JS_DIR, 'device-list.js'),
      path.join(LINUX_JS_DIR, 'connection-status.js')
    ], {
      historyManager: {
        getServers: () => [{ name: '<img src=x>本地服', url: 'localhost:3000', timestamp: Date.now() }],
        loadHistory: () => [],
        getDevices: () => []
      },
      uiManager: {
        setDeviceId: vi.fn(),
        updateLocalIpList: vi.fn(),
        updateServerStatus: vi.fn()
      },
      signalingManager: { setDeviceId: vi.fn(), disconnect: vi.fn() },
      directManager: { setDeviceId: vi.fn() },
      log: () => {},
      electronAPI
    })

    ctx.renderServerList()
    const listEl = document.getElementById('signalingServerList')
    expect(listEl.querySelector('img')).toBeNull()
    expect(listEl.querySelector('.history-target').textContent).toBe('<img src=x>本地服')

    await ctx.initControlled()
    await ctx.initControlled()
    expect(onHandlers.filter(h => h.ch === 'direct-incoming-connection')).toHaveLength(1)

    await ctx.initController()
    await ctx.initController()
    expect(onHandlers.filter(h => h.ch === 'remote-window-ready')).toHaveLength(1)
  })

  it('settings.js 应安全渲染自启动状态而不解析 HTML 字符串', async () => {
    document.body.innerHTML = `
      <input type="checkbox" id="autoStartToggle" />
      <div id="autoStartStatus"></div>
    `

    window.electronAPI = {
      getAutoStartStatus: vi.fn(async () => ({ success: true, enabled: true }))
    }

    const { ctx } = runScriptsInContext([path.join(LINUX_JS_DIR, 'settings.js')], {
      uiManager: { currentPage: 'controlledPage' },
      log: () => {},
      electronAPI: window.electronAPI
    })

    await ctx.loadAutoStartStatus()
    expect(document.getElementById('autoStartToggle').checked).toBe(true)
    expect(document.getElementById('autoStartStatus').textContent).toContain('已启用开机自启动')
  })

  it('app.js 应在 DOMContentLoaded 初始化管理器并在 beforeunload 清理 IPC 监听', () => {
    const removed = []
    const added = []
    const beforeUnloadListeners = []

    const origWinAdd = window.addEventListener.bind(window)
    vi.spyOn(window, 'addEventListener').mockImplementation((evt, cb) => {
      if (evt === 'beforeunload') beforeUnloadListeners.push(cb)
      return origWinAdd(evt, cb)
    })

    window.electronAPI = {
      on: vi.fn((ch, cb) => added.push({ ch, cb })),
      removeListener: vi.fn((ch, cb) => removed.push({ ch, cb }))
    }

    const { docListeners } = runScriptsInContext([path.join(LINUX_JS_DIR, 'app.js')], {
      UIManager: function () { return { connectionLogDiv: null } },
      HistoryManager: function () { return {} },
      ConnectionManager: function () { return {} },
      SignalingModeManager: function () { return { peerConnection: { connectionState: 'connected' } } },
      DirectModeManager: function () { return {} },
      CONFIG: { storage: { keys: {} }, maxHistoryItems: 10, maxReconnectAttempts: 3, baseReconnectDelay: 1000, heartbeatInterval: 5000 }
    })

    const domReadyCb = docListeners.get('DOMContentLoaded')
    expect(typeof domReadyCb).toBe('function')
    domReadyCb()

    expect(added.map(a => a.ch)).toContain('auto-start:trigger-auto-connect')
    expect(beforeUnloadListeners.length).toBeGreaterThanOrEqual(1)

    const unloadEvent = { preventDefault: vi.fn(), returnValue: '' }
    beforeUnloadListeners[0](unloadEvent)

    expect(removed.map(r => r.ch)).toContain('auto-start:trigger-auto-connect')
    expect(unloadEvent.preventDefault).toHaveBeenCalledTimes(1)
  })
})
