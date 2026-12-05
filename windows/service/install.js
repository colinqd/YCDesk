/**
 * YCDesk 服务安装脚本
 * 使用 node-windows 将服务注册为 Windows Service
 */

const Service = require('node-windows').Service
const path = require('path')
const { execFileSync } = require('child_process')
const serviceDataStore = require('./service-data-store')
const serviceInstallSecurity = require('./service-install-security')

serviceInstallSecurity.assertTrustedServiceAppDirectory(__dirname)
const trustedNodeExe = serviceInstallSecurity.findTrustedNodeExe()
if (!trustedNodeExe || path.resolve(process.execPath).toLowerCase() !== path.resolve(trustedNodeExe).toLowerCase()) {
  throw new Error('Trusted machine-wide Node.js runtime is required')
}

const systemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const scPath = path.join(systemRoot, 'System32', 'sc.exe')

// Provision the shared directory before the LocalSystem service is installed.
serviceDataStore.ensureSharedDataDirectory()

function verifyLocalSystemServiceAccount() {
  const output = execFileSync(scPath, ['qc', 'YCDeskService'], {
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const match = output.match(/SERVICE_START_NAME\s*:\s*(.+)/i)
  if (!match || !/^LocalSystem$/i.test(match[1].trim())) {
    throw new Error('YCDeskService must be installed to run as LocalSystem')
  }
}

const svc = new Service({
  name: 'YCDeskService',
  description: 'YCDesk 远程桌面后台服务，提供用户未登录时的自动启动与监听功能',
  script: path.resolve(__dirname, 'service-daemon.js'),
  nodeOptions: [
    '--harmony',
    '--max_old_space_size=128'
  ]
})

svc.on('install', () => {
  try {
    verifyLocalSystemServiceAccount()
    console.log('YCDeskService 安装成功（LocalSystem）')
    svc.start()
  } catch (err) {
    console.error('YCDeskService 安装后账户验证失败: ' + err.message)
    process.exitCode = 1
  }
})

svc.on('alreadyinstalled', () => {
  try {
    verifyLocalSystemServiceAccount()
    console.log('YCDeskService 已经安装（LocalSystem）')
  } catch (err) {
    console.error('YCDeskService 现有账户配置不符合安全要求: ' + err.message)
    process.exitCode = 1
  }
})

svc.on('error', (err) => {
  console.error('安装失败: ' + err.message)
  process.exit(1)
})

svc.on('start', () => {
  console.log('YCDeskService 已启动')
})

console.log('正在安装 YCDeskService...')
svc.install()
