function installWindowNavigationGuards(browserWindow) {
  if (!browserWindow || !browserWindow.webContents) {
    throw new TypeError('A BrowserWindow with webContents is required')
  }

  // Renderer-initiated top-level navigation is never required by the SPA.
  // loadFile() is performed by the main process and is not blocked by this event.
  browserWindow.webContents.on('will-navigate', (event) => {
    event.preventDefault()
  })

  // Do not allow renderer content to create windows with inherited privileges.
  browserWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
}

module.exports = { installWindowNavigationGuards }
