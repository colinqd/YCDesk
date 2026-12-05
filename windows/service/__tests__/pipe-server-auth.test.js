import { describe, it, expect } from 'vitest'
import net from 'net'

const PipeServer = require('../../../service/pipe-server')
const pipeAuth = require('../../../service/pipe-auth')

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
    const token = 'ycdesk-service-pipe-integration-token-0123456789'
    const pipePath = `\\\\.\\pipe\\YCDeskPipeAuthInvalid-${process.pid}-${Date.now()}`
    const server = new PipeServer({ pipePath, authToken: token, logger: { info() {}, warn() {}, error() {} } })
    let client

    try {
      await server.start()
      client = net.createConnection(pipePath)
      const challenge = await waitForBytes(client, 4 + pipeAuth.NONCE_BYTES)
      expect(challenge.subarray(0, 4).toString('ascii')).toBe('YCHL')
      client.write(Buffer.concat([Buffer.from('YCAU'), Buffer.alloc(pipeAuth.PROOF_BYTES)]))
      await new Promise((resolve, reject) => {
        client.once('close', resolve)
        client.once('error', reject)
      })
      expect(server.hasElectronConnection()).toBe(false)
    } finally {
      if (client) client.destroy()
      server.stop()
    }
  })

  it.skipIf(process.platform !== 'win32')('accepts a client with a valid HMAC proof', async () => {
    const token = 'ycdesk-service-pipe-integration-token-0123456789'
    const pipePath = `\\\\.\\pipe\\YCDeskPipeAuthValid-${process.pid}-${Date.now()}`
    const server = new PipeServer({ pipePath, authToken: token, logger: { info() {}, warn() {}, error() {} } })
    let client

    try {
      await server.start()
      client = net.createConnection(pipePath)
      const challenge = await waitForBytes(client, 4 + pipeAuth.NONCE_BYTES)
      expect(challenge.subarray(0, 4).toString('ascii')).toBe('YCHL')
      const proof = pipeAuth.createProof(token, challenge.subarray(4))
      client.write(Buffer.concat([Buffer.from('YCAU'), proof]))
      proof.fill(0)
      const ack = await waitForBytes(client, 4)
      expect(ack.toString('ascii')).toBe('YCAK')
      expect(server.hasElectronConnection()).toBe(true)
    } finally {
      if (client) client.destroy()
      server.stop()
    }
  })
})
