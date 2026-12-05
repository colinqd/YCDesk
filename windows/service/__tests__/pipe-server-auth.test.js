import { describe, it, expect } from 'vitest'
import net from 'net'

const PipeServer = require('../pipe-server')
const pipeAuth = require('../pipe-auth')

function waitForBytes(socket, length) {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0)
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      if (buffer.length < length) return
      socket.removeListener('data', onData)
      const result = buffer.subarray(0, length)
      const remaining = buffer.subarray(length)
      if (remaining.length > 0) socket.unshift(remaining)
      resolve(result)
    }
    socket.on('data', onData)
    socket.once('error', reject)
  })
}

describe('YCDesk service control pipe authentication', () => {
  it.skipIf(process.platform !== 'win32')('rejects a client with an invalid HMAC proof', async () => {
    const authKey = Buffer.alloc(32, 0x6a)
    const pipePath = `\\\\.\\pipe\\YCDeskPipeAuthInvalid-${process.pid}-${Date.now()}`
    const server = new PipeServer({ pipePath, authKey, logger: { info() {}, warn() {}, error() {} } })
    let client

    try {
      await server.start()
      client = net.createConnection(pipePath)
      const challenge = await waitForBytes(client, 4 + pipeAuth.NONCE_BYTES)
      expect(challenge.subarray(0, 4).toString('ascii')).toBe('YCHL')
      client.write(Buffer.concat([Buffer.from('YCAU'), Buffer.alloc(pipeAuth.PROOF_BYTES)]))
      await new Promise((resolve) => {
        client.once('close', resolve)
        client.once('error', resolve)
      })
      expect(server.hasElectronConnection()).toBe(false)
    } finally {
      if (client) client.destroy()
      server.stop()
      authKey.fill(0)
    }
  })

  it.skipIf(process.platform !== 'win32')('accepts a client with a valid HMAC proof', async () => {
    const authKey = Buffer.alloc(32, 0x6a)
    const pipePath = `\\\\.\\pipe\\YCDeskPipeAuthValid-${process.pid}-${Date.now()}`
    const server = new PipeServer({ pipePath, authKey, logger: { info() {}, warn() {}, error() {} } })
    let client

    try {
      await server.start()
      client = net.createConnection(pipePath)
      const challenge = await waitForBytes(client, 4 + pipeAuth.NONCE_BYTES)
      expect(challenge.subarray(0, 4).toString('ascii')).toBe('YCHL')
      const proof = pipeAuth.createProof(authKey, challenge.subarray(4))
      client.write(Buffer.concat([Buffer.from('YCAU'), proof]))
      proof.fill(0)
      const ack = await waitForBytes(client, 4)
      expect(ack.toString('ascii')).toBe('YCAK')
      expect(server.hasElectronConnection()).toBe(true)
    } finally {
      if (client) client.destroy()
      server.stop()
      authKey.fill(0)
    }
  })

  it('bounds unauthenticated connections separately from authenticated clients', () => {
    const authKey = Buffer.alloc(32, 0x6a)
    const server = new PipeServer({ authKey, logger: { info() {}, warn() {}, error() {} } })

    class FakeClient extends (require('events').EventEmitter) {
      constructor() {
        super()
        this.destroyed = false
        this.writable = true
        this.writes = []
      }

      write(data) {
        this.writes.push(Buffer.from(data))
        return true
      }

      destroy() {
        if (this.destroyed) return
        this.destroyed = true
        this.writable = false
        this.emit('close')
      }
    }

    const first = new FakeClient()
    const second = new FakeClient()
    const rejected = new FakeClient()
    const replacement = new FakeClient()

    try {
      server._handleClient(first)
      server._handleClient(second)
      expect(server._pendingAuthClients.size).toBe(2)

      server._handleClient(rejected)
      expect(rejected.destroyed).toBe(true)
      expect(server._pendingAuthClients.size).toBe(2)

      first.destroy()
      server._handleClient(replacement)
      expect(server._pendingAuthClients.size).toBe(2)
      expect(server._clients.has(replacement)).toBe(true)
    } finally {
      server.stop()
      authKey.fill(0)
    }
  })

  it('enforces the authenticated-client cap when pending clients complete authentication', () => {
    const authKey = Buffer.alloc(32, 0x6a)
    const server = new PipeServer({ authKey, logger: { info() {}, warn() {}, error() {} } })

    class FakeClient extends (require('events').EventEmitter) {
      constructor() {
        super()
        this.destroyed = false
        this.writable = true
        this.writes = []
      }

      write(data) {
        this.writes.push(Buffer.from(data))
        return true
      }

      destroy() {
        if (this.destroyed) return
        this.destroyed = true
        this.writable = false
        this.emit('close')
      }
    }

    const alreadyAuthorized = Array.from({ length: 7 }, () => new FakeClient())
    const firstPending = new FakeClient()
    const secondPending = new FakeClient()

    try {
      for (const client of alreadyAuthorized) server._authorizedClients.add(client)
      server._handleClient(firstPending)
      server._handleClient(secondPending)
      expect(server._pendingAuthClients.size).toBe(2)

      const authenticate = (client) => {
        const challenge = client.writes[0]
        const proof = pipeAuth.createProof(authKey, challenge.subarray(4))
        client.emit('data', Buffer.concat([Buffer.from('YCAU'), proof]))
        proof.fill(0)
      }

      authenticate(firstPending)
      expect(server._authorizedClients.size).toBe(8)
      expect(firstPending.destroyed).toBe(false)

      authenticate(secondPending)
      expect(secondPending.destroyed).toBe(true)
      expect(server._authorizedClients.size).toBe(8)
      expect(server._pendingAuthClients.size).toBe(0)
    } finally {
      server.stop()
      authKey.fill(0)
    }
  })

})
