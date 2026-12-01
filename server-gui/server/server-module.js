const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');
const cors = require('cors');

class SignalingServer {
  constructor(options = {}) {
    this.options = {
      port: Number.isInteger(options.port) ? options.port : (parseInt(process.env.PORT, 10) || 3000),
      cert: options.cert || null,
      key: options.key || null,
      noHttps: options.noHttps || false,
      authToken: options.authToken || options.token || process.env.YC_DESK_AUTH_TOKEN || null
    };
    
    this.app = express();
    this.server = null;
    this.io = null;
    this.devices = new Map();
    this.sessions = new Map();
    this.cleanupInterval = null;
    this.protocol = 'http';
    this.wsProtocol = 'ws';
    this.isRunning = false;
    
    this.onLog = options.onLog || console.log;
  }

  log(message, type = 'info') {
    this.onLog(message, type);
  }

  start() {
    if (this.isRunning) {
      this.log('服务器已经在运行中', 'warning');
      return false;
    }

    try {
      this._createServer();
      this._setupMiddleware();
      this._setupSocketIO();
      this._startServer();
      this._startCleanup();
      this.isRunning = true;
      return true;
    } catch (error) {
      this.log('启动服务器失败: ' + error.message, 'error');
      return false;
    }
  }

  stop() {
    if (!this.isRunning) {
      this.log('服务器未在运行', 'warning');
      return;
    }

    this.log('正在停止服务器...', 'info');
    
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }

    if (this.io) {
      this.io.close();
      this.io = null;
    }

    if (this.server) {
      if (typeof this.server.closeAllConnections === 'function') {
        try {
          this.server.closeAllConnections();
        } catch (_) {}
      }
      this.server.close(() => {
        this.log('服务器已停止', 'info');
      });
      this.server = null;
    }

    this.devices.clear();
    this.sessions.clear();
    this.isRunning = false;
  }

  _isValidToken(token) {
    if (!this.options.authToken) return true;
    if (typeof token !== 'string') return false;
    const expectedBuf = Buffer.from(String(this.options.authToken), 'utf8');
    const actualBuf = Buffer.from(token, 'utf8');
    if (expectedBuf.length !== actualBuf.length) return false;
    return crypto.timingSafeEqual(expectedBuf, actualBuf);
  }

  _extractValidId(rawId) {
    if (typeof rawId !== 'string') return null;
    const trimmed = rawId.trim();
    if (trimmed.length < 1 || trimmed.length > 128 || /[\r\n\0]/.test(trimmed)) {
      return null;
    }
    return trimmed;
  }

  _getAllowedOrigins() {
    if (!process.env.CORS_ORIGIN) return null;
    const origins = process.env.CORS_ORIGIN.split(',').map(s => s.trim()).filter(Boolean);
    return origins.length > 0 ? origins : null;
  }

  _createServer() {
    this.app = express();
    this.app.disable('x-powered-by');
    if (!this.options.noHttps && this.options.cert && this.options.key) {
      try {
        const httpsOptions = {
          cert: fs.readFileSync(path.resolve(this.options.cert)),
          key: fs.readFileSync(path.resolve(this.options.key))
        };
        this.server = https.createServer(httpsOptions, this.app);
        this.protocol = 'https';
        this.wsProtocol = 'wss';
        this.log('使用 HTTPS/WSS 模式', 'info');
      } catch (error) {
        this.log('加载证书失败，回退到 HTTP 模式: ' + error.message, 'error');
        this.server = http.createServer(this.app);
      }
    } else {
      this.server = http.createServer(this.app);
      this.log('使用 HTTP/WS 模式', 'info');
    }
  }

  _setupMiddleware() {
    const allowedOrigins = this._getAllowedOrigins();
    this.app.use(cors({
      origin: allowedOrigins || false
    }));
    this.app.use(express.json({ limit: '256kb' }));

    this.app.get('/health', (req, res) => {
      res.json({
        status: 'ok',
        uptime: process.uptime(),
        devices: this.devices.size
      });
    });

    this.app.get('/api/status', (req, res) => {
      res.json({
        status: 'running',
        protocol: this.protocol,
        port: this.options.port,
        devicesCount: this.devices.size,
        sessionsCount: this.sessions.size
      });
    });

    const webDistDir = path.resolve(__dirname, '../../android/dist');
    const webDistIndex = path.join(webDistDir, 'index.html');
    const hasWebDist = fs.existsSync(webDistIndex);
    if (hasWebDist) {
      this.app.use(express.static(webDistDir));
    }

    const renderStatusPage = (req, res) => {
      res.send(`
<!DOCTYPE html>
<html>
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>YCDesk 信令服务器</title>
  <style>
    body { font-family: Arial, sans-serif; max-width: 800px; margin: 50px auto; padding: 20px; background: #f5f5f5; }
    .container { background: white; padding: 30px; border-radius: 8px; box-shadow: 0 2px 10px rgba(0,0,0,0.1); }
    h1 { color: #333; margin-bottom: 20px; }
    .status { padding: 15px; background: #d4edda; color: #155724; border-radius: 5px; margin-bottom: 20px; }
    .info { margin: 10px 0; color: #666; }
    .device-list { margin-top: 20px; }
    .device-item { padding: 10px; border-bottom: 1px solid #eee; }
  </style>
</head>
<body>
  <div class="container">
    <h1>YCDesk 信令服务器</h1>
    <div class="status">服务器运行中</div>
    <div class="info">协议: ${this.protocol}://</div>
    <div class="info">端口: ${Number(this.options.port) || 3000}</div>
    <div class="info">在线设备: ${this.devices.size}</div>
  </div>
</body>
</html>`);
    };

    this.app.get('/server-status', renderStatusPage);
    if (!hasWebDist) {
      this.app.get('/', renderStatusPage);
    }
  }

  _setupSocketIO() {
    const allowedOrigins = this._getAllowedOrigins();
    this.io = new Server(this.server, {
      cors: {
        origin: (origin, callback) => {
          if (!origin) return callback(null, true);
          if (allowedOrigins && allowedOrigins.includes(origin)) return callback(null, true);
          if (/^(https?|capacitor|ionic):\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
            return callback(null, true);
          }
          return callback(null, false);
        },
        methods: ['GET', 'POST']
      },
      pingInterval: 5000,
      pingTimeout: 10000,
      connectTimeout: 5000,
      maxHttpBufferSize: 5e6
    });

    this.io.on('connection', (socket) => {
      const token = socket.handshake.auth?.token || socket.handshake.query?.token;

      if (!this._isValidToken(token)) {
        this.log('拒绝未授权连接: ' + socket.id + ' (token不匹配)', 'warning');
        socket.emit('auth-error', { message: '认证失败: token无效' });
        socket.disconnect(true);
        return;
      }

      this.log('新连接: ' + socket.id, 'info');

      socket.on('register', (data) => {
        const rawId = typeof data === 'string' ? data : data?.deviceId;
        const deviceId = this._extractValidId(rawId);
        if (!deviceId) {
          socket.emit('register-error', { message: '无效的设备ID' });
          return;
        }

        const existing = this.devices.get(deviceId);
        if (existing && existing.socketId !== socket.id) {
          const existingSocket = this.io?.sockets?.sockets?.get(existing.socketId);
          if (existingSocket && existingSocket.connected) {
            this.log('拒绝重复注册设备ID: ' + deviceId, 'warning');
            socket.emit('register-error', { message: '设备ID已在线，拒绝覆盖注册' });
            return;
          }
        }

        if (socket.deviceId && socket.deviceId !== deviceId) {
          const prev = this.devices.get(socket.deviceId);
          if (prev && prev.socketId === socket.id) {
            this.devices.delete(socket.deviceId);
          }
        }

        socket.deviceId = deviceId;
        this.devices.set(deviceId, {
          socketId: socket.id,
          deviceId: deviceId,
          lastSeen: new Date()
        });
        this.log('设备注册: ' + deviceId, 'info');
        socket.emit('registered', { deviceId });
      });

      socket.on('connect-request', (data) => {
        if (!data || typeof data !== 'object') return;
        if (!socket.deviceId) {
          socket.emit('connection-failed', { reason: 'not-registered' });
          return;
        }
        const fromDeviceId = socket.deviceId;
        const toDeviceId = this._extractValidId(data.toDeviceId);
        if (!toDeviceId) {
          socket.emit('connection-failed', { reason: 'invalid-device-id' });
          return;
        }
        if (data.fromDeviceId && data.fromDeviceId !== socket.deviceId) {
          this.log('拒绝伪造来源设备请求: ' + data.fromDeviceId + ' != ' + socket.deviceId, 'warning');
          socket.emit('connection-failed', { reason: 'unauthorized-sender' });
          return;
        }

        const toDevice = this.devices.get(toDeviceId);
        if (!toDevice) {
          this.log('目标设备不在线: ' + toDeviceId, 'warning');
          socket.emit('connection-failed', {
            reason: 'device-offline',
            toDeviceId
          });
          return;
        }

        const sessionId = this._generateSessionId();
        this.sessions.set(sessionId, {
          fromDeviceId,
          toDeviceId,
          status: 'pending',
          createdAt: new Date()
        });

        this.io.to(toDevice.socketId).emit('incoming-connection', {
          fromDeviceId,
          sessionId
        });
        this.log('连接请求: ' + fromDeviceId + ' -> ' + toDeviceId, 'info');
      });

      socket.on('connection-response', (data) => {
        if (!data || typeof data !== 'object' || !socket.deviceId) return;
        const { sessionId, accepted } = data;
        if (typeof sessionId !== 'string') return;
        const session = this.sessions.get(sessionId);
        if (!session) return;

        if (session.toDeviceId !== socket.deviceId) {
          this.log('拒绝非目标设备的连接响应: ' + socket.deviceId + ' for ' + sessionId, 'warning');
          return;
        }

        session.status = accepted ? 'accepted' : 'rejected';
        const fromDevice = this.devices.get(session.fromDeviceId);
        if (fromDevice) {
          this.io.to(fromDevice.socketId).emit('connection-result', {
            accepted: Boolean(accepted),
            sessionId,
            fromDeviceId: session.fromDeviceId,
            toDeviceId: session.toDeviceId
          });
        }
        this.log('连接响应: ' + sessionId + ' -> ' + (accepted ? 'accepted' : 'rejected'), 'info');
      });

      const relaySessionSignal = (eventName, payloadField) => (data) => {
        if (!data || typeof data !== 'object' || !socket.deviceId) return;
        const sessionId = data.sessionId;
        const toDeviceId = this._extractValidId(data.toDeviceId);
        const signalData = data[payloadField];
        if (typeof sessionId !== 'string' || !toDeviceId || signalData === null || signalData === undefined) return;

        const session = this.sessions.get(sessionId);
        if (!session) {
          this.log(`拒绝无效会话信令 ${eventName}: ${sessionId}`, 'warning');
          return;
        }
        if (socket.deviceId !== session.fromDeviceId && socket.deviceId !== session.toDeviceId) {
          this.log(`拒绝跨会话信令 ${eventName}: ${socket.deviceId} not in ${sessionId}`, 'warning');
          return;
        }
        const expectedPeer = socket.deviceId === session.fromDeviceId
          ? session.toDeviceId
          : session.fromDeviceId;
        if (toDeviceId !== expectedPeer) {
          return;
        }

        const toDevice = this.devices.get(toDeviceId);
        if (toDevice) {
          this.io.to(toDevice.socketId).emit(eventName, { sessionId, [payloadField]: signalData });
          if (eventName !== 'ice-candidate') {
            this.log(`转发${eventName}: ${sessionId} -> ${toDeviceId}`, 'info');
          }
        }
      };

      socket.on('offer', relaySessionSignal('offer', 'offer'));
      socket.on('answer', relaySessionSignal('answer', 'answer'));
      socket.on('ice-candidate', relaySessionSignal('ice-candidate', 'candidate'));

      socket.on('disconnect', () => {
        for (const [deviceId, device] of this.devices.entries()) {
          if (device.socketId === socket.id) {
            this.devices.delete(deviceId);
            this.log('设备断开: ' + deviceId, 'info');
            break;
          }
        }
        socket.deviceId = null;
      });
    });
  }

  _startServer() {
    this.server.listen(this.options.port, '0.0.0.0', () => {
      this.log(`信令服务器运行在 ${this.protocol}://0.0.0.0:${this.options.port}`, 'info');
      this.log(`WebSocket 协议: ${this.wsProtocol}://`, 'info');
      this.log('服务器状态: 正常', 'info');
    });
  }

  _startCleanup() {
    this.cleanupInterval = setInterval(() => {
      const now = new Date();
      for (const [sessionId, session] of this.sessions.entries()) {
        const age = now - session.createdAt;
        if (age > 300000) {
          this.sessions.delete(sessionId);
          this.log('清理过期会话: ' + sessionId, 'info');
        }
      }
    }, 60000);
    if (typeof this.cleanupInterval.unref === 'function') {
      this.cleanupInterval.unref();
    }
  }

  _generateSessionId() {
    return crypto.randomBytes(6).toString('hex').toUpperCase();
  }
}

module.exports = SignalingServer;
