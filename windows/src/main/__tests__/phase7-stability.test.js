import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'

describe('Phase 7 生命周期与跨端回归校验', () => {
  it('Windows main.js 应保存 watchdogStatusInterval 并在 stopWatchdog 中清理', () => {
    const mainSrc = fs.readFileSync(path.resolve(__dirname, '../main.js'), 'utf8')
    expect(mainSrc).toContain('let watchdogStatusInterval = null')
    expect(mainSrc).toContain('watchdogStatusInterval = setInterval(')
    expect(mainSrc).toContain('clearInterval(watchdogStatusInterval)')
  })
})
