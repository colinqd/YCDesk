# Changelog

## [0.2.1] - 2026-12-01

### 新增
- 信令服务端集成测试套件（`server/__tests__/server-module.test.js`）与健康/状态接口验证
- Android 前端纯逻辑单元测试（`android/__tests__/storage-logic.test.mjs`）及模块化拆分（`storage-logic.js`、`storage-manager.js`、`session-controller.js`）
- Android 非阻塞可访问确认弹窗（替换原生 `window.confirm()`），支持键盘导航与焦点恢复
- CI 流水线集成服务端与 Android 单元测试任务

### 修复
- 修复信令服务端对离线目标发起 `connect-request` 时产生 5 分钟孤立会话泄漏的问题
- 修复信令服务端重启后 Express 路由重复叠加问题并补充 `closeAllConnections` 与定时器 `.unref()`
- 修复 Windows 主进程 `watchdogStatusInterval` 在重启或停止看门狗时未清理的隐患
- 补充 Android 折叠面板与日志切换按钮的 `aria-expanded` 及键盘交互支持

## [0.1.0] - 2026-06-16

### 新增
- Android 平台完整支持
- Linux 平台 GUI 客户端
- 信令服务器 GUI 版本（server-gui）
- SendInput 输入迁移（Windows）
- 文件传输模块
- 剪贴板同步
- 数据通道管理与自动恢复
- 多显示器支持
- 性能监控与崩溃报告
- 完善直连模式与信令模式
- Android 屏幕捕获插件（YUV → RGB）

### 修复
- 修复 Windows 直连模式无法建立连接的问题
- 修复 socket.io-client 打包缺失
- 修复信令服务器持久化问题
- 修复按钮状态管理
- 修复数据通道恢复
- 增强断开保护

### 变更
- robotjs → SendInput 全面迁移
- 统一跨平台共享代码（shared/）
- 优化视频传输通道（optimized-video）
- 完善连接生命周期管理

## [0.0.2] - 2024-05-24

### 修复
- 修复 Windows 直连模式无法建立连接的问题
- 添加优化视频传输通道（optimized-video）
- 统一 ICE 服务器配置为空用于直连模式
- 完善连接生命周期管理
- 修复所有平台共享文件同步问题

### 功能增强
- 优化直连模式连接流程
- 添加优化视频传输通道
- 完善错误处理机制

## [0.0.1] - 2024-05-24

### 初始发布
- 基础远程桌面功能
- 信令服务器模式
- Windows 客户端

