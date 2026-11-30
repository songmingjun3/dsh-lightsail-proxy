'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');

const script = path.join(__dirname, '..', 'lib', 'http-socks-bridge.cjs');
const listen = async server => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
const stop = server => new Promise(resolve => server.close(resolve));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function bridge(env) {
  const reserve = net.createServer();
  const port = await listen(reserve); await stop(reserve);
  const child = spawn(process.execPath, [script], { env: { ...process.env, CLAUDE_HTTP_HOST: '127.0.0.1', CLAUDE_HTTP_PORT: String(port), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let logs = '';
  child.stderr.on('data', b => { logs += b; });
  await Promise.race([new Promise((resolve, reject) => {
    child.stdout.on('data', b => { if (String(b).includes('HTTP CONNECT')) resolve(); });
    child.once('exit', code => reject(new Error(`bridge exited ${code}: ${logs}`)));
  }), delay(5000).then(() => { throw new Error(`bridge start timed out: ${logs}`); })]);
  return { port, child, logs: () => logs };
}
async function endChild(child) {
  if (child.exitCode !== null) return;
  const ended = once(child, 'exit'); child.kill(); await ended;
}
function collect(socket) {
  let data = Buffer.alloc(0);
  socket.on('data', b => { data = Buffer.concat([data, b]); });
  return () => data.toString();
}
async function until(fn, expected) {
  for (let i = 0; i < 200; i++) { if (fn().includes(expected)) return; await delay(10); }
  assert.fail(`timed out waiting for ${JSON.stringify(expected)}; got ${JSON.stringify(fn())}`);
}

for (const mode of ['direct', 'fallback', 'socks']) {
  test(`${mode}: CONNECT carry and handshake-time data reach target in order`, async t => {
    let target = '';
    let release;
    const requestSeen = new Promise(resolve => { release = resolve; });
    let upstreamSocket;
    const upstream = net.createServer(socket => {
      upstreamSocket = socket;
      socket.on('error', () => {});
      if (mode === 'direct') {
        socket.on('data', b => { target += b; });
        socket.write('SERVER-EARLY');
        release();
      } else if (mode === 'fallback') {
        let header = '';
        socket.on('data', b => {
          if (header !== null) {
            header += b;
            if (header.includes('\r\n\r\n')) { const end = header.indexOf('\r\n\r\n') + 4; target += header.slice(end); header = null; release(); }
          } else target += b;
        });
      } else {
        let phase = 0, data = Buffer.alloc(0);
        socket.on('data', b => {
          if (phase === 2) { target += b; return; }
          data = Buffer.concat([data, b]);
          if (phase === 0 && data.length >= 3) { data = data.subarray(3); phase = 1; socket.write(Buffer.from([5, 0])); }
          if (phase === 1 && data.length >= 10) { data = data.subarray(10); phase = 2; target += data; release(); }
        });
      }
    });
    const upstreamPort = await listen(upstream);
    t.after(async () => { upstreamSocket?.destroy(); await stop(upstream); });
    const env = mode === 'fallback' ? { CLAUDE_PROXY_DOMAINS: 'example.test', CLAUDE_FALLBACK_PORT: String(upstreamPort) } : mode === 'socks' ? { CLAUDE_SOCKS_PORT: String(upstreamPort) } : {};
    const b = await bridge(env); t.after(() => endChild(b.child));
    const client = net.createConnection(b.port, '127.0.0.1'); client.on('error', () => {}); t.after(() => client.destroy());
    const received = collect(client);
    await once(client, 'connect');
    const host = mode === 'direct' ? '127.0.0.1' : mode === 'fallback' ? 'example.test' : '8.8.8.8';
    client.write(`CONNECT ${host}:${mode === 'direct' ? upstreamPort : 443} HTTP/1.1\r\nHost: ${host}\r\n\r\nCLIENT-ONE`);
    await requestSeen;
    client.write('CLIENT-TWO');
    await delay(100);
    if (mode !== 'direct') {
      assert.equal(target, '', 'must not send client data before handshake completes');
      upstreamSocket.write(mode === 'fallback' ? 'HTTP/1.1 200 OK\r\n\r\nSERVER-EARLY' : Buffer.concat([Buffer.from([5,0,0,1,127,0,0,1,0,80]), Buffer.from('SERVER-EARLY')]));
    }
    await until(() => target, 'CLIENT-ONECLIENT-TWO');
    await until(received, 'SERVER-EARLY');
    assert.equal(target, 'CLIENT-ONECLIENT-TWO');
    assert.equal(received(), 'HTTP/1.1 200 Connection established\r\n\r\nSERVER-EARLY');
  });
}

test('plain HTTP carries request body and forwards upstream early response', async t => {
  let request = '', socket;
  let seen;
  const ready = new Promise(resolve => { seen = resolve; });
  const upstream = net.createServer(s => {
    socket = s; s.on('error', () => {});
    s.on('data', b => { request += b; if (request.includes('\r\n\r\n')) seen(); });
  });
  const port = await listen(upstream);
  t.after(async () => { socket?.destroy(); await stop(upstream); });
  const b = await bridge({ CLAUDE_PROXY_DOMAINS: 'example.test', CLAUDE_FALLBACK_PORT: String(port) });
  t.after(() => endChild(b.child));
  const client = net.createConnection(b.port, '127.0.0.1'); client.on('error', () => {}); t.after(() => client.destroy());
  const received = collect(client);
  await once(client, 'connect');
  client.write('POST http://example.test/a HTTP/1.1\r\nHost: example.test\r\nContent-Length: 6\r\n\r\nabc');
  await ready; client.write('def'); await delay(50);
  socket.write('HTTP/1.1 200 OK\r\n\r\nEARLY');
  await until(() => request, '\r\n\r\nabcdef'); await until(received, 'EARLY');
  assert.equal(request, 'CONNECT example.test:80 HTTP/1.1\r\nHost: example.test:80\r\nProxy-Connection: Keep-Alive\r\n\r\nPOST /a HTTP/1.1\r\nHost: example.test\r\nContent-Length: 6\r\n\r\nabcdef');
  assert.equal(received(), 'EARLY');
});

test('disconnect during fallback handshake closes upstream', { timeout: 5000 }, async t => {
  let socket, ready;
  const connected = new Promise(resolve => { ready = resolve; });
  const upstream = net.createServer(s => { socket = s; s.on('error', () => {}); s.once('data', ready); });
  const port = await listen(upstream);
  t.after(async () => { socket?.destroy(); await stop(upstream); });
  const b = await bridge({ CLAUDE_PROXY_DOMAINS: 'example.test', CLAUDE_FALLBACK_PORT: String(port) });
  t.after(() => endChild(b.child));
  const client = net.createConnection(b.port, '127.0.0.1'); client.on('error', () => {}); t.after(() => client.destroy());
  await once(client, 'connect'); client.write('CONNECT example.test:443 HTTP/1.1\r\n\r\n');
  await connected;
  const closed = once(socket, 'close'); client.destroy();
  await closed;
});

test('block marker makes the bridge refuse Lightsail routes but keep DIRECT routing', { timeout: 20000 }, async t => {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lightsail-block-'));
  const blockFile = path.join(dir, 'lightsail.blocked');
  fs.writeFileSync(blockFile, 'test block');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // Track sockets so teardown never waits on a half-open upstream.
  const sockets = new Set();
  const track = server => {
    server.on('connection', socket => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
    });
    return server;
  };

  // SOCKS upstream: must never be reached while blocked, reached after unblock.
  let socksHits = 0;
  const socks = track(net.createServer(socket => { socksHits += 1; socket.destroy(); }));
  const socksPort = await listen(socks);

  // Direct target: domestic traffic must keep working while blocked.
  const direct = track(net.createServer(socket => socket.end('DIRECT-OK')));
  const directPort = await listen(direct);
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await stop(socks); await stop(direct);
  });

  const b = await bridge({ CLAUDE_BLOCK_FILE: blockFile, CLAUDE_SOCKS_PORT: String(socksPort) });
  t.after(() => endChild(b.child));

  const overseas = net.createConnection(b.port, '127.0.0.1'); overseas.on('error', () => {});
  t.after(() => overseas.destroy());
  const overseasData = collect(overseas);
  await once(overseas, 'connect');
  overseas.write('CONNECT 8.8.8.8:443 HTTP/1.1\r\n\r\n');
  await until(overseasData, '502');
  assert.equal(socksHits, 0, 'blocked bridge must not open a SOCKS connection');

  const domestic = net.createConnection(b.port, '127.0.0.1'); domestic.on('error', () => {});
  t.after(() => domestic.destroy());
  const domesticData = collect(domestic);
  await once(domestic, 'connect');
  domestic.write(`CONNECT 127.0.0.1:${directPort} HTTP/1.1\r\n\r\n`);
  await until(domesticData, 'DIRECT-OK');

  // The marker is re-read per connection, so clearing it resumes Lightsail
  // routing on the same running bridge without a restart.
  fs.rmSync(blockFile, { force: true });
  const resumed = net.createConnection(b.port, '127.0.0.1'); resumed.on('error', () => {});
  t.after(() => resumed.destroy());
  await once(resumed, 'connect');
  resumed.write('CONNECT 8.8.8.8:443 HTTP/1.1\r\n\r\n');
  for (let i = 0; i < 200 && socksHits === 0; i++) await delay(10);
  assert.equal(socksHits, 1, 'clearing the block marker must resume Lightsail routing');
});

test('Windows socket guard samples live sockets and exits at configured threshold', { skip: process.platform !== 'win32', timeout: 12000 }, async t => {
  const b = await bridge({ CLAUDE_HANDLE_WARN: '1', CLAUDE_HANDLE_EXIT: '1' });
  t.after(() => endChild(b.child));
  const client = net.createConnection(b.port, '127.0.0.1'); client.on('error', () => {}); t.after(() => client.destroy());
  await once(client, 'connect');
  const [code] = await once(b.child, 'exit');
  assert.equal(code, 1);
  assert.match(b.logs(), /Active socket count \(approximate\) \d+ >= 1/);
});
