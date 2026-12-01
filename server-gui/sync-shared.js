const { syncShared } = require('../windows/sync-shared')

const checkOnly = process.argv.includes('--check')
const result = syncShared({ checkOnly })

if (checkOnly && !result.ok) {
  console.error(`\n共享模块一致性检查失败: 发现 ${result.outOfSync.length} 处不同步`)
  process.exit(1)
}