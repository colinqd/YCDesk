import { describe, it, expect } from 'vitest'

const unlockIpcServer = require('../unlock-ipc-server')

describe('DPAPI credential handoff protection', () => {
  it('replaces inherited and explicit directory ACL entries with the exact allowlist', () => {
    let invocation
    unlockIpcServer.applyCredentialDirectoryAcl('C:\\\\ProgramData\\\\YCDesk', 'S-1-5-21-100-200-300-1001', (command, args, options) => {
      invocation = { command, args, options }
      return ''
    })

    const script = invocation.args[invocation.args.indexOf('-Command') + 1]
    expect(invocation.command).toBe('powershell.exe')
    expect(script).toContain('SetAccessRuleProtection($true, $false)')
    expect(script).toContain('RemoveAccessRuleSpecific')
    expect(script).toContain('S-1-5-18')
    expect(script).toContain('S-1-5-32-544')
    expect(script).toContain('Access.Count -ne 3')
    expect(invocation.options.env.YCDESK_ACL_USER_SID).toBe('S-1-5-21-100-200-300-1001')
  })

  it('rejects invalid user SIDs before invoking PowerShell', () => {
    let invoked = false
    expect(() => unlockIpcServer.applyCredentialDirectoryAcl('C:\\\\ProgramData\\\\YCDesk', 'not-a-sid', () => {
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

    expect(invocation.command).toBe('powershell.exe')
    expect(invocation.args).toContain('-NonInteractive')
    expect(invocation.args.join(' ')).toContain('DataProtectionScope]::LocalMachine')
    expect(invocation.args.join(' ')).not.toContain('SecretPass')
    expect(invocation.options.input).toBe(plaintext)
    expect(result).toEqual(ciphertext)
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
