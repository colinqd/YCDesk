const fs = require('fs')
const path = require('path').win32
const { execFileSync } = require('child_process')
const { SHARED_DATA_DIRECTORY, assertSharedDataDirectory } = require('./service-data-store')

const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const powershellPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const AUTH_TOKEN_FILE = path.join(SHARED_DATA_DIRECTORY, 'service-auth.dat')
const MAX_TOKEN_BYTES = 4096

function validateTokenBytes(tokenBytes) {
  if (!Buffer.isBuffer(tokenBytes) || tokenBytes.length < 32 || tokenBytes.length > MAX_TOKEN_BYTES) {
    return false
  }
  if (tokenBytes.includes(0)) return false
  const token = tokenBytes.toString('utf8')
  return Buffer.from(token, 'utf8').equals(tokenBytes)
}

function loadAuthToken(options = {}) {
  const filePath = options.filePath || AUTH_TOKEN_FILE
  const runExecFileSync = options.runExecFileSync || execFileSync
  let encrypted = null
  let plaintext = null
  try {
    if (!options.filePath) assertSharedDataDirectory()
    const stats = fs.lstatSync(filePath)
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size < 32 || stats.size > 64 * 1024) {
      throw new Error('service_auth_file_invalid')
    }
    encrypted = fs.readFileSync(filePath)
    const script = [
      "$ErrorActionPreference = 'Stop'",
      "Add-Type -AssemblyName System.Security",
      "$encoded = [Console]::In.ReadToEnd()",
      "$cipher = [Convert]::FromBase64String($encoded)",
      "$plain = $null",
      "try {",
      "  $plain = [System.Security.Cryptography.ProtectedData]::Unprotect($cipher, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)",
      "  [Console]::Out.Write([Convert]::ToBase64String($plain))",
      "} finally {",
      "  [Array]::Clear($cipher, 0, $cipher.Length)",
      "  if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }",
      "}"
    ].join("\n")
    const encoded = runExecFileSync(powershellPath, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script
    ], {
      input: encrypted.toString('base64'),
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024
    }).trim()
    if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
      throw new Error('service_auth_decryption_invalid')
    }
    plaintext = Buffer.from(encoded, 'base64')
    if (!validateTokenBytes(plaintext)) {
      throw new Error('service_auth_token_invalid')
    }
    return plaintext.toString('utf8')
  } catch (error) {
    return null
  } finally {
    if (encrypted) encrypted.fill(0)
    if (plaintext) plaintext.fill(0)
  }
}

module.exports = {
  AUTH_TOKEN_FILE,
  MAX_TOKEN_BYTES,
  validateTokenBytes,
  loadAuthToken
}
