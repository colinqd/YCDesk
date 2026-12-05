import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import cp from 'child_process'
import path from 'path'

const security = require('../../../service/service-install-security')
const { ElevationManager } = require('../elevation-manager')

const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const powershellPath = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const scPath = path.join(systemRoot, 'System32', 'sc.exe')
const netPath = path.join(systemRoot, 'System32', 'net.exe')
const trustedApp = 'C:\\Program Files\\YCDesk\\resources\\service-app'
const trustedNode = 'C:\\Program Files\\nodejs\\node.exe'

describe('ElevationManager secure service boundary', () => {
  let manager

  beforeEach(() => {
    vi.restoreAllMocks()
    manager = new ElevationManager({ logger: { log: vi.fn(), error: vi.fn() } })
    manager._getServiceAppPath = vi.fn(() => trustedApp)
    vi.spyOn(security, 'assertTrustedServiceAppDirectory').mockReturnValue(trustedApp)
    vi.spyOn(security, 'findTrustedNodeExe').mockReturnValue(trustedNode)
    vi.spyOn(manager, '_runElevated').mockResolvedValue({ success: true })
  })

  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('refuses installation when the service tree is not machine-protected', async () => {
    security.assertTrustedServiceAppDirectory.mockImplementation(() => {
      throw new Error('untrusted_service_tree')
    })
    const result = await manager.installService()
    expect(result.success).toBe(false)
    expect(result.error).toContain('Program Files')
    expect(manager._runElevated).not.toHaveBeenCalled()
  })

  it('refuses installation when no trusted system-wide Node.js runtime exists', async () => {
    security.findTrustedNodeExe.mockReturnValue(null)
    const result = await manager.installService()
    expect(result.success).toBe(false)
    expect(result.error).toContain('系统级 Node.js')
    expect(manager._runElevated).not.toHaveBeenCalled()
  })

  it('requests install only after both protected paths have been verified', async () => {
    const result = await manager.installService()
    expect(result.success).toBe(true)
    expect(security.assertTrustedServiceAppDirectory).toHaveBeenCalledWith(trustedApp)
    expect(security.findTrustedNodeExe).toHaveBeenCalled()
    expect(manager._runElevated).toHaveBeenCalledWith('install', '安装服务')
  })

  it('launches the protected service CLI directly with the trusted Node executable', () => {
    vi.spyOn(cp, 'execFileSync').mockReturnValue('')
    const result = manager._runElevatedInternal('install', '安装服务')
    expect(result).toEqual({ success: true, output: '操作成功' })
    expect(cp.execFileSync).toHaveBeenCalledWith(
      powershellPath,
      expect.arrayContaining(['-NoProfile', '-NonInteractive', '-Command', expect.any(String)]),
      expect.objectContaining({ windowsHide: true, timeout: 120000 })
    )
    const args = cp.execFileSync.mock.calls[0][1]
    const script = args[args.indexOf('-Command') + 1]
    expect(script).toContain('Start-Process -FilePath $executable')
    expect(script).toContain(trustedNode)
    expect(script).toContain('elevate-cli.js')
    expect(script).not.toMatch(/LOCALAPPDATA|elevate-tmp|\.bat/i)
  })

  it('never falls back to PATH or a per-user executable when resolving Node.js', () => {
    security.findTrustedNodeExe.mockReturnValue(null)
    expect(manager._findNodeExe()).toMatchObject({ ok: false, path: null })
  })

  it('uses the absolute Windows service-control executable for start, stop, and delete', () => {
    vi.spyOn(cp, 'execFileSync').mockReturnValue('')
    for (const action of ['start', 'stop', 'delete']) {
      const result = manager._runElevatedInternal('sc:' + action, action)
      expect(result.success).toBe(true)
    }
    expect(cp.execFileSync).toHaveBeenCalledTimes(3)
    for (const call of cp.execFileSync.mock.calls) {
      expect(call[0]).toBe(powershellPath)
      const script = call[1][call[1].indexOf('-Command') + 1]
      expect(script).toContain(scPath)
    }
  })

  it('rejects unsupported elevated actions', () => {
    expect(manager._runElevatedInternal('unknown', 'unknown')).toMatchObject({
      success: false,
      error: '不支持的服务管理操作'
    })
  })

  it('reports UAC cancellation distinctly', () => {
    vi.spyOn(cp, 'execFileSync').mockImplementation(() => {
      const error = new Error('UAC cancelled')
      error.status = 999
      throw error
    })
    const result = manager._runElevatedInternal('sc:start', '启动服务')
    expect(result).toMatchObject({ success: false, error: expect.stringContaining('UAC 提权被取消') })
  })

  it('queries service state using the absolute sc.exe path', async () => {
    vi.spyOn(cp, 'execFileSync').mockReturnValue('SERVICE_NAME: ycdeskservice\n        STATE              : 4  RUNNING\n')
    await expect(manager.queryServiceStatus()).resolves.toEqual({ installed: true, running: true })
    expect(cp.execFileSync).toHaveBeenCalledWith(scPath, ['query', 'ycdeskservice'], expect.objectContaining({ windowsHide: true }))
  })

  it('returns not-installed when SCM reports error 1060', async () => {
    vi.spyOn(cp, 'execFileSync').mockImplementation(() => {
      const error = new Error('service not installed')
      error.status = 1060
      throw error
    })
    await expect(manager.queryServiceStatus()).resolves.toEqual({ installed: false, running: false })
  })

  it('checks elevation with the absolute net.exe path', () => {
    vi.spyOn(cp, 'execFileSync').mockReturnValue('')
    expect(manager.isElevated()).toBe(true)
    expect(cp.execFileSync).toHaveBeenCalledWith(netPath, ['session'], expect.objectContaining({ windowsHide: true }))
  })

  it('queues service lifecycle actions without creating user-writable scripts', async () => {
    const spy = vi.spyOn(manager, '_runElevated').mockResolvedValue({ success: true })
    await manager.startService()
    await manager.stopService()
    await manager.uninstallService()
    expect(spy).toHaveBeenNthCalledWith(1, 'sc:start', '启动服务')
    expect(spy).toHaveBeenNthCalledWith(2, 'sc:stop', '停止服务')
    expect(spy).toHaveBeenNthCalledWith(3, 'sc:delete', '卸载服务')
  })
})
