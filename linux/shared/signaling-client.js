class SignalingClient {
  constructor(options = {}) {
    this.socket = null
    this.connectionMode = 'auto'
    this.negotiatedMode = null
    this.myDeviceId = ''
    this.logFn = options.log || console.log
    this.onRegistered = options.onRegistered || null
    this.onIncomingConnection = options.onIncomingConnection || null
    this.onConnectionResult = options.onConnectionResult || null
    this.onConnectionFailed = options.onConnectionFailed || null
    this.onOffer = options.onOffer || null
    this.onAnswer = options.onAnswer || null
    this.onIceCandidate = options.onIceCandidate || null
    this.onRequestRenegotiate = options.onRequestRenegotiate || null
    this.onConnected = options.onConnected || null
    this.onDisconnected = options.onDisconnected || null
    this.onReconnecting = options.onReconnecting || null
    this.onError = options.onError || null

    this.authToken = options.authToken || (typeof process !== 'undefined' ? process.env?.YC_DESK_AUTH_TOKEN : null) || null

    this.heartbeatTimer = null
    this.maxReconnectAttempts = options.maxReconnectAttempts || 10
    this.reconnectDelay = options.reconnectDelay || 1000
    this.autoReconnect = options.autoReconnect !== undefined ? options.autoReconnect : true

    this._autoSettled = false
    this._autoTimer = null
    this._autoServerUrl = ''
    this._registerTimer = null

    this._reconnectAttempts = 0
    this._reconnectTimer = null
    this._manualDisconnect = false
    this._reconnectServerUrl = ''
  }

  setDeviceId(deviceId) {
    this.myDeviceId = deviceId
  }

  setAuthToken(token) {
    const value = typeof token === 'string' ? token : ''
    const byteLength = typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(value).length
      : (typeof Buffer !== 'undefined' ? Buffer.byteLength(value, 'utf8') : value.length)
    if (byteLength < 32) throw new Error('信令认证令牌至少需要 32 字节')
    this.authToken = value
  }

  setConnectionMode(mode) {
    if (mode !== 'auto' && mode !== 'socketio') {
      throw new Error('不支持的信令传输模式；仅允许经过认证的 Socket.IO')
    }
    this.connectionMode = mode
    this.negotiatedMode = null
    this.logFn(mode === 'auto' ? '连接方式已设置: 自动检测' : '连接方式已设置: Socket.IO')
  }

  getNegotiatedMode() {
    return this.negotiatedMode || this.connectionMode
  }

  buildHttpUrl(serverUrl) {
    let url = serverUrl.trim()
    url = url.replace(/^wss:\/\//i, 'https://')
    url = url.replace(/^ws:\/\//i, 'http://')
    if (!url.match(/^https?:\/\//i)) {
      url = 'http://' + url
    }
    return url
  }

  connect(serverUrl) {
    if (this.connectionMode !== 'auto' && this.connectionMode !== 'socketio') {
      const error = new Error('不支持的信令传输模式；拒绝使用未认证的传输方式')
      if (typeof this.onError === 'function') this.onError(error)
      return
    }
    if (this.connectionMode === 'auto') {
      this._connectAuto(serverUrl)
    } else {
      this._connectSocketIO(serverUrl)
    }
  }

  _connectAuto(serverUrl) {
    this.logFn('自动检测服务器协议...')
    this._autoSettled = false
    this._autoServerUrl = serverUrl
    this._autoDetecting = true

    this._autoTimer = setTimeout(() => {
      if (!this._autoSettled) {
        this._autoSettled = true
        this._autoDetecting = false
        this._cleanupSocketIO()
        this._autoDetecting = false
        this.logFn('Socket.IO 连接超时，停止自动降级；请检查信令地址和认证配置', 'error')
        if (typeof this.onError === 'function') this.onError(new Error('Socket.IO 连接超时'))
      }
    }, 12000)

    this._connectSocketIO(serverUrl)
  }

  _cleanupSocketIO() {
    if (this.socket && typeof this.socket.disconnect === 'function') {
      try {
        this.socket.removeAllListeners()
        this.socket.disconnect()
      } catch (e) { this.logFn && this.logFn('清理 Socket.IO 连接时出错: ' + (e.message || e), 'debug') }
    }
    this.socket = null
  }

  _connectSocketIO(serverUrl) {
    const httpUrl = this.buildHttpUrl(serverUrl)
    this._reconnectServerUrl = serverUrl
    this.logFn('连接信令服务器 [Socket.IO]: ' + httpUrl)

    try {
      if (this.socket) {
        this.socket.disconnect()
        this.socket = null
      }

      const authToken = this.authToken
      const tokenBytes = typeof TextEncoder !== 'undefined'
        ? new TextEncoder().encode(String(authToken || '')).length
        : (typeof Buffer !== 'undefined' ? Buffer.byteLength(String(authToken || ''), 'utf8') : String(authToken || '').length)
      if (!authToken || tokenBytes < 32) {
        const error = new Error('未配置有效的信令认证令牌（至少 32 字节）')
        this.logFn(error.message, 'error')
        if (this._autoTimer) clearTimeout(this._autoTimer)
        this._autoTimer = null
        this._autoSettled = true
        this._autoDetecting = false
        if (typeof this.onError === 'function') this.onError(error)
        return
      }

      this.socket = io(httpUrl, {
        auth: authToken ? { token: authToken } : {},
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionAttempts: this.maxReconnectAttempts,
        reconnectionDelay: this.reconnectDelay,
        timeout: 10000
      })

      this.socket.on('connect', () => {
        if (this._autoDetecting && !this._autoSettled) {
          this._autoSettled = true
          this._autoDetecting = false
          clearTimeout(this._autoTimer)
          this._autoTimer = null
          this.connectionMode = 'socketio'
          this.negotiatedMode = 'socketio'
          this.logFn('✓ 协议协商成功: Socket.IO')
        }
        this.logFn('✓ 已连接到信令服务器，Socket ID: ' + this.socket.id)
        this.logFn('正在注册设备 ID: ' + this.myDeviceId)
        this.socket.emit('register', { deviceId: this.myDeviceId })
        this._startRegisterTimeout()
        if (typeof this.onConnected === 'function') this.onConnected()
      })

      this.socket.on('disconnect', (reason) => {
        if (this._autoDetecting && !this._autoSettled) return
        this.logFn('与信令服务器断开连接，原因: ' + reason)

        const wasManual = this._manualDisconnect
        this._manualDisconnect = false
        if (typeof this.onDisconnected === 'function') this.onDisconnected('socketio', reason)
        if (!wasManual && this.autoReconnect) {
          this._scheduleReconnect()
        }
      })

      this.socket.on('connect_error', (error) => {
        const authRejected = error?.data?.code === 'AUTH_REQUIRED' || /认证失败|token无效|AUTH_REQUIRED/i.test(error?.message || '')
        if (authRejected) {
          this._autoSettled = true
          this._autoDetecting = false
          this._cancelReconnect()
          if (this._autoTimer) clearTimeout(this._autoTimer)
          this._autoTimer = null
          this._cleanupSocketIO()
          this.logFn('信令认证失败，已停止连接与协议降级', 'error')
          if (typeof this.onError === 'function') this.onError(error)
          return
        }
        // Preserve Socket.IO's bounded reconnect attempts for transient network/TLS errors.
        this.logFn('Socket.IO 连接错误，保留受限重连；不会降级到原始 WebSocket: ' + (error.message || error), 'warning')
        if (!this._autoTimer && typeof this.onError === 'function') this.onError(error)
      })

      this.socket.on('registered', (data) => {
        this._handleMessage({ type: 'registered', ...data })
      })

      this.socket.on('incoming-connection', (data) => {
        this._handleMessage({ type: 'incoming-connection', ...data })
      })

      this.socket.on('connection-result', (data) => {
        this._handleMessage({ type: 'connection-result', ...data })
      })

      this.socket.on('connection-failed', (data) => {
        this._handleMessage({ type: 'connection-failed', ...data })
      })

      this.socket.on('offer', (data) => {
        this._handleMessage({ type: 'offer', ...data })
      })

      this.socket.on('answer', (data) => {
        this._handleMessage({ type: 'answer', ...data })
      })

      this.socket.on('ice-candidate', (data) => {
        this._handleMessage({ type: 'ice-candidate', ...data })
      })
    } catch (error) {
      this._autoSettled = true
      this._autoDetecting = false
      if (this._autoTimer) clearTimeout(this._autoTimer)
      this._autoTimer = null
      this.logFn('✗ Socket.IO 初始化失败；已拒绝协议降级: ' + error.message, 'error')
      if (typeof this.onError === 'function') this.onError(error)
    }
  }

  _stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
  }

  _scheduleReconnect() {
    if (this._reconnectAttempts >= this.maxReconnectAttempts) {
      this.logFn('重连次数已达上限(' + this.maxReconnectAttempts + '次)，停止重连')
      return
    }

    this._reconnectAttempts++
    const delay = Math.min(this.reconnectDelay * Math.pow(2, this._reconnectAttempts - 1), 30000)
    this.logFn('将在 ' + (delay / 1000).toFixed(1) + ' 秒后尝试第 ' + this._reconnectAttempts + ' 次重连...')

    if (typeof this.onReconnecting === 'function') {
      this.onReconnecting({
        attempt: this._reconnectAttempts,
        maxAttempts: this.maxReconnectAttempts,
        delay: delay
      })
    }

    this._reconnectTimer = setTimeout(() => {
      this._connectSocketIO(this._reconnectServerUrl)
    }, delay)
  }

  _cancelReconnect() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer)
      this._reconnectTimer = null
    }
  }

  _startRegisterTimeout() {
    this._stopRegisterTimeout()
    this._registerTimer = setTimeout(() => {
      this.logFn('⚠ 设备注册超时 (5s) — 请确认服务器版本是否正确')
    }, 5000)
  }

  _stopRegisterTimeout() {
    if (this._registerTimer) {
      clearTimeout(this._registerTimer)
      this._registerTimer = null
    }
  }

  _handleMessage(data) {
    const type = data.type

    switch (type) {
      case 'registered':
        this._stopRegisterTimeout()
        this.logFn('设备注册成功: ' + data.deviceId)
        if (typeof this.onRegistered === 'function') this.onRegistered(data)
        break

      case 'incoming-connection':
        this.logFn('收到连接请求: ' + JSON.stringify(data))
        if (typeof this.onIncomingConnection === 'function') this.onIncomingConnection(data)
        break

      case 'connection-result':
        this.logFn('连接结果: ' + JSON.stringify(data))
        if (typeof this.onConnectionResult === 'function') this.onConnectionResult(data)
        break

      case 'connection-failed':
        this.logFn('连接失败: ' + (data.reason || '未知原因'))
        if (typeof this.onConnectionFailed === 'function') this.onConnectionFailed(data)
        break

      case 'offer':
        this.logFn('收到 offer')
        if (typeof this.onOffer === 'function') this.onOffer(data)
        break

      case 'answer':
        this.logFn('收到 answer')
        if (typeof this.onAnswer === 'function') this.onAnswer(data)
        break

      case 'ice-candidate':
        this.logFn('收到 ICE candidate')
        if (typeof this.onIceCandidate === 'function') this.onIceCandidate(data)
        break

      case 'request-renegotiate':
        this.logFn('收到重协商请求: ' + JSON.stringify(data))
        if (typeof this.onRequestRenegotiate === 'function') this.onRequestRenegotiate(data)
        break

      case 'pong':
        break
    }
  }

  send(type, data) {
    if (this.socket && this.socket.connected) {
      this.socket.emit(type, data)
    }
  }

  isConnected() {
    return this.socket && this.socket.connected
  }

  disconnect() {
    this._manualDisconnect = true
    this._stopHeartbeat()
    this._cancelReconnect()
    this._stopRegisterTimeout()
    this._autoSettled = true
    this._autoDetecting = false
    if (this._autoTimer) {
      clearTimeout(this._autoTimer)
      this._autoTimer = null
    }
    if (this.socket) {
      this.socket.disconnect()
      this.socket = null
      this._manualDisconnect = false
      this.logFn('已断开服务器连接')
    } else {
      this._manualDisconnect = false
    }
  }
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = SignalingClient
}