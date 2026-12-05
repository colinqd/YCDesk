import { describe, it, expect } from 'vitest'

const { isAuthorizedIpcSender } = require('../ipc-sender-authorization')

function makeWindow() {
  const mainFrame = {}
  const webContents = { mainFrame, isDestroyed: () => false }
  return {
    webContents,
    isDestroyed: () => false,
    event: { sender: webContents, senderFrame: mainFrame }
  }
}

describe('IPC sender authorization', () => {
  it('accepts the main window main frame for main-only channels', () => {
    const main = makeWindow()
    const remote = makeWindow()
    expect(isAuthorizedIpcSender(main.event, () => main, () => remote, 'main')).toBe(true)
  })

  it('accepts the remote window main frame only for remote or either policies', () => {
    const main = makeWindow()
    const remote = makeWindow()
    expect(isAuthorizedIpcSender(remote.event, () => main, () => remote, 'remote')).toBe(true)
    expect(isAuthorizedIpcSender(remote.event, () => main, () => remote, 'either')).toBe(true)
    expect(isAuthorizedIpcSender(remote.event, () => main, () => remote, 'main')).toBe(false)
  })

  it('rejects an unregistered WebContents even when its frame is valid', () => {
    const main = makeWindow()
    const attacker = makeWindow()
    expect(isAuthorizedIpcSender(attacker.event, () => main, () => null, 'either')).toBe(false)
  })

  it('rejects subframes belonging to an otherwise trusted WebContents', () => {
    const main = makeWindow()
    const event = { sender: main.webContents, senderFrame: {} }
    expect(isAuthorizedIpcSender(event, () => main, () => null, 'main')).toBe(false)
  })

  it('rejects destroyed windows and destroyed WebContents', () => {
    const destroyedWindow = makeWindow()
    destroyedWindow.isDestroyed = () => true
    expect(isAuthorizedIpcSender(destroyedWindow.event, () => destroyedWindow, () => null, 'main')).toBe(false)

    const destroyedContents = makeWindow()
    destroyedContents.webContents.isDestroyed = () => true
    expect(isAuthorizedIpcSender(destroyedContents.event, () => destroyedContents, () => null, 'main')).toBe(false)
  })

  it('fails closed for missing events, missing frames, missing windows, and unknown policies', () => {
    const main = makeWindow()
    expect(isAuthorizedIpcSender(null, () => main, () => null, 'main')).toBe(false)
    expect(isAuthorizedIpcSender({ sender: main.webContents }, () => main, () => null, 'main')).toBe(false)
    expect(isAuthorizedIpcSender(main.event, () => null, () => null, 'either')).toBe(false)
    expect(isAuthorizedIpcSender(main.event, () => main, () => null, 'all')).toBe(false)
  })
})
