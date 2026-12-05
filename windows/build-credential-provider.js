const fs = require('fs')
const path = require('path')
const { execFileSync } = require('child_process')

if (process.platform !== 'win32') {
  process.stdout.write('Skipping Credential Provider build on non-Windows host.\n')
  process.exit(0)
}

const sourceDir = path.join(__dirname, 'credential_provider')
const buildDir = path.join(sourceDir, 'build')
const outputDir = path.join(__dirname, 'bin')
const builtDll = path.join(buildDir, 'Release', 'YCDeskCredentialProvider.dll')
const packagedDll = path.join(outputDir, 'YCDeskCredentialProvider.dll')

execFileSync('cmake', ['-S', sourceDir, '-B', buildDir, '-A', 'x64'], { stdio: 'inherit', windowsHide: true })
execFileSync('cmake', ['--build', buildDir, '--config', 'Release', '--parallel'], { stdio: 'inherit', windowsHide: true })

if (!fs.existsSync(builtDll)) {
  throw new Error('Credential Provider build completed without producing YCDeskCredentialProvider.dll')
}

fs.mkdirSync(outputDir, { recursive: true })
fs.copyFileSync(builtDll, packagedDll)
process.stdout.write('Built and staged YCDeskCredentialProvider.dll for packaging.\n')
