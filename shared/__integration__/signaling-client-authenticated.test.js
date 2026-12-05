/**
 * YCDesk - Authenticated Socket.IO signaling integration tests
 *
 * These tests exercise the real signaling server and the supported authenticated
 * Socket.IO transport. Raw, unauthenticated WebSocket signaling is intentionally
 * not used by the client.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const SignalingServer = require('../../server-gui/server/server-module.js')
const { io } = require('socket.io-client')
const SignalingClient = require('../signaling-client.js')

const AUTH_TOKEN = 'ycdesk-integration-token-0123456789abcdef'

function waitFor(predicate, timeoutMs = 5000) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    const poll = () => {
      if (predicate()) return resolve()
      if (Date.now() >= deadline) return reject(new Error('Timed out waiting for signaling event'))
      setTimeout(poll, 20)
    }
    poll()
  })
}

function connectRawSocket(url, options) {
  const socket = io(url, { ...options, reconnection: false, timeout: 2000 })
  return new Promise((resolve) => {
    socket.once('connect', () => resolve({ socket, connected: true }))
    socket.once('connect_error', (error) => resolve({ socket, error }))
  })
}

describe('Authenticated Socket.IO signaling integration', () => {
  let server
  let serverUrl
  let clients

  beforeEach(async () => {
    clients = []
    global.io = io
    server = new SignalingServer({
      port: 0,
      noHttps: true,
      authToken: AUTH_TOKEN,
      onLog: () => {}
    })
    expect(server.start()).toBe(true)
    await new Promise((resolve, reject) => {
      server.server.once('listening', resolve)
      server.server.once('error', reject)
    })
    serverUrl = 'http://127.0.0.1:' + server.server.address().port
  })

  afterEach(async () => {
    for (const client of clients) client.disconnect()
    if (server?.cleanupInterval) {
      clearInterval(server.cleanupInterval)
      server.cleanupInterval = null
    }
    if (server?.io) {
      await new Promise((resolve) => server.io.close(resolve))
      server.io = null
      server.server = null
      server.isRunning = false
    }
    delete global.io
  })

  function createClient(options = {}) {
    const client = new SignalingClient({ authToken: AUTH_TOKEN, ...options })
    clients.push(client)
    return client
  }

  it('rejects missing, invalid, and query-string credentials at the handshake', async () => {
    const attempts = [
      {},
      { auth: { token: 'x'.repeat(32) } },
      { query: { token: AUTH_TOKEN } }
    ]

    for (const options of attempts) {
      const result = await connectRawSocket(serverUrl, options)
      expect(result.connected).toBeFalsy()
      expect(result.error?.data?.code).toBe('AUTH_REQUIRED')
      result.socket.disconnect()
    }

    expect(server.devices.size).toBe(0)
  })

  it('authenticates a client with authToken and registers its device', async () => {
    const onRegistered = vi.fn()
    const client = createClient({ onRegistered })
    client.setDeviceId('CLIENT01')
    client.connect(serverUrl)

    await waitFor(() => onRegistered.mock.calls.length === 1)

    expect(client.isConnected()).toBe(true)
    expect(onRegistered).toHaveBeenCalledWith(expect.objectContaining({ deviceId: 'CLIENT01' }))
    expect(server.devices.has('CLIENT01')).toBe(true)
  })

  it('relays a connection request only after both clients authenticate', async () => {
    const aliceRegistered = vi.fn()
    const bobRegistered = vi.fn()
    const incoming = vi.fn()
    const alice = createClient({ onRegistered: aliceRegistered })
    const bob = createClient({ onRegistered: bobRegistered, onIncomingConnection: incoming })

    alice.setDeviceId('ALICE01')
    bob.setDeviceId('BOB0001')
    alice.connect(serverUrl)
    bob.connect(serverUrl)

    await waitFor(() => aliceRegistered.mock.calls.length === 1 && bobRegistered.mock.calls.length === 1)
    alice.send('connect-request', { toDeviceId: 'BOB0001' })

    await waitFor(() => incoming.mock.calls.length === 1)
    expect(incoming).toHaveBeenCalledWith(expect.objectContaining({ fromDeviceId: 'ALICE01' }))
  })

  it('stops retrying after the server rejects an invalid shared token', async () => {
    const onError = vi.fn()
    const client = createClient({ authToken: 'z'.repeat(32), onError, autoReconnect: true })
    client.setDeviceId('INVALID1')
    client.connect(serverUrl)

    await waitFor(() => onError.mock.calls.length > 0)
    expect(onError.mock.calls[0][0]?.data?.code).toBe('AUTH_REQUIRED')
    expect(client.socket).toBeNull()

    await new Promise((resolve) => setTimeout(resolve, 150))
    expect(onError).toHaveBeenCalledTimes(1)
    expect(server.devices.has('INVALID1')).toBe(false)
  })
  
  it('rejects invalid and duplicate device registrations without replacing the active device', async () => {
    const first = io(serverUrl, { auth: { token: AUTH_TOKEN }, reconnection: false, timeout: 2000 })
    const second = io(serverUrl, { auth: { token: AUTH_TOKEN }, reconnection: false, timeout: 2000 })
    clients.push(first, second)
    await Promise.all([
      new Promise((resolve, reject) => { first.once('connect', resolve); first.once('connect_error', reject) }),
      new Promise((resolve, reject) => { second.once('connect', resolve); second.once('connect_error', reject) })
    ])

    const invalidRegistration = new Promise(resolve => first.once('register-error', resolve))
    first.emit('register', { deviceId: '' })
    expect((await invalidRegistration).message).toMatch(/无效/)

    const firstRegistered = new Promise(resolve => first.once('registered', resolve))
    first.emit('register', { deviceId: 'DUPLICATE01' })
    await firstRegistered
    const originalSocketId = server.devices.get('DUPLICATE01').socketId

    const duplicateRegistration = new Promise(resolve => second.once('register-error', resolve))
    second.emit('register', { deviceId: 'DUPLICATE01' })
    expect((await duplicateRegistration).message).toMatch(/已在线/)
    expect(server.devices.get('DUPLICATE01').socketId).toBe(originalSocketId)
  })

  it('rejects signaling requests from unregistered clients and spoofed sender identities', async () => {
    const client = io(serverUrl, { auth: { token: AUTH_TOKEN }, reconnection: false, timeout: 2000 })
    clients.push(client)
    await new Promise((resolve, reject) => { client.once('connect', resolve); client.once('connect_error', reject) })

    const unregisteredFailure = new Promise(resolve => client.once('connection-failed', resolve))
    client.emit('connect-request', { toDeviceId: 'TARGET01' })
    expect((await unregisteredFailure).reason).toBe('not-registered')

    const registered = new Promise(resolve => client.once('registered', resolve))
    client.emit('register', { deviceId: 'SENDER01' })
    await registered

    const spoofedFailure = new Promise(resolve => client.once('connection-failed', resolve))
    client.emit('connect-request', { toDeviceId: 'TARGET01', fromDeviceId: 'VICTIM01' })
    expect((await spoofedFailure).reason).toBe('unauthorized-sender')
    expect(server.sessions.size).toBe(0)
  })

  it('allows only the target device to accept a pending connection request', async () => {
    const createAuthenticatedSocket = async () => {
      const socket = io(serverUrl, { auth: { token: AUTH_TOKEN }, reconnection: false, timeout: 2000 })
      clients.push(socket)
      await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('connect_error', reject) })
      return socket
    }
    const sender = await createAuthenticatedSocket()
    const target = await createAuthenticatedSocket()
    const unrelated = await createAuthenticatedSocket()

    const register = (socket, deviceId) => new Promise(resolve => {
      socket.once('registered', resolve)
      socket.emit('register', { deviceId })
    })
    await Promise.all([
      register(sender, 'SENDER02'),
      register(target, 'TARGET02'),
      register(unrelated, 'OTHER002')
    ])

    const incomingPromise = new Promise(resolve => target.once('incoming-connection', resolve))
    const resultPromise = new Promise(resolve => sender.once('connection-result', resolve))
    sender.emit('connect-request', { toDeviceId: 'TARGET02' })
    const incoming = await incomingPromise

    unrelated.emit('connection-response', { sessionId: incoming.sessionId, accepted: true })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(server.sessions.get(incoming.sessionId).status).toBe('pending')

    target.emit('connection-response', { sessionId: incoming.sessionId, accepted: true })
    const result = await resultPromise
    expect(result).toEqual(expect.objectContaining({
      accepted: true,
      sessionId: incoming.sessionId,
      fromDeviceId: 'SENDER02',
      toDeviceId: 'TARGET02'
    }))
    expect(server.sessions.get(incoming.sessionId).status).toBe('accepted')
  })

  it('removes a registered device and its pending sessions when its socket disconnects', async () => {
    const sender = io(serverUrl, { auth: { token: AUTH_TOKEN }, reconnection: false, timeout: 2000 })
    const target = io(serverUrl, { auth: { token: AUTH_TOKEN }, reconnection: false, timeout: 2000 })
    clients.push(sender, target)
    await Promise.all([
      new Promise((resolve, reject) => { sender.once('connect', resolve); sender.once('connect_error', reject) }),
      new Promise((resolve, reject) => { target.once('connect', resolve); target.once('connect_error', reject) })
    ])
    const register = (socket, deviceId) => new Promise(resolve => {
      socket.once('registered', resolve)
      socket.emit('register', { deviceId })
    })
    await Promise.all([register(sender, 'CLEANUP01'), register(target, 'CLEANUP02')])

    const incomingPromise = new Promise(resolve => target.once('incoming-connection', resolve))
    sender.emit('connect-request', { toDeviceId: 'CLEANUP02' })
    const incoming = await incomingPromise
    expect(server.sessions.has(incoming.sessionId)).toBe(true)

    target.disconnect()
    await waitFor(() => !server.devices.has('CLEANUP02') && !server.sessions.has(incoming.sessionId))
    expect(server.devices.has('CLEANUP01')).toBe(true)
  })

})
