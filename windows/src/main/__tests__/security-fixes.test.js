import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { EventEmitter } from 'events'

describe('Phase 1 P0 安全与崩溃修复验证', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  describe('auth-manager UTF-8 与同步校验', () => {
    it('Windows 与 Linux auth-manager 支持 UTF-8 多字节密码长度不一致且同步返回', () => {
      const winAuth = require('../auth-manager')
      const linuxAuth = require('../../../../linux/src/main/auth-manager')

      for (const auth of [winAuth, linuxAuth]) {
        auth.clearPassword()
        expect(auth.verifyPassword('any')).toEqual({ success: true, noPasswordSet: true })

        auth.setPassword('密码测试123')
        const wrongRes = auth.verifyPassword('12345')
        expect(wrongRes.success).toBe(false)
        expect(wrongRes.remainingAttempts).toBe(4)

        const okRes = auth.verifyPassword('密码测试123')
        expect(okRes).toEqual({ success: true })
        auth.clearPassword()
      }
    })
  })

  describe('shared-memory-manager 安全写入与清理', () => {
    it('writePassword 不再拼接明文密码到 ps1 脚本且通过 env 传递', async () => {
      const cp = require('child_process')
      const capturedScripts = []
      const origWriteFileSync = fs.writeFileSync.bind(fs)

      vi.spyOn(fs, 'writeFileSync').mockImplementation((filePath, content, opts) => {
        if (typeof filePath === 'string' && filePath.endsWith('.ps1')) {
          capturedScripts.push({ filePath, content: String(content), opts })
        }
        return origWriteFileSync(filePath, content, opts)
      })

      let spawnOpts = null
      vi.spyOn(cp, 'spawn').mockImplementation((cmd, args, opts) => {
        spawnOpts = opts
        const proc = new EventEmitter()
        proc.stdout = new EventEmitter()
        proc.stderr = new EventEmitter()
        queueMicrotask(() => {
          proc.stdout.emit('data', Buffer.from('SUCCESS_MEMORY_MAPPED\n'))
          proc.emit('close', 0)
        })
        return proc
      })

      const shm = require('../shared-memory-manager')
      const secret = 'SuperSecret"$(calc)'
      const res = await shm.writePassword(secret)

      expect(res.success).toBe(true)
      expect(capturedScripts.length).toBe(1)
      expect(capturedScripts[0].content).not.toContain(secret)
      expect(capturedScripts[0].content).toContain('$env:YCDESK_SHM_SECRET')
      expect(spawnOpts?.env?.YCDESK_SHM_SECRET).toBe(secret)
      expect(fs.existsSync(capturedScripts[0].filePath)).toBe(false)
    })

    it('clearPassword 应覆写临时凭据文件并删除', async () => {
      const shm = require('../shared-memory-manager')
      const tempFile = path.join(os.tmpdir(), 'ycdesk_unlock_password.dat')

      await shm.writePasswordSimple('SecretPass123')
      expect(fs.existsSync(tempFile)).toBe(true)

      const writeSpy = vi.spyOn(fs, 'writeFileSync')
      const res = await shm.clearPassword()

      expect(res.success).toBe(true)
      expect(fs.existsSync(tempFile)).toBe(false)
      expect(writeSpy).toHaveBeenCalledWith(tempFile, expect.any(Buffer))
      const wipedBuffer = writeSpy.mock.calls[0][1]
      expect(Buffer.isBuffer(wipedBuffer)).toBe(true)
      expect(wipedBuffer.every(b => b === 0)).toBe(true)
    })
  })

  describe('unlock-ipc-server credential boundary', () => {
    it('must not publish unauthenticated named-pipe listeners', () => {
      const server = require('../unlock-ipc-server')
      expect(server.start()).toBe(true)
      expect(server.serverYCDesk).toBeNull()
      expect(server.serverRemoteDesk).toBeNull()
      server.stop()
    })

    it('must reject credential-file handoff outside Windows', () => {
      const server = require('../unlock-ipc-server')
      if (process.platform !== 'win32') {
        expect(server.setCredentials('alice', 'secret')).toBe(false)
      }
    })
  })
})
