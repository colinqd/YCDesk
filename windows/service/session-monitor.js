/**
 * Windows 会话监控
 * 通过 query session 轮询检测 UI 启动/退出所需的会话变化。
 *
 * 注意：此模块只用于应用生命周期协调，不是安全授权来源。
 * Named Pipe 的授权必须由原生 Helper 根据 WTS token、User SID、
 * Logon SID、Session ID 和 Authentication LUID 独立完成。
 */

const { execSync } = require('child_process')

class SessionMonitor {
  constructor(options = {}) {
    this.logger = options.logger || console
    this.onUserLogon = options.onUserLogon || null
    this.onUserLogoff = options.onUserLogoff || null
    this._pollTimer = null
    this._lastSessions = new Map()
    this._isRunning = false
    this._execSync = options.execSync || execSync
  }

  start() {
    if (this._isRunning) return
    this._isRunning = true
    this.logger.info('会话监控已启动')
    this._pollSessions()
    this._pollTimer = setInterval(() => this._pollSessions(), 5000)
  }

  stop() {
    this._isRunning = false
    if (this._pollTimer) {
      clearInterval(this._pollTimer)
      this._pollTimer = null
    }
    this.logger.info('会话监控已停止')
  }

  _pollSessions() {
    let sessions
    try {
      const output = this._execSync('query session', { encoding: 'utf8', timeout: 5000 })
      sessions = this._parseSessionOutput(output)
    } catch (error) {
      // 查询失败时保留上一份快照，避免把临时权限/命令错误误判为全员注销。
      this.logger.warn('查询 Windows 会话失败；保留上次会话快照')
      return
    }

    const previousSessions = this._lastSessions

    for (const [id, session] of sessions) {
      const previous = previousSessions.get(id)
      if (!previous) {
        if (session.state === 'Active') this._notifyLogon(id, session)
        continue
      }

      const identityChanged = this._normalizeUsername(previous.username) !==
        this._normalizeUsername(session.username)

      if (identityChanged && previous.state === 'Active') {
        // Session ID 可能被复用；必须先结束旧身份，再通知新身份。
        this._notifyLogoff(id, previous)
        if (session.state === 'Active') this._notifyLogon(id, session)
        continue
      }

      if (previous.state === 'Active' && session.state !== 'Active') {
        this._notifyLogoff(id, previous)
      } else if (previous.state !== 'Active' && session.state === 'Active') {
        this._notifyLogon(id, session)
      }
    }

    // query session 不再返回的活跃会话也必须产生 logoff 转换。
    for (const [id, previous] of previousSessions) {
      if (!sessions.has(id) && previous.state === 'Active') {
        this._notifyLogoff(id, previous)
      }
    }

    this._lastSessions = sessions
  }

  _notifyLogon(id, session) {
    this.logger.info('检测到用户登录: 会话 ' + id + ' 用户 ' + session.username)
    if (this.onUserLogon) this.onUserLogon(id, session)
  }

  _notifyLogoff(id, session) {
    this.logger.info('检测到用户注销: 会话 ' + id + ' 用户 ' + session.username)
    if (this.onUserLogoff) this.onUserLogoff(id, session)
  }

  _normalizeUsername(username) {
    return String(username || '').trim().toLowerCase()
  }

  /**
   * 解析 query session 的列式输出。以标题行的列起点定位字段，
   * 可正确处理 services 等没有 USERNAME 的行，不依赖固定空格数量。
   */
  _parseSessionOutput(output) {
    const sessions = new Map()
    const lines = String(output || '').split(/\r?\n/)
    const headerIndex = lines.findIndex(line =>
      /SESSIONNAME/i.test(line) && /USERNAME/i.test(line) &&
      /\bID\b/i.test(line) && /STATE/i.test(line)
    )
    if (headerIndex < 0) return sessions

    const header = lines[headerIndex]
    const usernameStart = header.search(/USERNAME/i)
    const idStart = header.search(/\bID\b/i)
    const stateStart = header.search(/STATE/i)
    if (usernameStart < 0 || idStart <= usernameStart || stateStart <= idStart) return sessions

    for (const rawLine of lines.slice(headerIndex + 1)) {
      if (!rawLine.trim()) continue
      const sessionName = rawLine.slice(0, usernameStart).trim().replace(/^>/, '')
      const username = rawLine.slice(usernameStart, idStart).trim()
      const idField = rawLine.slice(idStart, stateStart).trim()
      const state = rawLine.slice(stateStart).trim().split(/\s+/)[0]
      if (!/^\d+$/.test(idField) || !state) continue
      const id = idField
      sessions.set(id, { sessionName, username, state })
    }
    return sessions
  }
}

module.exports = SessionMonitor
