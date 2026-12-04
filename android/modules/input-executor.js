import s from './state.js'
import { InputExecutor } from './plugins.js'

const pressedKeys = new Map()
const pressedButtons = new Map()

async function releaseAllRemoteInput() {
  for (const [keyId, keyData] of pressedKeys.entries()) {
    try {
      await InputExecutor.executeKeyUp(keyData)
      pressedKeys.delete(keyId)
    } catch (error) {
      if (typeof window.log === 'function') window.log('释放按键失败: ' + error.message)
    }
  }

  for (const [buttonId, buttonData] of pressedButtons.entries()) {
    try {
      await InputExecutor.executeMouseUp(buttonData)
      pressedButtons.delete(buttonId)
    } catch (error) {
      if (typeof window.log === 'function') window.log('释放鼠标按键失败: ' + error.message)
    }
  }
}

async function handleReceivedInput(inputData) {
  if (!s.isAndroidControlled) {
    if (typeof window.log === 'function') window.log('Android端不是被控模式，忽略输入')
    return
  }
  
  if (typeof window.log === 'function') window.log('处理接收到的输入: ' + inputData.inputType)
  
  try {
    switch (inputData.inputType) {
      case 'mousemove':
        await InputExecutor.executeMouseMove({
          x: inputData.x,
          y: inputData.y,
          screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
          screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
        });
        break;
      case 'mousedown':
        pressedButtons.set(inputData.button ?? 0, {
          x: inputData.x,
          y: inputData.y,
          button: inputData.button ?? 0,
          screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
          screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
        })
        await InputExecutor.executeMouseDown({
          x: inputData.x,
          y: inputData.y,
          button: inputData.button,
          screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
          screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
        });
        break;
      case 'mouseup':
        await InputExecutor.executeMouseUp({
          x: inputData.x,
          y: inputData.y,
          button: inputData.button,
          screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
          screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
        });
        pressedButtons.delete(inputData.button ?? 0)
        break;
      case 'click':
        pressedButtons.set(inputData.button ?? 0, {
          x: inputData.x, y: inputData.y, button: inputData.button ?? 0,
          screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
          screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
        })
        await InputExecutor.executeMouseDown({
          x: inputData.x,
          y: inputData.y,
          button: inputData.button || 0,
          screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
          screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
        });
        await InputExecutor.executeMouseUp({
          x: inputData.x,
          y: inputData.y,
          button: inputData.button || 0,
          screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
          screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
        });
        pressedButtons.delete(inputData.button ?? 0)
        break;
      case 'dblclick':
        pressedButtons.set(inputData.button ?? 0, {
          x: inputData.x, y: inputData.y, button: inputData.button ?? 0,
          screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
          screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
        })
        for (let i = 0; i < 2; i++) {
          await InputExecutor.executeMouseDown({
            x: inputData.x,
            y: inputData.y,
            button: inputData.button || 0,
            screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
            screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
          });
          await InputExecutor.executeMouseUp({
            x: inputData.x,
            y: inputData.y,
            button: inputData.button || 0,
            screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
            screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
          });
        }
        pressedButtons.delete(inputData.button ?? 0)
        break;
      case 'wheel':
        await InputExecutor.executeMouseWheel({
          deltaY: inputData.deltaY || 0
        });
        break;
      case 'keydown': {
        const keyId = inputData.code || inputData.key
        const keyData = {
          key: inputData.key,
          code: inputData.code,
          ctrlKey: inputData.ctrlKey || false,
          shiftKey: inputData.shiftKey || false,
          altKey: inputData.altKey || false,
          metaKey: inputData.metaKey || false
        }
        pressedKeys.set(keyId, keyData)
        await InputExecutor.executeKeyDown({
          key: inputData.key,
          code: inputData.code,
          ctrlKey: inputData.ctrlKey || false,
          shiftKey: inputData.shiftKey || false,
          altKey: inputData.altKey || false,
          metaKey: inputData.metaKey || false
        });
        break;
      }
      case 'keyup': {
        await InputExecutor.executeKeyUp({
          key: inputData.key,
          code: inputData.code,
          ctrlKey: inputData.ctrlKey || false,
          shiftKey: inputData.shiftKey || false,
          altKey: inputData.altKey || false,
          metaKey: inputData.metaKey || false
        });
        pressedKeys.delete(inputData.code || inputData.key)
        break;
      }
      case 'text_input':
        await InputExecutor.executeTextInput({ text: inputData.text || '' })
        if (typeof window.log === 'function') window.log('文本输入已执行，字符数: ' + String(inputData.text || '').length)
        break
      case 'lock_screen':
        await InputExecutor.executeLockScreen()
        if (typeof window.log === 'function') window.log('锁屏命令已执行')
        break
      case 'unlock_screen':
        await InputExecutor.executeUnlockScreen({ password: inputData.password || '' })
        if (typeof window.log === 'function') window.log('解锁命令已执行')
        break
      default:
        if (typeof window.log === 'function') window.log('未知输入类型: ' + inputData.inputType);
    }
  } catch (e) {
    if (typeof window.log === 'function') window.log('执行输入失败: ' + e.message)
  }
}

function simulateMouseMove(x, y) {
  if (typeof window.log === 'function') window.log('模拟鼠标移动: ' + x + ', ' + y)
  InputExecutor.executeMouseMove({
    x: x,
    y: y,
    screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
    screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
  }).catch(e => { if (typeof window.log === 'function') window.log('执行鼠标移动失败: ' + e.message) })
}

function simulateMouseDown(x, y, button) {
  if (typeof window.log === 'function') window.log('模拟鼠标按下: ' + x + ', ' + y + ', button: ' + button)
  InputExecutor.executeMouseDown({
    x: x,
    y: y,
    button: button,
    screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
    screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
  }).catch(e => { if (typeof window.log === 'function') window.log('执行鼠标按下失败: ' + e.message) })
}

function simulateMouseUp(x, y, button) {
  if (typeof window.log === 'function') window.log('模拟鼠标释放: ' + x + ', ' + y + ', button: ' + button)
  InputExecutor.executeMouseUp({
    x: x,
    y: y,
    button: button,
    screenWidth: s.matrixTransformer?.remoteScreenWidth || 1920,
    screenHeight: s.matrixTransformer?.remoteScreenHeight || 1080
  }).catch(e => { if (typeof window.log === 'function') window.log('执行鼠标释放失败: ' + e.message) })
}

function simulateWheel(deltaY, deltaX) {
  if (typeof window.log === 'function') window.log('模拟滚轮: deltaY=' + deltaY + ', deltaX=' + deltaX)
  InputExecutor.executeMouseWheel({
    deltaY: deltaY
  }).catch(e => { if (typeof window.log === 'function') window.log('执行滚轮失败: ' + e.message) })
}

function simulateKeyDown(code, key, modifiers) {
  if (typeof window.log === 'function') window.log('模拟键盘按下: ' + code + ', key: ' + key +
      ', ctrl: ' + (modifiers.ctrlKey || false) +
      ', shift: ' + (modifiers.shiftKey || false) +
      ', alt: ' + (modifiers.altKey || false))
  InputExecutor.executeKeyDown({
    key: key,
    code: code,
    ctrlKey: modifiers.ctrlKey || false,
    shiftKey: modifiers.shiftKey || false,
    altKey: modifiers.altKey || false,
    metaKey: modifiers.metaKey || false
  }).catch(e => { if (typeof window.log === 'function') window.log('执行键盘按下失败: ' + e.message) })
}

function simulateKeyUp(code, key, modifiers) {
  if (typeof window.log === 'function') window.log('模拟键盘释放: ' + code + ', key: ' + key)
  InputExecutor.executeKeyUp({
    key: key,
    code: code,
    ctrlKey: modifiers.ctrlKey || false,
    shiftKey: modifiers.shiftKey || false,
    altKey: modifiers.altKey || false,
    metaKey: modifiers.metaKey || false
  }).catch(e => { if (typeof window.log === 'function') window.log('执行键盘释放失败: ' + e.message) })
}

export {
  handleReceivedInput,
  releaseAllRemoteInput,
  simulateMouseMove,
  simulateMouseDown,
  simulateMouseUp,
  simulateWheel,
  simulateKeyDown,
  simulateKeyUp
}
