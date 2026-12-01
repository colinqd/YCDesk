const net = require('net')
const os = require('os')
const crypto = require('crypto')

const MAX_LINE_BUFFER = 1024 * 1024 // 1MB 单连接行缓冲上限
const MAX_DIRECT_CONNECTIONS = 32   // 最大并发直连数
const CONNECT_TIMEOUT_MS = 10000    // 客户端连接超时 (10s)
const HEARTBEAT_CHECK_MS = 15000
const HEARTBEAT_TIMEOUT_MS = 30000

/**
 * 创建跨平台直连 TCP 服务端/客户端管理器（Windows / Linux 共用核心）
 */
function createDirectServerManager(deps = {}) {
  const {
    getMainWindow = () => null,
    getRemoteWindow = null,
    resetInputState = null,
    enableLockStateHandling = false
  } = deps

  let directServer = null
  const directClientConnections = new Map()
  let logger = null

  function initLogger(logInstance) {
    logger = logInstance
  }

  function log(level, message, data) {
    if (logger && typeof logger[level] === 'function') {
      logger[level](message, data)
    } else if (level === 'error') {
      console.error(`[DirectServer] ${message}`, data || '')
    }
  }

  function getLocalIps() {
    try {
      const interfaces = os.networkInterfaces()
      const ipList = []

      for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
          if (iface.family === 'IPv4' && !iface.internal) {
            ipList.push({ address: iface.address, family: 'IPv4', name: name })
          } else if (iface.family === 'IPv6' && !iface.internal && iface.scopeid === 0) {
            ipList.push({ address: iface.address, family: 'IPv6', name: name })
          }
        }
      }

      return ipList
    } catch (error) {
      log('error', '获取本地IP地址失败:', error.message)
      return []
    }
  }

  function safeWriteLine(socket, payload) {
    if (!socket || socket.destroyed || !socket.writable) return false
    try {
      socket.write(JSON.stringify(payload) + '\n')
      return true
    } catch (e) {
      return false
    }
  }

  function setupClientSocket(clientSocket, clientId) {
    let lastHeartbeat = Date.now()
    let heartbeatInterval = null

    const cleanupSocket = () => {
      if (heartbeatInterval) {
        clearInterval(heartbeatInterval)
        heartbeatInterval = null
      }
    }

    let buffer = ''
    clientSocket.on('data', (data) => {
      lastHeartbeat = Date.now()
      buffer += data.toString()

      if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BUFFER) {
        log('error', `客户端 ${clientId} 行缓冲超过上限 (${MAX_LINE_BUFFER} bytes)，断开连接`)
        buffer = ''
        cleanupSocket()
        clientSocket.destroy()
        return
      }

      const lines = buffer.split('\n')
      buffer = lines.pop() || ''

      for (const line of lines) {
        if (!line.trim()) continue
        try {
          const message = JSON.parse(line)
          if (!message || typeof message !== 'object') continue

          if (message.type === 'heartbeat') {
            safeWriteLine(clientSocket, { type: 'heartbeat-ack' })
          } else if (enableLockStateHandling && message.type === 'screen-lock-state') {
            log('info', '收到TCP锁屏状态通知: ' + JSON.stringify(message))
            const mainWindow = getMainWindow()
            if (mainWindow && !mainWindow.isDestroyed?.()) {
              mainWindow.webContents.send('direct-message', {
                clientId: clientId,
                message: {
                  type: 'screen-lock-state',
                  isLocked: message.isLocked,
                  autoUnlockEnabled: message.autoUnlockEnabled
                }
              })
            }
            if (typeof getRemoteWindow === 'function') {
              const remoteWindow = getRemoteWindow()
              if (remoteWindow && !remoteWindow.isDestroyed()) {
                remoteWindow.webContents.send('unlock-state-changed', {
                  isLocked: message.isLocked,
                  autoUnlockEnabled: message.autoUnlockEnabled
                })
              }
            }
          } else {
            const mainWindow = getMainWindow()
            if (mainWindow && !mainWindow.isDestroyed?.()) {
              mainWindow.webContents.send('direct-message', {
                clientId: clientId,
                message: message
              })
            }
          }
        } catch (e) {
          log('error', '解析消息失败:', e.message)
        }
      }
    })

    clientSocket.on('close', () => {
      cleanupSocket()
      directClientConnections.delete(clientId)
      log('debug', '客户端连接关闭:', clientId)
      const mainWindow = getMainWindow()
      if (mainWindow && !mainWindow.isDestroyed?.()) {
        mainWindow.webContents.send('direct-connection-closed', { clientId: clientId })
      }
    })

    clientSocket.on('error', (err) => {
      cleanupSocket()
      log('error', '客户端连接错误:', err.message)
    })

    heartbeatInterval = setInterval(() => {
      const now = Date.now()
      if (now - lastHeartbeat > HEARTBEAT_TIMEOUT_MS) {
        log('debug', '客户端心跳超时，断开连接:', clientId)
        clientSocket.destroy()
        cleanupSocket()
      }
    }, HEARTBEAT_CHECK_MS)
  }

  async function stopDirectServerImpl() {
    for (const socket of directClientConnections.values()) {
      try { socket.destroy() } catch (_) {}
    }
    directClientConnections.clear()

    return new Promise((resolve) => {
      if (directServer) {
        const srv = directServer
        directServer = null
        srv.close(() => {
          log('info', '直连服务器已停止')
          resolve({ success: true })
        })
      } else {
        resolve({ success: true })
      }
    })
  }

  async function startDirectServerImpl(port) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`无效端口号: ${port}`)
    }

    if (directServer) {
      await stopDirectServerImpl()
    } else {
      directClientConnections.clear()
    }

    return new Promise((resolve, reject) => {
      let settled = false
      const server = net.createServer((clientSocket) => {
        if (directClientConnections.size >= MAX_DIRECT_CONNECTIONS) {
          log('error', `超过最大并发直连数 (${MAX_DIRECT_CONNECTIONS})，拒绝新连接`)
          clientSocket.destroy()
          return
        }

        const clientId = crypto.randomBytes(4).toString('hex')
        directClientConnections.set(clientId, clientSocket)

        log('info', '新客户端连接:', {
          clientId,
          address: clientSocket.remoteAddress,
          port: clientSocket.remotePort
        })

        const mainWindow = getMainWindow()
        if (mainWindow && !mainWindow.isDestroyed?.()) {
          mainWindow.webContents.send('direct-incoming-connection', {
            clientId: clientId,
            remoteAddress: clientSocket.remoteAddress,
            remotePort: clientSocket.remotePort
          })
        }

        setupClientSocket(clientSocket, clientId)
      })

      directServer = server

      server.on('error', (err) => {
        log('error', '直连服务器错误:', err.message)
        if (!settled) {
          settled = true
          if (directServer === server) {
            directServer = null
          }
          reject(err)
        }
      })

      server.listen(port, '0.0.0.0', () => {
        if (!settled) {
          settled = true
          log('info', '直连服务器已启动，监听端口:', port)
          resolve({ success: true, port: port })
        }
      })
    })
  }

  async function connectDirectClientImpl(host, port) {
    if (typeof host !== 'string' || !host.trim()) {
      throw new Error('无效主机地址')
    }
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`无效端口号: ${port}`)
    }

    return new Promise((resolve, reject) => {
      const clientSocket = new net.Socket()
      const clientId = crypto.randomBytes(4).toString('hex')
      let settled = false

      const connectTimer = setTimeout(() => {
        if (!settled) {
          settled = true
          clientSocket.destroy()
          reject(new Error('连接超时'))
        }
      }, CONNECT_TIMEOUT_MS)

      const onHandshakeError = (err) => {
        if (!settled) {
          settled = true
          clearTimeout(connectTimer)
          log('error', '连接错误:', err.message)
          reject(err)
        }
      }

      clientSocket.once('error', onHandshakeError)

      clientSocket.connect(port, host.trim(), () => {
        if (settled) {
          clientSocket.destroy()
          return
        }
        settled = true
        clearTimeout(connectTimer)
        clientSocket.removeListener('error', onHandshakeError)
        directClientConnections.set(clientId, clientSocket)
        log('info', '成功连接到服务器:', { host, port })
        setupClientSocket(clientSocket, clientId)
        resolve({ success: true, clientId: clientId })
      })
    })
  }

  async function sendDirectMessageImpl(clientId, message) {
    const clientSocket = directClientConnections.get(clientId)
    if (!clientSocket) {
      return { success: false, error: '客户端未找到' }
    }
    if (clientSocket.destroyed || !clientSocket.writable) {
      return { success: false, error: '连接已关闭或不可写' }
    }
    try {
      clientSocket.write(JSON.stringify(message) + '\n')
      return { success: true }
    } catch (error) {
      return { success: false, error: error.message }
    }
  }

  async function closeDirectConnectionImpl(clientId) {
    const clientSocket = directClientConnections.get(clientId)
    if (clientSocket) {
      clientSocket.destroy()
      directClientConnections.delete(clientId)
    }

    if (typeof resetInputState === 'function') {
      resetInputState()
    }

    return { success: true }
  }

  function cleanup() {
    if (directServer) {
      try { directServer.close() } catch (_) {}
      directServer = null
    }
    directClientConnections.forEach((socket) => {
      try { socket.destroy() } catch (_) {}
    })
    directClientConnections.clear()
    log('info', '直连服务器已清理')
  }

  function broadcastLockState(payload, directionLabel) {
    const message = { type: 'screen-lock-state', ...payload }
    log('info', `${directionLabel}: ${JSON.stringify(message)}`)
    let sent = 0
    for (const [clientId, socket] of directClientConnections) {
      if (safeWriteLine(socket, message)) {
        sent++
        log('info', '锁屏通知已发送: ' + clientId)
      } else {
        log('error', '通知锁屏状态失败(' + clientId + ')')
      }
    }
    return sent
  }

  function notifyLockStateToClients(payload) {
    return broadcastLockState(payload, '通知所有TCP客户端锁屏状态')
  }

  function notifyLockStateToServer(payload) {
    return broadcastLockState(payload, '通知TCP服务器端锁屏状态')
  }

  return {
    getLocalIps,
    startDirectServerImpl,
    stopDirectServerImpl,
    connectDirectClientImpl,
    sendDirectMessageImpl,
    closeDirectConnectionImpl,
    initLogger,
    cleanup,
    notifyLockStateToClients,
    notifyLockStateToServer,
    _getConnectionsMap: () => directClientConnections
  }
}

module.exports = {
  createDirectServerManager,
  MAX_LINE_BUFFER,
  MAX_DIRECT_CONNECTIONS
}
