const fs = require('fs')
const path = require('path')

const PROJECT_ROOT = path.resolve(__dirname, '..')
const SHARED_SRC = path.join(PROJECT_ROOT, 'shared')
const SHARED_RENDERER_SRC = path.join(PROJECT_ROOT, 'shared', 'renderer')

const NON_MODULE_EXCLUDED_PATTERNS = [
  'core/',
  'managers/',
  'platform/',
  'utils/',
  'video/',
  'gestures/',
  'input-manager.js',
  'input-protocol-usage.js',
  'components/matrix-transformer-dom.js'
]

const NON_MODULE_EXCLUDED_DIRS = [
  'core',
  'managers',
  'platform',
  'utils',
  'video',
  'gestures'
]

const ESM_TARGETS = new Set([
  'android/shared',
  'server-gui/shared'
])

function isTestArtifact(relPath) {
  const normalized = relPath.replace(/\\/g, '/')
  return (
    normalized.startsWith('__tests__/') ||
    normalized.startsWith('__integration__/') ||
    normalized.startsWith('__test-utils__/') ||
    normalized.includes('/__tests__/') ||
    normalized.includes('/__integration__/') ||
    normalized.includes('/__test-utils__/') ||
    normalized.endsWith('.test.js') ||
    normalized.endsWith('.spec.js')
  )
}

function isExcludedForNonModule(relPath) {
  const normalized = relPath.replace(/\\/g, '/')
  return NON_MODULE_EXCLUDED_PATTERNS.some(e => normalized.includes(e))
}

function isNonModuleTargetFilter(relPath) {
  if (isTestArtifact(relPath)) return false
  if (isExcludedForNonModule(relPath)) return false
  return true
}

const SYNC_TARGETS = [
  {
    name: 'windows/shared',
    dir: path.join(PROJECT_ROOT, 'windows', 'shared'),
    filter: isNonModuleTargetFilter,
    pruneExcluded: true
  },
  {
    name: 'android/shared',
    dir: path.join(PROJECT_ROOT, 'android', 'shared'),
    filter: (relPath) => !isTestArtifact(relPath),
    pruneExcluded: false
  },
  {
    name: 'windows/shared/renderer',
    dir: path.join(PROJECT_ROOT, 'windows', 'shared', 'renderer'),
    filter: (relPath) => !isTestArtifact(relPath),
    pruneExcluded: false
  },
  {
    name: 'android/shared/renderer',
    dir: path.join(PROJECT_ROOT, 'android', 'shared', 'renderer'),
    filter: (relPath) => !isTestArtifact(relPath),
    pruneExcluded: false
  },
  {
    name: 'linux/shared',
    dir: path.join(PROJECT_ROOT, 'linux', 'shared'),
    filter: isNonModuleTargetFilter,
    pruneExcluded: true
  },
  {
    name: 'linux/shared/renderer',
    dir: path.join(PROJECT_ROOT, 'linux', 'shared', 'renderer'),
    filter: (relPath) => !isTestArtifact(relPath),
    pruneExcluded: false
  },
  {
    name: 'server-gui/shared',
    dir: path.join(PROJECT_ROOT, 'server-gui', 'shared'),
    filter: (relPath) => !isTestArtifact(relPath),
    pruneExcluded: false
  }
]

function getAllFiles(dir, baseDir = dir) {
  const results = []
  if (!fs.existsSync(dir)) return results
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...getAllFiles(fullPath, baseDir))
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(path.relative(baseDir, fullPath))
    }
  }
  return results.sort()
}

function transformContent(targetName, relPath, srcContent) {
  let content = srcContent
  const normalized = relPath.replace(/\\/g, '/')

  // 非 ESM 平台（Windows/Linux 主端与非模块渲染器）移除 ESM export 语法，兼容 <script> 加载
  if (!ESM_TARGETS.has(targetName) && !targetName.endsWith('/renderer') && normalized.endsWith('.js')) {
    // 先移除完整的 export { ... } 块（多行）
    content = content.replace(/^export\s*\{[\s\S]*?^\}/gm, '/* ESM exports removed for CommonJS compatibility */')
    // 再处理单行 export 语句（如 export default function, export class 等）
    content = content.replace(/^export\s+(default\s+)?\S+/gm, '// $& (removed for non-module script)')
  }

  // 如果是同步到 Android 并且是 matrix-transformer.js，确保添加 export default
  if (targetName === 'android/shared' && normalized === 'components/matrix-transformer.js') {
    if (!content.includes('export default MatrixTransformer')) {
      content = content + '\n\n// ES 模块导出 (用于 Android Vite 构建)\nexport default MatrixTransformer\n'
    }
  }

  return content
}

function pruneTestArtifacts(targetDir, checkOnly, log) {
  const stale = []
  const allTargetFiles = getAllFiles(targetDir)
  for (const relPath of allTargetFiles) {
    if (isTestArtifact(relPath)) {
      const fullPath = path.join(targetDir, relPath)
      stale.push(relPath)
      if (!checkOnly) {
        fs.unlinkSync(fullPath)
        log(`  已清理测试残留: ${relPath}`)
      }
    }
  }
  if (!checkOnly) {
    // 清理空测试目录
    for (const dirName of ['__tests__', '__integration__', '__test-utils__']) {
      const candidate = path.join(targetDir, dirName)
      if (fs.existsSync(candidate)) {
        fs.rmSync(candidate, { recursive: true, force: true })
      }
    }
  }
  return stale
}

function pruneExcludedFiles(targetDir, checkOnly, log) {
  const stale = []
  const allTargetFiles = getAllFiles(targetDir)
  for (const relPath of allTargetFiles) {
    if (isExcludedForNonModule(relPath)) {
      const fullPath = path.join(targetDir, relPath)
      stale.push(relPath)
      if (!checkOnly) {
        fs.unlinkSync(fullPath)
        log(`  已清理废弃非模块副本: ${relPath}`)
      }
    }
  }
  if (!checkOnly) {
    for (const dirName of NON_MODULE_EXCLUDED_DIRS) {
      const candidate = path.join(targetDir, dirName)
      if (fs.existsSync(candidate)) {
        fs.rmSync(candidate, { recursive: true, force: true })
      }
    }
  }
  return stale
}

function syncShared(options = {}) {
  const checkOnly = Boolean(options.checkOnly)
  const quiet = Boolean(options.quiet)
  const log = quiet ? () => {} : console.log

  log(checkOnly ? '=== 检查 shared/ 多端同步一致性 ===' : '=== 同步 shared/ 到各平台目录 ===')
  log('源目录:', SHARED_SRC)
  log('')

  const sourceFiles = getAllFiles(SHARED_SRC)
  const rendererSourceFiles = getAllFiles(SHARED_RENDERER_SRC)
  let totalUpdated = 0
  let totalSkipped = 0
  const outOfSync = []

  for (const target of SYNC_TARGETS) {
    const isRenderer = target.name.includes('renderer')
    const files = isRenderer ? rendererSourceFiles : sourceFiles

    log(`--- ${checkOnly ? '检查' : '同步到'} ${target.name} ---`)
    let updated = 0
    let skipped = 0

    const staleTests = pruneTestArtifacts(target.dir, checkOnly, log)
    for (const rel of staleTests) {
      outOfSync.push({ target: target.name, file: rel, reason: 'stale-test-artifact' })
    }

    if (target.pruneExcluded) {
      const staleExcluded = pruneExcludedFiles(target.dir, checkOnly, log)
      for (const rel of staleExcluded) {
        outOfSync.push({ target: target.name, file: rel, reason: 'stale-excluded' })
      }
    }

    for (const relPath of files) {
      if (!target.filter(relPath)) {
        skipped++
        continue
      }

      const srcBase = isRenderer ? SHARED_RENDERER_SRC : SHARED_SRC
      const srcFile = path.join(srcBase, relPath)
      const destFile = path.join(target.dir, relPath)

      const srcContent = fs.readFileSync(srcFile, 'utf8')
      const transformed = transformContent(target.name, relPath, srcContent)
      const destContent = fs.existsSync(destFile) ? fs.readFileSync(destFile, 'utf8') : null

      if (transformed !== destContent) {
        if (checkOnly) {
          outOfSync.push({ target: target.name, file: relPath, reason: destContent === null ? 'missing' : 'drift' })
          log(`  ✗ 不同步: ${relPath}`)
        } else {
          const destDir = path.dirname(destFile)
          if (!fs.existsSync(destDir)) {
            fs.mkdirSync(destDir, { recursive: true })
          }
          fs.writeFileSync(destFile, transformed, 'utf8')
          log(`  已同步: ${relPath}`)
          updated++
        }
      }
    }

    log(`  结果: ${updated} 个文件已更新, ${skipped} 个文件已跳过`)
    totalUpdated += updated
    totalSkipped += skipped
    log('')
  }

  log(`=== ${checkOnly ? '检查' : '同步'}完成: ${totalUpdated} 个文件已更新, ${totalSkipped} 个文件已跳过 ===`)

  return {
    ok: outOfSync.length === 0,
    totalUpdated,
    totalSkipped,
    outOfSync
  }
}

if (require.main === module) {
  const checkOnly = process.argv.includes('--check')
  const result = syncShared({ checkOnly })
  if (checkOnly && !result.ok) {
    console.error(`\n共享模块一致性检查失败: 发现 ${result.outOfSync.length} 处不同步`)
    process.exit(1)
  }
}

module.exports = {
  syncShared,
  transformContent,
  getAllFiles,
  isTestArtifact,
  isExcludedForNonModule,
  SYNC_TARGETS
}
