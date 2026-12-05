const crypto = require('crypto')

const AUTH_DOMAIN = Buffer.from('YCDeskServiceControlAuthV1\\0', 'utf8')
const NONCE_BYTES = 32
const PROOF_BYTES = 32
const MIN_TOKEN_BYTES = 32

function createProof(key, nonce) {
  const keyBytes = Buffer.isBuffer(key) ? key : (typeof key === 'string' ? Buffer.from(key, 'utf8') : null)
  if (!keyBytes || keyBytes.length < MIN_TOKEN_BYTES) {
    throw new Error('service_pipe_auth_key_invalid')
  }
  if (!Buffer.isBuffer(nonce) || nonce.length !== NONCE_BYTES) {
    throw new Error('service_pipe_auth_nonce_invalid')
  }
  return crypto.createHmac('sha256', keyBytes)
    .update(AUTH_DOMAIN)
    .update(nonce)
    .digest()
}

function verifyProof(key, nonce, proof) {
  if (!Buffer.isBuffer(proof) || proof.length !== PROOF_BYTES) return false
  let expected
  try {
    expected = createProof(key, nonce)
    return crypto.timingSafeEqual(expected, proof)
  } catch (error) {
    return false
  } finally {
    if (expected) expected.fill(0)
  }
}

module.exports = { NONCE_BYTES, PROOF_BYTES, createProof, verifyProof }
