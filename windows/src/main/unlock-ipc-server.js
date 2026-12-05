const path = require('path')
const fs = require('fs')
const { createLogger } = require('./logger')
const { execFileSync } = require('child_process')

const logger = createLogger()

const windowsSystemRoot = process.env.SystemRoot || process.env.windir || 'C:\\Windows'
const windowsPowerShellPath = path.join(windowsSystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const windowsWhoamiPath = path.join(windowsSystemRoot, 'System32', 'whoami.exe')

function applyCredentialDirectoryAcl(directoryPath, currentUserSid, runExecFileSync = execFileSync) {
  if (typeof directoryPath !== 'string' || !directoryPath ||
      typeof currentUserSid !== 'string' || !/^S-1-5-[0-9-]+$/.test(currentUserSid)) {
    throw new Error('credential_directory_acl_identity_invalid');
  }

  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$path = $env:YCDESK_ACL_PATH",
    "$userSid = $env:YCDESK_ACL_USER_SID",
    "if (-not (Test-Path -LiteralPath $path -PathType Container)) { throw 'credential_directory_missing' }",
    "$acl = Get-Acl -LiteralPath $path",
    "$acl.SetAccessRuleProtection($true, $false)",
    "foreach ($existingRule in @($acl.Access)) { [void]$acl.RemoveAccessRuleSpecific($existingRule) }",
    "$inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit",
    "$rights = [System.Security.AccessControl.FileSystemRights]::FullControl",
    "$propagation = [System.Security.AccessControl.PropagationFlags]::None",
    "$allow = [System.Security.AccessControl.AccessControlType]::Allow",
    "foreach ($sidValue in @($userSid, 'S-1-5-18', 'S-1-5-32-544')) {",
    "  $identity = New-Object System.Security.Principal.SecurityIdentifier -ArgumentList $sidValue",
    "  $rule = [System.Security.AccessControl.FileSystemAccessRule]::new($identity, $rights, $inherit, $propagation, $allow)",
    "  [void]$acl.AddAccessRule($rule)",
    "}",
    "Set-Acl -LiteralPath $path -AclObject $acl",
    "$verified = Get-Acl -LiteralPath $path",
    "if (-not $verified.AreAccessRulesProtected -or $verified.Access.Count -ne 3) { throw 'credential_directory_acl_verification_failed' }",
    "$actual = @($verified.Access | ForEach-Object { $_.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } | Sort-Object -Unique)",
    "$expected = @($userSid, 'S-1-5-18', 'S-1-5-32-544' | Sort-Object -Unique)",
    "if ($actual.Count -ne 3 -or (Compare-Object $expected $actual)) { throw 'credential_directory_acl_identity_mismatch' }",
    "foreach ($rule in $verified.Access) { if ($rule.AccessControlType -ne $allow -or $rule.FileSystemRights -ne $rights -or $rule.InheritanceFlags -ne $inherit -or $rule.PropagationFlags -ne $propagation) { throw 'credential_directory_acl_rule_mismatch' } }"
  ].join("\n");

  try {
    runExecFileSync(windowsPowerShellPath, [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script
    ], {
      env: {
        ...process.env,
        YCDESK_ACL_PATH: directoryPath,
        YCDESK_ACL_USER_SID: currentUserSid
      },
      encoding: 'utf8',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024
    })
  } catch (error) {
    const detail = Buffer.isBuffer(error.stderr)
      ? error.stderr.toString('utf8')
      : String(error.stderr || error.message || '')
    throw new Error(`credential_directory_acl_apply_failed: ${detail.slice(0, 1200)}`)
  }
}

function protectCredentialBuffer(plainBuffer, runExecFileSync = execFileSync) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$memory = New-Object System.IO.MemoryStream",
    "[Console]::OpenStandardInput().CopyTo($memory)",
    "$plain = $memory.ToArray()",
    "try {",
    "  $protected = [System.Security.Cryptography.ProtectedData]::Protect($plain, $null, [System.Security.Cryptography.DataProtectionScope]::LocalMachine)",
    "  [Console]::Out.Write([Convert]::ToBase64String($protected))",
    "} finally {",
    "  [Array]::Clear($plain, 0, $plain.Length)",
    "  $buffer = $memory.GetBuffer()",
    "  [Array]::Clear($buffer, 0, $buffer.Length)",
    "  $memory.Dispose()",
    "}"
  ].join("\n");

  const encoded = runExecFileSync(windowsPowerShellPath, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script
  ], {
    input: plainBuffer,
    encoding: 'utf8',
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    maxBuffer: 128 * 1024
  }).trim();

  if (!encoded || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
    throw new Error('dpapi_protection_failed');
  }

  const protectedBuffer = Buffer.from(encoded, 'base64');
  if (protectedBuffer.length < 32 || protectedBuffer.length > 64 * 1024) {
    protectedBuffer.fill(0);
    throw new Error('dpapi_output_invalid');
  }
  return protectedBuffer;
}

class UnlockIpcServer {
  constructor() {
    this.serverYCDesk = null
    this.serverRemoteDesk = null
    this.isRunning = false
  }

  start() {
    if (this.isRunning) return true

    // Node.js net.createServer does not expose a Windows named-pipe security descriptor.
    // Do not publish credential-bearing pipes with the default DACL. The Credential
    // Provider uses the short-lived, ACL-protected file fallback below instead.
    this.serverYCDesk = null
    this.serverRemoteDesk = null
    this.isRunning = true
    logger.info('[UnlockIpcServer] 凭据命名管道已禁用，使用受 ACL 保护的短时凭据文件')
    return true
  }

  stop() {
    if (!this.isRunning) {
      return
    }

    this.serverYCDesk = null
    this.serverRemoteDesk = null
    this.isRunning = false
    logger.info('[UnlockIpcServer] 服务器已停止')
  }


  setCredentials(username, password) {
    if (typeof username !== 'string' || !username.trim() ||
        typeof password !== 'string' || !password) {
      logger.warn('[UnlockIpcServer] 拒绝无效的解锁凭据')
      return false
    }

    const flagDir = 'C:\\ProgramData\\YCDesk'
    const flagFile = path.join(flagDir, 'unlock_ready.flag')
    const credFile = path.join(flagDir, 'unlock_creds.dat')
    const credTmpFile = path.join(flagDir, `unlock_creds.${process.pid}.${Date.now()}.tmp`)
    const usernameBuffer = Buffer.from(username, 'utf16le')
    const passwordBuffer = Buffer.from(password, 'utf16le')
    const credBuffer = Buffer.concat([usernameBuffer, Buffer.from([0, 0]), passwordBuffer, Buffer.from([0, 0])])
    let protectedBuffer = null

    try {
      if (process.platform !== 'win32') {
        logger.error('[UnlockIpcServer] 凭据文件通道仅支持 Windows')
        return false
      }

      fs.mkdirSync(flagDir, { recursive: true })
      const flagDirStats = fs.lstatSync(flagDir)
      if (!flagDirStats.isDirectory() || flagDirStats.isSymbolicLink()) {
        throw new Error('credential_directory_not_a_real_directory')
      }

      // Grant access only to the current interactive user, SYSTEM (Credential Provider),
      // and local Administrators. Any ACL failure aborts before a password is written.
      const whoami = execFileSync(
        windowsWhoamiPath, ['/user', '/fo', 'csv', '/nh'],
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
      )
      const sidMatch = whoami.match(/"(S-1-5-[0-9-]+)"/)
      if (!sidMatch) throw new Error('current_user_sid_unavailable')
      const currentUserSid = sidMatch[1]

      applyCredentialDirectoryAcl(flagDir, currentUserSid)

      // Remove orphaned temporary credential files from interrupted older handoffs.
      for (const entry of fs.readdirSync(flagDir)) {
        if (!/^unlock_creds\.\d+\.\d+\.tmp$/.test(entry)) continue
        const staleFile = path.join(flagDir, entry)
        const staleStats = fs.lstatSync(staleFile)
        if (staleStats.isFile() && !staleStats.isSymbolicLink() && staleStats.size > 0) {
          fs.writeFileSync(staleFile, Buffer.alloc(staleStats.size, 0))
        }
        fs.unlinkSync(staleFile)
      }

      // Protect the UTF-16LE payload with machine-scope DPAPI before it reaches disk.
      // The Credential Provider runs in the Windows logon context and can decrypt
      // machine-scope data; the directory DACL remains the access-control boundary.
      protectedBuffer = protectCredentialBuffer(credBuffer)

      // Create the temporary encrypted file inside the protected directory so it
      // inherits the verified DACL. Never persist the plaintext payload.
      fs.writeFileSync(credTmpFile, protectedBuffer, { flag: 'wx', mode: 0o600 })
      if (fs.existsSync(credFile)) fs.unlinkSync(credFile)
      fs.renameSync(credTmpFile, credFile)
      if (fs.existsSync(flagFile)) fs.unlinkSync(flagFile)
      fs.writeFileSync(flagFile, Date.now().toString(), { mode: 0o600 })
      logger.info('[UnlockIpcServer] 已写入受 ACL 保护的短时解锁凭据')
      return true
    } catch {
      try { if (fs.existsSync(credTmpFile)) fs.unlinkSync(credTmpFile) } catch (_) {}
      try { if (fs.existsSync(flagFile)) fs.unlinkSync(flagFile) } catch (_) {}
      try { if (fs.existsSync(credFile)) fs.unlinkSync(credFile) } catch (_) {}
      logger.error('[UnlockIpcServer] 写入受保护凭据失败；已拒绝解锁请求')
      return false
    } finally {
      usernameBuffer.fill(0)
      passwordBuffer.fill(0)
      credBuffer.fill(0)
      if (protectedBuffer) protectedBuffer.fill(0)
    }
  }

  clearCredentials() {
    logger.info('[UnlockIpcServer] 凭据已清除')

    try {
      const flagDir = 'C:\\ProgramData\\YCDesk'
      const flagFile = path.join(flagDir, 'unlock_ready.flag')
      const credFile = path.join(flagDir, 'unlock_creds.dat')
      if (fs.existsSync(flagFile)) fs.unlinkSync(flagFile)
      if (fs.existsSync(credFile)) {
        try {
          const size = fs.statSync(credFile).size
          if (size > 0) {
            fs.writeFileSync(credFile, Buffer.alloc(size, 0))
          }
        } catch (e) {}
        fs.unlinkSync(credFile)
      }
    } catch (e) {}
  }
}

const unlockIpcServer = new UnlockIpcServer()
unlockIpcServer.protectCredentialBuffer = protectCredentialBuffer
unlockIpcServer.applyCredentialDirectoryAcl = applyCredentialDirectoryAcl

module.exports = unlockIpcServer
