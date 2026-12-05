import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import http from 'http'
import net from 'net'
import Module from 'module'
import { EventEmitter } from 'events'

const ioClient = require('socket.io-client')
const VALID_SIGNALING_TOKEN = '0123456789abcdef0123456789abcdef'

function withTempMocks(mocks, fn) {
  const originalLoad = Module._load
  Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(mocks, request)) {
      return mocks[request]
    }
    return originalLoad.apply(this, arguments)
  }
  try {
    return fn()
  } finally {
    Module._load = originalLoad
  }
}

function loadWithTempMocks(mocks, targetPath) {
  const resolvedTarget = require.resolve(targetPath)
  delete require.cache[resolvedTarget]
  return withTempMocks(mocks, () => require(resolvedTarget))
}

describe('Phase 2 核心链路加固与架构收敛验证', () => {
  const createdTempDirs = []
  const cachedModulesToClear = []

  afterEach(() => {
    vi.restoreAllMocks()
  })

  afterAll(() => {
    for (const modPath of cachedModulesToClear) {
      try { delete require.cache[require.resolve(modPath)] } catch (_) {}
    }
    for (const dir of createdTempDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }) } catch (_) {}
    }
  })

  describe('SignalingServer 安全与会话认证 (server-module.js)', () => {
    let server = null
    let port = 0
    const sockets = []

    afterEach(async () => {
      for (const s of sockets) {
        try { s.disconnect() } catch (_) {}
      }
      sockets.length = 0
      if (server) {
        server.stop()
        server = null
      }
    })

    function connectClient(queryOrAuth = {}) {
      return new Promise((resolve, reject) => {
        const s = ioClient(`http://127.0.0.1:${port}`, {
          transports: ['websocket'],
          reconnection: false,
          auth: queryOrAuth.auth || { token: VALID_SIGNALING_TOKEN },
          query: queryOrAuth.query
        })
        sockets.push(s)
        s.once('connect', () => resolve(s))
        s.once('connect_error', reject)
      })
    }

    it('_isValidToken 应安全比较 UTF-8 令牌（拒绝不同长度与非法类型）', () => {
      const SignalingServer = require('../../../../server-gui/server/server-module')
      const srv = new SignalingServer({ port: 0, noHttps: true, authToken: '密钥-'.repeat(8), onLog: () => {} })

      expect(srv._isValidToken('密钥-'.repeat(8))).toBe(true)
      expect(srv._isValidToken('密钥-'.repeat(7) + '密')).toBe(false)
      expect(srv._isValidToken('密钥-'.repeat(7) + '错')).toBe(false)
      expect(srv._isValidToken(null)).toBe(false)
      expect(srv._isValidToken(12345)).toBe(false)
    })

    it('HTTP 响应应禁用 x-powered-by 且默认不返回通配符 CORS 头', async () => {
      const SignalingServer = require('../../../../server-gui/server/server-module')
      server = new SignalingServer({ port: 0, noHttps: true, authToken: VALID_SIGNALING_TOKEN, onLog: () => {} })
      expect(server.start()).toBe(true)
      await new Promise((r) => server.server.once('listening', r))
      port = server.server.address().port

      const res = await new Promise((resolve, reject) => {
        const req = http.get(`http://127.0.0.1:${port}/health`, {
          headers: { Origin: 'https://evil.example' }
        }, resolve)
        req.on('error', reject)
      })
      res.resume()

      expect(res.statusCode).toBe(200)
      expect(res.headers['x-powered-by']).toBeUndefined()
      expect(res.headers['access-control-allow-origin']).toBeUndefined()
    })

    it('应兼容字符串注册、拦截重复设备抢注、未注册请求与跨会话信令转发', async () => {
      const SignalingServer = require('../../../../server-gui/server/server-module')
      server = new SignalingServer({ port: 0, noHttps: true, authToken: VALID_SIGNALING_TOKEN, onLog: () => {} })
      expect(server.start()).toBe(true)
      await new Promise((r) => server.server.once('listening', r))
      port = server.server.address().port

      const alice = await connectClient()
      const bob = await connectClient()
      const eve = await connectClient()

      // 未注册的 eve 发送 connect-request 必须被拒绝
      const unregFailP = new Promise((res) => eve.once('connection-failed', res))
      eve.emit('connect-request', { fromDeviceId: 'ALICE', toDeviceId: 'BOB' })
      expect((await unregFailP).reason).toBe('not-registered')

      // Alice 用旧版字符串格式注册，Bob 用对象格式注册
      const aliceRegP = new Promise((res) => alice.once('registered', res))
      alice.emit('register', 'ALICE-DEV')
      expect((await aliceRegP).deviceId).toBe('ALICE-DEV')

      const bobRegP = new Promise((res) => bob.once('registered', res))
      bob.emit('register', { deviceId: 'BOB-DEV' })
      expect((await bobRegP).deviceId).toBe('BOB-DEV')

      // Eve 试图抢注在线设备 ALICE-DEV 必须被拒绝
      const hijackErrP = new Promise((res) => eve.once('register-error', res))
      eve.emit('register', 'ALICE-DEV')
      expect((await hijackErrP).message).toContain('拒绝')

      // Eve 注册自己的合法设备，但伪造 fromDeviceId 请求连接 Bob
      const eveRegP = new Promise((res) => eve.once('registered', res))
      eve.emit('register', 'EVE-DEV')
      await eveRegP

      const spoofFailP = new Promise((res) => eve.once('connection-failed', res))
      eve.emit('connect-request', { fromDeviceId: 'ALICE-DEV', toDeviceId: 'BOB-DEV' })
      expect((await spoofFailP).reason).toBe('unauthorized-sender')

      // Alice -> Bob 正常建立会话
      const incomingP = new Promise((res) => bob.once('incoming-connection', res))
      alice.emit('connect-request', { fromDeviceId: 'ALICE-DEV', toDeviceId: 'BOB-DEV' })
      const incoming = await incomingP
      expect(incoming.fromDeviceId).toBe('ALICE-DEV')
      expect(incoming.sessionId).toBeTruthy()

      // Eve 冒充 Bob 发送 connection-response 必须被忽略（Alice 不应收到）
      let aliceGotResult = false
      alice.once('connection-result', () => { aliceGotResult = true })
      eve.emit('connection-response', { sessionId: incoming.sessionId, accepted: true })
      await new Promise((r) => setTimeout(r, 40))
      expect(aliceGotResult).toBe(false)

      // Bob 正常接受连接
      const acceptP = new Promise((res) => alice.once('connection-result', res))
      bob.emit('connection-response', { sessionId: incoming.sessionId, accepted: true })
      const result = await acceptP
      expect(result.accepted).toBe(true)

      // Eve 跨会话向 Bob 发送伪造 offer 必须被拦截
      let bobGotEveOffer = false
      bob.once('offer', () => { bobGotEveOffer = true })
      eve.emit('offer', { sessionId: incoming.sessionId, toDeviceId: 'BOB-DEV', offer: { sdp: 'evil' } })
      await new Promise((r) => setTimeout(r, 40))
      expect(bobGotEveOffer).toBe(false)

      // Alice 向 Bob 发送合法 offer 正常转发
      const offerP = new Promise((res) => bob.once('offer', res))
      alice.emit('offer', { sessionId: incoming.sessionId, toDeviceId: 'BOB-DEV', offer: { sdp: 'valid-offer' } })
      expect((await offerP).offer).toEqual({ sdp: 'valid-offer' })
    })
  })

  describe('Shared DirectServerCore (shared/direct-server-core.js)', () => {
    it('应校验端口与主机参数并支持正常 TCP 收发与重启', async () => {
      const dummyWindowMgr = { getMainWindow: () => null, getRemoteWindow: () => null }
      const winDirectPath = require.resolve('../direct-server')
      const linuxDirectPath = require.resolve('../../../../linux/src/main/direct-server')
      cachedModulesToClear.push(winDirectPath, linuxDirectPath)

      const winDirect = loadWithTempMocks({ './window-manager': dummyWindowMgr }, winDirectPath)
      const linuxDirect = loadWithTempMocks({ './window-manager': dummyWindowMgr }, linuxDirectPath)
      expect(typeof winDirect.startDirectServerImpl).toBe('function')
      expect(typeof linuxDirect.startDirectServerImpl).toBe('function')

      const { createDirectServerManager, MAX_LINE_BUFFER } = require('../../../../shared/direct-server-core')
      const received = []
      const mockMainWin = {
        isDestroyed: () => false,
        webContents: {
          send: (ch, data) => received.push({ ch, data })
        }
      }
      const mgr = createDirectServerManager({ getMainWindow: () => mockMainWin })

      await expect(mgr.startDirectServerImpl(0)).rejects.toThrow('无效端口号')
      await expect(mgr.startDirectServerImpl(70000)).rejects.toThrow('无效端口号')
      await expect(mgr.connectDirectClientImpl('', 9000)).rejects.toThrow('无效主机地址')
      await expect(mgr.connectDirectClientImpl('127.0.0.1', 0)).rejects.toThrow('无效端口号')

      // 找到空闲端口
      const probe = net.createServer()
      await new Promise((r) => probe.listen(0, '127.0.0.1', r))
      const testPort = probe.address().port
      await new Promise((r) => probe.close(r))

      const startRes = await mgr.startDirectServerImpl(testPort)
      expect(startRes).toEqual({ success: true, port: testPort })

      // 连接客户端并收发消息
      const connRes = await mgr.connectDirectClientImpl('127.0.0.1', testPort)
      expect(connRes.success).toBe(true)

      const sendRes = await mgr.sendDirectMessageImpl(connRes.clientId, { type: 'ping', n: 1 })
      expect(sendRes).toEqual({ success: true })

      await new Promise((r) => setTimeout(r, 40))
      expect(received.some((item) => item.ch === 'direct-message' && item.data.message.type === 'ping')).toBe(true)

      // 发送超出 MAX_LINE_BUFFER 的不换行数据，触发断连保护
      const overflowSocket = net.connect(testPort, '127.0.0.1')
      await new Promise((r) => overflowSocket.once('connect', r))
      const closedP = new Promise((r) => overflowSocket.once('close', r))
      overflowSocket.write('A'.repeat(MAX_LINE_BUFFER + 64))
      await closedP

      // 重启同一端口不会发生 EADDRINUSE 竞态
      const restartRes = await mgr.startDirectServerImpl(testPort)
      expect(restartRes).toEqual({ success: true, port: testPort })

      await mgr.stopDirectServerImpl()
      expect(await mgr.sendDirectMessageImpl(connRes.clientId, { a: 1 })).toEqual({
        success: false,
        error: '客户端未找到'
      })
    })
  })

  describe('CredentialsManager 加密降级安全边界与擦除', () => {
    it('wasEncrypted 为 true 且加密不可用时应拒绝返回明文或 Base64 密文', async () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-cred-'))
      createdTempDirs.push(tmpDir)

      let encryptionAvailable = false
      const mockElectron = {
        safeStorage: {
          isEncryptionAvailable: () => encryptionAvailable,
          encryptString: (s) => Buffer.from('ENC:' + s, 'utf8'),
          decryptString: (b) => b.toString('utf8').replace(/^ENC:/, '')
        },
        app: {
          isReady: () => true,
          getPath: () => tmpDir
        }
      }

      const credPath = require.resolve('../credentials-manager')
      cachedModulesToClear.push(credPath)
      const credsMgr = loadWithTempMocks({ electron: mockElectron }, credPath)
      credsMgr._configDir = tmpDir
      credsMgr._credentialsFile = path.join(tmpDir, 'credentials.json')

      // 加密保存密码
      encryptionAvailable = true
      const saveRes = await credsMgr.saveUnlockPassword('TopSecret!123')
      expect(saveRes.success).toBe(true)

      // 当系统加密不可用时读取已加密文件，必须拒绝
      encryptionAvailable = false
      const blockedRes = await credsMgr.getUnlockPassword()
      expect(blockedRes.success).toBe(false)
      expect(blockedRes.password).toBeNull()
      expect(blockedRes.error).toContain('加密不可用')

      // 加密恢复后可正常解密
      encryptionAvailable = true
      const okRes = await credsMgr.getUnlockPassword()
      expect(okRes).toEqual({ success: true, password: 'TopSecret!123' })

      // 清除密码时先全零覆写再删除
      const writeSpy = vi.spyOn(fs, 'writeFileSync')
      const clearRes = await credsMgr.clearUnlockPassword()
      expect(clearRes.success).toBe(true)
      expect(fs.existsSync(credsMgr._credentialsFile)).toBe(false)
      expect(writeSpy).toHaveBeenCalled()
      const wiped = writeSpy.mock.calls[0][1]
      expect(Buffer.isBuffer(wiped)).toBe(true)
      expect(wiped.every((b) => b === 0)).toBe(true)
    })
  })

  describe('IPC 边界校验与 Watchdog 监听修复', () => {
    it('ipc-file-transfer 应拦截未授权路径读/写与负数偏移量，并放行 DEFAULT_SAVE_DIR 内写入', async () => {
      const mockElectron = {
        ipcMain: { handle: vi.fn(), on: vi.fn() },
        dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
        shell: { showItemInFolder: vi.fn() },
        app: { on: vi.fn() }
      }
      const ftPath = require.resolve('../ipc/ipc-file-transfer')
      cachedModulesToClear.push(ftPath)
      const ft = loadWithTempMocks({ electron: mockElectron }, ftPath)

      // 未授权路径读取与遍历均应被拒绝
      await expect(ft.readChunk('/etc/passwd', 0, 64)).rejects.toThrow('未授权读取')
      await expect(ft.createFileWriter('f-evil', path.join(os.tmpdir(), 'evil-out.txt'))).rejects.toThrow('未授权写入')
      await expect(ft.verifyFile('/etc/passwd', 10)).resolves.toEqual({
        valid: false,
        reason: '未授权访问该文件路径'
      })
      expect(() => ft.showItemInFolder('/etc/passwd')).toThrow('未授权打开')

      // DEFAULT_SAVE_DIR 内允许写入并校验，之后清理
      const safeFile = path.join(ft.DEFAULT_SAVE_DIR, `phase2_test_${Date.now()}.bin`)
      try {
        await expect(ft.createFileWriter('f-ok', safeFile)).resolves.toEqual({ success: true, fileId: 'f-ok' })
        await expect(ft.writeChunk('f-ok', Buffer.from('hello').toString('base64'), -1)).rejects.toThrow('无效的写入偏移量')
        await expect(ft.writeChunk('f-ok', Buffer.from('hello').toString('base64'), 0)).resolves.toEqual({
          bytesWritten: 5,
          totalWritten: 5
        })
        const closeRes = await ft.closeFileWriter('f-ok', 5)
        expect(closeRes.success).toBe(true)
        expect(closeRes.isValid).toBe(true)
        await expect(ft.verifyFile(safeFile, 5)).resolves.toEqual({ valid: true, size: 5 })
      } finally {
        try { fs.rmSync(safeFile, { force: true }) } catch (_) {}
      }
    })

    it('ipc-clipboard 应拦截超长文本、非法 imageDataUrl 与空图片，并钳位监控间隔', async () => {
      const handlers = {}
      const mockElectron = {
        ipcMain: { handle: (ch, fn) => { handlers[ch] = fn } },
        clipboard: {
          readText: vi.fn(() => ''),
          readHTML: vi.fn(() => ''),
          readRTF: vi.fn(() => ''),
          readImage: vi.fn(() => ({ isEmpty: () => true })),
          writeText: vi.fn(),
          writeHTML: vi.fn(),
          writeImage: vi.fn(),
          availableFormats: vi.fn(() => ['text/plain'])
        },
        nativeImage: {
          createFromDataURL: vi.fn(() => ({ isEmpty: () => true }))
        },
        app: { on: vi.fn() },
        BrowserWindow: { getAllWindows: () => [] }
      }
      const clipPath = require.resolve('../ipc/ipc-clipboard')
      cachedModulesToClear.push(clipPath)
      const clip = loadWithTempMocks({ electron: mockElectron }, clipPath)

      expect(clip.writeClipboard(null).success).toBe(false)
      expect(clip.writeClipboard({ text: 'a'.repeat(5 * 1024 * 1024 + 1) }).error).toContain('超出大小限制')
      expect(clip.writeClipboard({ imageDataUrl: 'javascript:alert(1)' }).error).toContain('无效的图片数据格式')
      expect(clip.writeClipboard({ imageDataUrl: 'data:image/png;base64,AAAA' }).error).toContain('解码为空')
      expect(clip.writeClipboard({ text: 'ok' })).toEqual({ success: true })

      withTempMocks({ electron: mockElectron }, () => {
        clip.register((fn) => fn, () => {})
      })
      const startRes = await handlers['clipboard:startMonitor'](null, 10)
      expect(startRes).toEqual({ success: true, interval: 200 })
      await handlers['clipboard:stopMonitor']()
    })

    it('ipc-direct-connection 应拦截非法主机/端口并支持 IPv6 地址', async () => {
      const handlers = {}
      const mockElectron = { ipcMain: { handle: (ch, fn) => { handlers[ch] = fn } } }
      const winDirectIpcPath = require.resolve('../ipc/ipc-direct-connection')
      cachedModulesToClear.push(winDirectIpcPath)
      const winDirectIpc = loadWithTempMocks({ electron: mockElectron }, winDirectIpcPath)

      const mockServer = {
        getLocalIps: vi.fn(() => []),
        startDirectServerImpl: vi.fn(async (p) => ({ success: true, port: p })),
        stopDirectServerImpl: vi.fn(async () => ({ success: true })),
        connectDirectClientImpl: vi.fn(async (h, p) => ({ success: true, host: h, port: p })),
        sendDirectMessageImpl: vi.fn(async () => ({ success: true })),
        closeDirectConnectionImpl: vi.fn(async () => ({ success: true }))
      }
      winDirectIpc.register((fn) => fn, mockServer, null)

      expect((await handlers['start-direct-server'](null, 70000)).success).toBe(false)
      expect((await handlers['connect-direct-client'](null, { host: 'bad host;', port: 9000 })).success).toBe(false)
      expect((await handlers['connect-direct-client'](null, { host: '[::1]', port: 9000 })).success).toBe(true)
      expect((await handlers['send-direct-message'](null, { clientId: '', message: {} })).success).toBe(false)
    })

    it('ipc-handlers 应正确注册 watchdog-status-response 并更新 global.connectionHealthCache', () => {
      const onListeners = {}
      const handleListeners = {}
      const mockElectron = {
        ipcMain: {
          on: (ch, fn) => { onListeners[ch] = fn },
          handle: (ch, fn) => { handleListeners[ch] = fn }
        },
        app: { on: vi.fn(), isReady: () => false, getPath: () => os.tmpdir() },
        clipboard: { readText: () => '', readHTML: () => '', readRTF: () => '', readImage: () => ({ isEmpty: () => true }) },
        nativeImage: {},
        dialog: {},
        shell: {},
        powerMonitor: { on: vi.fn() },
        screen: { getPrimaryDisplay: () => ({ size: { width: 1920, height: 1080 } }), on: vi.fn() },
        safeStorage: { isEncryptionAvailable: () => false }
      }

      const ipcHandlersPath = require.resolve('../ipc-handlers')
      cachedModulesToClear.push(ipcHandlersPath)

      const subDeps = [
        './window-manager', './input-handler', './credentials-manager', './auto-unlock-service',
        './device-list-manager', './service-integration', './elevation-manager',
        './direct-server', './signaling-server', './auth-manager', './test-unlock-logger',
        './ipc/ipc-device', './ipc/ipc-screen', './ipc/ipc-window-msg', './ipc/ipc-input',
        './ipc/ipc-auth', './ipc/ipc-direct-connection', './ipc/ipc-signaling', './ipc/ipc-window',
        './ipc/ipc-service', './ipc/ipc-test-unlock', './ipc/ipc-cred-provider', './ipc/ipc-elevation',
        './ipc/ipc-auto-unlock', './ipc/ipc-controller', './ipc/ipc-clipboard', './ipc/ipc-file-transfer',
        './ipc/ipc-auto-connect', './ipc/ipc-auto-start', './ipc/ipc-device-list'
      ]
      const noopModule = new Proxy(function () {}, {
        get: (_, prop) => {
          if (prop === 'SERVICE_STATE') return {}
          if (prop === 'getDeviceListManager') return () => ({})
          if (prop === 'getServiceIntegration') return () => ({})
          return () => {}
        }
      })

      const originalLoad = Module._load
      delete require.cache[ipcHandlersPath]

      const mockMainFrame = {}
      const mockMainWindow = {
        webContents: { mainFrame: mockMainFrame, isDestroyed: () => false },
        isDestroyed: () => false
      }
      const mockRemoteFrame = {}
      const mockRemoteWindow = {
        webContents: { mainFrame: mockRemoteFrame, isDestroyed: () => false },
        isDestroyed: () => false
      }
      const mocks = { electron: mockElectron }
      for (const dep of subDeps) {
        mocks[dep] = noopModule
      }
      mocks['./window-manager'] = {
        getMainWindow: () => mockMainWindow,
        getRemoteWindow: () => mockRemoteWindow,
        minimizeMainWindow: () => {},
        maximizeMainWindow: () => {},
        closeMainWindow: () => {},
        showMainWindow: () => {},
        createRemoteWindow: () => mockRemoteWindow
      }

      Module._load = function (request) {
        if (Object.prototype.hasOwnProperty.call(mocks, request)) {
          return mocks[request]
        }
        return originalLoad.apply(this, arguments)
      }

      let ipcHandlers
      try {
        ipcHandlers = require(ipcHandlersPath)
        ipcHandlers.init('DEV-TEST', { info: () => {}, debug: () => {}, warn: () => {}, error: () => {} })
      } finally {
        Module._load = originalLoad
        delete require.cache[ipcHandlersPath]
      }

      global.connectionHealthCache = {
        connected: false,
        dataChannelOpen: false,
        disconnected: true,
        connectionState: 'new',
        lastUpdated: 0
      }

      expect(typeof onListeners['watchdog-status-response']).toBe('function')
      onListeners['watchdog-status-response']({ sender: mockRemoteWindow.webContents, senderFrame: mockRemoteFrame }, {
        connected: true,
        dataChannelOpen: true,
        disconnected: false,
        connectionState: 'connected'
      })

      expect(global.connectionHealthCache.connected).toBe(true)
      expect(global.connectionHealthCache.dataChannelOpen).toBe(true)
      expect(global.connectionHealthCache.disconnected).toBe(false)
      expect(global.connectionHealthCache.connectionState).toBe('connected')
      expect(global.connectionHealthCache.lastUpdated).toBeGreaterThan(0)

      global.connectionHealthCache = {
        connected: false,
        dataChannelOpen: false,
        disconnected: true,
        connectionState: 'new',
        lastUpdated: 0
      }
      onListeners['watchdog-status-response']({ sender: mockMainWindow.webContents, senderFrame: mockMainFrame }, {
        connected: true,
        dataChannelOpen: true,
        disconnected: false,
        connectionState: 'connected'
      })
      expect(global.connectionHealthCache.connected).toBe(false)
      expect(global.connectionHealthCache.dataChannelOpen).toBe(false)
      expect(global.connectionHealthCache.lastUpdated).toBe(0)
      delete global.connectionHealthCache
    })
  })

  describe('SignalingClient 边界与明文密码 IPC 暴露清理', () => {
    it('Windows 与 Linux signaling-server 应拒绝空地址参数', async () => {
      const winSig = require('../signaling-server')
      const linuxSig = require('../../../../linux/src/main/signaling-server')
      expect((await winSig.connect('')).success).toBe(false)
      expect((await winSig.connect(null)).success).toBe(false)
      expect((await linuxSig.connect('   ')).success).toBe(false)
    })

    it('preload 与 Linux ipc-auth 不再暴露 getConnectionPassword 明文密码接口', () => {
      const winPreload = fs.readFileSync(path.resolve(__dirname, '../../../preload.js'), 'utf8')
      const linuxPreload = fs.readFileSync(path.resolve(__dirname, '../../../../linux/preload.js'), 'utf8')
      const linuxIpcAuth = fs.readFileSync(path.resolve(__dirname, '../../../../linux/src/main/ipc/ipc-auth.js'), 'utf8')
      const sharedValidator = require('../../../../shared/ipc-validator')

      expect(winPreload).not.toContain('getConnectionPassword')
      expect(linuxPreload).not.toContain('getConnectionPassword')
      expect(linuxIpcAuth).not.toContain('get-connection-password')
      expect(sharedValidator.IPC_SCHEMAS['get-password']).toBeUndefined()
    })
  })
})
