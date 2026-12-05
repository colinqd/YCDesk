import { describe, it, expect } from 'vitest'
const pipeAuth = require('../../../service/pipe-auth')

describe('YCDesk service pipe HMAC authentication', () => {
  it('accepts a valid challenge proof for the provisioned token', () => {
    const token = Buffer.alloc(32, 0x3a)
    const nonce = Buffer.alloc(pipeAuth.NONCE_BYTES, 0x5a)
    const proof = pipeAuth.createProof(token, nonce)
    expect(proof).toHaveLength(pipeAuth.PROOF_BYTES)
    expect(pipeAuth.verifyProof(token, nonce, proof)).toBe(true)
    proof.fill(0)
  })

  it('rejects a proof from a different token or nonce', () => {
    const token = 'ycdesk-service-pipe-test-token-0123456789abcdef'
    const nonce = Buffer.alloc(pipeAuth.NONCE_BYTES, 0x5a)
    const otherNonce = Buffer.alloc(pipeAuth.NONCE_BYTES, 0x5b)
    const proof = pipeAuth.createProof(token, nonce)
    expect(pipeAuth.verifyProof(token + '-other', nonce, proof)).toBe(false)
    expect(pipeAuth.verifyProof(token, otherNonce, proof)).toBe(false)
    proof.fill(0)
  })

  it('rejects malformed token, nonce, and proof sizes', () => {
    expect(() => pipeAuth.createProof(Buffer.alloc(8), Buffer.alloc(pipeAuth.NONCE_BYTES))).toThrow('service_pipe_auth_key_invalid')
    expect(() => pipeAuth.createProof(Buffer.alloc(32, 0x3a), Buffer.alloc(8))).toThrow('service_pipe_auth_nonce_invalid')
    expect(pipeAuth.verifyProof(Buffer.alloc(32, 0x3a), Buffer.alloc(pipeAuth.NONCE_BYTES), Buffer.alloc(8))).toBe(false)
  })
})
