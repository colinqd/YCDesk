const fs = require('fs')
const path = require('path').win32
const crypto = require('crypto')
const { execFileSync } = require('child_process')

const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const systemDriveRoot = path.parse(systemRoot).root
const canonicalProgramData = path.join(systemDriveRoot, 'ProgramData')
const configuredProgramData = process.env.ProgramData
const SHARED_DATA_DIRECTORY = path.join(canonicalProgramData, 'YCDesk')
const SYSTEM_ROOT = systemRoot
const icaclsPath = path.join(SYSTEM_ROOT, 'System32', 'icacls.exe')
const whoamiPath = path.join(SYSTEM_ROOT, 'System32', 'whoami.exe')
const MANAGED_FILES = ['device-id', 'auto-connect.json', 'service-auth.dat', 'service-pipe-auth.dat', 'service-daemon.log']
let sharedDataReady = false

function assertCanonicalProgramData() {
  if (configuredProgramData &&
      path.resolve(configuredProgramData).toLowerCase() !== path.resolve(canonicalProgramData).toLowerCase()) {
    throw new Error('ycdesk_programdata_path_mismatch')
  }
}

function assertSharedDataDirectory() {
  assertCanonicalProgramData()
  const stats = fs.lstatSync(SHARED_DATA_DIRECTORY)
  if (!stats.isDirectory() || stats.isSymbolicLink()) {
    throw new Error('ycdesk_shared_data_directory_not_regular')
  }
}

function getCurrentUserSid(runExecFileSync = execFileSync) {
  const output = runExecFileSync(whoamiPath, ['/user', '/fo', 'csv', '/nh'], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024
  })
  const match = output.match(/"(S-1-5-[0-9-]+)"/)
  if (!match) throw new Error('ycdesk_current_user_sid_unavailable')
  return match[1]
}

function runIcacls(targetPath, args, runExecFileSync = execFileSync) {
  try {
    runExecFileSync(icaclsPath, [targetPath, ...args], {
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024
    })
  } catch (error) {
    const detail = Buffer.isBuffer(error.stderr)
      ? error.stderr.toString('utf8')
      : String(error.stderr || error.message || '')
    throw new Error(`ycdesk_data_acl_failed: ${detail.slice(0, 1000)}`)
  }
}

function applyExactAcl(targetPath, currentUserSid, isDirectory, runExecFileSync = execFileSync) {
  if (!/^S-1-5-[0-9-]+$/.test(currentUserSid)) {
    throw new Error('ycdesk_data_acl_identity_invalid')
  }
  const inheritedRights = isDirectory ? '(OI)(CI)F' : 'F'
  runIcacls(targetPath, ['/reset'], runExecFileSync)
  runIcacls(targetPath, ['/inheritance:r'], runExecFileSync)
  runIcacls(targetPath, [
    '/grant:r',
    `*${currentUserSid}:${inheritedRights}`,
    `*S-1-5-18:${inheritedRights}`,
    `*S-1-5-32-544:${inheritedRights}`
  ], runExecFileSync)
  runIcacls(targetPath, ['/verify'], runExecFileSync)
}

function ensureSharedDataDirectory(options = {}) {
  if (process.platform !== 'win32' && options.allowNonWindows !== true) {
    throw new Error('ycdesk_shared_data_store_windows_only')
  }
  assertCanonicalProgramData()
  if (sharedDataReady && fs.existsSync(SHARED_DATA_DIRECTORY)) {
    const cachedStats = fs.lstatSync(SHARED_DATA_DIRECTORY)
    if (!cachedStats.isDirectory() || cachedStats.isSymbolicLink()) {
      throw new Error('ycdesk_shared_data_directory_not_regular')
    }
    return SHARED_DATA_DIRECTORY
  }
  fs.mkdirSync(SHARED_DATA_DIRECTORY, { recursive: true })
  const dirStats = fs.lstatSync(SHARED_DATA_DIRECTORY)
  if (!dirStats.isDirectory() || dirStats.isSymbolicLink()) {
    throw new Error('ycdesk_shared_data_directory_not_regular')
  }

  const sid = options.currentUserSid || getCurrentUserSid(options.runExecFileSync)
  if (sid === 'S-1-5-18') throw new Error('ycdesk_interactive_user_sid_required')
  applyExactAcl(SHARED_DATA_DIRECTORY, sid, true, options.runExecFileSync)

  for (const name of MANAGED_FILES) {
    const filePath = path.join(SHARED_DATA_DIRECTORY, name)
    if (!fs.existsSync(filePath)) continue
    const stats = fs.lstatSync(filePath)
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new Error('ycdesk_shared_data_file_not_regular')
    }
  }
  sharedDataReady = true
  return SHARED_DATA_DIRECTORY
}

function readText(name, options = {}) {
  if (path.basename(name) !== name) throw new Error('ycdesk_shared_data_name_invalid')
  assertSharedDataDirectory()
  const filePath = path.join(SHARED_DATA_DIRECTORY, name)
  try {
    const stats = fs.lstatSync(filePath)
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > 64 * 1024) {
      throw new Error('ycdesk_shared_data_file_invalid')
    }
    return fs.readFileSync(filePath, 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT' && options.missingAsNull !== false) return null
    throw error
  }
}

function writeTextAtomic(name, value) {
  if (path.basename(name) !== name || typeof value !== 'string') {
    throw new Error('ycdesk_shared_data_write_invalid')
  }
  const directory = ensureSharedDataDirectory()
  const filePath = path.join(directory, name)
  const tempPath = path.join(directory, `${name}.tmp.${process.pid}.${crypto.randomBytes(8).toString('hex')}`)
  let fd = null
  try {
    fd = fs.openSync(tempPath, 'wx', 0o600)
    fs.writeFileSync(fd, value, 'utf8')
    fs.fsyncSync(fd)
    fs.closeSync(fd)
    fd = null
    // Replace the destination in one rename operation. Never unlink first:
    // a delete-then-rename sequence exposes a missing-file window and can
    // leave privileged readers observing an incomplete update.
    fs.renameSync(tempPath, filePath)
    return true
  } catch (error) {
    if (fd !== null) {
      try { fs.closeSync(fd) } catch (_) {}
    }
    try { if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath) } catch (_) {}
    throw error
  }
}

function appendLogLine(line) {
  assertSharedDataDirectory()
  const logPath = path.join(SHARED_DATA_DIRECTORY, 'service-daemon.log')
  if (fs.existsSync(logPath)) {
    const stats = fs.lstatSync(logPath)
    if (!stats.isFile() || stats.isSymbolicLink()) throw new Error('ycdesk_service_log_not_regular')
  }
  fs.appendFileSync(logPath, line, 'utf8')
}

module.exports = {
  SHARED_DATA_DIRECTORY,
  MANAGED_FILES,
  getCurrentUserSid,
  applyExactAcl,
  ensureSharedDataDirectory,
  assertSharedDataDirectory,
  readText,
  writeTextAtomic,
  appendLogLine
}
