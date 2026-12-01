/**
 * 键盘与文本输入动作处理模块
 */
function createKeyboardActions({ keycodes, executor, log, getLogger }) {
  const { pressedModifiers, pressedKeys } = keycodes

  function handleTextInput(text) {
    if (!text) return
    try {
      executor.execTypeString(text, getLogger())
      log('info', '[文本输入] 已输入: ' + text)
    } catch (e) {
      log('error', '[文本输入] 失败: ' + e.message)
    }
  }

  function _syncModifier(flagValue, modifierName, robotKeyName, logger) {
    if (flagValue !== undefined && flagValue !== pressedModifiers[modifierName]) {
      pressedModifiers[modifierName] = flagValue
      executor.execKeyToggle(robotKeyName, flagValue ? 'down' : 'up', logger)
    }
  }

  function _releaseModifierIfDown(flagValue, modifierName, robotKeyName, logger) {
    if (flagValue === false && pressedModifiers[modifierName]) {
      pressedModifiers[modifierName] = false
      executor.execKeyToggle(robotKeyName, 'up', logger)
    }
  }

  function handleKeyDown(code, key, ctrlKey, shiftKey, altKey, metaKey) {
    if (!code) return

    try {
      const logger = getLogger()
      _syncModifier(ctrlKey, 'Control', 'control', logger)
      _syncModifier(shiftKey, 'Shift', 'shift', logger)
      _syncModifier(altKey, 'Alt', 'alt', logger)
      _syncModifier(metaKey, 'Meta', 'command', logger)

      if (!keycodes.isModifierKeyCode(code)) {
        const robotKey = keycodes.getRobotjsKey(code) || key || code.toLowerCase()
        if (!pressedKeys.has(code)) {
          pressedKeys.add(code)
          executor.execKeyToggle(robotKey, 'down', logger)
        }
      }
    } catch (e) {
      log('error', 'keydown 错误:', e.message)
    }
  }

  function handleKeyUp(code, key, ctrlKey, shiftKey, altKey, metaKey) {
    if (!code) return

    try {
      const logger = getLogger()
      if (!keycodes.isModifierKeyCode(code)) {
        const robotKey = keycodes.getRobotjsKey(code) || key || code.toLowerCase()
        if (pressedKeys.has(code)) {
          pressedKeys.delete(code)
          executor.execKeyToggle(robotKey, 'up', logger)
        }
      }

      _releaseModifierIfDown(ctrlKey, 'Control', 'control', logger)
      _releaseModifierIfDown(shiftKey, 'Shift', 'shift', logger)
      _releaseModifierIfDown(altKey, 'Alt', 'alt', logger)
      _releaseModifierIfDown(metaKey, 'Meta', 'command', logger)
    } catch (e) {
      log('error', 'keyup 错误:', e.message)
    }
  }

  function resetModifiers() {
    log('info', '重置输入修饰键状态')
    const logger = getLogger()
    try {
      if (pressedModifiers.Control) executor.execKeyToggle('control', 'up', logger)
      if (pressedModifiers.Shift) executor.execKeyToggle('shift', 'up', logger)
      if (pressedModifiers.Alt) executor.execKeyToggle('alt', 'up', logger)
      if (pressedModifiers.Meta) executor.execKeyToggle('command', 'up', logger)

      for (const btn of ['left', 'right', 'middle']) {
        if (keycodes.pressedButtons[btn]) {
          executor.execMouseToggle('up', btn, logger)
        }
      }

      for (const code of pressedKeys) {
        const robotKey = keycodes.getRobotjsKey(code) || code.toLowerCase()
        executor.execKeyToggle(robotKey, 'up', logger)
      }
      pressedKeys.clear()
    } catch (e) {
      log('error', '重置错误:', e.message)
    }

    pressedModifiers.Control = false
    pressedModifiers.Shift = false
    pressedModifiers.Alt = false
    pressedModifiers.Meta = false
  }

  return {
    handleTextInput,
    handleKeyDown,
    handleKeyUp,
    resetModifiers
  }
}

module.exports = { createKeyboardActions }
