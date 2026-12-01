const net = require('net')
const os = require('os')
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
    if (this.isRunning) {
      logger.info('[UnlockIpcServer] 已在运行')
      return true
    }

    try {
      let started = false

      // 创建 YCDesk 管道服务器
      this.serverYCDesk = net.createServer((socket) => {
        logger.info('[UnlockIpcServer] YCDesk 客户端已连接')
        this.handleClient(socket)
      })
      this.serverYCDesk.on('error', (err) => {
        logger.error('[UnlockIpcServer] YCDesk 服务器错误:', err)
      })
      this.serverYCDesk.listen(this.pipeNameYCDesk, () => {
        logger.info('[UnlockIpcServer] YCDesk 服务器已启动，管道:', this.pipeNameYCDesk)
      })

      // 创建 RemoteDesk 管道服务器（兼容现有 DLL）
      this.serverRemoteDesk = net.createServer((socket) => {
        logger.info('[UnlockIpcServer] RemoteDesk 客户端已连接')
        this.handleClient(socket)
      })
      this.serverRemoteDesk.on('error', (err) => {
        logger.error('[UnlockIpcServer] RemoteDesk 服务器错误:', err)
      })
      this.serverRemoteDesk.listen(this.pipeNameRemoteDesk, () => {
        logger.info('[UnlockIpcServer] RemoteDesk 服务器已启动，管道:', this.pipeNameRemoteDesk)
      })

      this.isRunning = true
      return true
    } catch (error) {
      logger.error('[UnlockIpcServer] 启动失败:', error)
      return false
    }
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
    this.storedUsername = username
    this.storedPassword = password
    this.hasStoredCredentials = true
    diagLog(`setCredentials called: user=${username}`)
    logger.info('[UnlockIpcServer] setCredentials 被调用，用户:', username)

    try {
      const flagDir = 'C:\\ProgramData\\YCDesk'
      if (!fs.existsSync(flagDir)) {
        fs.mkdirSync(flagDir, { recursive: true, mode: 0o700 })
      }

      const flagFile = path.join(flagDir, 'unlock_ready.flag')
      fs.writeFileSync(flagFile, Date.now().toString(), { mode: 0o600 })
      diagLog(`Flag file written: ${flagFile}`)
      logger.info('[UnlockIpcServer] Flag file written:', flagFile)

      const credFile = path.join(flagDir, 'unlock_creds.dat')
      const credTmpFile = path.join(flagDir, `unlock_creds.${process.pid}.${Date.now()}.tmp`)
      const usernameBuffer = Buffer.from(username || '', 'utf16le')
      const passwordBuffer = Buffer.from(password || '', 'utf16le')
      const nullChar = Buffer.from([0, 0])
      const credBuffer = Buffer.concat([usernameBuffer, nullChar, passwordBuffer])

      // 先创建空文件并施加严格 ACL（仅 SYSTEM 与 Administrators 可读写），再写入凭据并原子替换
      fs.writeFileSync(credTmpFile, Buffer.alloc(0), { mode: 0o600 })
      if (process.platform === 'win32') {
        try {
          const { execFileSync } = require('child_process')
          execFileSync('icacls', [
            credTmpFile,
            '/inheritance:r',
            '/grant:r', 'SYSTEM:(R,W)',
            '/grant:r', 'BUILTIN\\Administrators:(R,W)'
          ], { stdio: 'ignore' })
        } catch (aclErr) {
          logger.info('[UnlockIpcServer] ACL设置失败（可忽略）:', aclErr.message)
        }
      }

      fs.writeFileSync(credTmpFile, credBuffer, { mode: 0o600 })
      fs.renameSync(credTmpFile, credFile)

      usernameBuffer.fill(0)
      passwordBuffer.fill(0)
      credBuffer.fill(0)

      diagLog(`Creds file written: ${credFile}`)
      logger.info('[UnlockIpcServer] Credentials file written:', credFile)
    } catch (e) {
      diagLog(`Failed to write credential files: ${e.message}`)
      logger.error('[UnlockIpcServer] Failed to write credential files:', e.message)
    }

    return true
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
