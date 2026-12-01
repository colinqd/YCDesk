const { exec, execFile } = require('child_process')
const path = require('path')
const fs = require('fs')

/**
 * 锁屏与多策略解锁模块
 */
function createScreenLockActions({
  credentialsManager,
  sharedMemoryManager,
  log,
  diagLog
}) {
  let unlockInProgress = false

  function getPowerShellPath() {
    const sysRoot = process.env.SystemRoot || process.env.SYSTEMROOT || 'C:\\Windows'
    return path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  }

  function handleLockScreen() {
    log('info', '[锁屏] ========== handleLockScreen 开始执行 ==========')
    diagLog('handleLockScreen START')

    const systemRoot = process.env.SystemRoot || 'C:\\Windows'
    const rundll32Path = path.join(systemRoot, 'System32', 'rundll32.exe')

    log('info', '[锁屏] 系统目录: ' + systemRoot)
    log('info', '[锁屏] rundll32路径: ' + rundll32Path)
    diagLog('rundll32路径: ' + rundll32Path)

    try {
      log('info', '[锁屏] 方法1: 使用完整路径执行 rundll32.exe')
      diagLog('尝试方法1: 完整路径')

      execFile(rundll32Path, ['user32.dll,LockWorkStation'], (err) => {
        if (err) {
          log('error', '[锁屏] 方法1失败:', err.message)
          diagLog('方法1失败: ' + err.message)

          log('info', '[锁屏] 方法2: 尝试 PowerShell')
          diagLog('尝试方法2: PowerShell')

          const psPath = getPowerShellPath()

          execFile(psPath, [
            '-ExecutionPolicy', 'Bypass',
            '-NoProfile',
            '-WindowStyle', 'Hidden',
            '-Command',
            '(New-Object -ComObject Shell.Application).Windows() | ForEach-Object { $_.Quit() }; rundll32.exe user32.dll,LockWorkStation'
          ], { timeout: 10000 }, (psErr) => {
            if (psErr) {
              log('error', '[锁屏] 方法2失败:', psErr.message)
              diagLog('方法2失败: ' + psErr.message)

              log('info', '[锁屏] 方法3: 尝试直接调用 user32.dll')
              diagLog('尝试方法3: user32.dll')

              exec('cmd /c "rundll32.exe user32.dll,LockWorkStation"', (cmdErr) => {
                if (cmdErr) {
                  log('error', '[锁屏] 方法3失败:', cmdErr.message)
                  diagLog('方法3失败: ' + cmdErr.message)
                } else {
                  log('info', '[锁屏] 方法3成功')
                  diagLog('方法3成功')
                }
              })
            } else {
              log('info', '[锁屏] 方法2成功')
              diagLog('方法2成功')
            }
          })
        } else {
          log('info', '[锁屏] 方法1成功')
          diagLog('方法1成功')
        }
      })
    } catch (e) {
      log('error', '[锁屏] 异常:', e.message)
      diagLog('异常: ' + e.message)
    }

    log('info', '[锁屏] ========== handleLockScreen 完成 ==========')
    diagLog('handleLockScreen END')
  }

  function executeTscon(sessionId, resolve, reject) {
    const taskName = 'YCDeskUnlock'
    log('info', `[tscon] 清理旧任务: ${taskName}`)

    execFile('schtasks', ['/delete', '/tn', taskName, '/f'], { timeout: 3000 }, (deleteErr) => {
      if (deleteErr) {
        log('info', `[tscon] 旧任务不存在或清理失败（可忽略）: ${deleteErr.message}`)
      } else {
        log('info', '[tscon] 旧任务已清理')
      }

      const tsconCmd = `tscon.exe ${sessionId} /dest:console`
      log('info', `[tscon] 准备创建计划任务: "${tsconCmd}"`)

      execFile('schtasks', [
        '/create', '/tn', taskName,
        '/tr', tsconCmd,
        '/sc', 'once', '/st', '00:00',
        '/ru', 'SYSTEM', '/f'
      ], { timeout: 5000 }, (createErr) => {
        if (createErr) {
          log('error', `[tscon] 创建计划任务失败: ${createErr.message}`)
          reject(createErr)
          return
        }

        log('info', '[tscon] 计划任务创建成功，正在执行...')
        execFile('schtasks', ['/run', '/tn', taskName], { timeout: 5000 }, (runErr) => {
          log('info', '[tscon] 计划任务执行完毕，正在清理...')
          execFile('schtasks', ['/delete', '/tn', taskName, '/f'], { timeout: 3000 }, () => {
            if (runErr) {
              log('warn', `[tscon] 执行计划任务失败: ${runErr.message}`)
              reject(runErr)
            } else {
              log('info', '[tscon] ✅ tscon.exe 解锁命令已成功执行')
              log('info', '[tscon] ========== unlockViaTscon 结束 ==========')
              resolve(true)
            }
          })
        })
      })
    })
  }

  async function unlockViaTscon() {
    log('info', '[tscon] ========== unlockViaTscon 开始 ==========')
    return new Promise((resolve, reject) => {
      log('info', '[tscon] 正在获取当前控制台会话ID...')

      const powershellPath = getPowerShellPath()
      execFile(powershellPath, [
        '-Command',
        `try { $sessions = query session; $consoleLine = $sessions | Where-Object { $_ -match 'console' }; if ($consoleLine) { ($consoleLine -split '\\s+')[2] } else { (query session | Where-Object { $_ -match '^>' }) -split '\\s+' | Select-Object -Index 2 } } catch { $env:SESSIONNAME -replace '.*?(\\d+)', '$1' }`
      ], { timeout: 5000 }, (err, stdout) => {
        if (err) {
          log('warn', `[tscon] 获取会话ID失败: ${err.message}`)
          reject(err)
          return
        }

        const sessionId = stdout.trim()
        log('info', `[tscon] 获取到会话ID: "${sessionId}"`)

        if (!sessionId || !/^\d+$/.test(sessionId)) {
          log('warn', `[tscon] 会话ID无效: "${sessionId}"，尝试使用默认会话ID 1`)
          executeTscon('1', resolve, reject)
        } else {
          executeTscon(sessionId, resolve, reject)
        }
      })
    })
  }

  async function unlockViaSendInput(password) {
    log('info', `[SendInput] ========== unlockViaSendInput 开始，密码长度: ${password.length} ==========`)
    const b64Password = Buffer.from(password, 'utf16le').toString('base64')
    log('info', `[SendInput] Base64密码长度: ${b64Password.length}`)

    const escapedPassword = b64Password
      .replace(/'/g, "''")
      .replace(/"/g, '`"')
      .replace(/\$/g, '`$')
      .replace(/`/g, '``')

    const psScript = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class InputHelper {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public KEYBDINPUT ki;
        public uint padding1;
        public uint padding2;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr FindWindowEx(IntPtr hwndParent, IntPtr hwndChildAfter, string lpszClass, string lpszWindow);

    [DllImport("user32.dll")]
    public static extern int GetWindowText(IntPtr hWnd, System.Text.StringBuilder lpString, int nMaxCount);

    public const uint INPUT_KEYBOARD = 1;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    public static void TypeString(string text) {
        foreach (char c in text) {
            INPUT[] inputs = new INPUT[2];
            inputs[0].type = INPUT_KEYBOARD;
            inputs[0].ki.wScan = (ushort)c;
            inputs[0].ki.dwFlags = KEYEVENTF_UNICODE;
            inputs[1].type = INPUT_KEYBOARD;
            inputs[1].ki.wScan = (ushort)c;
            inputs[1].ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
        }
    }

    public static void TapKey(ushort vk) {
        INPUT[] inputs = new INPUT[2];
        inputs[0].type = INPUT_KEYBOARD;
        inputs[0].ki.wVk = vk;
        inputs[1].type = INPUT_KEYBOARD;
        inputs[1].ki.wVk = vk;
        inputs[1].ki.dwFlags = KEYEVENTF_KEYUP;
        SendInput(2, inputs, Marshal.SizeOf(typeof(INPUT)));
    }
}
"@

# Step 1: 唤醒锁屏界面
for ($i = 0; $i -lt 5; $i++) {
    [InputHelper]::TapKey(0x20)
    Start-Sleep -Milliseconds 200
}
Start-Sleep -Milliseconds 1000

# Step 2: 清除可能存在的旧输入
for ($i = 0; $i -lt 50; $i++) {
    [InputHelper]::TapKey(0x08)
    Start-Sleep -Milliseconds 50
}
Start-Sleep -Milliseconds 500

# Step 3: 输入密码
$pwdBytes = [System.Convert]::FromBase64String("${escapedPassword}")
$pwdText = [System.Text.Encoding]::Unicode.GetString($pwdBytes)

foreach ($c in $pwdText.ToCharArray()) {
    [InputHelper]::TypeString($c.ToString())
    Start-Sleep -Milliseconds 100
}

# Step 4: 等待后按回车
Start-Sleep -Milliseconds 1000
[InputHelper]::TapKey(0x0D)
`

    log('info', '[SendInput] 正在执行 PowerShell 解锁脚本...')
    const powershellPath = getPowerShellPath()
    log('info', `[SendInput] PowerShell 路径: ${powershellPath}`)
    return new Promise((resolve, reject) => {
      const child = execFile(powershellPath, [
        '-ExecutionPolicy', 'Bypass',
        '-NonInteractive',
        '-WindowStyle', 'Hidden',
        '-NoProfile',
        '-Command', psScript
      ], { timeout: 30000, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          log('warn', `[SendInput] 解锁脚本出错: ${err.message}`)
          if (stdout) log('info', `[SendInput] stdout: ${stdout.trim()}`)
          if (stderr) log('info', `[SendInput] stderr: ${stderr.trim()}`)
          reject(err)
        } else {
          log('info', '[SendInput] ✅ 解锁脚本执行成功')
          if (stdout) log('info', `[SendInput] stdout: ${stdout.trim()}`)
          if (stderr) log('info', `[SendInput] stderr: ${stderr.trim()}`)
          log('info', '[SendInput] ========== unlockViaSendInput 结束 ==========')
          resolve()
        }
      })

      child.on('error', (e) => {
        log('error', `[SendInput] PowerShell 进程错误: ${e.message}`)
        reject(e)
      })
    })
  }

  async function handleUnlockScreen(remotePassword) {
    diagLog(`handleUnlockScreen START, remotePassword length=${remotePassword ? remotePassword.length : 0}`)
    log('info', '═══════════════════════════════════════════')
    log('info', '[解锁] handleUnlockScreen 开始执行')
    log('info', `[解锁] remotePassword 存在: ${!!remotePassword}, 长度: ${remotePassword ? remotePassword.length : 0}`)

    if (unlockInProgress) {
      diagLog('handleUnlockScreen: unlock already in progress, ignoring')
      log('warn', '[解锁] 解锁已在进行中，忽略重复请求')
      return
    }

    unlockInProgress = true

    try {
      const hasRemotePassword = remotePassword && remotePassword.length > 0
      log('info', `[解锁] remotePassword 存在: ${hasRemotePassword}, 长度: ${remotePassword ? remotePassword.length : 0}`)

      let passwordToUse = null
      let passwordSource = null

      try {
        diagLog('handleUnlockScreen: reading local password...')
        log('info', '[解锁] 尝试读取本地保存的密码...')
        const localResult = await credentialsManager.getUnlockPassword()
        log('info', `[解锁] 本地密码结果: ${JSON.stringify(localResult)}`)
        if (localResult.success && localResult.password) {
          passwordToUse = localResult.password
          passwordSource = '本地'
          diagLog(`handleUnlockScreen: local password found, length=${passwordToUse.length}`)
          log('info', `[解锁] 使用本地保存的密码，长度: ${passwordToUse.length}`)
        } else {
          diagLog('handleUnlockScreen: no local password')
          log('info', '[解锁] 本地密码读取失败或无密码')
        }
      } catch (e) {
        diagLog(`handleUnlockScreen: local password read error: ${e.message}`)
        log('error', `[解锁] 读取本地密码出错: ${e.message}`)
      }

      if (!passwordToUse && hasRemotePassword) {
        passwordToUse = remotePassword
        passwordSource = '远程'
        diagLog(`handleUnlockScreen: using remote password, length=${passwordToUse.length}`)
        log('info', `[解锁] 使用远程传入的密码，长度: ${passwordToUse.length}`)
      }

      // 方案 0: 临时文件 + 解锁辅助脚本
      if (passwordToUse) {
        log('info', '[解锁] 方案 0: 写入临时密码文件...')
        try {
          const shmResult = await sharedMemoryManager.writePasswordSimple(passwordToUse)
          log('info', `[解锁] 临时文件写入结果: ${JSON.stringify(shmResult)}`)
          if (shmResult.success) {
            log('info', '[解锁] ✅ 密码已写入临时文件')

            const helperPath = path.join(__dirname, '../../resources/unlock-helper.ps1')
            log('info', `[解锁] 调用解锁辅助脚本: ${helperPath}`)

            const psPath = getPowerShellPath()

            if (fs.existsSync(helperPath)) {
              execFile(psPath, [
                '-ExecutionPolicy', 'Bypass',
                '-NoProfile',
                '-WindowStyle', 'Normal',
                '-File', helperPath
              ], { timeout: 30000 }, (err, stdout, stderr) => {
                if (err) {
                  log('warn', `[解锁] 辅助脚本执行失败: ${err.message}`)
                  if (stdout) log('info', `[解锁] 辅助脚本 stdout: ${stdout.trim()}`)
                  if (stderr) log('info', `[解锁] 辅助脚本 stderr: ${stderr.trim()}`)
                } else {
                  log('info', `[解锁] ✅ 辅助脚本执行成功: ${stdout.trim()}`)
                }
              })
            } else {
              log('warn', `[解锁] 辅助脚本不存在: ${helperPath}`)
            }
          }
        } catch (e) {
          log('warn', `[解锁] 临时文件写入失败: ${e.message}`)
        }
      }

      const usernameToUse = process.env.USERNAME || process.env.USER || 'Administrator'
      log('info', `[解锁] 当前用户名: ${usernameToUse}`)

      // 始终尝试 Credential Provider 解锁
      diagLog(`handleUnlockScreen: trying CP with user=${usernameToUse}, hasPwd=${!!passwordToUse}`)
      log('info', '[解锁] 尝试 Credential Provider 解锁...')
      try {
        const cpUsername = usernameToUse || process.env.USERNAME || 'Administrator'
        const cpPassword = passwordToUse || ''

        const cpResult = await credentialsManager.unlockWithCredentialProvider(cpUsername, cpPassword)
        diagLog(`handleUnlockScreen: CP result: ${JSON.stringify(cpResult)}`)
        log('info', `[解锁] Credential Provider 结果: ${JSON.stringify(cpResult)}`)
        if (cpResult.success) {
          diagLog('handleUnlockScreen: CP credentials set, CP DLL will auto-detect via polling')
          log('info', '[解锁] ✅ Credential Provider 凭据已设置，CP DLL 轮询检测中')
          log('info', '═══════════════════════════════════════════')
          return
        }
        log('warn', `[解锁] Credential Provider 设置失败: ${cpResult.message}`)
      } catch (e) {
        diagLog(`handleUnlockScreen: CP exception: ${e.message}`)
        log('warn', `[解锁] Credential Provider 异常: ${e.message}`)
      }

      const { getServiceIntegration } = require('../service-integration')
      const serviceIntegration = getServiceIntegration()
      const serviceModeEnabled = serviceIntegration.isServiceModeEnabled()

      log('info', `[解锁] 服务模式状态: ${serviceModeEnabled ? '已启用' : '未启用'}, 密码来源: ${passwordSource || '无'}`)

      if (serviceModeEnabled && passwordToUse) {
        log('info', '[解锁] 尝试通过服务模式解锁...')
        try {
          log('info', `[解锁] 调用 serviceIntegration.unlockScreen(密码长度=${passwordToUse.length})`)
          const result = await serviceIntegration.unlockScreen(passwordToUse)
          log('info', `[解锁] 服务模式完整返回: ${JSON.stringify(result)}`)
          if (result && result.data && result.data.success) {
            log('info', '[解锁] ✅ 服务模式解锁成功，结束流程')
            log('info', '═══════════════════════════════════════════')
            return
          }
          log('warn', '[解锁] 服务模式返回未成功，尝试其他方式')
        } catch (e) {
          log('warn', `[解锁] 服务模式解锁出错: ${e.message}`)
        }
      } else if (serviceModeEnabled && !passwordToUse) {
        log('warn', '[解锁] 服务模式已启用但无可用密码，跳过服务模式')
      }

      if (passwordToUse) {
        log('info', `[解锁] 尝试 SendInput API 解锁（密码来源: ${passwordSource}, 长度: ${passwordToUse.length}）...`)
        try {
          await unlockViaSendInput(passwordToUse)
          log('info', '[解锁] ✅ SendInput 解锁已执行，结束流程')
          log('info', '═══════════════════════════════════════════')
          return
        } catch (e) {
          log('warn', `[解锁] SendInput 解锁失败: ${e.message}`)
        }
      } else {
        log('warn', '[解锁] 没有可用密码，跳过 SendInput 方式')
      }

      log('info', '[解锁] 尝试 tscon.exe 解锁（无需密码）...')
      try {
        const tsconResult = await unlockViaTscon()
        if (tsconResult) {
          log('info', '[解锁] ✅ tscon.exe 解锁成功')
          log('info', '═══════════════════════════════════════════')
          return
        }
      } catch (e) {
        log('warn', `[解锁] tscon.exe 解锁失败: ${e.message}`)
      }

      log('warn', '[解锁] ❌ 所有解锁方式均失败')
      log('info', '═══════════════════════════════════════════')
    } finally {
      unlockInProgress = false
      log('info', '[解锁] unlockInProgress 标志已重置')
    }
  }

  return {
    handleLockScreen,
    handleUnlockScreen,
    isUnlockInProgress: () => unlockInProgress
  }
}

module.exports = { createScreenLockActions }
