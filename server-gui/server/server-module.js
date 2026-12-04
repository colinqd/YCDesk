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
      authToken: options.authToken || options.token || process.env.YC_DESK_AUTH_TOKEN || null,
      turnUrls: options.turnUrls || process.env.YC_DESK_TURN_URLS || '',
      turnSharedSecret: options.turnSharedSecret || process.env.YC_DESK_TURN_SHARED_SECRET || null,
      stunUrls: options.stunUrls || process.env.YC_DESK_STUN_URLS || 'stun:stun.l.google.com:19302;stun:stun1.l.google.com:19302',
      turnCredentialTtlSeconds: Number(options.turnCredentialTtlSeconds || process.env.YC_DESK_TURN_CREDENTIAL_TTL_SECONDS) || 86400
    };
    
    this.app = express();
    this.server = null;
    this.io = null;
    this.devices = new Map();
    this.sessions = new Map();
    this.cleanupInterval = null;
    this.connectionAttempts = new Map();
    this.iceConfigAttempts = new Map();
    this.securityLimits = {
      handshake: { max: 30, windowMs: 60000 },
      register: { max: 3, windowMs: 60000 },
      'connect-request': { max: 5, windowMs: 10000 },
      'connection-response': { max: 10, windowMs: 10000 },
      offer: { max: 30, windowMs: 10000 },
      answer: { max: 30, windowMs: 10000 },
      'ice-candidate': { max: 120, windowMs: 10000 }
    };
    this.protocol = 'http';
    this.wsProtocol = 'ws';
    this.isRunning = false;
    
    this.onLog = options.onLog || console.log;
  }

  log(message, type = 'info') {
    this.onLog(message, type);
  }

  start() {
    if (!this.options.authToken || Buffer.byteLength(String(this.options.authToken), 'utf8') < 32) {
      this.log('启动被拒绝：必须配置至少 32 字节的 YC_DESK_AUTH_TOKEN/认证令牌', 'error');
      return false;
    }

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
      this.log('启动服务器失败: ' + (error.code || error.name || 'unknown'), 'error');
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
    this.connectionAttempts.clear();
    this.iceConfigAttempts.clear();
    this.isRunning = false;
  }

  _consumeRateLimit(store, key, max, windowMs, now = Date.now()) {
    const current = store.get(key);
    if (!current || current.resetAt <= now) {
      store.set(key, { count: 1, resetAt: now + windowMs });
      if (store.size > 10000) {
        for (const [entryKey, entry] of store.entries()) {
          if (entry.resetAt <= now) store.delete(entryKey);
        }
      }
      return { allowed: true, retryAfterMs: 0 };
    }
    if (current.count >= max) {
      return { allowed: false, retryAfterMs: Math.max(1, current.resetAt - now) };
    }
    current.count += 1;
    return { allowed: true, retryAfterMs: 0 };
  }

  _getClientIp(socket) {
    const headers = socket?.handshake?.headers || {};
    if (this.options.trustProxy === true || process.env.TRUST_PROXY === 'true') {
      const forwarded = headers['x-forwarded-for'];
      if (typeof forwarded === 'string' && forwarded.trim()) {
        return forwarded.split(',')[0].trim().slice(0, 64);
      }
    }
    return String(socket?.handshake?.address || 'unknown').slice(0, 64);
  }

  _safeLogId(value) {
    if (typeof value !== 'string' || !value) return 'unknown';
    return crypto.createHash('sha256').update(value.slice(0, 128)).digest('hex').slice(0, 10);
  }

  _allowSocketEvent(socket, eventName) {
    const limit = this.securityLimits[eventName];
    if (!limit) return true;
    if (!socket.data) socket.data = {};
    if (!socket.data.eventRateLimits) socket.data.eventRateLimits = new Map();
    const result = this._consumeRateLimit(
      socket.data.eventRateLimits,
      eventName,
      limit.max,
      limit.windowMs
    );
    if (result.allowed) return true;

    socket.data.rateLimitStrikes = (socket.data.rateLimitStrikes || 0) + 1;
    this.log('事件限流: ' + eventName + ' device=' + this._safeLogId(socket.deviceId), 'warning');
    socket.emit('rate-limit', { event: eventName, retryAfterMs: result.retryAfterMs });
    if (socket.data.rateLimitStrikes >= 5) {
      socket.disconnect(true);
    }
    return false;
  }

  _notifySessionEnd(session, reason, pending = false) {
    const eventName = pending ? 'connection-failed' : 'session-ended';
    const payload = pending
      ? { reason, sessionId: session.sessionId }
      : { reason, sessionId: session.sessionId };
    const peerIds = [session.fromDeviceId, session.toDeviceId];
    for (const deviceId of peerIds) {
      const device = this.devices.get(deviceId);
      if (device) this.io?.to(device.socketId).emit(eventName, payload);
    }
  }

  _cleanupExpiredSessions(now = Date.now()) {
    for (const [sessionId, session] of this.sessions.entries()) {
      const createdAt = Number(session.createdAt) || now;
      const pendingExpired = session.status === 'pending' && now - createdAt > 30000;
      // Accepted WebRTC sessions may legitimately be signaling-idle while media flows P2P.
      // Expire by maximum lifetime; disconnect cleanup handles offline peers.
      const acceptedExpired = session.status === 'accepted' && now - createdAt > 86400000;
      if (pendingExpired || acceptedExpired || session.status === 'rejected') {
        this.sessions.delete(sessionId);
        this._notifySessionEnd({ ...session, sessionId }, pendingExpired ? 'request-timeout' : 'session-timeout', pendingExpired);
        this.log('清理会话: ' + this._safeLogId(sessionId) + ' reason=' + (pendingExpired ? 'request-timeout' : 'session-timeout'), 'info');
      }
    }
  }

  _parseUrlList(value, allowedProtocols) {
    let values = [];
    if (Array.isArray(value)) {
      values = value;
    } else if (typeof value === 'string' && value.trim()) {
      const trimmed = value.trim();
      if (trimmed.startsWith('[')) {
        try {
          const parsed = JSON.parse(trimmed);
          values = Array.isArray(parsed) ? parsed : [];
        } catch (_) {
          values = [];
        }
      } else {
        values = trimmed.split(/[;,]/);
      }
    }
    return values
      .filter(item => typeof item === 'string')
      .map(item => item.trim())
      .filter(item => item && allowedProtocols.some(protocol => item.toLowerCase().startsWith(protocol)));
  }

  _buildIceConfig(now = Date.now()) {
    const stunUrls = this._parseUrlList(this.options.stunUrls, ['stun:', 'stuns:']);
    const turnUrls = this._parseUrlList(this.options.turnUrls, ['turn:', 'turns:']);
    const iceServers = [];
    if (stunUrls.length) iceServers.push({ urls: stunUrls });

    let turnAvailable = false;
    let expiresAt = null;
    const secret = this.options.turnSharedSecret;
    if (turnUrls.length && typeof secret === 'string' && secret.length >= 16) {
      const ttl = Math.max(60, Math.min(86400, Math.floor(this.options.turnCredentialTtlSeconds)));
      expiresAt = Math.floor(now / 1000) + ttl;
      const username = expiresAt + ':ycdesk-' + crypto.randomBytes(8).toString('hex');
      const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
      iceServers.push({ urls: turnUrls, username, credential, credentialType: 'password' });
      turnAvailable = true;
    }

    return {
      iceServers,
      iceTransportPolicy: 'all',
      turnAvailable,
      expiresAt
    };
  }

  _isValidToken(token) {
    if (!this.options.authToken || Buffer.byteLength(String(this.options.authToken), 'utf8') < 32) return false;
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
    if (this.options.noHttps === true) {
      this.server = http.createServer(this.app);
      this.protocol = 'http';
      this.wsProtocol = 'ws';
      this.log('使用明文 HTTP/WS 模式；仅允许在受信任网络或开发环境使用', 'warning');
      return;
    }

    if (!this.options.cert || !this.options.key) {
      throw new Error('未配置 TLS 证书和私钥；如确需在受信任的开发网络使用明文模式，请显式启用 --no-https');
    }

    const httpsOptions = {
      cert: fs.readFileSync(path.resolve(this.options.cert)),
      key: fs.readFileSync(path.resolve(this.options.key))
    };
    this.server = https.createServer(httpsOptions, this.app);
    this.protocol = 'https';
    this.wsProtocol = 'wss';
    this.log('使用 HTTPS/WSS 模式', 'info');
  }

  _setupMiddleware() {
    const allowedOrigins = this._getAllowedOrigins();
    this.app.use(cors({
      origin: (origin, callback) => {
        if (!origin || origin === 'null') return callback(null, true);
        if (allowedOrigins && allowedOrigins.includes(origin)) return callback(null, true);
        if (/^(https?|capacitor|ionic):\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
          return callback(null, true);
        }
        return callback(null, false);
      }
    }));
    this.app.use(express.json({ limit: '256kb' }));

    this.app.get('/health', (req, res) => {
      res.json({
        status: 'ok',
        uptime: process.uptime(),
        devices: this.devices.size
      });
    });

    this.app.get('/api/ice-config', (req, res) => {
      const ip = String(req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
      const limit = this._consumeRateLimit(this.iceConfigAttempts, ip, 60, 60000);
      if (!limit.allowed) {
        res.set('Retry-After', String(Math.ceil(limit.retryAfterMs / 1000)));
        res.set('Cache-Control', 'no-store');
        return res.status(429).json({ error: 'rate_limited', retryAfterMs: limit.retryAfterMs });
      }

      const authorization = req.get('authorization') || '';
      const match = /^Bearer\s+(.+)$/i.exec(authorization);
      if (!match || !this._isValidToken(match[1])) {
        res.set('Cache-Control', 'no-store');
        return res.status(401).json({ error: 'unauthorized' });
      }

      res.set('Cache-Control', 'no-store, private');
      return res.json(this._buildIceConfig());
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

    this.io.use((socket, next) => {
      const ip = this._getClientIp(socket);
      const attempt = this._consumeRateLimit(
        this.connectionAttempts,
        ip,
        this.securityLimits.handshake.max,
        this.securityLimits.handshake.windowMs
      );
      if (!attempt.allowed) {
        const error = new Error('连接尝试过于频繁');
        error.data = { code: 'RATE_LIMITED', retryAfterMs: attempt.retryAfterMs };
        return next(error);
      }
      const token = socket.handshake.auth?.token;
      if (!this._isValidToken(token)) {
        this.log('拒绝未授权连接: ' + this._safeLogId(socket.id) + ' (token不匹配)', 'warning');
        const error = new Error('认证失败: token无效');
        error.data = { code: 'AUTH_REQUIRED' };
        return next(error);
      }
      return next();
    });

    this.io.on('connection', (socket) => {
      this.log('新连接: ' + this._safeLogId(socket.id), 'info');

      socket.on('register', (data) => {
        if (!this._allowSocketEvent(socket, 'register')) return;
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
            this.log('拒绝重复注册设备ID: ' + this._safeLogId(deviceId), 'warning');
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
        this.log('设备注册: ' + this._safeLogId(deviceId), 'info');
        socket.emit('registered', { deviceId });
      });

      socket.on('connect-request', (data) => {
        if (!this._allowSocketEvent(socket, 'connect-request')) return;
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
          this.log('拒绝伪造来源设备请求: ' + this._safeLogId(data.fromDeviceId) + ' != ' + this._safeLogId(socket.deviceId), 'warning');
          socket.emit('connection-failed', { reason: 'unauthorized-sender' });
          return;
        }

        const toDevice = this.devices.get(toDeviceId);
        if (!toDevice) {
          this.log('目标设备不在线: ' + this._safeLogId(toDeviceId), 'warning');
          socket.emit('connection-failed', {
            reason: 'device-offline',
            toDeviceId
          });
          return;
        }

        const existingSession = Array.from(this.sessions.values()).find(session =>
          session.fromDeviceId === fromDeviceId && session.toDeviceId === toDeviceId &&
          (session.status === 'pending' || session.status === 'accepted')
        );
        if (existingSession) {
          socket.emit('connection-failed', { reason: 'session-exists' });
          return;
        }

        const sessionId = this._generateSessionId();
        const now = Date.now();
        this.sessions.set(sessionId, {
          fromDeviceId,
          toDeviceId,
          status: 'pending',
          createdAt: now,
          lastActivityAt: now
        });

        this.io.to(toDevice.socketId).emit('incoming-connection', {
          fromDeviceId,
          sessionId
        });
        this.log('连接请求: ' + this._safeLogId(fromDeviceId) + ' -> ' + this._safeLogId(toDeviceId), 'info');
      });

      socket.on('connection-response', (data) => {
        if (!this._allowSocketEvent(socket, 'connection-response')) return;
        if (!data || typeof data !== 'object' || !socket.deviceId) return;
        const { sessionId, accepted } = data;
        if (typeof sessionId !== 'string' || typeof accepted !== 'boolean') return;
        const session = this.sessions.get(sessionId);
        if (!session || session.status !== 'pending') return;

        if (session.toDeviceId !== socket.deviceId) {
          this.log('拒绝非目标设备的连接响应: ' + this._safeLogId(socket.deviceId) + ' for ' + this._safeLogId(sessionId), 'warning');
          return;
        }

        session.status = accepted ? 'accepted' : 'rejected';
        session.lastActivityAt = Date.now();
        if (accepted) session.acceptedAt = Date.now();
        const fromDevice = this.devices.get(session.fromDeviceId);
        if (fromDevice) {
          this.io.to(fromDevice.socketId).emit('connection-result', {
            accepted: Boolean(accepted),
            sessionId,
            fromDeviceId: session.fromDeviceId,
            toDeviceId: session.toDeviceId
          });
        }
        this.log('连接响应: ' + this._safeLogId(sessionId) + ' -> ' + (accepted ? 'accepted' : 'rejected'), 'info');
        if (!accepted) this.sessions.delete(sessionId);
      });

      const relaySessionSignal = (eventName, payloadField) => (data) => {
        if (!this._allowSocketEvent(socket, eventName)) return;
        if (!data || typeof data !== 'object' || !socket.deviceId) return;
        const sessionId = data.sessionId;
        const toDeviceId = this._extractValidId(data.toDeviceId);
        const signalData = data[payloadField];
        if (typeof sessionId !== 'string' || !toDeviceId || signalData === null || signalData === undefined) return;

        const session = this.sessions.get(sessionId);
        if (!session) {
          this.log(`拒绝无效会话信令 ${eventName}: ${this._safeLogId(sessionId)}`, 'warning');
          return;
        }
        if (session.status !== 'accepted') {
          socket.emit('connection-failed', { reason: 'session-not-accepted', sessionId });
          return;
        }
        if (socket.deviceId !== session.fromDeviceId && socket.deviceId !== session.toDeviceId) {
          this.log(`拒绝跨会话信令 ${eventName}: ${this._safeLogId(socket.deviceId)} not in ${this._safeLogId(sessionId)}`, 'warning');
          return;
        }
        const expectedPeer = socket.deviceId === session.fromDeviceId
          ? session.toDeviceId
          : session.fromDeviceId;
        if (toDeviceId !== expectedPeer) {
          return;
        }

        let payloadBytes = 0;
        try {
          payloadBytes = Buffer.byteLength(JSON.stringify(signalData), 'utf8');
        } catch (_) {
          socket.emit('connection-failed', { reason: 'invalid-signal-payload', sessionId });
          return;
        }
        if (payloadBytes > 262144) {
          socket.emit('connection-failed', { reason: 'signal-payload-too-large', sessionId });
          return;
        }

        session.lastActivityAt = Date.now();
        const toDevice = this.devices.get(toDeviceId);
        if (toDevice) {
          this.io.to(toDevice.socketId).emit(eventName, { sessionId, [payloadField]: signalData });
          if (eventName !== 'ice-candidate') {
            this.log(`转发${eventName}: ${this._safeLogId(sessionId)} -> ${this._safeLogId(toDeviceId)}`, 'info');
          }
        }
      };

      socket.on('offer', relaySessionSignal('offer', 'offer'));
      socket.on('answer', relaySessionSignal('answer', 'answer'));
      socket.on('ice-candidate', relaySessionSignal('ice-candidate', 'candidate'));

      socket.on('disconnect', () => {
        const disconnectedDeviceId = socket.deviceId;
        if (disconnectedDeviceId) {
          const device = this.devices.get(disconnectedDeviceId);
          if (device && device.socketId === socket.id) this.devices.delete(disconnectedDeviceId);
          this.log('设备断开: ' + this._safeLogId(disconnectedDeviceId), 'info');

          for (const [sessionId, session] of this.sessions.entries()) {
            if (session.fromDeviceId === disconnectedDeviceId || session.toDeviceId === disconnectedDeviceId) {
              const pending = session.status === 'pending';
              this._notifySessionEnd({ ...session, sessionId }, 'peer-disconnected', pending);
              this.sessions.delete(sessionId);
            }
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
      this._cleanupExpiredSessions(Date.now());
    }, 10000);
    if (typeof this.cleanupInterval.unref === 'function') {
      this.cleanupInterval.unref();
    }
  }

  _generateSessionId() {
    return crypto.randomBytes(16).toString('hex').toUpperCase();
  }
}

module.exports = SignalingServer;
