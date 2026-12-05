import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const serviceDataStore = require('../../../service/service-data-store')

describe('YCDesk shared ProgramData store ACL', () => {
  it('resets inherited and explicit ACLs before granting the exact three principals', () => {
    const calls = []
    const target = 'C:\\ProgramData\\YCDesk'
    serviceDataStore.applyExactAcl(target, 'S-1-5-21-100-200-300-1001', true, (command, args, options) => {
      calls.push({ command, args, options })
      return ''
    })

    expect(calls).toHaveLength(4)
    expect(path.win32.basename(calls[0].command).toLowerCase()).toBe('icacls.exe')
    expect(calls.map(call => call.args.slice(1))).toEqual([
      ['/reset'],
      ['/inheritance:r'],
      ['/grant:r', '*S-1-5-21-100-200-300-1001:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F'],
      ['/verify']
    ])
  })

  it('uses file-scoped full-control ACEs without directory inheritance flags', () => {
    const calls = []
    serviceDataStore.applyExactAcl('C:\\ProgramData\\YCDesk\\device-id', 'S-1-5-21-100-200-300-1001', false, (command, args) => {
      calls.push(args)
      return ''
    })
    expect(calls[2]).toEqual([
      'C:\\ProgramData\\YCDesk\\device-id',
      '/grant:r',
      '*S-1-5-21-100-200-300-1001:F',
      '*S-1-5-18:F',
      '*S-1-5-32-544:F'
    ])
  })

  it('rejects invalid user SIDs', () => {
    expect(() => serviceDataStore.applyExactAcl('C:\\ProgramData\\YCDesk', 'invalid', true, () => {}))
      .toThrow('ycdesk_data_acl_identity_invalid')
  })

  it.skipIf(process.platform !== 'win32')('applies the ACL to a real temporary Windows directory', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-shared-acl-'))
    try {
      const sid = serviceDataStore.getCurrentUserSid()
      serviceDataStore.applyExactAcl(directory, sid, true)
    } finally {
      fs.rmSync(directory, { recursive: true, force: true })
    }
  })
})
