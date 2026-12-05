import { describe, it, expect, vi, beforeEach } from 'vitest'

const state = vi.hoisted(() => ({ handlers: new Map() }))
vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel, handler) => state.handlers.set(channel, handler),
    on: vi.fn()
  }
}))

describe.each([
  ['Windows', '../ipc/ipc-auth']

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
