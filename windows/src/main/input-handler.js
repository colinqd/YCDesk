const { screen } = require('electron')
const fs = require('fs')
const { parseInputCommand, INPUT_TYPES, KEY_CODE_MAP } = require('../../shared/input-protocol')
const credentialsManager = require('./credentials-manager')
const sharedMemoryManager = require('./shared-memory-manager')

const keycodes = require('./keycodes')
const mouse = require('./mouse-normalizer')
const { createSendInputExecutor } = require('./input/sendinput-executor')
const { createKeyboardActions } = require('./input/keyboard-actions')
const { createScreenLockActions } = require('./input/screen-lock-actions')

// 向 keycodes 注册 shared 按键映射表
keycodes.setSharedKeyCodeMap(KEY_CODE_MAP)

const { setMouseLogger } = mouse

let logger = null
let initialized = false
let _firstInputLogged = false
let _screenWidth = 0
let _screenHeight = 0

function log(level, message, data) {
  if (logger && typeof logger[level] === 'function') {
    logger[level](message, data)
  } else if (level === 'error') {
    console.error('[输入控制]', message, data || '')
  }
}

const DIAG_LOG_FILE = 'C:\\ProgramData\\YCDesk\\input_handler.log'
let _diagEnabled = false

function setDiagEnabled(enabled) {
  _diagEnabled = !!enabled
}

function diagLog(message) {
  if (!_diagEnabled) return
  try {
    const flagDir = 'C:\\ProgramData\\YCDesk'
    if (!fs.existsSync(flagDir)) fs.mkdirSync(flagDir, { recursive: true })
    const ts = new Date().toISOString()
    fs.appendFileSync(DIAG_LOG_FILE, `[${ts}] ${message}\n`, 'utf8')
  } catch (e) { /* 诊断日志写入失败不影响主功能 */ }
}

const executor = createSendInputExecutor({ log })
const keyboard = createKeyboardActions({
  keycodes,
  executor,
  log,
  getLogger: () => logger
})
const screenLock = createScreenLockActions({
  credentialsManager,
  sharedMemoryManager,
  log,
  diagLog
})

function _updateScreenCache() {
  try {
    const primaryDisplay = screen.getPrimaryDisplay()
    _screenWidth = primaryDisplay.size.width
    _screenHeight = primaryDisplay.size.height
  } catch (e) { /* 初始化时可能尚无显示信息 */ }
}

function initLogger(logInstance) {
  logger = logInstance
  setMouseLogger(logInstance)
  if (!initialized) {
    initialized = true
    _updateScreenCache()
    screen.on('display-metrics-changed', _updateScreenCache)
    initRobot()
  }
}

function initRobot() {
  log('info', '初始化输入控制: 使用 SendInput (PowerShell C#)')

  // 提前预热 SendInput 后端，使其在远程连接建立前完成初始化
  // 避免首次键盘输入因惰性初始化被丢弃
  executor.warmup().then(() => {
    log('info', 'SendInput 后端已就绪（启动时预热完成）')
  }).catch(err => {
    log('warn', `SendInput 预热失败，将在首次输入时重试: ${err.message}`)
  })
}

async function handleRemoteInput(event, inputData) {
  // 核诊断：仅在启用诊断时写入文件
  if (_diagEnabled) {
    diagLog(`handleRemoteInput: ${inputData?.inputType || '?'} siAvailable=${executor.isAvailable()}`)
  }

  if (!_firstInputLogged) {
    _firstInputLogged = true
    log('info', `[输入] handleRemoteInput 首次被调用，inputType=${inputData?.inputType || '?'}, siAvailable=${executor.isAvailable()}`)
  }

  const isUnlockCommand =
    inputData?.inputType === 'unlock_screen' || inputData?.inputType === INPUT_TYPES.UNLOCK_SCREEN

  if (isUnlockCommand) {
    diagLog('unlock command detected, calling handleUnlockScreen')
    log('info', '=== 解锁命令被识别 ===')
    const remotePassword = inputData.password || (inputData.data && inputData.data.password)
    log('info', '远程密码:', remotePassword ? `length ${remotePassword.length}` : 'null')
    await screenLock.handleUnlockScreen(remotePassword || '')
    return
  }

  const isLockCommand =
    inputData?.inputType === 'lock_screen' || inputData?.inputType === INPUT_TYPES.LOCK_SCREEN

  if (isLockCommand) {
    diagLog('lock command detected, calling handleLockScreen')
    log('info', '=== 锁屏命令被识别 ===')
    screenLock.handleLockScreen()
    return
  }

  try {
    const input = parseInputCommand(inputData)
    if (!input) {
      log('warn', '输入解析失败')
      return
    }

    const {
      inputType,
      x, y, dx, dy,
      button, deltaY, deltaX,
      accumulatedDeltaY, accumulatedDeltaX,
      key, code,
      ctrlKey, shiftKey, altKey, metaKey,
      text
    } = input

    const screenWidth = _screenWidth || screen.getPrimaryDisplay().size.width
    const screenHeight = _screenHeight || screen.getPrimaryDisplay().size.height

    switch (inputType) {
      case INPUT_TYPES.MOUSE_MOVE:
        mouse.handleMouseMove(x, y, screenWidth, screenHeight)
        break

      case INPUT_TYPES.MOUSE_MOVE_DELTA:
        mouse.handleMouseMoveDelta(dx, dy, screenWidth, screenHeight)
        break

      case INPUT_TYPES.MOUSE_DOWN:
        mouse.handleMouseDown(x, y, button, screenWidth, screenHeight)
        break

      case INPUT_TYPES.MOUSE_UP:
        await mouse.handleMouseUp(x, y, button, screenWidth, screenHeight)
        break

      case INPUT_TYPES.MOUSE_WHEEL:
        mouse.handleMouseWheel(deltaY, deltaX, x, y, screenWidth, screenHeight)
        break

      case INPUT_TYPES.MOUSE_WHEEL_BATCH:
        mouse.handleMouseWheelBatch(accumulatedDeltaY, accumulatedDeltaX)
        break

      case INPUT_TYPES.KEY_DOWN:
        keyboard.handleKeyDown(code, key, ctrlKey, shiftKey, altKey, metaKey)
        break

      case INPUT_TYPES.KEY_UP:
        keyboard.handleKeyUp(code, key, ctrlKey, shiftKey, altKey, metaKey)
        break

      case INPUT_TYPES.MOUSE_CLICK:
        mouse.handleClick(x, y, button, screenWidth, screenHeight)
        break

      case INPUT_TYPES.MOUSE_DBLCLICK:
        mouse.handleDoubleClick(x, y, button, screenWidth, screenHeight)
        break

      case INPUT_TYPES.LOCK_SCREEN:
        screenLock.handleLockScreen()
        break

      case INPUT_TYPES.TEXT_INPUT:
        keyboard.handleTextInput(text || '')
        break

      default:
        log('warn', '未知的输入类型:', inputType)
    }
  } catch (error) {
    log('error', '远程输入错误:', error.message)
  }
}

function resetModifiers() {
  keyboard.resetModifiers()
}

function resetAllInputState() {
  log('info', '重置所有输入状态')
  keyboard.resetModifiers()
  mouse.resetMouseState()
  keycodes.resetPressedState()
}

function cleanup() {
  resetAllInputState()
  mouse.resetMouseState()
  keycodes.resetPressedState()
  log('info', '输入处理器已清理')
}

module.exports = {
  handleRemoteInput,
  handleUnlockScreen: screenLock.handleUnlockScreen,
  handleLockScreen: screenLock.handleLockScreen,
  resetModifiers,
  resetAllInputState,
  cleanup,
  initLogger,
  setDiagEnabled
}
