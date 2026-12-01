const fs = require('fs')
const path = require('path')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const SRC = path.join(__dirname, 'server', 'server-module.js')

const SYNC_DESTINATIONS = [
  {
    name: 'server-gui/src/server-module.js',
    path: path.join(PROJECT_ROOT, 'server-gui', 'src', 'server-module.js')
  },
  {
    name: 'server/dist-portable/server-module/server-module.js',
    path: path.join(PROJECT_ROOT, 'server', 'dist-portable', 'server-module', 'server-module.js')
  }
]

function syncServerModule(options = {}) {
  const checkOnly = Boolean(options.checkOnly)
  const quiet = Boolean(options.quiet)
  const log = quiet ? () => {} : console.log

  log(checkOnly ? '=== 检查 server-module 一致性 ===' : '=== 同步 server-module ===')
  log('源:', SRC)

  if (!fs.existsSync(SRC)) {
    throw new Error(`找不到源文件: ${SRC}`)
  }

  const srcContent = fs.readFileSync(SRC, 'utf8')
  const outOfSync = []
  let updated = 0

  for (const dest of SYNC_DESTINATIONS) {
    const destContent = fs.existsSync(dest.path) ? fs.readFileSync(dest.path, 'utf8') : null
    if (srcContent !== destContent) {
      if (checkOnly) {
        outOfSync.push({ target: dest.name, reason: destContent === null ? 'missing' : 'drift' })
        log(`  ✗ 不同步: ${dest.name}`)
      } else {
        const destDir = path.dirname(dest.path)
        if (!fs.existsSync(destDir)) {
          fs.mkdirSync(destDir, { recursive: true })
        }
        fs.writeFileSync(dest.path, srcContent, 'utf8')
        log('已同步到:', dest.name)
        updated++
      }
    }
  }

  log(`=== ${checkOnly ? '检查' : '同步'}完成: ${updated} 个文件已更新 ===`)

  return {
    ok: outOfSync.length === 0,
    updated,
    outOfSync
  }
}

if (require.main === module) {
  const checkOnly = process.argv.includes('--check')
  try {
    const result = syncServerModule({ checkOnly })
    if (checkOnly && !result.ok) {
      console.error(`\nserver-module 一致性检查失败: 发现 ${result.outOfSync.length} 处不同步`)
      process.exit(1)
    }
  } catch (err) {
    console.error('错误:', err.message)
    process.exit(1)
  }
}

module.exports = {
  syncServerModule,
  SYNC_DESTINATIONS,
  SRC
}