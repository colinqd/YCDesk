# YCDesk Server GUI

YCDesk 信令服务器 - 图形界面版本

## 功能特性

- ✅ HTTP/WS 模式（仅限受信任网络/开发环境，仍要求认证令牌）
- ✅ HTTPS/WSS 模式（生产环境推荐，证书错误时拒绝启动，不降级）
- ✅ 信令认证（必须配置至少 32 字节的共享令牌）
- ✅ 实时运行日志显示
- ✅ 一键启动/停止
- ✅ 跨平台支持（Windows/Linux）

## 快速开始

### 安装依赖

```bash
cd server-gui
npm install
```

### 开发模式运行

```bash
npm run dev
```

### 打包可执行文件

```bash
# Windows
npm run build:win

# Linux
npm run build:linux

# 全部平台
npm run build
```

## 使用说明

### HTTP/WS 模式（仅限受信任网络/开发环境）

1. 选择"HTTP / WS"模式
2. 输入至少 32 字节的随机认证令牌（客户端必须配置相同令牌）
3. 输入端口（默认 3000）
4. 点击"启动服务器"

> HTTP/WS 不加密传输。公网部署必须使用 HTTPS/WSS；HTTP 模式不应暴露到互联网。

### HTTPS/WSS 模式

1. 选择"HTTPS / WSS"模式
2. 点击"浏览"选择证书文件（.crt/.pem）
3. 点击"浏览"选择私钥文件（.key/.pem）
4. 输入至少 32 字节的随机认证令牌（客户端必须配置相同令牌）
5. 输入端口（默认 3000）
6. 点击"启动服务器"

## 生成自签名证书

如果没有证书，可以使用项目根目录的工具生成：

```bash
cd ../server

# Windows
generate-cert.bat

# Linux/Mac
./generate-cert.sh
```

证书会生成在 `server/` 目录下：
- `server.crt` - 证书文件
- `server.key` - 私钥文件

## 目录结构

```
server-gui/
├── src/
│   ├── main.js      # Electron 主进程
│   ├── preload.js   # 预加载脚本
│   ├── renderer.js  # 渲染进程
│   └── index.html   # 界面文件
├── package.json
└── README.md
```

## 技术栈

- **Electron** - 桌面应用框架
- **Node.js** - 后端运行时
- **Socket.IO** - 信令通信

## 许可证

MIT


## 认证令牌与安全启动

- GUI 启动时必须输入至少 32 字节的认证令牌；GUI 启动时请在令牌输入框中提供共享令牌。
- 命令行服务器使用 `--token` 或 `YC_DESK_AUTH_TOKEN` 配置相同令牌。
- 所有 Socket.IO 握手必须携带该令牌；未认证连接会被拒绝。
- HTTPS/WSS 模式必须同时提供有效证书和私钥。证书缺失或读取失败时服务器拒绝启动，不再自动回退到 HTTP。
- HTTP/WS 仅用于受信任网络/开发测试。令牌不能替代 TLS，明文模式下令牌可能被网络观察者截获。
- 请使用密码管理器生成随机令牌，不要将令牌提交到 Git、日志或客户端源码。
