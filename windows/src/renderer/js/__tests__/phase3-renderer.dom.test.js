// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import path from 'path'
import vm from 'vm'

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => false },
  registerPlugin: () => ({
    addListener: vi.fn(),
    startService: vi.fn(async () => ({})),
    hasPermission: vi.fn(async () => ({ granted: false })),
    requestPermission: vi.fn(async () => ({ granted: false })),
    show: vi.fn(async () => ({ success: true })),
    hide: vi.fn(async () => ({ success: true }))
  })
}))

const ROOT_DIR = path.resolve(__dirname, '../../../../..')
const WIN_JS_DIR = path.resolve(ROOT_DIR, 'windows/src/renderer/js')
const LINUX_JS_DIR = path.resolve(ROOT_DIR, 'linux/src/renderer/js')

function evalScriptInWindow(filePath, extraGlobals = {}) {
  const code = fs.readFileSync(filePath, 'utf8')
  const wrappedCode = `${code}
;if (typeof UIManager !== 'undefined') { globalThis.UIManager = UIManager }`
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
  const script = new vm.Script(wrappedCode, { filename: filePath })
  const ctx = vm.createContext(context)
  script.runInContext(ctx)
  return ctx
}

describe('Phase 3 渲染层安全、内存清理、架构收敛与性能验证', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    localStorage.clear()
    delete window.__xss
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  describe('ConnectionManager 重连计数与窗口边界 (Windows & Linux)', () => {
    it.each([
      ['windows', path.join(WIN_JS_DIR, 'connection-manager.js')],
      ['linux', path.join(LINUX_JS_DIR, 'connection-manager.js')]
    ])('%s ConnectionManager 应正确累计重连次数并在达到上限后停止', async (_, filePath) => {
      vi.useFakeTimers()
      const mod = require(filePath)
      const { ConnectionManager, CONNECTION_STATUS } = mod

      const statusHistory = []
      const cm = new ConnectionManager({
        maxReconnectAttempts: 3,
        baseReconnectDelay: 100,
        maxReconnectDelay: 500,
        reconnectWindow: 60000,
        log: () => {},
        onStatusChange: (status) => statusHistory.push(status)
      })

      const reconnectFn = vi.fn().mockRejectedValue(new Error('network down'))

      const started = await cm.attemptReconnect(reconnectFn)
      expect(started).toBe(true)
      expect(cm.reconnectAttempts).toBe(1)
      expect(cm.reconnectStartTime).toBeTypeOf('number')

      // 第1次失败 -> 触发第2次调度
      await vi.advanceTimersByTimeAsync(200)
      expect(reconnectFn).toHaveBeenCalledTimes(1)
      expect(cm.reconnectAttempts).toBe(2)

      // 第2次失败 -> 触发第3次调度
      await vi.advanceTimersByTimeAsync(300)
      expect(reconnectFn).toHaveBeenCalledTimes(2)
      expect(cm.reconnectAttempts).toBe(3)

      // 第3次失败 -> attemptReconnect 检测到已达上限 3，重置并进入 ERROR 状态
      await vi.advanceTimersByTimeAsync(500)
      expect(reconnectFn).toHaveBeenCalledTimes(3)
      expect(cm.reconnectAttempts).toBe(0)
      expect(cm.reconnectStartTime).toBeNull()
      expect(cm.status).toBe(CONNECTION_STATUS.ERROR)
      expect(statusHistory[statusHistory.length - 1]).toBe(CONNECTION_STATUS.ERROR)

      cm.cancelReconnect()
    })

    it('ConnectionManager 重连成功应重置计数与窗口时间，超时窗口应停止重连', async () => {
      vi.useFakeTimers()
      const { ConnectionManager, CONNECTION_STATUS } = require(path.join(WIN_JS_DIR, 'connection-manager.js'))
      const cm = new ConnectionManager({
        maxReconnectAttempts: 5,
        baseReconnectDelay: 50,
        reconnectWindow: 1000,
        log: () => {}
      })

      const okFn = vi.fn().mockResolvedValue(undefined)
      await cm.attemptReconnect(okFn)
      expect(cm.reconnectAttempts).toBe(1)

      await vi.advanceTimersByTimeAsync(100)
      expect(okFn).toHaveBeenCalledTimes(1)
      expect(cm.reconnectAttempts).toBe(0)
      expect(cm.reconnectStartTime).toBeNull()

      // 验证时间窗口到期
      cm.reconnectStartTime = Date.now() - 2000
      const allowed = await cm.attemptReconnect(okFn)
      expect(allowed).toBe(false)
      expect(cm.status).toBe(CONNECTION_STATUS.ERROR)
      expect(cm.reconnectAttempts).toBe(0)
    })
  })

  describe('NetworkManager 无硬编码外部探测与生命周期清理', () => {
    it('不应请求 google.com，支持自定义 probeUrl 与本地离线降级', async () => {
      const nmPath = path.join(WIN_JS_DIR, 'network-manager.js')
      delete require.cache[require.resolve(nmPath)]
      const nm = require(nmPath)

      const fetchMock = vi.fn(async () => ({ ok: true }))
      global.fetch = fetchMock

      nm.init({ probeUrl: 'http://127.0.0.1:3000/health' })
      await Promise.resolve()

      expect(fetchMock).toHaveBeenCalled()
      for (const call of fetchMock.mock.calls) {
        expect(String(call[0])).not.toContain('google.com')
        expect(String(call[0])).toBe('http://127.0.0.1:3000/health')
      }

      nm.destroy()
      fetchMock.mockClear()

      // 无 customProbeUrl 且 file: 协议场景不应发 fetch
      const origProtocol = window.location.protocol
      Object.defineProperty(window, 'location', {
        value: { ...window.location, protocol: 'file:', origin: 'file://' },
        configurable: true
      })

      nm.init()
      expect(fetchMock).not.toHaveBeenCalled()
      expect(['excellent', 'good', 'fair', 'poor', 'unknown']).toContain(nm.getQuality())
      nm.destroy()

      Object.defineProperty(window, 'location', {
        value: { ...window.location, protocol: origProtocol },
        configurable: true
      })
    })
  })

  describe('渲染层 DOM XSS 防护、安全事件绑定与日志上限', () => {
    it('device-list.js 对恶意 deviceId/alias/ip 应纯文本渲染且无内联 onclick XSS', () => {
      document.body.innerHTML = `
        <div id="directHistoryList"></div>
        <div id="signalingHistoryList"></div>
        <div id="deviceListContainer"></div>
        <input id="targetDeviceId" value="" />
      `

      const xssDeviceId = `'"><img src=x onerror="window.__xss=1">`
      const xssAlias = `<script>window.__xss=2</script>`
      const historyItems = [
        { ip: `<img src=x onerror="window.__xss=3">`, port: 8080, timestamp: Date.now() }
      ]
      const connectDevice = vi.fn()
      const removeDevice = vi.fn(async () => ({ success: true, devices: [] }))

      const ctx = evalScriptInWindow(path.join(WIN_JS_DIR, 'device-list.js'), {
        historyManager: {
          loadHistory: (type) => (type === 'direct' ? historyItems : []),
          getHistoryItem: () => historyItems[0],
          deleteFromHistory: vi.fn()
        },
        signalingManager: { signalingClient: { isConnected: () => true } },
        connectDevice,
        log: () => {},
        confirm: () => true
      })

      ctx.renderHistory('direct')
      const directList = document.getElementById('directHistoryList')
      expect(directList.querySelector('img')).toBeNull()
      expect(directList.querySelector('script')).toBeNull()
      expect(directList.innerHTML).not.toContain('onclick=')
      expect(directList.querySelector('.history-target').textContent).toContain('<img src=x')

      ctx.renderDeviceList([
        { deviceId: xssDeviceId, alias: xssAlias, lastConnected: Date.now() }
      ])
      const deviceContainer = document.getElementById('deviceListContainer')
      expect(deviceContainer.querySelector('img')).toBeNull()
      expect(deviceContainer.querySelector('script')).toBeNull()
      expect(deviceContainer.innerHTML).not.toContain('onclick=')
      expect(deviceContainer.querySelector('.history-target').textContent).toBe(`${xssAlias} (${xssDeviceId})`)
      expect(window.__xss).toBeUndefined()

      // 点击绑定事件仍能传递包含引号的原始 deviceId
      deviceContainer.querySelector('.history-btn-connect').click()
      expect(document.getElementById('targetDeviceId').value).toBe(xssDeviceId)
      expect(connectDevice).toHaveBeenCalledTimes(1)

      expect(typeof removeDevice).toBe('function')
    })

    it('connection-status.js 对恶意服务器名称/URL安全渲染且 initControlled/initController 不重复注册 IPC', async () => {
      document.body.innerHTML = `
        <div id="settingsServerList"></div>
        <div id="signalingServerList"></div>
        <div id="controlledSignalingServerList"></div>
        <input id="controllerServerUrl" value="" />
        <input id="controlledServerUrl" value="" />
        <span id="controllerDeviceId"></span>
        <input id="customDeviceId" value="" />
        <div id="localIpList"></div>
      `

      const xssName = `<img src=x onerror="window.__xss=10">测试`
      const xssUrl = `javascript:alert(1)'"`
      const onHandlers = []
      const electronAPI = {
        getDeviceId: vi.fn(async () => 'DEV123456'),
        getLocalIps: vi.fn(async () => [{ address: '127.0.0.1', family: 'IPv4', name: '<script>x</script>' }]),
        on: vi.fn((ch, cb) => onHandlers.push({ ch, cb }))
      }

      const ctx = evalScriptInWindow(path.join(WIN_JS_DIR, 'connection-status.js'), {
        historyManager: {
          initServers: vi.fn(async () => {}),
          getServers: () => [{ name: xssName, url: xssUrl, timestamp: Date.now() }]
        },
        uiManager: {
          setDeviceId: vi.fn(),
          updateServerStatus: vi.fn(),
          updateLocalIpList: vi.fn()
        },
        signalingManager: { setDeviceId: vi.fn(), disconnect: vi.fn() },
        directManager: { setDeviceId: vi.fn() },
        showMessage: vi.fn(),
        renderHistory: vi.fn(),
        log: () => {},
        confirm: () => true,
        electronAPI
      })
      window.electronAPI = electronAPI

      ctx.renderSettingsServerList()
      ctx.renderServerList()
      ctx.renderServerListControlled()

      for (const id of ['settingsServerList', 'signalingServerList', 'controlledSignalingServerList']) {
        const el = document.getElementById(id)
        expect(el.querySelector('img')).toBeNull()
        expect(el.innerHTML).not.toContain('onclick=')
        expect(el.querySelector('.history-target').textContent).toBe(xssName)
      }
      expect(window.__xss).toBeUndefined()

      // 点击快速选择服务器项应回填 URL
      document.querySelector('#signalingServerList .history-item').click()
      expect(document.getElementById('controllerServerUrl').value).toBe(xssUrl)

      // 连续调用 initControlled 与 initController 两次，同一 electronAPI 实例只注册一次监听器
      await ctx.initControlled()
      await ctx.initControlled()
      const controlledCalls = onHandlers.filter(h => h.ch === 'direct-incoming-connection').length
      expect(controlledCalls).toBe(1)

      await ctx.initController()
      await ctx.initController()
      const remoteReadyCalls = onHandlers.filter(h => h.ch === 'remote-window-ready').length
      expect(remoteReadyCalls).toBe(1)
    })

    it('ui-manager.js (Windows & Linux) 与 ui-utils.js 应安全转义 IP、按钮文本并限制日志条数为 200', () => {
      document.body.innerHTML = `
        <div id="localIpList"></div>
        <div id="testLogDiv"></div>
        <button id="testBtn"><img src=x>连接</button>
      `

      const winUiCtx = evalScriptInWindow(path.join(WIN_JS_DIR, 'ui-manager.js'))
      const winUi = new winUiCtx.UIManager()
      winUi.updateLocalIpList([{ family: 'IPv4', address: '10.0.0.1', name: '<img src=x onerror=window.__xss=1>' }])
      const ipList = document.getElementById('localIpList')
      expect(ipList.querySelector('img')).toBeNull()
      expect(ipList.textContent).toContain('<img src=x')

      const uiUtils = require(path.join(WIN_JS_DIR, 'ui-utils.js'))
      uiUtils.setConnectionLogDiv('testLogDiv')
      for (let i = 0; i < 250; i++) {
        uiUtils.log(`line-${i}`)
      }
      const logDiv = document.getElementById('testLogDiv')
      expect(logDiv.children.length).toBe(200)
      expect(logDiv.firstChild.textContent).toContain('line-50')

      const btn = document.getElementById('testBtn')
      btn.textContent = '<img src=x onerror="window.__xss=99">'
      uiUtils.setButtonLoading(btn, true)
      expect(btn.querySelector('img')).toBeNull()
      expect(btn.querySelector('.loading-spinner')).not.toBeNull()
      expect(btn.textContent).toBe('<img src=x onerror="window.__xss=99">')
      expect(window.__xss).toBeUndefined()

      // Linux UIManager 也具备相同防护与 200 条上限
      const linuxUiCtx = evalScriptInWindow(path.join(LINUX_JS_DIR, 'ui-manager.js'))
      const linuxUi = new linuxUiCtx.UIManager()
      linuxUi.setLogDiv(logDiv)
      for (let i = 0; i < 20; i++) {
        linuxUi.log(`linux-${i}`)
      }
      expect(logDiv.children.length).toBe(200)
    })
  })

  describe('Linux MouseHandler 位移距离计算与 destroy() 资源清理', () => {
    it('应在更新 lastMove 前计算移动距离并在 destroy() 后停止发送输入事件', () => {
      vi.useFakeTimers()
      const wrapper = document.createElement('div')
      const container = document.createElement('div')
      container.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 1000 })

      const sentCommands = []
      const prevInputTypes = window.INPUT_TYPES
      const prevCreateCmd = window.createInputCommand
      const prevUIState = window.UIState

      window.INPUT_TYPES = {
        MOUSE_MOVE_DELTA: 'mouse-move-delta',
        MOUSE_DOWN: 'mouse-down',
        MOUSE_UP: 'mouse-up',
        MOUSE_WHEEL_BATCH: 'mouse-wheel-batch'
      }
      window.createInputCommand = (type, payload) => ({ type, ...payload })
      window.UIState = { showClickIndicator: vi.fn() }

      try {
        evalScriptInWindow(path.join(LINUX_JS_DIR, 'modules/mouse-handler.js'))

        window.MouseHandler.setup(
          wrapper,
          container,
          () => ({ remoteScreenWidth: 1920, remoteScreenHeight: 1080 }),
          () => ({
            sendInput: (cmd) => {
              sentCommands.push(cmd)
              return { sent: true }
            }
          })
        )

        vi.advanceTimersByTime(50)
        wrapper.dispatchEvent(new MouseEvent('mousemove', { clientX: 500, clientY: 500 }))

        expect(sentCommands.length).toBe(1)
        expect(sentCommands[0].type).toBe('mouse-move-delta')
        expect(sentCommands[0].dx).toBe(960)
        expect(sentCommands[0].dy).toBe(540)

        // destroy 清理监听器与定时器
        window.MouseHandler.destroy()
        sentCommands.length = 0
        wrapper.dispatchEvent(new MouseEvent('mousemove', { clientX: 600, clientY: 600 }))
        vi.advanceTimersByTime(200)
        expect(sentCommands.length).toBe(0)
      } finally {
        window.INPUT_TYPES = prevInputTypes
        window.createInputCommand = prevCreateCmd
        window.UIState = prevUIState
      }
    })
  })

  describe('Android 端统计码率计算与屏幕交互防重绑', () => {
    it('screen.js startStatsMonitoring 应跨周期计算 Mbps 码率并在 hideRemoteScreen 清理定时器', async () => {
      vi.useFakeTimers()
      document.body.innerHTML = `
        <div id="mainContainer"></div>
        <div id="remoteScreen"><div id="videoWrapper"><div id="videoContainer"></div><video id="remoteVideo"></video></div></div>
        <span id="statsResolution">-</span>
        <span id="statsFps">-</span>
        <span id="statsBitrate">-</span>
        <span id="statsLatency">-</span>
      `

      const { default: state } = await import('../../../../../android/modules/state.js')
      const screen = await import('../../../../../android/modules/screen.js')

      let bytes = 1000000
      state.peerConnection = {
        getStats: vi.fn(async () => {
          const map = new Map()
          map.set('v1', {
            type: 'inbound-rtp',
            kind: 'video',
            frameWidth: 1920,
            frameHeight: 1080,
            framesPerSecond: 60,
            bytesReceived: bytes
          })
          return map
        })
      }

      screen.startStatsMonitoring()

      await vi.advanceTimersByTimeAsync(1000)
      expect(document.getElementById('statsResolution').textContent).toBe('1920x1080')
      expect(document.getElementById('statsFps').textContent).toBe('60 fps')
      // 首帧无基线
      expect(document.getElementById('statsBitrate').textContent).toBe('-')

      // 第二帧增加 250,000 字节 / 秒 = 2.00 Mbps
      bytes += 250000
      await vi.advanceTimersByTimeAsync(1000)
      expect(document.getElementById('statsBitrate').textContent).toBe('2.00 Mbps')

      screen.hideRemoteScreen()
      expect(state.statsInterval).toBeNull()
    })

    it('ui.js setupRemoteScreenInteraction 重复调用不应叠加事件监听器', async () => {
      document.body.innerHTML = `
        <div id="remoteScreen">
          <div id="videoWrapper"><div id="videoContainer"></div></div>
        </div>
      `
      const remoteScreen = document.getElementById('remoteScreen')
      remoteScreen.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600 })

      const rafQueue = []
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafQueue.push(cb)
        return rafQueue.length
      })

      const { default: state } = await import('../../../../../android/modules/state.js')
      const ui = await import('../../../../../android/modules/ui.js')

      state.dataChannel = { readyState: 'open', send: vi.fn() }
      state.matrixTransformer = {
        setScreenSize: vi.fn(),
        clientToNormalized: () => ({ x: 0.5, y: 0.5 }),
        updateScale: vi.fn(),
        applyTransform: vi.fn(),
        scale: 1
      }

      const flushRaf = () => {
        while (rafQueue.length > 0) {
          const fn = rafQueue.shift()
          fn(performance.now())
        }
      }

      ui.setupRemoteScreenInteraction()
      flushRaf()
      ui.setupRemoteScreenInteraction()
      flushRaf()

      const dispatchSpy = vi.spyOn(state.inputDispatcher, 'dispatchTouchInput').mockImplementation(() => {})
      remoteScreen.dispatchEvent(new MouseEvent('mousedown', { clientX: 100, clientY: 100, button: 0 }))
      expect(dispatchSpy).toHaveBeenCalledTimes(1)

      ui.cleanupRemoteScreenInteraction()
      remoteScreen.dispatchEvent(new MouseEvent('mousedown', { clientX: 100, clientY: 100, button: 0 }))
      expect(dispatchSpy).toHaveBeenCalledTimes(1)
    })
  })
})
