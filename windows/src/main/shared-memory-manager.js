const childProcess = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { createLogger } = require('./logger');

const logger = createLogger();

/**
 * 共享内存管理器
 * 用于与 Credential Provider 通信
 */
class SharedMemoryManager {
    constructor() {
        this.sharedMemoryName = 'Global\\YCDeskUnlockCredentials';
        this.helperPath = path.join(__dirname, 'shared-memory-helper.exe');
    }

    /**
     * 写入密码到共享内存
     * @param {string} password - 密码
     */
    async writePassword(password) {
        logger.info('[SharedMemoryManager] 写入密码到共享内存...');
        if (!password || typeof password !== 'string') {
            return { success: false, error: '密码不能为空' };
        }

        const tempPs1 = path.join(os.tmpdir(), `ycdesk_shm_${Date.now()}.ps1`);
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

            fs.writeFileSync(tempPs1, ps1Code, { encoding: 'utf8', mode: 0o600 });

            const psPath = path.join(process.env.SystemRoot || 'C:\\Windows',
                'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

            const childEnv = { ...process.env, YCDESK_SHM_SECRET: password };

            const result = await new Promise((resolve) => {
                const proc = childProcess.spawn(psPath, [
                    '-NoProfile',
                    '-ExecutionPolicy', 'Bypass',
                    '-File', tempPs1
                ], {
                    windowsHide: true,
                    env: childEnv
                });

                let stdout = '';
                let stderr = '';
                proc.stdout.on('data', (data) => {
                    stdout += data.toString();
                });
                proc.stderr.on('data', (data) => {
                    stderr += data.toString();
                });

                proc.on('close', (code) => {
                    resolve({
                        success: code === 0,
                        output: stdout.trim(),
                        ...(code !== 0 && stderr ? { error: stderr.trim() } : {})
                    });
                });

                proc.on('error', (err) => {
                    resolve({
                        success: false,
                        error: err.message
                    });
                });
            });

            if (result.success) {
                return result;
            }

            // 共享内存不可用时回退到受限临时文件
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
                if (fs.existsSync(tempPs1)) {
                    fs.unlinkSync(tempPs1);
                }
            } catch (e) {}
        }
    }

    /**
     * 简单的密码写入（受限权限的临时文件）
     * 这是保底方案
     */
    async writePasswordSimple(password) {
        try {
            if (!password || typeof password !== 'string') {
                return { success: false, error: '密码不能为空' };
            }
            const tempFile = path.join(os.tmpdir(), 'ycdesk_unlock_password.dat');
            const buf = Buffer.from(password, 'utf8');
            fs.writeFileSync(tempFile, buf, { mode: 0o600 });
            buf.fill(0);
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
        try {
            const tempFile = path.join(os.tmpdir(), 'ycdesk_unlock_password.dat');
            if (fs.existsSync(tempFile)) {
                try {
                    const size = fs.statSync(tempFile).size;
                    if (size > 0) {
                        fs.writeFileSync(tempFile, Buffer.alloc(size, 0));
                    }
                } catch (e) {}
                fs.unlinkSync(tempFile);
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
module.exports = sharedMemoryManager;
