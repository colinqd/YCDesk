const { createDirectServerManager } = require('../../shared/direct-server-core')
const { getMainWindow } = require('./window-manager')

const manager = createDirectServerManager({
  getMainWindow,
  enableLockStateHandling: false
})

module.exports = manager
