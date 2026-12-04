const net = require('net')
const path = require('path')
const fs = require('fs')
const { createLogger } = require('./logger')

const logger = createLogger()

const DIAG_LOG = 'C:\\ProgramData\\YCDesk\\input_handler.log'
function diagLog(msg) {
  try { fs.appendFileSync(DIAG_LOG, `[${new Date().toISOString()}] [IPC] ${msg}\n`, 'utf8') } catch (e) {}
}

class UnlockIpcServer {
  constructor() {
    this.serverYCDesk = null
    this.serverRemoteDesk = null
    this.isRunning = false
    this.storedUsername = ''
    this.storedPassword = ''
    this.hasStoredCredentials = false
    this.pipeNameYCDesk = '\\\\.\\pipe\\YCDeskUnlock'
    this.pipeNameRemoteDesk = '\\\\.\\pipe\\RemoteDeskUnlock'
    // Pending request from controller (with or without credentials)
    this.pendingUsername = ''
    this.pendingPassword = ''
    this.hasPendingCredentials = false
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

    if (this.serverYCDesk) {
      this.serverYCDesk.close()
    }
    if (this.serverRemoteDesk) {
      this.serverRemoteDesk.close()
    }
    this.isRunning = false
    logger.info('[UnlockIpcServer] 服务器已停止')
  }

  handleClient(socket) {
    const MAX_BUFFER_SIZE = 16 * 1024
    let buffer = Buffer.alloc(0)

    const resetBuffer = () => {
      if (buffer.length > 0) {
        buffer.fill(0)
        buffer = Buffer.alloc(0)
      }
    }

    socket.on('data', (data) => {
      if (buffer.length + data.length > MAX_BUFFER_SIZE) {
        logger.warn('[UnlockIpcServer] 管道消息超过最大限制，断开客户端')
        resetBuffer()
        socket.destroy()
        return
      }

      buffer = Buffer.concat([buffer, data])
      const request = buffer.toString('utf16le')

      if (request.startsWith('REQUEST_UNLOCK')) {
        logger.info('[UnlockIpcServer] 收到 REQUEST_UNLOCK 请求')
        const prefixLen = 'REQUEST_UNLOCK\0'.length
        const content = request.substring(prefixLen)

        let username = ''
        let password = ''

        const nullIndex = content.indexOf('\0')
        if (nullIndex !== -1) {
          username = content.substring(0, nullIndex)
          password = content.substring(nullIndex + 1)
          logger.info('[UnlockIpcServer] 主控端发送了凭据，用户:', username)
        } else {
          logger.info('[UnlockIpcServer] 主控端发送空密码，尝试使用已存储凭据')
          username = this.storedUsername
          password = this.storedPassword
        }

        resetBuffer()

        if (password && password.length > 0 && username && username.length > 0) {
          const usernameBuffer = Buffer.from(username + '\0', 'utf16le')
          const passwordBuffer = Buffer.from(password, 'utf16le')
          const response = Buffer.concat([usernameBuffer, passwordBuffer])

          socket.write(response)
          usernameBuffer.fill(0)
          passwordBuffer.fill(0)
          response.fill(0)
          logger.info('[UnlockIpcServer] 已发送凭据，用户:', username)
        } else {
          logger.info('[UnlockIpcServer] 没有可用的凭据')
          socket.write(Buffer.from('\0', 'utf16le'))
        }
      } else if (request.startsWith('SET_CREDENTIALS')) {
        logger.info('[UnlockIpcServer] 收到 SET_CREDENTIALS 请求')
        const prefixLen = 'SET_CREDENTIALS\0'.length
        const content = request.substring(prefixLen)
        const nullIndex = content.indexOf('\0')

        resetBuffer()

        if (nullIndex !== -1) {
          this.storedUsername = content.substring(0, nullIndex)
          this.storedPassword = content.substring(nullIndex + 1)
          this.hasStoredCredentials = true
          logger.info('[UnlockIpcServer] 凭据已存储，用户:', this.storedUsername)
          socket.write(Buffer.from('OK\0', 'utf16le'))
        } else {
          socket.write(Buffer.from('ERROR\0', 'utf16le'))
        }
      }
    })

    socket.on('end', () => {
      resetBuffer()
      logger.info('[UnlockIpcServer] 客户端已断开')
    })

    socket.on('close', () => {
      resetBuffer()
    })

    socket.on('error', (err) => {
      resetBuffer()
      logger.error('[UnlockIpcServer] Socket 错误:', err)
    })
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

      // Create the temporary file inside the protected directory so it inherits
      // the verified DACL. Do not continue if file creation or ACL setup fails.
      fs.writeFileSync(credTmpFile, credBuffer, { flag: 'wx', mode: 0o600 })
      fs.renameSync(credTmpFile, credFile)
      fs.writeFileSync(flagFile, Date.now().toString(), { mode: 0o600 })
      logger.info('[UnlockIpcServer] 已写入受 ACL 保护的短时解锁凭据')
      return true
    } catch (error) {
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
    this.storedUsername = ''
    this.storedPassword = ''
    this.pendingUsername = ''
    this.pendingPassword = ''
    this.hasStoredCredentials = false
    this.hasPendingCredentials = false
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
