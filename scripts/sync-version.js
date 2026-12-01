/**
 * YCDesk 版本同步脚本
 *
 * 将根 package.json 的版本同步到所有工作区包的 package.json
 * 用法:
 *   node scripts/sync-version.js         # 同步版本号
 *   node scripts/sync-version.js --check # 仅检查版本是否一致，不一致返回非零退出码
 */

const fs = require('fs')
const path = require('path')

const DEFAULT_ROOT = path.resolve(__dirname, '..')
const SEMVER_REGEX = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

function validateVersion(version) {
  return typeof version === 'string' && SEMVER_REGEX.test(version.trim())
}

function atomicWriteSync(filePath, content) {
  const tmpFile = `${filePath}.tmp.${process.pid}.${Date.now()}`
  try {
    fs.writeFileSync(tmpFile, content, 'utf8')
    fs.renameSync(tmpFile, filePath)
  } catch (err) {
    try {
      if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile)
    } catch (_) {}
    throw err
  }
}

function syncVersions(options = {}) {
  const rootDir = options.rootDir || DEFAULT_ROOT
  const checkOnly = Boolean(options.checkOnly)
  const quiet = Boolean(options.quiet)
  const log = quiet ? () => {} : console.log

  const rootPkgPath = path.join(rootDir, 'package.json')
  if (!fs.existsSync(rootPkgPath)) {
    throw new Error(`根 package.json 不存在: ${rootPkgPath}`)
  }

  const rootPkg = JSON.parse(fs.readFileSync(rootPkgPath, 'utf8'))
  const rootVersion = rootPkg.version
  if (!validateVersion(rootVersion)) {
    throw new Error(`根版本号格式非法: "${rootVersion}"`)
  }

  const workspaces = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : []
  let updated = 0
  const drifted = []
  const rollbackBackups = []

  try {
    for (const ws of workspaces) {
      const pkgPath = path.join(rootDir, ws, 'package.json')
      if (!fs.existsSync(pkgPath)) {
        log(`  ! ${ws}: package.json 不存在，跳过`)
        continue
      }

      const origRaw = fs.readFileSync(pkgPath, 'utf8')
      const pkg = JSON.parse(origRaw)
      const prevVersion = pkg.version

      if (prevVersion !== rootVersion) {
        if (checkOnly) {
          drifted.push({ workspace: ws, expected: rootVersion, actual: prevVersion })
          log(`  ✗ ${ws}: ${prevVersion} ≠ ${rootVersion}`)
        } else {
          rollbackBackups.push({ pkgPath, origRaw })
          pkg.version = rootVersion
          atomicWriteSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')
          log(`  ✓ ${ws}: ${prevVersion} → ${rootVersion}`)
          updated++
        }
      } else {
        log(`  - ${ws}: ${rootVersion} (已同步)`)
      }
    }
  } catch (err) {
    // 任一工作区更新失败时回滚已修改的 package.json，确保多包版本一致性
    for (const { pkgPath, origRaw } of rollbackBackups) {
      try {
        atomicWriteSync(pkgPath, origRaw)
      } catch (_) {}
    }
    throw err
  }

  if (checkOnly) {
    return { ok: drifted.length === 0, rootVersion, drifted, updated: 0 }
  }

  log(`\n同步完成: ${updated} 个包已更新`)
  log('\n=== 当前版本 ===')
  log(`  根版本: v${rootVersion}`)
  for (const ws of workspaces) {
    const pkgPath = path.join(rootDir, ws, 'package.json')
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
      log(`  ${ws}: v${pkg.version}`)
    }
  }

  return { ok: true, rootVersion, drifted: [], updated }
}

if (require.main === module) {
  const checkOnly = process.argv.includes('--check')
  try {
    const result = syncVersions({ checkOnly })
    if (checkOnly && !result.ok) {
      console.error(`\n版本校验失败: ${result.drifted.length} 个工作区版本与根版本 (${result.rootVersion}) 不一致`)
      process.exit(1)
    }
  } catch (err) {
    console.error(`版本同步失败: ${err.message}`)
    process.exit(1)
  }
}

module.exports = { syncVersions, validateVersion }
