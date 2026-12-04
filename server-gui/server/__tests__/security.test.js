const test = require('node:test');
const assert = require('node:assert/strict');
const SignalingServer = require('../server-module');

const validToken = '0123456789abcdef0123456789abcdef';

test('startup fails closed when no authentication token is configured', () => {
  const server = new SignalingServer({ noHttps: true, onLog: () => {} });
  assert.equal(server.start(), false);
  assert.equal(server.server, null);
});

test('authentication token comparison accepts only the exact token', () => {
  const server = new SignalingServer({ authToken: validToken, noHttps: true, onLog: () => {} });
  assert.equal(server._isValidToken(validToken), true);
  assert.equal(server._isValidToken(validToken + 'x'), false);
  assert.equal(server._isValidToken(undefined), false);
});

test('explicit HTTP mode is available only when explicitly requested', () => {
  const server = new SignalingServer({ authToken: validToken, noHttps: true, onLog: () => {} });
  server._createServer();
  assert.equal(server.protocol, 'http');
  assert.equal(server.wsProtocol, 'ws');
  assert.ok(server.server);
});

test('TLS mode refuses to start without certificate and private key', () => {
  const server = new SignalingServer({ authToken: validToken, onLog: () => {} });
  assert.throws(() => server._createServer(), /未配置 TLS 证书和私钥/);
  assert.equal(server.server, null);
});

test('TLS certificate read errors do not downgrade to HTTP', () => {
  const server = new SignalingServer({
    authToken: validToken,
    cert: '/path/that/does/not/exist/cert.pem',
    key: '/path/that/does/not/exist/key.pem',
    onLog: () => {}
  });
  assert.throws(() => server._createServer());
  assert.equal(server.protocol, 'http');
  assert.equal(server.server, null);
});

test('legacy token option is rejected as a credential source', () => {
  const previous = process.env.YC_DESK_AUTH_TOKEN;
  delete process.env.YC_DESK_AUTH_TOKEN;
  try {
    const server = new SignalingServer({ token: validToken, noHttps: true, onLog: () => {} });
    assert.equal(server._isValidToken(validToken), false);
    assert.equal(server.start(), false);
  } finally {
    if (previous === undefined) delete process.env.YC_DESK_AUTH_TOKEN;
    else process.env.YC_DESK_AUTH_TOKEN = previous;
  }
});
