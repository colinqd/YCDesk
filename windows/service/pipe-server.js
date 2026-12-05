/**
 * 命名管道服务端
 * 监听 \\.\pipe\YCDeskServiceControl 管道，处理 Electron 的连接
 */

const net = require('net')
const crypto = require('crypto')
const authTokenStore = require('./auth-token-store')
const pipeAuth = require('./pipe-auth')

const PIPE_PATH = '\\\\.\\pipe\\YCDeskServiceControl'

// 协议常量
const CMD_GET_SIGNALING_STATUS = 0x0060
const CMD_NOTIFY_WEBRTC_READY = 0x0061
const MAX_BODY_LEN = 10 * 1024 * 1024 // 10MB 帧上限，防止异常帧导致 OOM
const MAX_BUFFER_LEN = 16 * 1024 * 1024
const MAX_CLIENTS = 8
const MAX_PENDING_AUTH_CLIENTS = 2
const AUTH_TIMEOUT_MS = 2000
const AUTH_CHALLENGE = Buffer.from('YCHL')
const AUTH_RESPONSE = Buffer.from('YCAU')
const AUTH_ACK = Buffer.from('YCAK')

class PipeServer {
  constructor(options = {}) {
    this.logger = options.logger || console
    this.pipePath = options.pipePath || PIPE_PATH
    this.server = null
    this._clients = new Set()
    this._authorizedClients = new Set()
    this._pendingAuthClients = new Set()
    this.authKey = options.authKey || authTokenStore.loadPipeSecret()
    this._seq = 0
    this._signalingStatus = null
    this._stopped = false
  }

  /**
   * 启动管道服务
   */
  async start() {
    if (this.server) {
      return
    }
    this._stopped = false
    if (!Buffer.isBuffer(this.authKey) || this.authKey.length !== pipeAuth.PROOF_BYTES) {
      return Promise.reject(new Error('service_pipe_auth_key_unavailable'))
    }

    return new Promise((resolve, reject) => {
      const server = net.createServer((client) => {
        this._handleClient(client)
      })
      this.server = server

      const onStartupError = (err) => {
        this.logger.error('管道服务启动错误: ' + err.message)
        if (this.server === server) {
          this.server = null
        }
        reject(err)
      }

      server.once('error', onStartupError)

      server.listen(this.pipePath, () => {
        server.removeListener('error', onStartupError)
        server.on('error', (err) => {
          this.logger.error('管道服务运行错误: ' + err.message)
        })
        this.logger.info('管道服务已启动: ' + this.pipePath)
        resolve()
      })
    })
  }

  /**
   * 停止管道服务
   */
  stop() {
    this._stopped = true
    for (const client of this._clients) {
      try { client.destroy() } catch (e) {}
    }
    this._clients.clear()
    this._authorizedClients.clear()
    this._pendingAuthClients.clear()

    if (this.server) {
      const server = this.server
      this.server = null
      try {
        server.removeAllListeners()
        server.close()
      } catch (e) {}
    }
    this.logger.info('管道服务已停止')
  }

  /**
   * 处理客户端连接
   */
  _handleClient(client) {
    if (this._stopped ||
        this._authorizedClients.size >= MAX_CLIENTS ||
        this._pendingAuthClients.size >= MAX_PENDING_AUTH_CLIENTS) {
      try { client.destroy() } catch (e) {}
      return
    }

    this._clients.add(client)
    this._pendingAuthClients.add(client)
    let buffer = Buffer.alloc(0)
    let authenticated = false
    const nonce = crypto.randomBytes(pipeAuth.NONCE_BYTES)
    const authTimer = setTimeout(() => {
      if (!authenticated) {
        this.logger.warn('服务管道客户端认证超时')
        try { client.destroy() } catch (e) {}
      }
    }, AUTH_TIMEOUT_MS)

    const cleanupClient = () => {
      clearTimeout(authTimer)
      client.removeListener('data', onData)
      client.removeListener('close', onClose)
      client.removeListener('error', onError)
      this._clients.delete(client)
      this._authorizedClients.delete(client)
      this._pendingAuthClients.delete(client)
      buffer.fill(0)
      buffer = Buffer.alloc(0)
      nonce.fill(0)
    }

    const processAuthorizedBuffer = () => {
      this._processBuffer(client, buffer, (remaining) => {
        buffer = remaining
      })
    }

    const onData = (chunk) => {
      const nextLength = buffer.length + chunk.length
      if (nextLength > (authenticated ? MAX_BUFFER_LEN : 4096)) {
        this.logger.warn('服务管道客户端缓冲区超限')
        try { client.destroy() } catch (e) {}
        return
      }
      buffer = Buffer.concat([buffer, chunk])

      if (!authenticated) {
        const packetLength = 4 + pipeAuth.PROOF_BYTES
        if (buffer.length < packetLength) return

        const magic = buffer.subarray(0, 4)
        const proof = buffer.subarray(4, packetLength)
        if (!magic.equals(AUTH_RESPONSE) || !pipeAuth.verifyProof(this.authKey, nonce, proof)) {
          this.logger.warn('服务管道客户端认证失败')
          try { client.destroy() } catch (e) {}
          return
        }

        // Pending clients may have connected while capacity was available.
        // Re-check the authenticated limit at promotion time so simultaneous
        // successful handshakes cannot exceed MAX_CLIENTS.
        if (this._authorizedClients.size >= MAX_CLIENTS) {
          this.logger.warn('服务管道已认证客户端数量已达上限')
          try { client.destroy() } catch (e) {}
          return
        }

        authenticated = true
        this._pendingAuthClients.delete(client)
        proof.fill(0)
        nonce.fill(0)
        clearTimeout(authTimer)
        this._authorizedClients.add(client)
        client.write(AUTH_ACK)
        this.logger.info('已认证的 Electron 服务客户端已连接')
        buffer = buffer.subarray(packetLength)
        if (buffer.length > 0) processAuthorizedBuffer()
        return
      }

      processAuthorizedBuffer()
    }

    const onClose = () => {
      cleanupClient()
      this.logger.info('服务管道客户端已断开')
    }

    const onError = (err) => {
      cleanupClient()
      this.logger.error('服务管道客户端错误: ' + err.message)
    }

    client.on('data', onData)
    client.on('close', onClose)
    client.on('error', onError)

    const challenge = Buffer.concat([AUTH_CHALLENGE, nonce])
    client.write(challenge)
  }

  /**
   * 处理接收到的数据
   */
  _processBuffer(client, buffer, setRemaining) {
    while (buffer.length >= 14) {
      // 验证魔数 YCCM
      if (buffer[0] !== 0x59 || buffer[1] !== 0x43 ||
          buffer[2] !== 0x43 || buffer[3] !== 0x4D) {
        const idx = buffer.indexOf(Buffer.from('YCCM'))
        if (idx === -1) { setRemaining(Buffer.alloc(0)); return }
        buffer = buffer.slice(idx)
        continue
      }

      const cmdId = buffer.readUInt16BE(4)
      const seq = buffer.readUInt32BE(6)
      const bodyLen = buffer.readUInt32BE(10)

      if (bodyLen > MAX_BODY_LEN) {
        this.logger.error(`管道消息体过大 (${bodyLen} bytes)，丢弃异常帧`)
        setRemaining(Buffer.alloc(0))
        this._sendResponse(client, seq, 2, { error: 'Payload too large' })
        return
      }

      const totalLen = 14 + bodyLen
      if (buffer.length < totalLen) {
        setRemaining(buffer)
        return
      }

      const body = buffer.slice(14, totalLen)
      buffer = buffer.slice(totalLen)

      this._handleRequest(client, cmdId, seq, body)
    }

    setRemaining(buffer)
  }

  /**
   * 处理请求
   */
  _handleRequest(client, cmdId, seq, body) {
    try {
      if (body && body.length > 0) {
        JSON.parse(body.toString('utf8'))
      }
    } catch (e) {
      this._sendResponse(client, seq, 1, { error: 'Invalid JSON body' })
      return
    }

    switch (cmdId) {
      case CMD_GET_SIGNALING_STATUS:
        this._handleGetSignalingStatus(client, seq)
        break
      case CMD_NOTIFY_WEBRTC_READY:
        this._handleWebRTCReady(client, seq)
        break
      default:
        this._sendResponse(client, seq, 1, { error: 'Unknown command' })
    }
  }

  /**
   * 处理获取信令状态请求
   */
  _handleGetSignalingStatus(client, seq) {
    this._sendResponse(client, seq, 0, this._signalingStatus || { connected: false })
  }

  /**
   * 处理 WebRTC 就绪通知
   */
  _handleWebRTCReady(client, seq) {
    this.logger.info('Electron 通知 WebRTC 已就绪')
    this._sendResponse(client, seq, 0, { success: true })
  }

  /**
   * 发送响应
   */
  _sendResponse(client, reqSeq, errCode, body) {
    if (!client || !this._authorizedClients.has(client) || client.destroyed || client.writable === false) return
    const bodyBuf = Buffer.from(JSON.stringify(body || {}), 'utf8')
    const packet = Buffer.alloc(16 + bodyBuf.length)

    packet.write('YCRP', 0, 4, 'ascii')
    packet.writeUInt32BE(reqSeq, 4)
    packet.writeInt32BE(errCode, 8)
    packet.writeUInt32BE(bodyBuf.length, 12)
    bodyBuf.copy(packet, 16)

    try {
      client.write(packet)
    } catch (e) {
      this.logger.error('发送响应失败: ' + e.message)
    }
  }

  /**
   * 检查是否有 Electron 应用连接
   */
  hasElectronConnection() {
    return this._authorizedClients.size > 0
  }

  /**
   * 通知 Electron 应用有入站连接
   */
  notifyIncomingConnection(fromDeviceId) {
    const body = Buffer.from(JSON.stringify({ type: 'incoming-connection', fromDeviceId }), 'utf8')
    const packet = Buffer.alloc(14 + body.length)

    packet.write('YCCM', 0, 4, 'ascii')
    packet.writeUInt16BE(CMD_NOTIFY_WEBRTC_READY, 4)
    packet.writeUInt32BE(++this._seq, 6)
    packet.writeUInt32BE(body.length, 10)
    body.copy(packet, 14)

    for (const client of this._authorizedClients) {
      if (!client || client.destroyed || client.writable === false) continue
      try {
        client.write(packet)
      } catch (e) {
        this.logger.error('通知 Electron 失败: ' + e.message)
      }
    }
  }

  /**
   * 更新信令状态
   */
  updateSignalingStatus(status) {
    this._signalingStatus = status
  }
}

module.exports = PipeServer
