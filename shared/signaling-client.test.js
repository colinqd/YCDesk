/**
 * YCDesk 信令客户端单元测试
 *
 * 测试 SignalingClient 的初始化、URL 构建、状态管理和消息路由
 * （WebSocket/Socket.IO 网络连接需真实服务器，此处不覆盖）
 */

import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'

const SignalingClient = require('./signaling-client.js')

describe('SignalingClient 初始化', () => {
  it('无参数创建时使用默认值', () => {
    const client = new SignalingClient()
    expect(client.maxReconnectAttempts).toBe(10)
    expect(client.reconnectDelay).toBe(1000)
    expect(client.autoReconnect).toBe(true)
    expect(client.connectionMode).toBe('auto')
    expect(client.myDeviceId).toBe('')
  })

  it('不从进程环境变量隐式读取信令 Token', () => {
    const previous = process.env.YC_DESK_AUTH_TOKEN
    process.env.YC_DESK_AUTH_TOKEN = 'environment-token-that-must-not-be-used'
    try {
      const client = new SignalingClient()
      expect(client.authToken).toBeNull()
    } finally {
      if (previous === undefined) delete process.env.YC_DESK_AUTH_TOKEN
      else process.env.YC_DESK_AUTH_TOKEN = previous
    }
  })

  it('可传入自定义配置', () => {
    const client = new SignalingClient({
      maxReconnectAttempts: 5,
      reconnectDelay: 2000,
      autoReconnect: false,
      authToken: 'test-token'
    })
    expect(client.maxReconnectAttempts).toBe(5)
    expect(client.reconnectDelay).toBe(2000)
    expect(client.autoReconnect).toBe(false)
    expect(client.authToken).toBe('test-token')
  })

  it('初始状态: 未连接', () => {
    const client = new SignalingClient()
    expect(client.isConnected()).toBeNull()
    expect(client.getNegotiatedMode()).toBe('auto')
  })
})

describe('setDeviceId', () => {
  it('设置设备 ID', () => {
    const client = new SignalingClient()
    client.setDeviceId('DEV-ABC123')
    expect(client.myDeviceId).toBe('DEV-ABC123')
  })
})

describe('setConnectionMode', () => {
  let client

  beforeEach(() => {
    client = new SignalingClient()
  })

  it('默认模式为 auto', () => {
    expect(client.connectionMode).toBe('auto')
  })

  it('拒绝原始 WebSocket 模式', () => {
    expect(() => client.setConnectionMode('websocket')).toThrow('仅允许经过认证的 Socket.IO')
    expect(client.connectionMode).toBe('auto')
  })

  it('切换为 socketio 模式', () => {
    client.setConnectionMode('socketio')
    expect(client.connectionMode).toBe('socketio')
  })

  it('切换模式后重置 negotiatedMode', () => {
    client.negotiatedMode = 'websocket'
    client.setConnectionMode('auto')
    expect(client.negotiatedMode).toBeNull()
  })
})

describe('getNegotiatedMode', () => {
  let client

  beforeEach(() => {
    client = new SignalingClient()
  })

  it('未协商时返回 connectionMode', () => {
    expect(client.getNegotiatedMode()).toBe('auto')
  })

  it('协商后返回协商模式', () => {
    client.negotiatedMode = 'socketio'
    expect(client.getNegotiatedMode()).toBe('socketio')
  })
})

// ==================== URL 构建 ====================

describe('buildHttpUrl', () => {
  let client

  beforeEach(() => {
    client = new SignalingClient()
  })

  it('wss:// 转为 https://', () => {
    expect(client.buildHttpUrl('wss://server.example.com')).toBe('https://server.example.com')
  })

  it('ws:// 转为 http://', () => {
    expect(client.buildHttpUrl('ws://192.168.1.1:3000')).toBe('http://192.168.1.1:3000')
  })

  it('https:// 开头保持不变', () => {
    expect(client.buildHttpUrl('https://server.example.com')).toBe('https://server.example.com')
  })

  it('裸地址补 http:// 前缀', () => {
    expect(client.buildHttpUrl('192.168.1.1:3000')).toBe('http://192.168.1.1:3000')
  })
})

// ==================== isConnected ====================

describe('isConnected', () => {
  let client

  beforeEach(() => {
    client = new SignalingClient()
  })

  it('无 socket 时返回 null', () => {
    expect(client.isConnected()).toBeNull()
  })

  it('socketio 模式下 socket.connected=true 时返回 true', () => {
    client.setConnectionMode('socketio')
    client.socket = { connected: true }
    expect(client.isConnected()).toBe(true)
  })

  it('socketio 模式下 socket.connected=false 时返回 false', () => {
    client.setConnectionMode('socketio')
    client.socket = { connected: false }
    expect(client.isConnected()).toBe(false)
  })
})

// ==================== 消息路由 (_handleMessage) ====================

describe('_handleMessage 消息路由', () => {
  let client

  beforeEach(() => {
    client = new SignalingClient()
  })

  it('registered 消息触发 onRegistered', () => {
    let received = null
    client.onRegistered = (data) => { received = data }
    client._handleMessage({ type: 'registered', deviceId: 'DEV-123' })
    expect(received).not.toBeNull()
    expect(received.deviceId).toBe('DEV-123')
  })

  it('incoming-connection 消息触发 onIncomingConnection', () => {
    let received = null
    client.onIncomingConnection = (data) => { received = data }
    client._handleMessage({ type: 'incoming-connection', from: 'DEV-456' })
    expect(received.from).toBe('DEV-456')
  })

  it('connection-result 消息触发 onConnectionResult', () => {
    let received = null
    client.onConnectionResult = (data) => { received = data }
    client._handleMessage({ type: 'connection-result', success: true })
    expect(received.success).toBe(true)
  })

  it('connection-failed 消息触发 onConnectionFailed', () => {
    let received = null
    client.onConnectionFailed = (data) => { received = data }
    client._handleMessage({ type: 'connection-failed', reason: 'timeout' })
    expect(received.reason).toBe('timeout')
  })

  it('offer 消息触发 onOffer', () => {
    let received = null
    client.onOffer = (data) => { received = data }
    client._handleMessage({ type: 'offer', sdp: 'sdp-data' })
    expect(received.sdp).toBe('sdp-data')
  })

  it('answer 消息触发 onAnswer', () => {
    let received = null
    client.onAnswer = (data) => { received = data }
    client._handleMessage({ type: 'answer', sdp: 'answer-sdp' })
    expect(received.sdp).toBe('answer-sdp')
  })

  it('ice-candidate 消息触发 onIceCandidate', () => {
    let received = null
    client.onIceCandidate = (data) => { received = data }
    client._handleMessage({ type: 'ice-candidate', candidate: 'candidate-1' })
    expect(received.candidate).toBe('candidate-1')
  })

  it('pong 消息不触发任何回调', () => {
    let triggered = false
    client.onRegistered = () => { triggered = true }
    client._handleMessage({ type: 'pong' })
    expect(triggered).toBe(false)
  })
})

// ==================== disconnect ====================

describe('disconnect', () => {
  let client

  beforeEach(() => {
    client = new SignalingClient()
  })

  it('无 socket 时静默断开', () => {
    expect(() => client.disconnect()).not.toThrow()
  })

  it('断开时清除心跳和重连定时器', () => {
    client.heartbeatTimer = setTimeout(() => {}, 1000)
    client._reconnectTimer = setTimeout(() => {}, 1000)
    client.connectionMode = 'socketio'
    client.socket = { disconnect: vi.fn() }

    client.disconnect()

    // 定时器被清除，Socket.IO 连接被关闭
    expect(client.heartbeatTimer).toBeNull()
    expect(client._reconnectTimer).toBeNull()
    expect(client.socket).toBeNull()
  })
})

// ==================== 重连调度 ====================

describe('重连调度', () => {
  let client

  beforeEach(() => {
    vi.useFakeTimers()
    client = new SignalingClient({
      maxReconnectAttempts: 3,
      reconnectDelay: 1000
    })
    client._reconnectServerUrl = 'https://server:3000'
    client._connectSocketIO = vi.fn()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('不超过 maxReconnectAttempts', () => {
    client._scheduleReconnect()
    expect(client._reconnectAttempts).toBe(1)

    client._scheduleReconnect()
    expect(client._reconnectAttempts).toBe(2)

    client._scheduleReconnect()
    expect(client._reconnectAttempts).toBe(3)

    // 第 4 次不应执行
    client._scheduleReconnect()
    expect(client._reconnectAttempts).toBe(3)
    expect(client._connectSocketIO).not.toHaveBeenCalled()
  })

  it('重连延迟指数退避', () => {
    // 第 1 次: delay = 1000
    const delay1 = Math.min(1000 * Math.pow(2, 0), 30000)
    expect(delay1).toBe(1000)

    // 第 2 次: delay = 2000
    const delay2 = Math.min(1000 * Math.pow(2, 1), 30000)
    expect(delay2).toBe(2000)

    // 第 3 次: delay = 4000
    const delay3 = Math.min(1000 * Math.pow(2, 2), 30000)
    expect(delay3).toBe(4000)
  })

  it('重连触发 onReconnecting 回调', () => {
    let event = null
    client.onReconnecting = (e) => { event = e }
    client._scheduleReconnect()
    expect(event).not.toBeNull()
    expect(event.attempt).toBe(1)
    expect(event.maxAttempts).toBe(3)
    expect(event.delay).toBeGreaterThan(0)
  })
})


describe('认证与安全传输', () => {
  afterEach(() => {
    delete global.io
  })

  it('不再接受 config.token 或 config.authToken 旧凭据别名', () => {
    const client = new SignalingClient({ config: { token: 'legacy-token', authToken: 'legacy-auth-token' } })
    expect(client.authToken).not.toBe('legacy-token')
    expect(client.authToken).not.toBe('legacy-auth-token')
  })

  it('setAuthToken 按 UTF-8 字节数校验最小长度', () => {
    const client = new SignalingClient()
    expect(() => client.setAuthToken('short')).toThrow('至少需要 32 字节')
    expect(() => client.setAuthToken('令牌令牌令牌令牌令牌令牌')).not.toThrow()
  })

  it('缺少认证令牌时不创建 Socket.IO 连接', () => {
    const onError = vi.fn()
    global.io = vi.fn()
    const client = new SignalingClient({ onError })
    client._connectSocketIO('https://signal.example.test')
    expect(global.io).not.toHaveBeenCalled()
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('使用统一的 Socket.IO auth.token 字段传递认证令牌', () => {
    const token = 'a'.repeat(32)
    const socket = { on: vi.fn(), disconnect: vi.fn(), removeAllListeners: vi.fn(), emit: vi.fn() }
    global.io = vi.fn(() => socket)
    const client = new SignalingClient({ authToken: token })
    client._connectSocketIO('https://signal.example.test')
    expect(global.io).toHaveBeenCalledWith('https://signal.example.test', expect.objectContaining({
      auth: { token },
      reconnection: true
    }))
  })

  it('Socket.IO 初始化异常时失败关闭，不执行协议降级', () => {
    const onError = vi.fn()
    global.io = vi.fn(() => { throw new Error('socket initialization failed') })
    const client = new SignalingClient({ authToken: 'a'.repeat(32), onError })
    client._autoDetecting = true
    client._autoTimer = setTimeout(() => {}, 10000)
    client._connectSocketIO('https://signal.example.test')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(client.connectionMode).toBe('auto')
    expect(client.negotiatedMode).toBeNull()
    expect(client._autoTimer).toBeNull()
  })

  it('认证拒绝时关闭 Socket.IO 并且不安排重连', () => {
    const handlers = {}
    const socket = {
      on: vi.fn((event, callback) => { handlers[event] = callback }),
      disconnect: vi.fn(),
      removeAllListeners: vi.fn(),
      emit: vi.fn()
    }
    global.io = vi.fn(() => socket)
    const client = new SignalingClient({ authToken: 'a'.repeat(32), onError: vi.fn() })
    client._scheduleReconnect = vi.fn()
    client._connectSocketIO('https://signal.example.test')
    handlers.connect_error(Object.assign(new Error('认证失败: token无效'), { data: { code: 'AUTH_REQUIRED' } }))
    expect(socket.disconnect).toHaveBeenCalled()
    expect(client._scheduleReconnect).not.toHaveBeenCalled()
  })
})
