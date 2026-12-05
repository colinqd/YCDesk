import { describe, it, expect, vi } from 'vitest'

const { handlers, ipcMain } = vi.hoisted(() => {
  const handlers = new Map()
  return {
    handlers,
    ipcMain: {
      handle: (channel, handler) => handlers.set(channel, handler),
      on: () => {}
    }
  }
})

vi.mock('electron', () => ({ ipcMain }))

const { register } = require('../ipc/ipc-test-unlock')

describe('service:runFullUnlockTest IPC authorization', () => {
  it('rejects an unauthorized sender before running any unlock-test side effects', async () => {
    handlers.clear()
    const logFn = vi.fn()
    const safeHandler = (handler) => async (event, ...args) => {
      if (!event || event.authorized !== true) {
        return { success: false, error: 'UNAUTHORIZED_IPC_SENDER' }
      }
      return handler(event, ...args)
    }

    register(
      safeHandler,
      logFn,
      { clear: vi.fn(), info: vi.fn(), warning: vi.fn(), failure: vi.fn(), success: vi.fn(),
        section: vi.fn(), separator: vi.fn(), getLogPath: vi.fn(() => ''), read: vi.fn(() => '') },
      vi.fn(),
      {},
      { handleUnlockScreen: vi.fn() }
    )

    const handler = handlers.get('service:runFullUnlockTest')
    expect(handler).toBeTypeOf('function')
    await expect(handler({ authorized: false }, 'test-password')).resolves.toEqual({
      success: false,
      error: 'UNAUTHORIZED_IPC_SENDER'
    })
    expect(logFn).not.toHaveBeenCalled()
  })
})
