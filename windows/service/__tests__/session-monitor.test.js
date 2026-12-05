import { describe, it, expect, beforeEach, vi } from 'vitest'

vi.mock('child_process', () => ({ execSync: vi.fn() }))

import { execSync } from 'child_process'
import SessionMonitor from '../session-monitor.js'

const header = ' SESSIONNAME       USERNAME                 ID  STATE   TYPE        DEVICE'
const usernameStart = header.indexOf('USERNAME')
const idStart = header.indexOf('ID')
const stateStart = header.indexOf('STATE')

function sessionRow(sessionName, username, id, state) {
  return String(sessionName || '').padEnd(usernameStart) +
    String(username || '').padEnd(idStart - usernameStart) +
    String(id).padStart(stateStart - idStart - 2) + '  ' + state
}

function snapshot(...rows) {
  return [header, ...rows].join('\r\n')
}

describe('Windows SessionMonitor', () => {
  let monitor
  let onUserLogon
  let onUserLogoff

  beforeEach(() => {
    vi.clearAllMocks()
    onUserLogon = vi.fn()
    onUserLogoff = vi.fn()
    monitor = new SessionMonitor({
      logger: { info: vi.fn(), warn: vi.fn() },
      onUserLogon,
      onUserLogoff
    })
  })

  it('parses active sessions and rows without a username', () => {
    const parsed = monitor._parseSessionOutput(snapshot(
      sessionRow('>console', 'alice', 1, 'Active'),
      sessionRow('services', '', 0, 'Disc')
    ))

    expect(parsed.get('1')).toEqual({
      sessionName: 'console',
      username: 'alice',
      state: 'Active'
    })
    expect(parsed.get('0')).toEqual({
      sessionName: 'services',
      username: '',
      state: 'Disc'
    })
  })

  it('notifies logoff when an active session disappears from query output', () => {
    execSync
      .mockReturnValueOnce(snapshot(sessionRow('>console', 'alice', 1, 'Active')))
      .mockReturnValueOnce(snapshot())

    monitor._pollSessions()
    monitor._pollSessions()

    expect(onUserLogon).toHaveBeenCalledTimes(1)
    expect(onUserLogoff).toHaveBeenCalledTimes(1)
    expect(onUserLogoff).toHaveBeenCalledWith('1', {
      sessionName: 'console',
      username: 'alice',
      state: 'Active'
    })
  })

  it('logs off the previous identity before logging on a replacement using the same session ID', () => {
    execSync
      .mockReturnValueOnce(snapshot(sessionRow('>console', 'alice', 1, 'Active')))
      .mockReturnValueOnce(snapshot(sessionRow('>console', 'bob', 1, 'Active')))

    monitor._pollSessions()
    monitor._pollSessions()

    expect(onUserLogoff).toHaveBeenCalledWith('1', {
      sessionName: 'console',
      username: 'alice',
      state: 'Active'
    })
    expect(onUserLogon).toHaveBeenNthCalledWith(2, '1', {
      sessionName: 'console',
      username: 'bob',
      state: 'Active'
    })
    expect(onUserLogoff.mock.invocationCallOrder[0]).toBeLessThan(
      onUserLogon.mock.invocationCallOrder[1]
    )
  })

  it('notifies logon when a disconnected session becomes active', () => {
    execSync
      .mockReturnValueOnce(snapshot(sessionRow('rdp-tcp#4', 'alice', 4, 'Disc')))
      .mockReturnValueOnce(snapshot(sessionRow('rdp-tcp#4', 'alice', 4, 'Active')))

    monitor._pollSessions()
    monitor._pollSessions()

    expect(onUserLogon).toHaveBeenCalledTimes(1)
    expect(onUserLogon).toHaveBeenCalledWith('4', {
      sessionName: 'rdp-tcp#4',
      username: 'alice',
      state: 'Active'
    })
    expect(onUserLogoff).not.toHaveBeenCalled()
  })

  it('retains the previous snapshot when query session fails', () => {
    execSync
      .mockReturnValueOnce(snapshot(sessionRow('>console', 'alice', 1, 'Active')))
      .mockImplementationOnce(() => { throw new Error('query session unavailable') })
      .mockReturnValueOnce(snapshot(sessionRow('>console', 'alice', 1, 'Active')))

    monitor._pollSessions()
    monitor._pollSessions()
    monitor._pollSessions()

    expect(onUserLogon).toHaveBeenCalledTimes(1)
    expect(onUserLogoff).not.toHaveBeenCalled()
  })
})
