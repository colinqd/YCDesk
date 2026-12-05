import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
const fs = require('fs')
const os = require('os')
const path = require('path')
const net = require('net')
const Module = require('module')

function readSocketBytes(socket, length) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length < length) return
      socket.removeListener('data', onData)
      const result = buffer.subarray(0, length)
      const remaining = buffer.subarray(length)
      if (remaining.length > 0) socket.unshift(remaining)
      resolve(result)
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

describe('Phase 4 稳定性、模块拆分与多端同步测试', () => {
  const tempDirs = []

  function makeTempDir(prefix = 'ycdesk-p4-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch (_) {}
    }
  })

  // ==========================================================================
  // 1. DeviceListManager 原子写入与备份恢复
  // ==========================================================================
  describe('DeviceListManager 原子写入与并发安全', () => {
    const { DeviceListManager } = require('../device-list-manager')

    it('addDevice/removeDevice/updateDeviceAlias 应同步落盘且无临时文件残留', () => {
      const dataDir = makeTempDir()
      const mgr = new DeviceListManager({ dataDir, log: () => {} })

      const add1 = mgr.addDevice('abc12345', 'Office PC', 'ws://127.0.0.1:3000')
      expect(add1.success).toBe(true)
      expect(add1.devices).toHaveLength(1)
      expect(add1.devices[0].deviceId).toBe('ABC12345')

      const add2 = mgr.addDevice('def67890', 'Home PC', 'ws://127.0.0.1:3000')
      expect(add2.success).toBe(true)
      expect(add2.devices).toHaveLength(2)

      const aliasRes = mgr.updateDeviceAlias('abc12345', 'Updated Office')
      expect(aliasRes.success).toBe(true)
      expect(mgr.getDevice('abc12345').alias).toBe('Updated Office')

      const remRes = mgr.removeDevice('def67890')
      expect(remRes.success).toBe(true)
      expect(mgr.getDevices()).toHaveLength(1)

      const files = fs.readdirSync(dataDir)
      expect(files.some(f => f.includes('.tmp.'))).toBe(false)
    })

    it('主配置文件损坏时应自动从 .bak 备份恢复', () => {
      const dataDir = makeTempDir()
      const mgr = new DeviceListManager({ dataDir, log: () => {} })

      mgr.addDevice('AAA11122', 'Device 1')
      mgr.addDevice('BBB33344', 'Device 2')

      // 第二次写入会生成含 Device 1 的 .bak，或覆盖后再写一次确保 .bak 含 2 个设备
      mgr.updateDeviceAlias('AAA11122', 'Device 1 Renamed')
      fs.writeFileSync(mgr.devicesFile, '{corrupted json!!!', 'utf8')

      const recovered = mgr.loadDevices()
      expect(Array.isArray(recovered)).toBe(true)
      expect(recovered.length).toBeGreaterThanOrEqual(2)
      expect(recovered.some(d => d.deviceId === 'AAA11122')).toBe(true)
    })

    it('saveDevices/saveServers 应拒绝非数组输入', () => {
      const dataDir = makeTempDir()
      const mgr = new DeviceListManager({ dataDir, log: () => {} })

      expect(mgr.saveDevices({ bad: true })).toBe(false)
      expect(mgr.saveServers('invalid').success).toBe(false)
    })

    it('clearDevices 应同时清理主文件与 .bak 文件', () => {
      const dataDir = makeTempDir()
      const mgr = new DeviceListManager({ dataDir, log: () => {} })
      mgr.addDevice('CCC55566', 'Temp')
      mgr.updateDeviceAlias('CCC55566', 'Temp2')

      const res = mgr.clearDevices()
      expect(res.success).toBe(true)
      expect(fs.existsSync(mgr.devicesFile)).toBe(false)
      expect(fs.existsSync(`${mgr.devicesFile}.bak`)).toBe(false)
    })
  })

  // ==========================================================================
  // 2. input-handler 拆分后门面与子模块行为兼容性
  // ==========================================================================
  describe('input-handler 拆分模块集成测试', () => {
    it('应保留全部导出 API 并正确分发键盘/文本输入/状态重置', async () => {
      const sentKeys = []
      const typedStrings = []
      const mockSendInput = {
        onClientAvailable: vi.fn(),
        isAvailable: true,
        _clientRef: {},
        init: vi.fn(async () => {}),
        createClient: vi.fn(() => ({
          keyDown: (vk) => sentKeys.push({ dir: 'down', vk }),
          keyUp: (vk) => sentKeys.push({ dir: 'up', vk }),
          typeString: (txt) => typedStrings.push(txt),
          mouseDown: vi.fn(),
          mouseUp: vi.fn(),
          moveMouse: vi.fn(),
          mouseClick: vi.fn(),
          mouseWheel: vi.fn()
        }))
      }
      const mockElectron = {
        screen: {
          getPrimaryDisplay: () => ({ size: { width: 1920, height: 1080 } }),
          on: vi.fn()
        }
      }

      const originalLoad = Module._load
      const handlerPath = require.resolve('../input-handler')
      const sendInputExecPath = require.resolve('../input/sendinput-executor')
      const keyboardPath = require.resolve('../input/keyboard-actions')
      const lockPath = require.resolve('../input/screen-lock-actions')
      const sendInputPath = require.resolve('../input-sendinput')
      const keycodesPath = require.resolve('../keycodes')
      const mousePath = require.resolve('../mouse-normalizer')

      for (const p of [handlerPath, sendInputExecPath, keyboardPath, lockPath, keycodesPath, mousePath]) {
        delete require.cache[p]
      }

      Module._load = function (request, parent, isMain) {
        if (request === 'electron') return mockElectron
        if (request === '../input-sendinput' || request === './input-sendinput') {
          return mockSendInput
        }
        if (request === './credentials-manager') {
          return { getUnlockPassword: vi.fn(async () => ({ success: false })), unlockWithCredentialProvider: vi.fn(async () => ({ success: false })) }
        }
        if (request === './shared-memory-manager') {
          return { writePasswordSimple: vi.fn(async () => ({ success: true })) }
        }
        return originalLoad.apply(this, arguments)
      }

      let handler
      try {
        handler = require(handlerPath)
        handler.initLogger({ info: () => {}, warn: () => {}, error: () => {} })

        for (const fnName of [
          'handleRemoteInput',
          'handleUnlockScreen',
          'handleLockScreen',
          'resetModifiers',
          'resetAllInputState',
          'cleanup',
          'initLogger',
          'setDiagEnabled'
        ]) {
          expect(typeof handler[fnName]).toBe('function')
        }

        await handler.handleRemoteInput(null, {
          type: 'input',
          inputType: 'keydown',
          code: 'KeyA',
          key: 'a',
          ctrlKey: true
        })
        await handler.handleRemoteInput(null, {
          type: 'input',
          inputType: 'keyup',
          code: 'KeyA',
          key: 'a',
          ctrlKey: false
        })
        await handler.handleRemoteInput(null, {
          type: 'input',
          inputType: 'text_input',
          text: 'HelloYC'
        })

        expect(sentKeys.length).toBeGreaterThanOrEqual(4)
        expect(typedStrings).toEqual(['HelloYC'])

        // 再按下一个修饰键与普通键后触发 resetAllInputState
        await handler.handleRemoteInput(null, {
          type: 'input',
          inputType: 'keydown',
          code: 'KeyB',
          key: 'b',
          shiftKey: true
        })
        const beforeResetCount = sentKeys.length
        handler.resetAllInputState()
        expect(sentKeys.length).toBeGreaterThan(beforeResetCount)
        expect(sentKeys.slice(beforeResetCount).every(k => k.dir === 'up')).toBe(true)
      } finally {
        Module._load = originalLoad
        for (const p of [handlerPath, sendInputExecPath, keyboardPath, lockPath, sendInputPath, keycodesPath, mousePath]) {
          delete require.cache[p]
        }
      }
    })
  })

  // ==========================================================================
  // 3. PipeServer 协议与边界防护
  // ==========================================================================
  describe('PipeServer 生命周期与异常帧防护', () => {
    const PipeServer = require('../../../service/pipe-server')
    const pipeAuth = require('../../../service/pipe-auth')

    it('应支持局部 Socket 启动、处理合法协议并拒绝超大帧后干净关闭', async () => {
      const sockDir = makeTempDir('ycdesk-pipe-')
      // Windows requires a named-pipe endpoint; Unix-like systems use a filesystem socket.
      const sockPath = process.platform === 'win32'
        ? `\\\\.\\pipe\\YCDeskTest-${process.pid}-${Date.now()}`
        : path.join(sockDir, 'control.sock')
      const authKey = Buffer.alloc(32, 0x4d)
      const server = new PipeServer({
        pipePath: sockPath,
        authKey,
        logger: { info: () => {}, warn: () => {}, error: () => {} }
      })

      await server.start()
      // 二次 start 应幂等返回
      await server.start()
      server.updateSignalingStatus({ connected: true, deviceId: 'TEST123' })

      const client = net.createConnection(sockPath)
      await new Promise((resolve) => client.once('connect', resolve))
      const challenge = await readSocketBytes(client, 4 + pipeAuth.NONCE_BYTES)
      expect(challenge.subarray(0, 4).toString('ascii')).toBe('YCHL')
      const proof = pipeAuth.createProof(authKey, challenge.subarray(4))
      client.write(Buffer.concat([Buffer.from('YCAU'), proof]))
      proof.fill(0)
      const acknowledgement = await readSocketBytes(client, 4)
      expect(acknowledgement.toString('ascii')).toBe('YCAK')
      expect(server.hasElectronConnection()).toBe(true)

      // 发送 CMD_GET_SIGNALING_STATUS (0x0060)
      const reqBody = Buffer.from('{}', 'utf8')
      const reqPacket = Buffer.alloc(14 + reqBody.length)
      reqPacket.write('YCCM', 0, 4, 'ascii')
      reqPacket.writeUInt16BE(0x0060, 4)
      reqPacket.writeUInt32BE(42, 6)
      reqPacket.writeUInt32BE(reqBody.length, 10)
      reqBody.copy(reqPacket, 14)

      const responseBuf = await new Promise((resolve) => {
        client.once('data', resolve)
        client.write(reqPacket)
      })
      expect(responseBuf.slice(0, 4).toString('ascii')).toBe('YCRP')
      expect(responseBuf.readUInt32BE(4)).toBe(42)
      expect(responseBuf.readInt32BE(8)).toBe(0)
      const respJson = JSON.parse(responseBuf.slice(16).toString('utf8'))
      expect(respJson.connected).toBe(true)

      // 发送超限 bodyLen (> 10MB)
      const hugeHeader = Buffer.alloc(14)
      hugeHeader.write('YCCM', 0, 4, 'ascii')
      hugeHeader.writeUInt16BE(0x0060, 4)
      hugeHeader.writeUInt32BE(99, 6)
      hugeHeader.writeUInt32BE(50 * 1024 * 1024, 10)

      const errBuf = await new Promise((resolve) => {
        client.once('data', resolve)
        client.write(hugeHeader)
      })
      expect(errBuf.readUInt32BE(4)).toBe(99)
      expect(errBuf.readInt32BE(8)).toBe(2)

      client.destroy()
      server.stop()
      authKey.fill(0)
      expect(server.hasElectronConnection()).toBe(false)
    })
  })

  // ==========================================================================
  // 4. shared/ 多端同步一致性与 sync-version 校验
  // ==========================================================================
  describe('多端共享模块同步与版本同步脚本', () => {
    const { syncShared, transformContent } = require('../../../sync-shared')
    const { syncVersions, validateVersion } = require('../../../../scripts/sync-version')

    it('syncShared --check 应确认所有平台共享文件已同步且无测试残留', () => {
      const res = syncShared({ checkOnly: true, quiet: true })
      expect(res.ok).toBe(true)
      expect(res.outOfSync).toEqual([])
    })

    it('transformContent 应为 Windows/Linux 移除 export 且为 Android MatrixTransformer 补充默认导出', () => {
      const sample = 'class MatrixTransformer {}\nexport { MatrixTransformer }\n'
      const winOut = transformContent('windows/shared', 'components/matrix-transformer.js', sample)
      expect(winOut).not.toContain('export { MatrixTransformer }')

      const androidOut = transformContent('android/shared', 'components/matrix-transformer.js', sample)
      expect(androidOut).toContain('export default MatrixTransformer')
    })

    it('syncVersions --check 应确认全部工作区版本与根版本一致且支持失败回滚', () => {
      expect(validateVersion('0.2.1')).toBe(true)
      expect(validateVersion('bad-ver')).toBe(false)

      const check = syncVersions({ checkOnly: true, quiet: true })
      expect(check.ok).toBe(true)
      expect(check.drifted).toEqual([])

      // 模拟原子回滚：第二个 workspace JSON 损坏时第一个已修改的文件应回滚
      const fakeRoot = makeTempDir('ycdesk-ver-')
      fs.writeFileSync(path.join(fakeRoot, 'package.json'), JSON.stringify({
        name: 'root',
        version: '1.2.3',
        workspaces: ['ws-a', 'ws-b']
      }))
      fs.mkdirSync(path.join(fakeRoot, 'ws-a'))
      fs.mkdirSync(path.join(fakeRoot, 'ws-b'))
      const wsAOld = JSON.stringify({ name: 'a', version: '0.1.0' }, null, 2) + '\n'
      fs.writeFileSync(path.join(fakeRoot, 'ws-a', 'package.json'), wsAOld)
      fs.writeFileSync(path.join(fakeRoot, 'ws-b', 'package.json'), '{broken json')

      expect(() => syncVersions({ rootDir: fakeRoot, quiet: true })).toThrow()
      expect(fs.readFileSync(path.join(fakeRoot, 'ws-a', 'package.json'), 'utf8')).toBe(wsAOld)
    })
  })
})
