# YCDesk Credential Provider 安装与验证指南

## 安全要求

- 必须从当前 YCDesk 仓库源码构建 Credential Provider DLL。
- **禁止复制 RemoteDesk 或其他项目的 DLL，也禁止使用旧版预编译 DLL。** 当前凭据交接格式使用 Windows DPAPI machine-scope 加密，DLL 必须包含匹配的 `CryptUnprotectData` 解密实现。
- 自动解锁只接受 DPAPI 保护的凭据文件。解密失败、文件格式无效或 ACL 设置失败时，必须拒绝自动解锁并回到手动登录；不得回退读取旧版明文文件。

## 前置条件

- Windows 10/11 x64
- Visual Studio 2022（Desktop development with C++ 工作负载）
- CMake 3.15 或更高版本
- Node.js 22（用于 YCDesk 应用构建）

## 从源码构建

在仓库根目录执行：

```powershell
npm ci
npm run build:portable --workspace=windows
```

Windows workspace 的 `prebuild` 会自动：
1. 同步 shared 模块与依赖；
2. 使用 CMake 编译 `windows/credential_provider`；
3. 将新生成的 `YCDeskCredentialProvider.dll` 放入 `windows/bin`；
4. 再由 electron-builder 将该 DLL 放入安装包资源目录。

如需单独编译并验证 C++ 项目：

```powershell
cmake -S windows/credential_provider -B windows/credential_provider/build -A x64
cmake --build windows/credential_provider/build --config Release --parallel
```

如果 C++ 构建失败，停止打包；不得跳过原生 DLL 构建或沿用旧 DLL。

## 安装

使用 YCDesk 安装包进行每机安装。安装程序会注册 Credential Provider DLL。完成安装后重启 Windows，使 LogonUI 加载新的 Provider。

## 凭据交接机制

1. Electron 主进程将用户名和密码组合为 UTF-16LE payload。
2. PowerShell/.NET 调用 `ProtectedData.Protect(..., DataProtectionScope.LocalMachine)` 加密 payload。
3. 仅 DPAPI 密文写入 `C:\\ProgramData\\YCDesk\\unlock_creds.dat`。
4. 目录 DACL 仅授予当前交互用户、SYSTEM 和本机 Administrators。
5. Credential Provider 使用 `CryptUnprotectData` 解密一次性文件，校验用户名、密码和终止符结构。
6. 文件在读取后立即删除；加密缓冲区、解密缓冲区和临时明文缓冲区尽可能清零。
7. 任何失败均 fail closed，转为手动登录。

DPAPI 使用 machine scope 是因为 Credential Provider 在 Windows 登录安全上下文中运行，可能与创建密文的交互用户不是同一登录上下文。访问控制仍由 ProgramData 目录 DACL 限制；machine-scope DPAPI 本身不代替文件 ACL。

## 验证清单

- [ ] Windows CI 的 Credential Provider CMake 编译通过。
- [ ] Windows 单元测试和集成测试通过。
- [ ] 安装包内包含本次构建的 DLL，且版本与 JS 加密实现一致。
- [ ] 在真实 Windows 安装环境验证 ProgramData DACL。
- [ ] 使用真实账户验证 DPAPI 加密和 SYSTEM/LogonUI 解密。
- [ ] 验证错误密文、截断文件、旧版明文文件均不会触发自动登录。
- [ ] 验证一次性凭据文件在成功和失败路径均被清理。
- [ ] 验证 DPAPI 或 ACL 失败时手动登录仍可使用。

## 生产部署限制

GitHub CI 的 C++ 编译只能证明源码可编译，不能替代真实 Windows 安装验证。完成上述安装环境测试前，不得将 Credential Provider 自动解锁标记为生产就绪。
