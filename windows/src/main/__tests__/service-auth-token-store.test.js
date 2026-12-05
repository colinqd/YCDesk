import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'
import { fileURLToPath } from 'url'

const authTokenStore = require('../../../service/auth-token-store')
const unlockIpcServer = require('../unlock-ipc-server')
const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const powershellPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const testDirectory = path.dirname(fileURLToPath(import.meta.url))

describe('DPAPI service auth token store', () => {
  it('validates UTF-8 token bytes and minimum length', () => {
    expect(authTokenStore.validateTokenBytes(Buffer.from('a'.repeat(32), 'utf8'))).toBe(true)
    expect(authTokenStore.validateTokenBytes(Buffer.from('a'.repeat(31), 'utf8'))).toBe(false)
    expect(authTokenStore.validateTokenBytes(Buffer.from('a'.repeat(32) + '\0', 'utf8'))).toBe(false)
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
          return Buffer.from(tokenBytes)
        }
      })

      expect(token).toBe(tokenBytes.toString('utf8'))
      expect(path.win32.basename(invocation.command).toLowerCase()).toBe('powershell.exe')
      expect(invocation.args.join(' ')).toContain('DataProtectionScope]::LocalMachine')
      expect(invocation.args.join(' ')).not.toContain(token)
      expect(invocation.options.input).toBe(encrypted.toString('base64'))
    } finally {
      tokenBytes.fill(0)
      encrypted.fill(0)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it('loads a separate 32-byte private pipe key from its protected file', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-service-pipe-key-'))
    const filePath = path.join(directory, 'service-pipe-auth.dat')
    const encrypted = Buffer.from('mock-dpapi-pipe-key-ciphertext-that-is-long-enough')
    const key = Buffer.alloc(32, 0x7c)
    fs.writeFileSync(filePath, encrypted)

    try {
      const loaded = authTokenStore.loadPipeSecret({
        filePath,
        runExecFileSync: () => Buffer.from(key)
      })
      expect(loaded).toEqual(key)
      expect(loaded).not.toBe(key)
      loaded.fill(0)
    } finally {
      key.fill(0)
      encrypted.fill(0)
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== 'win32')('parses the interactive token provisioning PowerShell script', () => {
    const scriptPath = path.resolve(testDirectory, '../../../service/Provision-AuthToken.ps1')
    const parseCommand = "[void][scriptblock]::Create([System.IO.File]::ReadAllText($env:YCDESK_SCRIPT_PATH))"
    expect(() => execFileSync(powershellPath, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', parseCommand
    ], {
      env: { ...process.env, YCDESK_SCRIPT_PATH: scriptPath },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    })).not.toThrow()
  })

  it.skipIf(process.platform !== 'win32')('round-trips the private pipe key through machine-scope DPAPI', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-service-pipe-dpapi-'))
    const filePath = path.join(directory, 'service-pipe-auth.dat')
    const key = Buffer.alloc(32, 0x6d)
    const encrypted = unlockIpcServer.protectCredentialBuffer(key)

    try {
      fs.writeFileSync(filePath, encrypted)
      const loaded = authTokenStore.loadPipeSecret({ filePath })
      expect(loaded).toEqual(key)
      loaded.fill(0)
    } finally {
      key.fill(0)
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
