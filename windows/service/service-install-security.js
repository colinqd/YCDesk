const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const regPath = path.join(systemRoot, 'System32', 'reg.exe')
const REGISTRY_KEY = 'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion'
const REQUIRED_SERVICE_FILES = [
  'service-daemon.js',
  'elevate-cli.js',
  'service-data-store.js',
  'auth-token-store.js',
  'pipe-auth.js',
  'service-install-security.js',
  'Provision-AuthToken.ps1'
]

function queryRegistryString(valueName, runExecFileSync = execFileSync) {
  const output = runExecFileSync(regPath, ['query', REGISTRY_KEY, '/v', valueName], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024
  })
  const escapedName = valueName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = output.match(new RegExp('^\\s*' + escapedName + '\\s+REG_SZ\\s+(.+)
  if (!match) throw new Error('ycdesk_program_files_registry_value_missing')
  return path.resolve(match[1].trim())
}

function getTrustedProgramFilesRoots(options = {}) {
  if (options.programFilesRoots) return options.programFilesRoots.map(root => path.resolve(root))
  const roots = [queryRegistryString('ProgramFilesDir', options.runExecFileSync)]
  try {
    roots.push(queryRegistryString('ProgramFilesDir (x86)', options.runExecFileSync))
  } catch (error) {}
  return [...new Set(roots.map(root => path.resolve(root)))]
}

function isInsideRoot(rootPath, candidatePath) {
  const rootReal = fs.realpathSync(rootPath)
  const candidateReal = fs.realpathSync(candidatePath)
  const relative = path.relative(rootReal, candidateReal)
  return relative !== '' &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
}

function assertTrustedServiceAppDirectory(serviceAppDirectory, options = {}) {
  const roots = getTrustedProgramFilesRoots(options)
  const appStats = fs.lstatSync(serviceAppDirectory)
  if (!appStats.isDirectory() || appStats.isSymbolicLink()) {
    throw new Error('ycdesk_service_app_directory_not_regular')
  }
  if (!roots.some(root => isInsideRoot(root, serviceAppDirectory))) {
    throw new Error('ycdesk_service_app_not_in_machine_program_files')
  }

  for (const name of REQUIRED_SERVICE_FILES) {
    const filePath = path.join(serviceAppDirectory, name)
    const stats = fs.lstatSync(filePath)
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new Error('ycdesk_service_component_not_regular')
    }
    if (!roots.some(root => isInsideRoot(root, filePath))) {
      throw new Error('ycdesk_service_component_outside_program_files')
    }
  }

  const nodeWindowsPath = path.join(serviceAppDirectory, 'node_modules', 'node-windows')
  const nodeWindowsStats = fs.lstatSync(nodeWindowsPath)
  if (!nodeWindowsStats.isDirectory() || nodeWindowsStats.isSymbolicLink() ||
      !roots.some(root => isInsideRoot(root, nodeWindowsPath))) {
    throw new Error('ycdesk_node_windows_not_machine_protected')
  }

  return fs.realpathSync(serviceAppDirectory)
}

function findTrustedNodeExe(options = {}) {
  const roots = getTrustedProgramFilesRoots(options)
  const candidates = []
  const currentExecPath = options.execPath || process.execPath
  if (currentExecPath && path.basename(currentExecPath).toLowerCase() === 'node.exe') {
    candidates.push(currentExecPath)
  }
  for (const root of roots) {
    candidates.push(path.join(root, 'nodejs', 'node.exe'))
  }

  for (const candidate of [...new Set(candidates.map(item => path.resolve(item)))]) {
    try {
      const stats = fs.lstatSync(candidate)
      if (!stats.isFile() || stats.isSymbolicLink()) continue
      if (!roots.some(root => isInsideRoot(root, candidate))) continue
      return fs.realpathSync(candidate)
    } catch (error) {}
  }
  return null
}

module.exports = {
  REQUIRED_SERVICE_FILES,
  queryRegistryString,
  getTrustedProgramFilesRoots,
  isInsideRoot,
  assertTrustedServiceAppDirectory,
  findTrustedNodeExe
}
, 'im'))
  if (!match) throw new Error('ycdesk_program_files_registry_value_missing')
  return path.resolve(match[1].trim())
}

function getTrustedProgramFilesRoots(options = {}) {
  if (options.programFilesRoots) return options.programFilesRoots.map(root => path.resolve(root))
  const roots = [queryRegistryString('ProgramFilesDir', options.runExecFileSync)]
  try {
    roots.push(queryRegistryString('ProgramFilesDir (x86)', options.runExecFileSync))
  } catch (error) {}
  return [...new Set(roots.map(root => path.resolve(root)))]
}

function isInsideRoot(rootPath, candidatePath) {
  const rootReal = fs.realpathSync(rootPath)
  const candidateReal = fs.realpathSync(candidatePath)
  const relative = path.relative(rootReal, candidateReal)
  return relative !== '' &&
    relative !== '..' &&
    !relative.startsWith('..' + path.sep) &&
    !path.isAbsolute(relative)
}

function assertTrustedServiceAppDirectory(serviceAppDirectory, options = {}) {
  const roots = getTrustedProgramFilesRoots(options)
  const appStats = fs.lstatSync(serviceAppDirectory)
  if (!appStats.isDirectory() || appStats.isSymbolicLink()) {
    throw new Error('ycdesk_service_app_directory_not_regular')
  }
  if (!roots.some(root => isInsideRoot(root, serviceAppDirectory))) {
    throw new Error('ycdesk_service_app_not_in_machine_program_files')
  }

  for (const name of REQUIRED_SERVICE_FILES) {
    const filePath = path.join(serviceAppDirectory, name)
    const stats = fs.lstatSync(filePath)
    if (!stats.isFile() || stats.isSymbolicLink()) {
      throw new Error('ycdesk_service_component_not_regular')
    }
    if (!roots.some(root => isInsideRoot(root, filePath))) {
      throw new Error('ycdesk_service_component_outside_program_files')
    }
  }

  const nodeWindowsPath = path.join(serviceAppDirectory, 'node_modules', 'node-windows')
  const nodeWindowsStats = fs.lstatSync(nodeWindowsPath)
  if (!nodeWindowsStats.isDirectory() || nodeWindowsStats.isSymbolicLink() ||
      !roots.some(root => isInsideRoot(root, nodeWindowsPath))) {
    throw new Error('ycdesk_node_windows_not_machine_protected')
  }

  return fs.realpathSync(serviceAppDirectory)
}

function findTrustedNodeExe(options = {}) {
  const roots = getTrustedProgramFilesRoots(options)
  const candidates = []
  const currentExecPath = options.execPath || process.execPath
  if (currentExecPath && path.basename(currentExecPath).toLowerCase() === 'node.exe') {
    candidates.push(currentExecPath)
  }
  for (const root of roots) {
    candidates.push(path.join(root, 'nodejs', 'node.exe'))
  }

  for (const candidate of [...new Set(candidates.map(item => path.resolve(item)))]) {
    try {
      const stats = fs.lstatSync(candidate)
      if (!stats.isFile() || stats.isSymbolicLink()) continue
      if (!roots.some(root => isInsideRoot(root, candidate))) continue
      return fs.realpathSync(candidate)
    } catch (error) {}
  }
  return null
}

module.exports = {
  REQUIRED_SERVICE_FILES,
  queryRegistryString,
  getTrustedProgramFilesRoots,
  isInsideRoot,
  assertTrustedServiceAppDirectory,
  findTrustedNodeExe
}
