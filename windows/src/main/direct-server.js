const { createDirectServerManager } = require('../../shared/direct-server-core')
const { getMainWindow, getRemoteWindow } = require('./window-manager')

const manager = createDirectServerManager({
  getMainWindow,
  getRemoteWindow,
  enableLockStateHandling: true,
  resetInputState: () => {
    const { resetAllInputState } = require('./input-handler')
    resetAllInputState()
  }
})

module.exports = manager
