import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
const fs = require('fs')
const os = require('os')
const path = require('path')
const EventEmitter = require('events')

describe('Phase 6 架构收敛、超时保护与加密清理测试', () => {
  const tempDirs = []

  function makeTempDir(prefix = 'ycdesk-p6-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
    tempDirs.push(dir)
    return dir
  }

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      try {
        fs.rmSync(dir, { recursive: true, force: true })
      } catch (_) {}
    }
  })

  // ==========================================================================
  // 1. server-module 单源同步校验
  // ==========================================================================
  describe('server-module 单源同步与便携版一致性', () => {
    const { syncServerModule, SYNC_DESTINATIONS } = require('../../../../server-gui/sync-server-module')

    it('syncServerModule --check 应确认 server-gui/src 与 server/dist-portable 与源一致', () => {
      expect(SYNC_DESTINATIONS.length).toBeGreaterThanOrEqual(2)
      const res = syncServerModule({ checkOnly: true, quiet: true })
      expect(res.ok).toBe(true)
      expect(res.outOfSync).toEqual([])
    })
  })

  // ==========================================================================
  // 2. SharedMemoryManager 超时保护与受限回退
  // ==========================================================================
  describe('SharedMemoryManager 超时保护与临时文件清理', () => {
    const sharedMemSingleton = require('../shared-memory-manager')
    const { SharedMemoryManager } = sharedMemSingleton

    it('PowerShell 子进程超时时应强杀子进程、清理临时脚本并回退写入受限临时文件', async () => {
      vi.useFakeTimers()
      const tmpDir = makeTempDir()
      let killedSignal = null

      const fakeSpawn = vi.fn(() => {
        const proc = new EventEmitter()
        proc.stdout = new EventEmitter()
        proc.stderr = new EventEmitter()
        proc.kill = vi.fn((sig) => {
          killedSignal = sig
        })
        // 永不触发 close，模拟 PowerShell 卡死
        return proc
      })

      const mgr = new SharedMemoryManager({
        spawn: fakeSpawn,
        tmpDir,
        timeoutMs: 1500
      })

      const writePromise = mgr.writePassword('MySecretPass123!')
      await vi.advanceTimersByTimeAsync(1500)
      const res = await writePromise

      expect(fakeSpawn).toHaveBeenCalledTimes(1)
      expect(killedSignal).toBe('SIGKILL')
      expect(res.success).toBe(true)

      // 确认回退文件存在且 .ps1 临时脚本已清除
      const files = fs.readdirSync(tmpDir)
      expect(files).toContain('ycdesk_unlock_password.dat')
      expect(files.some(f => f.endsWith('.ps1'))).toBe(false)
      expect(fs.readFileSync(path.join(tmpDir, 'ycdesk_unlock_password.dat'), 'utf8')).toBe('MySecretPass123!')

      // clearPassword 应覆写并删除文件
      const cleared = await mgr.clearPassword()
      expect(cleared.success).toBe(true)
      expect(fs.existsSync(path.join(tmpDir, 'ycdesk_unlock_password.dat'))).toBe(false)
    })

    it('空密码或非字符串应拒绝写入而不生成临时脚本', async () => {
      const tmpDir = makeTempDir()
      const fakeSpawn = vi.fn()
      const mgr = new SharedMemoryManager({ spawn: fakeSpawn, tmpDir })

      const res = await mgr.writePassword('')
      expect(res.success).toBe(false)
      expect(fakeSpawn).not.toHaveBeenCalled()
      expect(fs.readdirSync(tmpDir)).toEqual([])
    })
  })

  // ==========================================================================
  // 3. auth-manager verifyHash 边界与加解密健壮性 (Windows & Linux)
  // ==========================================================================
  describe('auth-manager verifyHash 异常长度防护与加解密一致', () => {
    const winAuth = require('../auth-manager')
    const linuxAuth = require('../../../../linux/src/main/auth-manager')

    it.each([
      ['windows', winAuth],
      ['linux', linuxAuth]
    ])('%s verifyHash 对非字符串、非法十六进制或截断哈希应安全返回 false 而不抛出异常', (_, auth) => {
      const { salt, hash } = auth.hashPassword('Str0ngPass!')
      expect(auth.verifyHash('Str0ngPass!', salt, hash)).toBe(true)
      expect(auth.verifyHash('WrongPass!', salt, hash)).toBe(false)

      // 截断哈希（以前会触发 ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH 抛异常）
      expect(auth.verifyHash('Str0ngPass!', salt, hash.slice(0, 16))).toBe(false)
      expect(auth.verifyHash('Str0ngPass!', salt, 'not-hex!!')).toBe(false)
      expect(auth.verifyHash('Str0ngPass!', '', hash)).toBe(false)
      expect(auth.verifyHash(null, salt, hash)).toBe(false)
    })

    it.each([
      ['windows', winAuth],
      ['linux', linuxAuth]
    ])('%s encrypt/decrypt 应正确往返并支持错误密码拒绝', (_, auth) => {
      const enc = auth.encrypt({ secret: 42 }, 'TestPass123')
      expect(enc.success).toBe(true)

      const decOk = auth.decrypt(enc.data, 'TestPass123')
      expect(decOk.success).toBe(true)
      expect(decOk.data).toEqual({ secret: 42 })

      const decBad = auth.decrypt(enc.data, 'WrongPass')
      expect(decBad.success).toBe(false)
    })
  })
})
