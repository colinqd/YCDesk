import { describe, it, expect } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

const security = require('../service-install-security')

describe('Windows service installation trust boundary', () => {
  it('parses a machine registry REG_SZ value without relying on PATH', () => {
    const result = security.queryRegistryString('ProgramFilesDir', (command, args, options) => {
      expect(path.basename(command).toLowerCase()).toBe('reg.exe')
      expect(args).toContain('ProgramFilesDir')
      expect(options.windowsHide).toBe(true)
      return 'HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\n    ProgramFilesDir    REG_SZ    C:\\Program Files\n'
    })
    expect(result.toLowerCase()).toContain('program files')
  })

  it('accepts a service tree only when every required component is inside the protected root', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-program-files-'))
    const serviceDirectory = path.join(root, 'YCDesk', 'resources', 'service-app')
    fs.mkdirSync(path.join(serviceDirectory, 'node_modules', 'node-windows'), { recursive: true })
    for (const name of security.REQUIRED_SERVICE_FILES) {
      fs.writeFileSync(path.join(serviceDirectory, name), 'trusted test fixture')
    }

    try {
      expect(security.assertTrustedServiceAppDirectory(serviceDirectory, {
        programFilesRoots: [root]
      })).toBe(fs.realpathSync(serviceDirectory))
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('rejects a service tree outside machine-wide Program Files', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-user-install-'))
    const serviceDirectory = path.join(root, 'service-app')
    fs.mkdirSync(path.join(serviceDirectory, 'node_modules', 'node-windows'), { recursive: true })
    for (const name of security.REQUIRED_SERVICE_FILES) {
      fs.writeFileSync(path.join(serviceDirectory, name), 'user-writable fixture')
    }

    const trustedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-protected-root-'))
    try {
      expect(() => security.assertTrustedServiceAppDirectory(serviceDirectory, {
        programFilesRoots: [trustedRoot]
      })).toThrow('ycdesk_service_app_not_in_machine_program_files')
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(trustedRoot, { recursive: true, force: true })
    }
  })

  it('ignores user environment and PATH overrides when resolving node.exe', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-node-root-'))
    const userDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-user-node-'))
    const trustedNode = path.join(root, 'nodejs', 'node.exe')
    const userNode = path.join(userDirectory, 'node.exe')
    fs.mkdirSync(path.dirname(trustedNode), { recursive: true })
    fs.writeFileSync(trustedNode, 'trusted')
    fs.writeFileSync(userNode, 'untrusted')
    const previousOverride = process.env.YCDESK_NODE_EXE
    process.env.YCDESK_NODE_EXE = userNode

    try {
      expect(security.findTrustedNodeExe({
        programFilesRoots: [root],
        execPath: userNode
      })).toBe(fs.realpathSync(trustedNode))
    } finally {
      if (previousOverride === undefined) delete process.env.YCDESK_NODE_EXE
      else process.env.YCDESK_NODE_EXE = previousOverride
      fs.rmSync(root, { recursive: true, force: true })
      fs.rmSync(userDirectory, { recursive: true, force: true })
    }
  })
})
