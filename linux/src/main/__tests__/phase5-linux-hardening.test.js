import { describe, it, expect, afterEach, vi } from 'vitest'
const fs = require('fs')
const os = require('os')
const path = require('path')
const Module = require('module')

describe('Phase 5 Linux 端安全加固与多端同步测试', () => {
  const tempDirs = []

  function makeTempDir(prefix = 'ycdesk-p5-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    vi.restoreAllMocks()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch (_) {}
    }
  })

  // ==========================================================================
  // 1. Linux InputHandler 状态复位与日志插值修复
  // ==========================================================================
  describe('Linux InputHandler 修饰键复位与错误日志', () => {
    function withInputHandlerMocks(mockRobot, robotLoadError, fn) {
      const handlerPath = require.resolve('../input-handler')
      delete require.cache[handlerPath]

      const originalLoad = Module._load
      Module._load = function (request, parent, isMain) {
        if (request === 'electron') {
          return {
            screen: {
              getPrimaryDisplay: () => ({ size: { width: 1920, height: 1080 } })
            }
          }
        }
        if (request === 'robotjs') {
          if (robotLoadError) throw robotLoadError
          return mockRobot
        }
        return originalLoad.call(this, request, parent, isMain)
      }

      try {
        const handler = require(handlerPath)
        return fn(handler)
      } finally {
        Module._load = originalLoad
        delete require.cache[handlerPath]
      }
    }

    it('resetAllInputState 应在清空状态前释放已按下的修饰键、普通键与鼠标按键', async () => {
      const keyToggles = []
      const mouseToggles = []
      const mockRobot = {
        getMousePos: () => ({ x: 100, y: 100 }),
        moveMouse: vi.fn(),
        mouseToggle: vi.fn((state, btn) => mouseToggles.push([state, btn])),
        keyToggle: vi.fn((key, state) => keyToggles.push([key, state])),
        typeString: vi.fn(),
        scrollMouse: vi.fn()
      }

      await withInputHandlerMocks(mockRobot, null, async (handler) => {
        handler.initLogger({ info: () => {}, warn: () => {}, error: () => {} })

        // 模拟按下鼠标左键、F5 功能键及 Control/Shift 修饰键
        await handler.handleRemoteInput(null, {
          type: 'input',
          inputType: 'mousedown',
          x: 0.5,
          y: 0.5,
          button: 0
        })
        await handler.handleRemoteInput(null, {
          type: 'input',
          inputType: 'keydown',
          key: 'F5',
          code: 'F5',
          ctrlKey: true,
          shiftKey: true,
          altKey: false,
          metaKey: false
        })

        keyToggles.length = 0
        mouseToggles.length = 0

        handler.resetAllInputState()

        expect(mouseToggles).toEqual([['up', 'left']])
        expect(keyToggles).toEqual(expect.arrayContaining([
          ['f5', 'up'],
          ['control', 'up'],
          ['shift', 'up']
        ]))

        // 再次复位不应重复释放已清空的按键
        keyToggles.length = 0
        mouseToggles.length = 0
        handler.resetModifiers()
        expect(keyToggles).toEqual([])
        expect(mouseToggles).toEqual([])
      })
    })

    it('未传入 logger 时 error 日志应正确插值而不是输出字面量 ${message}', () => {
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
      withInputHandlerMocks(null, new Error('robotjs missing'), (handler) => {
        handler.initLogger(null)
      })

      expect(errorSpy).toHaveBeenCalled()
      const firstMsg = String(errorSpy.mock.calls[0][0])
      expect(firstMsg).toContain('[InputHandler] 无法加载 robotjs:')
      expect(firstMsg).not.toContain('${message}')
    })
  })

  // ==========================================================================
  // 2. Linux DeviceListManager 原子写入与备份恢复
  // ==========================================================================
  describe('Linux DeviceListManager 原子写入与备份恢复', () => {
    const { DeviceListManager } = require('../device-list-manager')

    it('addDevice/removeDevice/updateDeviceAlias 应原子落盘且无临时文件残留', () => {
      const dataDir = makeTempDir()
      const mgr = new DeviceListManager({ dataDir, log: () => {} })

      const add1 = mgr.addDevice('abc12345', 'Linux Node', 'ws://127.0.0.1:3000')
      expect(add1.success).toBe(true)
      expect(add1.devices).toHaveLength(1)
      expect(add1.devices[0].deviceId).toBe('ABC12345')

      const add2 = mgr.addDevice('def67890', 'Backup Node', 'ws://127.0.0.1:3000')
      expect(add2.success).toBe(true)
      expect(add2.devices).toHaveLength(2)

      const aliasRes = mgr.updateDeviceAlias('abc12345', 'Linux Primary')
      expect(aliasRes.success).toBe(true)
      expect(mgr.getDevice('abc12345').alias).toBe('Linux Primary')

      const remRes = mgr.removeDevice('def67890')
      expect(remRes.success).toBe(true)
      expect(mgr.getDevices()).toHaveLength(1)

      const files = fs.readdirSync(dataDir)
      expect(files.some(f => f.includes('.tmp.'))).toBe(false)
    })

    it('主设备文件损坏或非数组时应自动从 .bak 备份恢复', () => {
      const dataDir = makeTempDir()
      const mgr = new DeviceListManager({ dataDir, log: () => {} })

      mgr.addDevice('LNX11122', 'Node A')
      mgr.updateDeviceAlias('LNX11122', 'Node A Updated')
      fs.writeFileSync(mgr.devicesFile, '{"not":"array"}', 'utf8')

      const recovered = mgr.loadDevices()
      expect(Array.isArray(recovered)).toBe(true)
      expect(recovered.some(d => d.deviceId === 'LNX11122')).toBe(true)
    })

    it('saveDevices 应拒绝非数组输入且 clearDevices 应同步删除 .bak', () => {
      const dataDir = makeTempDir()
      const mgr = new DeviceListManager({ dataDir, log: () => {} })

      expect(mgr.saveDevices({ bad: true })).toBe(false)

      mgr.addDevice('LNX99988', 'Temp')
      mgr.updateDeviceAlias('LNX99988', 'Temp 2')
      expect(fs.existsSync(`${mgr.devicesFile}.bak`)).toBe(true)

      const cleared = mgr.clearDevices()
      expect(cleared.success).toBe(true)
      expect(fs.existsSync(mgr.devicesFile)).toBe(false)
      expect(fs.existsSync(`${mgr.devicesFile}.bak`)).toBe(false)
    })
  })

  // ==========================================================================
  // 3. Linux/ServerGUI 共享同步收敛验证
  // ==========================================================================
  describe('共享模块多端同步与废弃副本清理', () => {
    const { syncShared, SYNC_TARGETS } = require('../../../../windows/sync-shared')

    it('syncShared 应覆盖 server-gui/shared 且 linux/shared 不再包含废弃 ESM 目录', () => {
      expect(SYNC_TARGETS.some(t => t.name === 'server-gui/shared')).toBe(true)

      const check = syncShared({ checkOnly: true, quiet: true })
      expect(check.ok).toBe(true)
      expect(check.outOfSync).toEqual([])

      const linuxSharedDir = path.resolve(__dirname, '../../../shared')
      expect(fs.existsSync(path.join(linuxSharedDir, 'core'))).toBe(false)
      expect(fs.existsSync(path.join(linuxSharedDir, 'gestures'))).toBe(false)
      expect(fs.existsSync(path.join(linuxSharedDir, 'platform'))).toBe(false)
      expect(fs.existsSync(path.join(linuxSharedDir, 'input-manager.js'))).toBe(false)
    })
  })
})
