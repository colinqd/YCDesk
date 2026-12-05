/**
 * Windows Service elevation manager.
 *
 * Privileged installation is allowed only from a machine-protected Program Files
 * installation and only with a system-wide Node.js runtime. Elevated actions are
 * launched directly with PowerShell Start-Process; no user-writable batch/script
 * file is created and later executed as Administrator.
 */

'use strict'

const cp = require('child_process')
const fs = require('fs')
const path = require('path')
const serviceInstallSecurity = require('../../service/service-install-security')

const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const powershellPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const scPath = path.join(systemRoot, 'System32', 'sc.exe')
const netPath = path.join(systemRoot, 'System32', 'net.exe')
const SERVICE_NAME = 'ycdeskservice'

function quotePowerShell(value) {
  return String(value).replace(/'/g, "''")
}

class ElevationManager {
  constructor(options = {}) {
    this._logger = options.logger || { log: () => {}, error: () => {} }
    this._serviceName = SERVICE_NAME
    this._serviceDisplayName = 'YCDesk Remote Desktop Service'
    this._serviceDescription = 'YCDesk 远程桌面后台服务，提供锁屏画面捕获和系统级输入注入功能'
    this._elevationQueue = Promise.resolve()
  }

  log(message) {
    this._logger.log(`[ElevationManager] ${message}`)
  }

  _getServiceAppPath() {
    const candidates = [
      process.resourcesPath ? path.join(process.resourcesPath, 'service-app') : null,
      process.resourcesPath ? path.join(path.dirname(process.resourcesPath), 'service-app') : null,
      path.resolve(__dirname, '../../service'),
      process.resourcesPath ? path.join(process.resourcesPath, 'app.asar.unpacked', 'service-app') : null
    ].filter(Boolean)

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(path.join(candidate, 'service-daemon.js'))) return candidate
      } catch (error) {}
    }
    return path.resolve(__dirname, '../../service')
  }

  _getServiceCliPath() {
    return path.join(this._getServiceAppPath(), 'elevate-cli.js')
  }

  _findNodeExe() {
    try {
      const trustedPath = serviceInstallSecurity.findTrustedNodeExe()
      if (trustedPath) return { ok: true, path: trustedPath, hint: null }
    } catch (error) {
      this.log('Trusted Node.js lookup failed: ' + error.message)
    }
    return {
      ok: false,
      path: null,
      hint: '安装 Windows 服务需要安装在 Program Files 下的系统级 Node.js 18+（C:\\Program Files\\nodejs\\node.exe）。不会使用用户目录、PATH 或 YCDESK_NODE_EXE 中的可执行文件。'
    }
  }

  isElevated() {
    try {
      cp.execFileSync(netPath, ['session'], { stdio: 'ignore', windowsHide: true })
      return true
    } catch (error) {
      return false
    }
  }

  async queryServiceStatus() {
    try {
      const output = cp.execFileSync(scPath, ['query', this._serviceName], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true
      })
      if (output.includes('RUNNING')) return { installed: true, running: true }
      if (output.includes('STOPPED')) return { installed: true, running: false }
      if (output.includes('STOP_PENDING')) return { installed: true, running: false, pending: 'stop' }
      if (output.includes('START_PENDING')) return { installed: true, running: false, pending: 'start' }
      return { installed: true, running: false }
    } catch (error) {
      const detail = String(error.stderr || error.message || '')
      if (detail.includes('1060') || error.status === 1060) {
        return { installed: false, running: false }
      }
      return { installed: false, running: false, error: detail }
    }
  }

  async installService() {
    const serviceAppPath = this._getServiceAppPath()
    try {
      serviceInstallSecurity.assertTrustedServiceAppDirectory(serviceAppPath)
    } catch (error) {
      return {
        success: false,
        error: 'Windows 服务只允许从安装在 Program Files 的 YCDesk 完整安装包部署。便携版和开发目录不能安装 LocalSystem 服务。'
      }
    }

    const nodeResult = this._findNodeExe()
    if (!nodeResult.ok) return { success: false, error: nodeResult.hint }

    this.log('installService: trusted machine-wide service directory and Node.js runtime verified')
    return this._runElevated('install', '安装服务')
  }

  async uninstallService() {
    return this._runElevated('sc:delete', '卸载服务')
  }

  async startService() {
    return this._runElevated('sc:start', '启动服务')
  }

  async stopService() {
    return this._runElevated('sc:stop', '停止服务')
  }

  _runElevated(action, friendlyName) {
    const previous = this._elevationQueue
    const current = previous.then(() => this._runElevatedInternal(action, friendlyName))
    this._elevationQueue = current.catch(error => ({
      success: false,
      error: error && error.message ? error.message : `${friendlyName}失败`
    }))
    return this._elevationQueue
  }

  _runElevatedInternal(action, friendlyName) {
    let executable
    let argumentLine

    if (action === 'install') {
      const serviceAppPath = this._getServiceAppPath()
      try {
        serviceInstallSecurity.assertTrustedServiceAppDirectory(serviceAppPath)
      } catch (error) {
        return {
          success: false,
          error: '服务安装目录不在受保护的 Program Files 路径中，拒绝提权执行。'
        }
      }

      const nodeResult = this._findNodeExe()
      if (!nodeResult.ok) return { success: false, error: nodeResult.hint }
      executable = nodeResult.path
      const cliPath = this._getServiceCliPath()
      argumentLine = `"${cliPath}" install`
    } else {
      const scAction = action.startsWith('sc:') ? action.slice(3) : ''
      if (!['start', 'stop', 'delete'].includes(scAction)) {
        return { success: false, error: '不支持的服务管理操作' }
      }
      executable = scPath
      argumentLine = `${scAction} ${SERVICE_NAME}`
    }

    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$executable = '${quotePowerShell(executable)}'`,
      `$argumentLine = '${quotePowerShell(argumentLine)}'`,
      'try {',
      '  $process = Start-Process -FilePath $executable -ArgumentList $argumentLine -Verb RunAs -Wait -PassThru -WindowStyle Hidden',
      '  if ($null -eq $process) { exit 998 }',
      '  exit $process.ExitCode',
      '} catch {',
      '  if ($_.Exception.HResult -eq -2147023673) { exit 999 }',
      '  exit 998',
      '}'
    ].join('\n')

    this.log(`Elevated action requested: ${action}`)
    let exitCode = -1
    let errorText = ''
    try {
      cp.execFileSync(powershellPath, [
        '-NoLogo', '-NoProfile', '-NonInteractive',
        '-ExecutionPolicy', 'Bypass', '-Command', script
      ], {
        encoding: 'utf8',
        timeout: 120000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 64 * 1024
      })
      exitCode = 0
    } catch (error) {
      exitCode = typeof error.status === 'number' ? error.status : -1
      errorText = String(error.stderr || error.message || '').trim()
    }

    if (exitCode === 999) {
      return { success: false, error: `${friendlyName}失败：UAC 提权被取消` }
    }
    if (exitCode === 998 || exitCode === -1) {
      return { success: false, error: `${friendlyName}失败：无法完成安全提权${errorText ? '（' + errorText.slice(0, 300) + '）' : ''}` }
    }
    if (exitCode === 0) {
      return { success: true, output: '操作成功' }
    }

    // Treat already-satisfied SCM states as success for start/stop/delete.
    if (action === 'sc:start' || action === 'sc:stop' || action === 'sc:delete') {
      return this.queryServiceStatus().then(status => {
        if (action === 'sc:start' && status.installed && status.running) {
          return { success: true, output: '服务已在运行' }
        }
        if (action === 'sc:stop' && (!status.installed || !status.running)) {
          return { success: true, output: '服务未在运行' }
        }
        if (action === 'sc:delete' && !status.installed) {
          return { success: true, output: '服务已卸载' }
        }
        return { success: false, error: `${friendlyName}失败（退出码 ${exitCode}）` }
      })
    }

    return { success: false, error: `${friendlyName}失败（退出码 ${exitCode}）` }
  }
}

const elevationManager = new ElevationManager()
module.exports = elevationManager
module.exports.ElevationManager = ElevationManager
