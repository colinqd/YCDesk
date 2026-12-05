const path = require('path')
const fs = require('fs')
const { createLogger } = require('./logger')

const logger = createLogger()

class UnlockIpcServer {
  constructor() {
    this.serverYCDesk = null
    this.serverRemoteDesk = null
    this.isRunning = false
  }

  start() {
    if (this.isRunning) return true

    // Node.js net.createServer does not expose a Windows named-pipe security descriptor.
    // Do not publish credential-bearing pipes with the default DACL. The Credential
    // Provider uses the short-lived, ACL-protected file fallback below instead.
    this.serverYCDesk = null
    this.serverRemoteDesk = null
    this.isRunning = true
    logger.info('[UnlockIpcServer] 凭据命名管道已禁用，使用受 ACL 保护的短时凭据文件')
    return true
  }

  stop() {
    if (!this.isRunning) {
      return
    }

    this.serverYCDesk = null
    this.serverRemoteDesk = null
    this.isRunning = false
    logger.info('[UnlockIpcServer] 服务器已停止')
  }


  setCredentials(username, password) {
    if (typeof username !== 'string' || !username.trim() ||
        typeof password !== 'string' || !password) {
      logger.warn('[UnlockIpcServer] 拒绝无效的解锁凭据')
      return false
    }

    const flagDir = 'C:\\ProgramData\\YCDesk'
    const flagFile = path.join(flagDir, 'unlock_ready.flag')
    const credFile = path.join(flagDir, 'unlock_creds.dat')
    const credTmpFile = path.join(flagDir, `unlock_creds.${process.pid}.${Date.now()}.tmp`)
    const usernameBuffer = Buffer.from(username, 'utf16le')
    const passwordBuffer = Buffer.from(password, 'utf16le')
    const credBuffer = Buffer.concat([usernameBuffer, Buffer.from([0, 0]), passwordBuffer])

    try {
      if (process.platform !== 'win32') {
        logger.error('[UnlockIpcServer] 凭据文件通道仅支持 Windows')
        return false
      }

      fs.mkdirSync(flagDir, { recursive: true })

      // Grant access only to the current interactive user, SYSTEM (Credential Provider),
      // and local Administrators. Any ACL failure aborts before a password is written.
      const whoami = require('child_process').execFileSync(
        'whoami', ['/user', '/fo', 'csv', '/nh'],
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      )
      const sidMatch = whoami.match(/"(S-1-5-[0-9-]+)"/)
      if (!sidMatch) throw new Error('current_user_sid_unavailable')
      const currentUserSid = sidMatch[1]

      require('child_process').execFileSync('icacls', [
        flagDir,
        '/inheritance:r',
        '/grant:r',
        `*${currentUserSid}:(OI)(CI)F`,
        '*S-1-5-18:(OI)(CI)F',
        '*S-1-5-32-544:(OI)(CI)F'
      ], { stdio: 'ignore', windowsHide: true })

      // Remove orphaned temporary credential files from interrupted older handoffs.
      for (const entry of fs.readdirSync(flagDir)) {
        if (!/^unlock_creds\\.\\d+\\.\\d+\\.tmp$/.test(entry)) continue
        const staleFile = path.join(flagDir, entry)
        const staleStats = fs.lstatSync(staleFile)
        if (staleStats.isFile() && !staleStats.isSymbolicLink() && staleStats.size > 0) {
          fs.writeFileSync(staleFile, Buffer.alloc(staleStats.size, 0))
        }
        fs.unlinkSync(staleFile)
      }

      // Create the temporary file inside the protected directory so it inherits
      // the verified DACL. Do not continue if file creation or ACL setup fails.
      fs.writeFileSync(credTmpFile, credBuffer, { flag: 'wx', mode: 0o600 })
      if (fs.existsSync(credFile)) fs.unlinkSync(credFile)
      fs.renameSync(credTmpFile, credFile)
      if (fs.existsSync(flagFile)) fs.unlinkSync(flagFile)
      fs.writeFileSync(flagFile, Date.now().toString(), { mode: 0o600 })
      logger.info('[UnlockIpcServer] 已写入受 ACL 保护的短时解锁凭据')
      return true
    } catch {
      try { if (fs.existsSync(credTmpFile)) fs.unlinkSync(credTmpFile) } catch (_) {}
      try { if (fs.existsSync(flagFile)) fs.unlinkSync(flagFile) } catch (_) {}
      try { if (fs.existsSync(credFile)) fs.unlinkSync(credFile) } catch (_) {}
      logger.error('[UnlockIpcServer] 写入受保护凭据失败；已拒绝解锁请求')
      return false
    } finally {
      usernameBuffer.fill(0)
      passwordBuffer.fill(0)
      credBuffer.fill(0)
    }
  }

  clearCredentials() {
    logger.info('[UnlockIpcServer] 凭据已清除')

    try {
      const flagDir = 'C:\\ProgramData\\YCDesk'
      const flagFile = path.join(flagDir, 'unlock_ready.flag')
      const credFile = path.join(flagDir, 'unlock_creds.dat')
      if (fs.existsSync(flagFile)) fs.unlinkSync(flagFile)
      if (fs.existsSync(credFile)) {
        try {
          const size = fs.statSync(credFile).size
          if (size > 0) {
            fs.writeFileSync(credFile, Buffer.alloc(size, 0))
          }
        } catch (e) {}
        fs.unlinkSync(credFile)
      }
    } catch (e) {}
  }
}

module.exports = new UnlockIpcServer()
