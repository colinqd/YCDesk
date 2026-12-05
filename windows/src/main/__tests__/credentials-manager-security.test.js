import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import fs from 'fs'
import os from 'os'
import path from 'path'

describe('Windows credentials manager security', () => {
  let manager
  let dataDir
  let credentialsFile

  beforeEach(() => {
    vi.resetModules()
    dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ycdesk-credentials-'))
    state.userData = dataDir
    const CredentialsManager = require('../credentials-manager').CredentialsManager
    manager = new CredentialsManager({
      app: { isReady: () => true, getPath: () => dataDir },
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (value) => Buffer.concat([Buffer.from('encrypted:'), Buffer.from(value, 'utf8')]),
        decryptString: (value) => {
          const prefix = Buffer.from('encrypted:')
          if (!value.subarray(0, prefix.length).equals(prefix)) throw new Error('invalid ciphertext')
          return value.subarray(prefix.length).toString('utf8')
        }
      }
    })
    credentialsFile = path.join(dataDir, 'data', 'credentials.json')
  })

  afterEach(() => {
    try { fs.rmSync(dataDir, { recursive: true, force: true }) } catch (_) {}
    vi.restoreAllMocks()
  })

  it('rejects and removes legacy Base64 plaintext credentials', async () => {
    fs.mkdirSync(path.dirname(credentialsFile), { recursive: true })
    fs.writeFileSync(credentialsFile, JSON.stringify({
      encryptedPassword: Buffer.from('legacy-secret', 'utf8').toString('base64'),
      encrypted: false
    }))

    const result = await manager.getUnlockPassword()

    expect(result).toMatchObject({
      success: false,
      password: null,
      error: 'legacy_plaintext_credential_rejected',
      requiresReauthentication: true
    })
    expect(fs.existsSync(credentialsFile)).toBe(false)
  })

  it('persists only safeStorage ciphertext when remember is enabled', async () => {
    const result = await manager.saveUnlockPassword('new-secret', true)
    expect(result.success).toBe(true)

    const stored = JSON.parse(fs.readFileSync(credentialsFile, 'utf8'))
    expect(stored.encrypted).toBe(true)
    expect(stored.encryptedPassword).not.toContain('new-secret')
    expect(await manager.getUnlockPassword()).toEqual({ success: true, password: 'new-secret' })
  })

  it('removes an existing credential when remember is disabled', async () => {
    await manager.saveUnlockPassword('previous-secret', true)
    expect(fs.existsSync(credentialsFile)).toBe(true)

    const result = await manager.saveUnlockPassword('ephemeral-secret', false)
    expect(result.success).toBe(true)
    expect(fs.existsSync(credentialsFile)).toBe(false)
  })
})
