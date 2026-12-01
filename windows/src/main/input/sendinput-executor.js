const { getVkCode } = require('../key-to-vk')

/**
 * SendInput 懒初始化执行器
 * 封装按键、文本和鼠标按键的延迟重试逻辑，供键盘/鼠标处理模块共享。
 */
function createSendInputExecutor({ log }) {
  let _siUnavailableLogged = false

  function getSendInputModule() {
    return require('../input-sendinput')
  }

  getSendInputModule().onClientAvailable(function () {
    _siUnavailableLogged = false
  })

  function _withRetry(label, logger, actionFn) {
    const siModule = getSendInputModule()
    const si = siModule.createClient(logger)
    if (si) {
      _siUnavailableLogged = false
      actionFn(si)
      return
    }

    // 如果预热正在进行（_clientRef 已设置但 isAvailable 尚为 false），
    // 1000ms 后重试一次。PowerShell 启动通常需要 1-3 秒。
    if (siModule._clientRef && !siModule.isAvailable) {
      setTimeout(() => {
        const si2 = siModule.createClient(logger)
        if (si2) {
          _siUnavailableLogged = false
          actionFn(si2)
        } else if (!_siUnavailableLogged) {
          _siUnavailableLogged = true
          log('error', `[输入] SendInput 不可用，${label}被丢弃`)
        }
      }, 1000)
    } else if (!_siUnavailableLogged) {
      _siUnavailableLogged = true
      log('error', `[输入] SendInput 不可用，${label}被丢弃`)
    }
  }

  function execKeyToggle(keyName, direction, logger) {
    _withRetry('按键输入', logger, (si) => {
      const vk = getVkCode(keyName)
      if (vk) {
        if (direction === 'down') si.keyDown(vk)
        else si.keyUp(vk)
      }
    })
  }

  function execTypeString(text, logger) {
    const preview = typeof text === 'string' ? text.substring(0, 20) : ''
    _withRetry(`文本输入: ${preview} - `, logger, (si) => {
      si.typeString(text)
    })
  }

  function execMouseToggle(direction, btnName, logger) {
    _withRetry('鼠标输入', logger, (si) => {
      const btnNum = btnName === 'right' ? 2 : (btnName === 'middle' ? 1 : 0)
      if (direction === 'down') si.mouseDown(btnNum)
      else si.mouseUp(btnNum)
    })
  }

  function warmup() {
    return getSendInputModule().init()
  }

  function isAvailable() {
    return !!getSendInputModule().isAvailable
  }

  function resetUnavailableFlag() {
    _siUnavailableLogged = false
  }

  return {
    execKeyToggle,
    execTypeString,
    execMouseToggle,
    warmup,
    isAvailable,
    resetUnavailableFlag
  }
}

module.exports = { createSendInputExecutor }
