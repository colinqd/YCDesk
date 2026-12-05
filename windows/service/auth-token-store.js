const fs = require('fs')
const path = require('path').win32
const { execFileSync } = require('child_process')
const { SHARED_DATA_DIRECTORY, assertSharedDataDirectory } = require('./service-data-store')

const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const powershellPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const AUTH_TOKEN_FILE = path.join(SHARED_DATA_DIRECTORY, 'service-auth.dat')
const PIPE_AUTH_FILE = path.join(SHARED_DATA_DIRECTORY, 'service-pipe-auth.dat')
const MAX_TOKEN_BYTES = 4096
const PIPE_SECRET_BYTES = 32

function validateTokenBytes(tokenBytes) {
  if (!Buffer.isBuffer(tokenBytes) || tokenBytes.length < 32 || tokenBytes.length > MAX_TOKEN_BYTES) {
    return false
  }
  if (tokenBytes.includes(0)) return false
  const token = tokenBytes.toString('utf8')
  return Buffer.from(token, 'utf8').equals(tokenBytes)
}

function loadProtectedBytes(filePath, options = {}) {
  const runExecFileSync = options.runExecFileSync || execFileSync
  let encrypted = null
  try {
    if (!options.filePath) assertSharedDataDirectory()
    const stats = fs.lstatSync(filePath)
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size < 32 || stats.size > 64 * 1024) {
      return null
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
      "  $stdout = [Console]::OpenStandardOutput()",
      "  $stdout.Write($plain, 0, $plain.Length)",
      "  $stdout.Flush()",
      "} finally {",
      "  [Array]::Clear($cipher, 0, $cipher.Length)",
      "  if ($plain) { [Array]::Clear($plain, 0, $plain.Length) }",
      "}"
    ].join("\n")
    const plaintext = runExecFileSync(powershellPath, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script
    ], {
      input: encrypted.toString('base64'),
      encoding: null,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
      maxBuffer: 16 * 1024
    })
    return Buffer.isBuffer(plaintext) ? plaintext : null
  } catch (error) {
    return null
  } finally {
    if (encrypted) encrypted.fill(0)
  }
}

function loadAuthToken(options = {}) {
  const filePath = options.filePath || AUTH_TOKEN_FILE
  const plaintext = loadProtectedBytes(filePath, options)
  if (!plaintext) return null
  try {
    if (!validateTokenBytes(plaintext)) return null
    return plaintext.toString('utf8')
  } finally {
    plaintext.fill(0)
  }
}

function loadPipeSecret(options = {}) {
  const filePath = options.filePath || PIPE_AUTH_FILE
  const plaintext = loadProtectedBytes(filePath, options)
  if (!plaintext) return null
  if (plaintext.length !== PIPE_SECRET_BYTES) {
    plaintext.fill(0)
    return null
  }
  return plaintext
}

module.exports = {
  AUTH_TOKEN_FILE,
  PIPE_AUTH_FILE,
  MAX_TOKEN_BYTES,
  PIPE_SECRET_BYTES,
  validateTokenBytes,
  loadProtectedBytes,
  loadAuthToken,
  loadPipeSecret
}
