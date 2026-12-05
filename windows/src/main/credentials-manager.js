const { safeStorage, app } = require('electron')
const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')
const unlockIpcServer = require('./unlock-ipc-server')
const { createLogger } = require('./logger')

const logger = createLogger()

class CredentialsManager {
  constructor(options = {}) {
    this.safeStorage = options.safeStorage || safeStorage
    this.app = options.app || app
    this._configDir = null
    this._credentialsFile = null
    this.credentialProviderAvailable = this.checkCredentialProvider()
  }
  
  getConfigDir() {
    if (this._configDir) {
      return this._configDir
    }
    
    try {
      if (this.app && this.app.isReady()) {
        this._configDir = path.join(this.app.getPath('userData'), 'data')
      } else {
        this._configDir = path.join(__dirname, '../..', 'data')
      }
    } catch (e) {
      this._configDir = path.join(__dirname, '../..', 'data')
    }
    
    return this._configDir
  }
  
  getCredentialsFile() {
    if (!this._credentialsFile) {
      this._credentialsFile = path.join(this.getConfigDir(), 'credentials.json')
    }
    return this._credentialsFile
  }
  
  ensureConfigDir() {
    const configDir = this.getConfigDir()
    fs.mkdirSync(configDir, { recursive: true, mode: 0o700 })
    if (process.platform !== 'win32') {
      fs.chmodSync(configDir, 0o700)
    }
  }

  checkCredentialProvider() {
    try {
      const result = execFileSync(
        'reg',
        ['query', 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Authentication\\Credential Providers\\{A1B2C3D4-E5F6-7890-ABCD-EF1234567890}'],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }
      )
      return typeof result === 'string' && result.length > 0
    } catch (e) {
      return false
    }
  }

  async unlockWithCredentialProvider(username, password) {
    logger.info('[CredentialsManager] unlockWithCredentialProvider 被调用')
    
    try {
      const accepted = unlockIpcServer.setCredentials(username, password)
      if (!accepted) return { success: false, message: '安全凭据通道不可用，已拒绝自动解锁' }
      return { success: true, message: 'Credential Provider 解锁已触发' }
    } catch {
      logger.error('[CredentialsManager] 设置凭据失败')
      return { success: false, message: '设置凭据失败' }
    }
  }

  isEncryptionAvailable() {
    return this.safeStorage.isEncryptionAvailable()
  }

  async saveUnlockPassword(password, remember = true) {
    try {
      if (!remember) {
        return this.clearUnlockPassword()
      }
      logger.info('[CredentialsManager] saveUnlockPassword 开始执行')
      
      if (!password) {
        logger.info('[CredentialsManager] 密码为空')
        return { success: false, message: '密码不能为空' }
      }

      logger.info('[CredentialsManager] 检查加密可用性...')
      const encryptionAvailable = this.safeStorage.isEncryptionAvailable()
      logger.info('[CredentialsManager] this.safeStorage.isEncryptionAvailable() =', encryptionAvailable)
      
      if (!encryptionAvailable) {
        logger.error('[CredentialsManager] 系统加密不可用')
        return { success: false, message: '系统加密不可用。请确保应用程序已正确初始化。' }
      }

      logger.info('[CredentialsManager] 开始加密密码...')
      let encryptedPassword
      try {
        encryptedPassword = this.safeStorage.encryptString(password).toString('base64')
        logger.info('[CredentialsManager] 密码加密成功')
      } catch {
        logger.error('[CredentialsManager] 密码加密失败')
        return { success: false, message: '密码加密失败' }
      }

      const credentials = {
        encryptedPassword,
        rememberPassword: true,
        lastUpdated: Date.now(),
        encrypted: true
      }

      logger.info('[CredentialsManager] 准备写入凭据文件')
      
      try {
        this.ensureConfigDir()
        const credentialsFile = this.getCredentialsFile()
        const tempFile = `${credentialsFile}.${process.pid}.${Date.now()}.tmp`
        try {
          fs.writeFileSync(tempFile, JSON.stringify(credentials), { encoding: 'utf-8', mode: 0o600, flag: 'wx' })
          if (process.platform !== 'win32') fs.chmodSync(tempFile, 0o600)
          fs.renameSync(tempFile, credentialsFile)
          if (process.platform !== 'win32') fs.chmodSync(credentialsFile, 0o600)
        } finally {
          try { if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile) } catch (_) {}
        }
        logger.info('[CredentialsManager] 凭据文件写入成功')
      } catch {
        logger.error('[CredentialsManager] 凭据文件写入失败')
        return { success: false, message: '凭据文件写入失败' }
      }

      logger.info('[CredentialsManager] 密码保存成功')
      return { success: true, message: '密码保存成功' }
    } catch {
      logger.error('[CredentialsManager] 保存解锁密码失败')
      return { success: false, message: '保存密码失败' }
    }
  }

  async getUnlockPassword() {
    try {
      const credentialsFile = this.getCredentialsFile()
      if (!fs.existsSync(credentialsFile)) {
        return { success: false, password: null }
      }

      const credentialsData = fs.readFileSync(credentialsFile, 'utf-8')
      const credentials = JSON.parse(credentialsData)

      if (!credentials.encryptedPassword || credentials.encryptedPassword.trim() === '') {
        return { success: false, password: null }
      }

      let password
      const wasEncrypted = credentials.encrypted === true

      if (wasEncrypted) {
        if (!this.safeStorage.isEncryptionAvailable()) {
          logger.error('[CredentialsManager] 凭据已加密但系统加密当前不可用')
          return { success: false, password: null, error: '系统加密不可用' }
        }
        try {
          const encryptedBuffer = Buffer.from(credentials.encryptedPassword, 'base64')
          password = this.safeStorage.decryptString(encryptedBuffer)
        } catch {
          logger.error('[CredentialsManager] 密码解密失败')
          try {
            fs.unlinkSync(credentialsFile)
          } catch (e) {
          }
          return { success: false, password: null, error: '解密失败' }
        }
      } else {
        // Legacy Base64 is encoding, not encryption. Never restore plaintext credentials.
        try { fs.unlinkSync(credentialsFile) } catch (_) {}
        logger.warn('[CredentialsManager] 检测到旧版未加密凭据，已拒绝读取；需要重新输入密码')
        return { success: false, password: null, error: 'legacy_plaintext_credential_rejected', requiresReauthentication: true }
      }

      if (!password || password.trim() === '') {
        try {
          fs.unlinkSync(credentialsFile)
        } catch (e) {
        }
        return { success: false, password: null }
      }

      return { success: true, password }
    } catch {
      logger.error('[CredentialsManager] 获取解锁密码失败')
      try {
        fs.unlinkSync(this.getCredentialsFile())
      } catch (e) {
      }
      return { success: false, password: null }
    }
  }

  async clearUnlockPassword() {
    try {
      const credentialsFile = this.getCredentialsFile()
      if (fs.existsSync(credentialsFile)) {
        try {
          const size = fs.statSync(credentialsFile).size
          if (size > 0) {
            fs.writeFileSync(credentialsFile, Buffer.alloc(size, 0))
          }
        } catch (e) {}
        fs.unlinkSync(credentialsFile)
      }
      return { success: true, message: '密码已清除' }
    } catch {
      logger.error('[CredentialsManager] 清除解锁密码失败')
      return { success: false, message: '清除密码失败' }
    }
  }
}

const credentialsManager = new CredentialsManager()
credentialsManager.CredentialsManager = CredentialsManager

module.exports = credentialsManager
