import { spawn } from 'child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

// A malformed request target must be refused with 400, not thrown out of the socket listener: that throw ends the
// ws-server process and drops every terminal and display session with it. These tests start the real server, so they
// see exactly what an unauthenticated client sees.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUTH_SECRET = 'ws-server-upgrade-test-secret-0123456789ab';

const children = [];
const dirs = [];

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function startServer() {
  const port = await freePort();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bosun-ws-upgrade-'));
  dirs.push(dir);
  const child = spawn(process.execPath, ['ws-server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      AUTH_SECRET,
      WS_PORT: String(port),
      WS_HEARTBEAT_MS: '5000',
      RQLITE_DATA_DIR: dir,
      BOSUN_INTERNAL_HOST: '127.0.0.1',
      TRUSTED_PROXIES: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('ws-server did not start:\n' + output)), 20000);
    const check = () => {
      if (!output.includes('running on port')) return;
      clearTimeout(timer);
      resolve();
    };
    child.stdout.on('data', check);
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`ws-server exited (${code}) before listening:\n` + output));
    });
  });
  return { child, port, output: () => output };
}

afterEach(() => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** Send one raw request and collect the whole response. */
function raw(port, request, { afterUpgrade, delayMs = 0 } = {}) {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1');
    let response = '';
    const done = () => {
      clearTimeout(timer);
      resolve(response);
    };
    const timer = setTimeout(() => { socket.destroy(); resolve(response); }, 3000);
    socket.setNoDelay(true);
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(request);
      if (afterUpgrade) setTimeout(() => { try { socket.write(afterUpgrade); } catch { /* closed */ } }, delayMs);
    });
    socket.on('data', (d) => { response += d; });
    socket.on('close', done);
    socket.on('error', done);
  });
}

const upgrade = (target, extraHeaders = []) => [
  `GET ${target} HTTP/1.1`,
  'Host: 127.0.0.1',
  'Connection: Upgrade',
  'Upgrade: websocket',
  'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
  'Sec-WebSocket-Version: 13',
  ...extraHeaders,
  '',
  '',
].join('\r\n');

const statusLine = (response) => response.split('\r\n')[0];

/** The server is alive and still serving when /health answers 200. */
async function expectAlive(port) {
  const response = await raw(port, 'GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
  expect(statusLine(response)).toBe('HTTP/1.1 200 OK');
  expect(response).toContain('"service":"ws-server"');
}

describe('ws-server request target hardening', () => {
  it('answers 400 to an unparsable upgrade target and keeps running', async () => {
    const { child, port } = await startServer();

    const response = await raw(port, upgrade('//[/../ws/x'));
    expect(statusLine(response)).toBe('HTTP/1.1 400 Bad Request');

    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    await expectAlive(port);
  }, 30000);

  it('answers 400 to an unparsable HTTP request target and keeps running', async () => {
    const { child, port } = await startServer();

    const response = await raw(port, 'GET http://[::1/ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
    expect(statusLine(response)).toBe('HTTP/1.1 400 Bad Request');

    expect(child.exitCode).toBeNull();
    await expectAlive(port);
  }, 30000);

  it('still answers 400 to a well-formed but unknown upgrade path', async () => {
    const { port } = await startServer();

    const response = await raw(port, upgrade('/ws/nope'));
    expect(statusLine(response)).toBe('HTTP/1.1 400 Bad Request');
    await expectAlive(port);
  }, 30000);

  it('survives a protocol-violating frame after an upgrade', async () => {
    const { child, port } = await startServer();
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ userId: 'u1', type: 'access', exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url');
    const signature = crypto.createHmac('sha256', AUTH_SECRET).update(`${header}.${payload}`).digest('base64url');
    const token = `${header}.${payload}.${signature}`;

    // A client frame must be masked; this one is not, so ws reports a protocol error on the connection.
    const response = await raw(port, upgrade('/ws/display?sessionId=x', [`Cookie: access_token=${token}`]), {
      afterUpgrade: Buffer.from([0x81, 0x01, 0x61]),
      delayMs: 20,
    });
    expect(statusLine(response)).toBe('HTTP/1.1 101 Switching Protocols');

    await new Promise((r) => setTimeout(r, 200));
    expect(child.exitCode).toBeNull();
    await expectAlive(port);
  }, 30000);
});
