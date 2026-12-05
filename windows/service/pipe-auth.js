const crypto = require('crypto')

const AUTH_DOMAIN = Buffer.from('YCDeskServiceControlAuthV1\\0', 'utf8')
const NONCE_BYTES = 32
const PROOF_BYTES = 32
const MIN_TOKEN_BYTES = 32

function createProof(token, nonce) {
  if (typeof token !== 'string' || Buffer.byteLength(token, 'utf8') < MIN_TOKEN_BYTES) {
    throw new Error('service_pipe_auth_token_invalid')
  }
  if (!Buffer.isBuffer(nonce) || nonce.length !== NONCE_BYTES) {
    throw new Error('service_pipe_auth_nonce_invalid')
  }
  return crypto.createHmac('sha256', Buffer.from(token, 'utf8'))
    .update(AUTH_DOMAIN)
    .update(nonce)
    .digest()
}

function verifyProof(token, nonce, proof) {
  if (!Buffer.isBuffer(proof) || proof.length !== PROOF_BYTES) return false
  let expected
  try {
    expected = createProof(token, nonce)
    return crypto.timingSafeEqual(expected, proof)
  } catch (error) {
    return false
  } finally {
    if (expected) expected.fill(0)
  }
}

module.exports = { NONCE_BYTES, PROOF_BYTES, createProof, verifyProof }
