import { describe, it, expect, vi, beforeEach } from 'vitest'

const handlers = new Map()
const createIpcMain = () => ({
  handle: (channel, handler) => handlers.set(channel, handler),
  on: () => {}
})

describe('Linux auth IPC authorization', () => {
  beforeEach(() => handlers.clear())

  it('rejects non-main-window senders before accessing authentication state', async () => {
    const authManager = {
      setPassword: vi.fn(() => ({ success: true })),
      hasPassword: vi.fn(() => true),
      clearPassword: vi.fn(),
      verifyPassword: vi.fn(() => ({ success: true })),
      encrypt: vi.fn(() => ({ success: true })),
      decrypt: vi.fn(() => ({ success: true }))
    }
    const mainFrame = {}
    const webContents = { mainFrame }
    const mainWindow = { webContents, isDestroyed: () => false }

    require('../ipc/ipc-auth').register((handler) => handler, authManager, () => mainWindow, createIpcMain())
    const result = await handlers.get('has-connection-password')({ sender: {}, senderFrame: {} })

    expect(result).toEqual({ success: false, error: 'UNAUTHORIZED_IPC_SENDER' })
    expect(authManager.hasPassword).not.toHaveBeenCalled()
  })
})
