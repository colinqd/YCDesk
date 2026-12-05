import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { execFileSync } from 'child_process'

const unlockIpcServer = require('../unlock-ipc-server')
const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const powershellPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const whoamiPath = path.join(systemRoot, 'System32', 'whoami.exe')

describe('DPAPI credential handoff protection', () => {
  it('resets inherited and explicit directory ACL entries before granting the exact allowlist', () => {
    const calls = []
    unlockIpcServer.applyCredentialDirectoryAcl('C:\\ProgramData\\YCDesk', 'S-1-5-21-100-200-300-1001', (command, args, options) => {
      calls.push({ command, args, options })
      return ''
    })

    expect(calls).toHaveLength(4)
    expect(path.basename(calls[0].command).toLowerCase()).toBe('icacls.exe')
    expect(calls.map(call => call.args.slice(1))).toEqual([
      ['/reset'],
      ['/inheritance:r'],
      ['/grant:r', '*S-1-5-21-100-200-300-1001:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'],
      ['/verify']
    ])
    expect(calls.every(call => call.options.windowsHide === true)).toBe(true)
  })

  it('rejects invalid user SIDs before invoking PowerShell', () => {
    let invoked = false
    expect(() => unlockIpcServer.applyCredentialDirectoryAcl('C:\\ProgramData\\YCDesk', 'not-a-sid', () => {
      invoked = true
    })).toThrow('credential_directory_acl_identity_invalid')
    expect(invoked).toBe(false)
  })

  it('uses machine-scope DPAPI and sends plaintext only through child stdin', () => {
    const plaintext = Buffer.from('alice\0SecretPass\0', 'utf16le')
    const ciphertext = Buffer.from('dpapi-protected-payload-that-is-long-enough')
    let invocation

    const result = unlockIpcServer.protectCredentialBuffer(plaintext, (command, args, options) => {
      invocation = { command, args, options }
      return ciphertext.toString('base64')
    })

    expect(path.basename(invocation.command).toLowerCase()).toBe('powershell.exe')
    expect(invocation.args).toContain('-NonInteractive')
    expect(invocation.args.join(' ')).toContain('DataProtectionScope]::LocalMachine')
    expect(invocation.args.join(' ')).not.toContain('SecretPass')
    expect(invocation.options.input).toBe(plaintext)
    expect(result).toEqual(ciphertext)
  })

  it.skipIf(process.platform !== 'win32')('applies the exact DACL to a real temporary Windows directory', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-dpapi-acl-'))
    try {
      const identity = execFileSync(whoamiPath, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true })
      const match = identity.match(/"(S-1-5-[0-9-]+)"/)
      expect(match).not.toBeNull()
      unlockIpcServer.applyCredentialDirectoryAcl(directory, match[1])
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })

  it.skipIf(process.platform !== 'win32')('round-trips the protected payload through machine-scope DPAPI', () => {
    const plaintext = Buffer.from('ycdesk-dpapi-roundtrip\0', 'utf16le')
    const encrypted = unlockIpcServer.protectCredentialBuffer(plaintext)
    const script = [
      "Add-Type -AssemblyName System.Security",
      "$encoded = [Console]::In.ReadToEnd()",
      "$cipher = [Convert]::FromBase64String($encoded)",
      "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)",
      "[Console]::Out.Write([Convert]::ToBase64String($plain))"
    ].join("\n")
    const output = execFileSync(powershellPath, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      input: encrypted.toString('base64'),
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    }).trim()
    expect(Buffer.from(output, 'base64')).toEqual(plaintext)
    encrypted.fill(0)
    plaintext.fill(0)
  })

  it('rejects malformed DPAPI output', () => {
    expect(() => unlockIpcServer.protectCredentialBuffer(Buffer.from('secret'), () => 'not-base64!'))
      .toThrow('dpapi_protection_failed')
  })

  it('rejects implausibly short DPAPI output', () => {
    expect(() => unlockIpcServer.protectCredentialBuffer(Buffer.from('secret'), () => Buffer.from('x').toString('base64')))
      .toThrow('dpapi_output_invalid')
  })
})
