import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const authTokenStore = require('../../../service/auth-token-store')
const unlockIpcServer = require('../unlock-ipc-server')
const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const powershellPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

describe('DPAPI service auth token store', () => {
  it('validates UTF-8 token bytes and minimum length', () => {
    expect(authTokenStore.validateTokenBytes(Buffer.from('a'.repeat(32), 'utf8'))).toBe(true)
    expect(authTokenStore.validateTokenBytes(Buffer.from('a'.repeat(31), 'utf8'))).toBe(false)
    expect(authTokenStore.validateTokenBytes(Buffer.from('a'.repeat(32) + '\\0', 'utf8'))).toBe(false)
    expect(authTokenStore.validateTokenBytes(Buffer.from([0xff, 0xfe, 0xfd, ...Buffer.alloc(40, 0x80)]))).toBe(false)
  })

  it('returns null when no provisioned token file exists', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-service-token-missing-'))
    try {
      expect(authTokenStore.loadAuthToken({ filePath: path.join(directory, 'missing.dat') })).toBeNull()
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('decrypts the machine-scope token from the protected file without passing it in arguments', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-service-token-mock-'))
    const filePath = path.join(directory, 'service-auth.dat')
    const encrypted = Buffer.from('mock-dpapi-ciphertext-that-is-long-enough-for-the-file-size-check')
    const tokenBytes = Buffer.from('ycdesk-service-auth-token-0123456789-abcdef', 'utf8')
    fs.writeFileSync(filePath, encrypted)
    let invocation

    try {
      const token = authTokenStore.loadAuthToken({
        filePath,
        runExecFileSync: (command, args, options) => {
          invocation = { command, args, options }
          return tokenBytes.toString('base64')
        }
      })

      expect(token).toBe(tokenBytes.toString('utf8'))
      expect(path.basename(invocation.command).toLowerCase()).toBe('powershell.exe')
      expect(invocation.args.join(' ')).toContain('DataProtectionScope]::LocalMachine')
      expect(invocation.args.join(' ')).not.toContain(token)
      expect(invocation.options.input).toBe(encrypted.toString('base64'))
    } finally {
      tokenBytes.fill(0)
      encrypted.fill(0)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== 'win32')('round-trips the provisioned service token through machine-scope DPAPI', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-service-token-dpapi-'))
    const filePath = path.join(directory, 'service-auth.dat')
    const token = 'ycdesk-service-token-for-machine-scope-dpapi-roundtrip-0123456789'
    const plaintext = Buffer.from(token, 'utf8')
    const encrypted = unlockIpcServer.protectCredentialBuffer(plaintext)

    try {
      fs.writeFileSync(filePath, encrypted)
      expect(authTokenStore.loadAuthToken({ filePath })).toBe(token)
    } finally {
      plaintext.fill(0)
      encrypted.fill(0)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
