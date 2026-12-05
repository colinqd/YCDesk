import { describe, it, expect } from 'vitest'

const unlockIpcServer = require('../unlock-ipc-server')

describe('DPAPI credential handoff protection', () => {
  it('uses machine-scope DPAPI and sends plaintext only through child stdin', () => {
    const plaintext = Buffer.from('alice\\0SecretPass\\0', 'utf16le')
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
