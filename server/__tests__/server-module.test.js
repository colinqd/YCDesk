const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const WebSocket = require('ws');
const SignalingServer = require('../../server-gui/server/server-module');

function httpGet(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
  });
}

async function startEphemeralServer(options = {}) {
  const srv = new SignalingServer({
    port: 0,
    noHttps: true,
    onLog: () => {},
    ...options
  });
  const ok = srv.start();
  assert.equal(ok, true);
  if (!srv.server.listening) {
    await new Promise((resolve, reject) => {
      srv.server.once('listening', resolve);
      srv.server.once('error', reject);
    });
  }
  const address = srv.server.address();
  return { srv, port: address.port };
}

function connectSocketIoClient(port, token) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`);
    const events = [];
    const waiters = [];
    let opened = false;

    const dispatch = (evt) => {
      const idx = waiters.findIndex((w) => w.predicate(evt));
      if (idx !== -1) {
        const w = waiters.splice(idx, 1)[0];
        clearTimeout(w.timer);
        w.resolve(evt);
        return;
      }
      events.push(evt);
    };

    ws.on('message', (raw) => {
      const text = raw.toString();
      if (text === '2') {
        ws.send('3');
        return;
      }
      if (text.startsWith('0')) {
        const authPayload = token ? JSON.stringify({ token }) : '';
        ws.send(`40${authPayload}`);
        return;
      }
      if (text.startsWith('40')) {
        opened = true;
        resolve(client);
        return;
      }
      if (text.startsWith('42')) {
        try {
          const [name, payload] = JSON.parse(text.slice(2));
          dispatch({ name, payload });
        } catch (_) {}
      }
    });

    ws.on('close', () => {
      if (!opened) {
        reject(new Error('Socket closed before Socket.IO connect'));
      }
      dispatch({ name: '__closed__', payload: null });
    });

    ws.on('error', (err) => {
      if (!opened) reject(err);
    });

    const client = {
      ws,
      emit(eventName, payload) {
        ws.send(`42${JSON.stringify([eventName, payload])}`);
      },
      waitFor(eventName, timeoutMs = 2000) {
        const existingIdx = events.findIndex((e) => e.name === eventName);
        if (existingIdx !== -1) {
          return Promise.resolve(events.splice(existingIdx, 1)[0].payload);
        }
        return new Promise((res, rej) => {
          const timer = setTimeout(() => {
            const pos = waiters.findIndex((w) => w.timer === timer);
            if (pos !== -1) waiters.splice(pos, 1);
            rej(new Error(`Timed out waiting for event: ${eventName}`));
          }, timeoutMs);
          waiters.push({
            timer,
            predicate: (e) => e.name === eventName,
            resolve: (e) => res(e.payload)
          });
        });
      },
      close() {
        try {
          ws.close();
        } catch (_) {}
      }
    };
  });
}

describe('SignalingServer (server-module.js)', () => {
  const activeServers = [];
  const activeClients = [];

  afterEach(() => {
    while (activeClients.length > 0) {
      activeClients.pop().close();
    }
    while (activeServers.length > 0) {
      activeServers.pop().stop();
    }
  });

  it('HTTP /health, /api/status, /server-status 应返回正确状态并隐藏 x-powered-by', async () => {
    const { srv, port } = await startEphemeralServer();
    activeServers.push(srv);

    const health = await httpGet(port, '/health');
    assert.equal(health.status, 200);
    assert.equal(health.headers['x-powered-by'], undefined);
    const healthJson = JSON.parse(health.body);
    assert.equal(healthJson.status, 'ok');
    assert.equal(healthJson.devices, 0);

    const status = await httpGet(port, '/api/status');
    assert.equal(status.status, 200);
    const statusJson = JSON.parse(status.body);
    assert.equal(statusJson.status, 'running');
    assert.equal(statusJson.protocol, 'http');

    const html = await httpGet(port, '/server-status');
    assert.equal(html.status, 200);
    assert.match(html.body, /服务器运行中/);
  });

  it('启用 authToken 时应使用 timingSafeEqual 校验并拒绝非法/错长度 token', async () => {
    const { srv, port } = await startEphemeralServer({ authToken: 'secret-token-42' });
    activeServers.push(srv);

    assert.equal(srv._isValidToken('secret-token-42'), true);
    assert.equal(srv._isValidToken('short'), false);
    assert.equal(srv._isValidToken('secret-token-43'), false);
    assert.equal(srv._isValidToken(null), false);

    const badClient = await connectSocketIoClient(port, 'wrong-token');
    activeClients.push(badClient);
    const errPayload = await badClient.waitFor('auth-error');
    assert.match(errPayload.message, /token无效/);

    const goodClient = await connectSocketIoClient(port, 'secret-token-42');
    activeClients.push(goodClient);
    goodClient.emit('register', { deviceId: 'DEV_AUTH_1' });
    const regPayload = await goodClient.waitFor('registered');
    assert.equal(regPayload.deviceId, 'DEV_AUTH_1');
  });

  it('应拒绝覆盖在线设备 ID，并对离线目标请求不泄漏 sessions', async () => {
    const { srv, port } = await startEphemeralServer();
    activeServers.push(srv);

    const c1 = await connectSocketIoClient(port);
    const c2 = await connectSocketIoClient(port);
    activeClients.push(c1, c2);

    c1.emit('register', { deviceId: 'HOST_001' });
    await c1.waitFor('registered');

    // c2 试图劫持同一在线设备 ID 应被拒绝
    c2.emit('register', { deviceId: 'HOST_001' });
    const regErr = await c2.waitFor('register-error');
    assert.match(regErr.message, /拒绝覆盖/);

    // c2 正常注册自己的设备 ID 后请求连接离线设备，不应在 srv.sessions 中留下孤立会话
    c2.emit('register', { deviceId: 'CTRL_002' });
    await c2.waitFor('registered');
    c2.emit('connect-request', { fromDeviceId: 'CTRL_002', toDeviceId: 'OFFLINE_999' });
    const failed = await c2.waitFor('connection-failed');
    assert.equal(failed.reason, 'device-offline');
    assert.equal(srv.sessions.size, 0);
  });

  it('应完成正常配对、信令转发并阻止第三方跨会话注入', async () => {
    const { srv, port } = await startEphemeralServer();
    activeServers.push(srv);

    const host = await connectSocketIoClient(port);
    const ctrl = await connectSocketIoClient(port);
    const attacker = await connectSocketIoClient(port);
    activeClients.push(host, ctrl, attacker);

    host.emit('register', { deviceId: 'HOST_A' });
    ctrl.emit('register', { deviceId: 'CTRL_B' });
    attacker.emit('register', { deviceId: 'EVIL_C' });
    await Promise.all([
      host.waitFor('registered'),
      ctrl.waitFor('registered'),
      attacker.waitFor('registered')
    ]);

    ctrl.emit('connect-request', { toDeviceId: 'HOST_A' });
    const incoming = await host.waitFor('incoming-connection');
    assert.equal(incoming.fromDeviceId, 'CTRL_B');
    assert.ok(incoming.sessionId);

    // 攻击者尝试冒充响应连接，应被忽略
    attacker.emit('connection-response', { sessionId: incoming.sessionId, accepted: false });

    host.emit('connection-response', { sessionId: incoming.sessionId, accepted: true });
    const result = await ctrl.waitFor('connection-result');
    assert.equal(result.accepted, true);

    // 攻击者尝试向该会话转发伪造 offer，应被丢弃；随后正常 ctrl 发送 offer，host 收到正常 offer
    attacker.emit('offer', {
      sessionId: incoming.sessionId,
      toDeviceId: 'HOST_A',
      offer: { type: 'offer', sdp: 'evil-sdp' }
    });
    ctrl.emit('offer', {
      sessionId: incoming.sessionId,
      toDeviceId: 'HOST_A',
      offer: { type: 'offer', sdp: 'legit-sdp' }
    });

    const relayed = await host.waitFor('offer');
    assert.equal(relayed.offer.sdp, 'legit-sdp');
  });

  it('stop 后应清理定时器与状态，再次 start 应可重新正常服务', async () => {
    const { srv, port } = await startEphemeralServer();
    activeServers.push(srv);

    const res1 = await httpGet(port, '/health');
    assert.equal(res1.status, 200);

    srv.stop();
    assert.equal(srv.isRunning, false);
    assert.equal(srv.cleanupInterval, null);
    assert.equal(srv.devices.size, 0);
    assert.equal(srv.sessions.size, 0);

    srv.options.port = 0;
    assert.equal(srv.start(), true);
    if (!srv.server.listening) {
      await new Promise((resolve, reject) => {
        srv.server.once('listening', resolve);
        srv.server.once('error', reject);
      });
    }
    const newPort = srv.server.address().port;
    const res2 = await httpGet(newPort, '/health');
    assert.equal(res2.status, 200);
  });
});
