const childProcess = require('child_process');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { createLogger } = require('./logger');

const logger = createLogger();
const DEFAULT_SPAWN_TIMEOUT_MS = 8000;

/**
 * 共享内存管理器
 * 用于与 Credential Provider 通信
 */
class SharedMemoryManager {
    constructor(options = {}) {
        this.sharedMemoryName = 'Global\\YCDeskUnlockCredentials';
        this.helperPath = path.join(__dirname, 'shared-memory-helper.exe');
        this.timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
            ? options.timeoutMs
            : DEFAULT_SPAWN_TIMEOUT_MS;
        this._spawn = options.spawn || null;
        this._fs = options.fs || null;
        this._tmpDir = options.tmpDir || os.tmpdir();
    }

    /**
     * 写入密码到共享内存
     * @param {string} password - 密码
     */
    async writePassword(password, options = {}) {
        logger.info('[SharedMemoryManager] 写入密码到共享内存...');
        if (!password || typeof password !== 'string') {
            return { success: false, error: '密码不能为空' };
        }

        const spawnFn = this._spawn || childProcess.spawn;
        const fsApi = this._fs || fs;
        const timeoutMs = Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
            ? options.timeoutMs
            : this.timeoutMs;
        const randomSuffix = crypto.randomBytes(8).toString('hex');
        const tempPs1 = path.join(this._tmpDir, `ycdesk_shm_${process.pid}_${randomSuffix}.ps1`);
        // 隔离临时环境变量对象，不污染父进程 process.env
        const childEnv = { ...process.env, YCDESK_SHM_SECRET: password };

        try {
            const ps1Code = `
$password = $env:YCDESK_SHM_SECRET
if ([string]::IsNullOrEmpty($password)) {
    Write-Error "MISSING_SECRET"
    exit 1
}

try {
    Add-Type -TypeDefinition @'
    using System;
    using System.IO.MemoryMappedFiles;
    using System.Text;

    public class SharedMemoryHelper {
        public static void Write(string name, string data) {
            using (var mmf = MemoryMappedFile.CreateOrOpen(name, 4096)) {
                using (var stream = mmf.CreateViewStream()) {
                    byte[] buffer = Encoding.UTF8.GetBytes(data + "\\0");
                    stream.Write(buffer, 0, buffer.Length);
                    Array.Clear(buffer, 0, buffer.Length);
                }
            }
        }
    }
'@
    [SharedMemoryHelper]::Write("Global\\YCDeskUnlockCredentials", $password)
    Write-Host "SUCCESS_MEMORY_MAPPED"
}
catch {
    Write-Error $_.Exception.Message
    exit 1
}
finally {
    $env:YCDESK_SHM_SECRET = $null
}
`;

            fsApi.writeFileSync(tempPs1, ps1Code, { encoding: 'utf8', mode: 0o600 });

            const psPath = path.join(process.env.SystemRoot || 'C:\\Windows',
                'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

            const result = await new Promise((resolve) => {
                let settled = false;
                let timer = null;
                let proc = null;

                const finish = (res) => {
                    if (settled) return;
                    settled = true;
                    if (timer) {
                        clearTimeout(timer);
                        timer = null;
                    }
                    resolve(res);
                };

                try {
                    proc = spawnFn(psPath, [
                        '-NoProfile',
                        '-ExecutionPolicy', 'Bypass',
                        '-File', tempPs1
                    ], {
                        windowsHide: true,
                        env: childEnv
                    });
                } catch (spawnErr) {
                    finish({ success: false, error: spawnErr.message });
                    return;
                }

                timer = setTimeout(() => {
                    logger.warn(`[SharedMemoryManager] 共享内存写入超时 (${timeoutMs}ms)，回退到受限临时文件`);
                    try {
                        if (proc && typeof proc.kill === 'function') {
                            proc.kill('SIGKILL');
                        }
                    } catch (_) {}
                    finish({ success: false, timedOut: true, error: `共享内存写入超时 (${timeoutMs}ms)` });
                }, timeoutMs);
                if (typeof timer.unref === 'function') timer.unref();

                let stdout = '';
                let stderr = '';
                if (proc.stdout) {
                    proc.stdout.on('data', (data) => {
                        stdout += data.toString();
                    });
                }
                if (proc.stderr) {
                    proc.stderr.on('data', (data) => {
                        stderr += data.toString();
                    });
                }

                proc.on('close', (code) => {
                    finish({
                        success: code === 0,
                        output: stdout.trim(),
                        ...(code !== 0 && stderr ? { error: stderr.trim() } : {})
                    });
                });

                proc.on('error', (err) => {
                    finish({
                        success: false,
                        error: err.message
                    });
                });
            });

            if (result.success) {
                return result;
            }

            // 共享内存不可用或超时时回退到受限临时文件
            return await this.writePasswordSimple(password);
        }
        catch (error) {
            logger.error('[SharedMemoryManager] 错误:', error.message);
            return {
                success: false,
                error: error.message
            };
        } finally {
            try {
                if (fsApi.existsSync(tempPs1)) {
                    fsApi.unlinkSync(tempPs1);
                }
            } catch (e) {}
        }
    }

    /**
     * 简单的密码写入（受限权限的临时文件）
     * 这是保底方案
     */
    async writePasswordSimple(password) {
        const fsApi = this._fs || fs;
        try {
            if (!password || typeof password !== 'string') {
                return { success: false, error: '密码不能为空' };
            }
            const tempFile = path.join(this._tmpDir, 'ycdesk_unlock_password.dat');
            const buf = Buffer.from(password, 'utf8');
            try {
                fsApi.writeFileSync(tempFile, buf, { mode: 0o600 });
            } finally {
                buf.fill(0);
            }
            logger.info('[SharedMemoryManager] 密码已安全写入临时文件');
            return { success: true };
        } catch (error) {
            logger.error('[SharedMemoryManager] 错误:', error.message);
            return { success: false, error: error.message };
        }
    }

    /**
     * 清除密码
     */
    async clearPassword() {
        const fsApi = this._fs || fs;
        try {
            const tempFile = path.join(this._tmpDir, 'ycdesk_unlock_password.dat');
            if (fsApi.existsSync(tempFile)) {
                try {
                    const size = fsApi.statSync(tempFile).size;
                    if (size > 0) {
                        fsApi.writeFileSync(tempFile, Buffer.alloc(size, 0));
                    }
                } catch (e) {}
                fsApi.unlinkSync(tempFile);
            }
            logger.info('[SharedMemoryManager] 密码已清除');
            return { success: true };
        } catch (error) {
            logger.error('[SharedMemoryManager] 错误:', error.message);
            return { success: false, error: error.message };
        }
    }
}

const sharedMemoryManager = new SharedMemoryManager();
sharedMemoryManager.SharedMemoryManager = SharedMemoryManager;
sharedMemoryManager.DEFAULT_SPAWN_TIMEOUT_MS = DEFAULT_SPAWN_TIMEOUT_MS;
module.exports = sharedMemoryManager;
