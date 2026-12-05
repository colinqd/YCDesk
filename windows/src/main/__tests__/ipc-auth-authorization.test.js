import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({ handlers: new Map() }))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel, handler) => state.handlers.set(channel, handler),
    on: vi.fn()
  }
}))

describe.each([
  ['Windows', '../ipc/ipc-auth'],
  ['Linux', '../../../../linux/src/main/ipc/ipc-auth']
])('%s auth IPC authorization', (_platform, modulePath) => {
  beforeEach(() => {
    vi.resetModules()
    state.handlers.clear()
  })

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
    const safeHandler = (handler) => handler

    require(modulePath).register(safeHandler, authManager, () => mainWindow)

    const handler = state.handlers.get('has-connection-password')
    const result = await handler({ sender: {}, senderFrame: {} })

    expect(result).toEqual({ success: false, error: 'UNAUTHORIZED_IPC_SENDER' })
    expect(authManager.hasPassword).not.toHaveBeenCalled()
  })

  it('allows the trusted main frame', async () => {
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

    require(modulePath).register((handler) => handler, authManager, () => mainWindow)
    const result = await state.handlers.get('has-connection-password')({
      sender: webContents,
      senderFrame: mainFrame
    })

    expect(result).toBe(true)
    expect(authManager.hasPassword).toHaveBeenCalledTimes(1)
  })
})

describe('Windows auto-unlock IPC authorization', () => {
  beforeEach(() => {
    vi.resetModules()
    state.handlers.clear()
  })

  it('rejects non-main-window senders before reading or writing saved credentials', async () => {
    const credentialsManager = {
      getUnlockPassword: vi.fn(),
      saveUnlockPassword: vi.fn(),
      clearUnlockPassword: vi.fn()
    }
    const mainFrame = {}
    const webContents = { mainFrame }
    const mainWindow = { webContents, isDestroyed: () => false }

    require('../ipc/ipc-auto-unlock').register(
      (handler) => handler,
      credentialsManager,
      null,
      () => mainWindow
    )

    const result = await state.handlers.get('auto-unlock-get-status')({
      sender: {},
      senderFrame: {}
    })

    expect(result).toEqual({ success: false, error: 'UNAUTHORIZED_IPC_SENDER' })
    expect(credentialsManager.getUnlockPassword).not.toHaveBeenCalled()
  })
})
